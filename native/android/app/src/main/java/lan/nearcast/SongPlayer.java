package lan.nearcast;

import android.media.MediaExtractor;
import android.media.MediaFormat;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.util.Base64;
import java.io.IOException;
import java.util.concurrent.Executor;

/** One authorized document, one decoder worker and at most one pending play request.
 * No local output is opened here. The normal room return owns audio focus. */
final class SongPlayer {
    interface Events {
        void ready(String name, long durationMs);
        void frame(long epoch, long positionMs, String pcm);
        void end(long epoch);
        void failed(String message);
    }

    private static final Executor WORK = CinemaReads.workers("Song decode", 2);
    // Leave time for the page's normal 60 s idle release and room drain.
    private static final long IDLE_MS = 75_000, END_MS = 15_000;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final CinemaSource source;
    private final Events events;
    private final Runnable timeout = this::timeout;
    private boolean closed, ready, prepared, started;
    private long epoch, deadline;
    private SongFlow current;

    SongPlayer(CinemaSource source, Events events) {
        this.source = source;
        this.events = events;
    }

    void open() {
        arm(20_000);
        WORK.execute(this::load);
    }

    private void arm(long delay) {
        main.removeCallbacks(timeout);
        deadline = delay == 0 ? 0 : SystemClock.elapsedRealtime() + delay;
        if (delay != 0) main.postDelayed(timeout, delay);
    }

    // Handler time excludes deep sleep. Also check elapsed time on foreground
    // and before accepting a control, so a late resume cannot revive an old URI.
    boolean expired() {
        if (closed) return true;
        if (deadline == 0 || SystemClock.elapsedRealtime() < deadline) return false;
        String message = !ready ? "读取音乐超时，请重新选择文件。" :
            current == null ? "单曲等待超时，已释放文件。" : "单曲解码超时，请重新选择音乐。";
        events.failed(message);
        return true;
    }

    private void timeout() {
        if (!expired() && deadline != 0)
            main.postDelayed(timeout, Math.max(1, deadline - SystemClock.elapsedRealtime()));
    }

    void prepare() {
        if (expired() || !ready || prepared) return;
        prepared = true;
        arm(IDLE_MS);
    }

    // Song acceptance is deliberately separate from CinemaSource.inspect's video rules.
    private int inspect(MediaExtractor media) throws IOException {
        if (media.getDrmInitData() != null || media.getTrackCount() > 128) throw new IOException();
        int track = -1;
        for (int i = 0; i < media.getTrackCount(); i++) {
            MediaFormat f = media.getTrackFormat(i);
            String mime = f.getString(MediaFormat.KEY_MIME);
            if (mime == null) throw new IOException();
            if (mime.startsWith("video/") && !cover(media, i)) throw new IOException();
            if (!mime.startsWith("audio/")) continue;
            if (track >= 0 || !songType(mime) || !f.containsKey(MediaFormat.KEY_DURATION) ||
                (f.containsKey(MediaFormat.KEY_MAX_INPUT_SIZE) &&
                    f.getInteger(MediaFormat.KEY_MAX_INPUT_SIZE) > 1024 * 1024)) throw new IOException();
            long us = f.getLong(MediaFormat.KEY_DURATION);
            int channels = f.getInteger(MediaFormat.KEY_CHANNEL_COUNT);
            int rate = f.getInteger(MediaFormat.KEY_SAMPLE_RATE);
            if (us <= 0 || us > 86_400_000_000L || channels < 1 || channels > 2 ||
                rate < 8000 || rate > 192000) throw new IOException();
            track = i;
            source.durationMs = (us + 999) / 1000;
        }
        if (track < 0 || source.reads.current().failed()) throw new IOException();
        return track;
    }

    // Artwork stored as metadata or image/* needs no decoder. Some extractors
    // report it as a video track instead. Accept only a single clear still.
    private static boolean cover(MediaExtractor media, int index) {
        media.selectTrack(index);
        try {
            return media.getSampleTrackIndex() == index && media.getSampleTime() == 0 &&
                (media.getSampleFlags() & MediaExtractor.SAMPLE_FLAG_ENCRYPTED) == 0 && !media.advance();
        } finally { media.unselectTrack(index); }
    }

    static boolean songType(String mime) {
        return MediaFormat.MIMETYPE_AUDIO_MPEG.equals(mime) || MediaFormat.MIMETYPE_AUDIO_AAC.equals(mime) ||
            MediaFormat.MIMETYPE_AUDIO_RAW.equals(mime) || MediaFormat.MIMETYPE_AUDIO_FLAC.equals(mime) ||
            MediaFormat.MIMETYPE_AUDIO_OPUS.equals(mime) || MediaFormat.MIMETYPE_AUDIO_VORBIS.equals(mime);
    }

    private void load() {
        try {
            source.open("所选音乐");
            int track;
            MediaExtractor probe = new MediaExtractor();
            try {
                source.attach(probe, source.reads.current());
                track = inspect(probe);
            } finally { probe.release(); }
            main.post(() -> {
                if (expired()) return;
                ready = true;
                arm(IDLE_MS);
                events.ready(source.title, source.durationMs);
            });
            pump(track);
        } catch (IOException | RuntimeException invalid) {
            main.post(() -> {
                if (!closed) events.failed("无法读取这首歌。请选择可定位、无保护的单声道或双声道 MP3、M4A 或 WAV。");
            });
        } finally {
            source.releaseFile();
        }
    }

    // A pause also consumes an epoch. A delayed play or ack can never affect the next seek.
    synchronized void control(long id, boolean play, long positionMs, boolean visible) {
        if (expired() || !prepared || id <= epoch) return;
        if (play && (positionMs < 0 || positionMs > source.durationMs)) return;
        epoch = id;
        if (!play && current == null) return;
        if (current != null) current.cancel();
        current = null;
        if (!play) {
            source.reads.cancel();
            arm(IDLE_MS);
            return;
        }
        if (!started && !visible) {
            events.failed("请在前台开始单曲同播。");
            return;
        }
        started = true;
        source.reads.advance();
        current = new SongFlow(id, positionMs, source.durationMs);
        arm(10_000);
        notifyAll();
    }

    void ack(long id) {
        if (current != null && epoch == id) current.ack();
    }

    private void pump(int track) {
        SongFlow previous = null;
        while (true) {
            final SongFlow run;
            final CinemaReads.Turn turn;
            synchronized (this) {
                while (!closed && (current == null || current == previous)) {
                    try { wait(); }
                    catch (InterruptedException stopped) { return; }
                }
                if (closed) return;
                previous = run = current;
                turn = source.reads.current();
            }
            CinemaTimeline time = run.timeline;
            try {
                time.check();
                if (time.positionMs < source.durationMs) {
                    CinemaDecoder.Output output = new CinemaDecoder.Output() {
                        @Override public void primed(CinemaTimeline epoch) { /* No video. */ }
                        @Override public void frame(CinemaTimeline epoch, long at, byte[] pcm)
                                throws InterruptedException {
                            run.await(at, false);
                            // CinemaPcm reuses this array after the call returns.
                            String data = Base64.encodeToString(pcm, Base64.NO_WRAP);
                            main.post(() -> {
                                if (current != run || expired()) return;
                                if (deadline != 0) arm(0);
                                events.frame(time.id, at, data);
                            });
                        }
                    };
                    new CinemaDecoder(source, time, turn, output, false).run(track, null);
                }
                run.await(source.durationMs, true);
                main.post(() -> {
                    if (current != run || expired()) return;
                    current = null;
                    arm(END_MS);
                    events.end(time.id);
                });
            } catch (InterruptedException cancelled) {
                // The next iteration sees only the latest play, pause or close request.
            } catch (IOException | RuntimeException failed) {
                String message = failed instanceof CinemaPcm.SongGap ?
                    "单曲文件不完整或时间戳异常，已停止分享。请更换音频文件。" : "单曲解码或回传中断，请检查音频文件后重试。";
                main.post(() -> {
                    if (!closed && current == run) events.failed(message);
                });
            }
        }
    }

    synchronized void close() {
        closed = true;
        main.removeCallbacks(timeout);
        if (current != null) current.cancel();
        current = null;
        source.close();
        notifyAll();
    }
}
