package lan.nearcast;

import android.media.AudioFormat;
import android.media.MediaCodec;
import android.media.MediaExtractor;
import android.media.MediaFormat;
import android.view.Surface;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.util.concurrent.CountDownLatch;

/** One selected track per decoder. Video outputs exclusively to a Surface. Audio outputs exclusively
 * to the scheduled room stream, with no MediaPlayer, AudioTrack or playback-capture side channel. */
final class CinemaDecoder {
    interface Output {
        void primed(CinemaTimeline epoch);
        void frame(CinemaTimeline epoch, long positionMs, byte[] pcm) throws InterruptedException;
    }

    private final CinemaSource source;
    private final CinemaTimeline epoch;
    private final CinemaReads.Turn turn;
    private final Output output;
    private final boolean displaySurface;
    final CountDownLatch released = new CountDownLatch(1);
    private CinemaPcm samples;
    private CinemaTimeline.VideoStats stats;
    private int preview = -1;
    private boolean primed, hasOutput, transferred, releaseFailed;
    private long lastPtsUs = Long.MIN_VALUE;

    CinemaDecoder(CinemaSource source, CinemaTimeline epoch, CinemaReads.Turn turn, Output output,
                  boolean displaySurface) {
        this.source = source;
        this.epoch = epoch;
        this.turn = turn;
        this.output = output;
        this.displaySurface = displaySurface;
    }

    void run(int track, Surface surface) throws IOException, InterruptedException {
        MediaExtractor media = null;
        try {
            media = new MediaExtractor();
            source.attach(media, turn);
            epoch.check();
            media.selectTrack(track);
            run(media, track, surface);
        } finally {
            if (!transferred) {
                if (!releaseFailed) released.countDown();
                if (media != null) media.release();
            }
        }
    }

    private void run(MediaExtractor media, int track, Surface surface) throws IOException, InterruptedException {
        // Standalone PCM WAV already contains samples. Some devices have no
        // passthrough MediaCodec for audio/raw. Keep the original PCM encoding
        // so pcm() rejects anything other than little-endian 16-bit output.
        if (surface == null && source.videoTrack < 0) {
            MediaFormat format = media.getTrackFormat(track);
            if (MediaFormat.MIMETYPE_AUDIO_RAW.equals(format.getString(MediaFormat.KEY_MIME))) {
                rawAudio(media, format);
                return;
            }
        }
        if (surface != null && displaySurface) {
            try {
                decode(media, track, surface, true);
                return;
            } catch (IOException | RuntimeException unavailable) {
                // Some old TV codecs reject asynchronous configuration. A retry is safe
                // only before the first picture and only with the same readable file.
                epoch.check();
                if (transferred || releaseFailed || hasOutput || turn.failed()) throw unavailable;
                android.util.Log.w("NearcastCinema", "TV decoder unavailable, retrying synchronously");
            }
        }
        decode(media, track, surface, false);
    }

    private void rawAudio(MediaExtractor media, MediaFormat format) throws IOException, InterruptedException {
        samples = pcm(format);
        media.seekTo(epoch.positionMs * 1000L, MediaExtractor.SEEK_TO_PREVIOUS_SYNC);
        ByteBuffer buffer = ByteBuffer.allocateDirect(1024 * 1024);
        while (!samples.complete()) {
            epoch.check();
            if (turn.failed()) throw new IOException();
            if (media.getSampleTrackIndex() < 0) break;
            if ((media.getSampleFlags() & MediaExtractor.SAMPLE_FLAG_ENCRYPTED) != 0) throw new IOException();
            buffer.clear();
            int size = media.readSampleData(buffer, 0);
            if (size <= 0 || turn.failed()) throw new IOException();
            buffer.position(0);
            buffer.limit(size);
            hasOutput = true;
            samples.append(media.getSampleTime(), buffer);
            if (!media.advance()) break;
        }
        epoch.check();
        if (turn.failed() || (!hasOutput && epoch.positionMs == 0)) throw new IOException();
        samples.finish();
    }

    private boolean input(MediaExtractor media, MediaCodec codec, int index)
            throws IOException, InterruptedException {
        epoch.check();
        if (stats != null) stats.read.begin(System.nanoTime());
        if ((media.getSampleFlags() & MediaExtractor.SAMPLE_FLAG_ENCRYPTED) != 0 &&
            media.getSampleTrackIndex() >= 0) throw new IOException();
        ByteBuffer buffer = codec.getInputBuffer(index);
        if (buffer == null) throw new IOException();
        int size = media.readSampleData(buffer, 0);
        long pts = size < 0 ? 0 : media.getSampleTime();
        if (stats != null) stats.read.end(System.nanoTime());
        epoch.check();
        if (turn.failed()) throw new IOException();
        if (size < 0) {
            codec.queueInputBuffer(index, 0, 0, 0, MediaCodec.BUFFER_FLAG_END_OF_STREAM);
            return true;
        }
        if (stats != null) stats.queue.begin(System.nanoTime());
        codec.queueInputBuffer(index, 0, size, pts, 0);
        if (stats != null) {
            stats.queue.end(System.nanoTime());
            stats.advance.begin(System.nanoTime());
        }
        media.advance();
        if (stats != null) stats.advance.end(System.nanoTime());
        return false;
    }

    private void decode(MediaExtractor media, int track, Surface surface, boolean async)
            throws IOException, InterruptedException {
        boolean video = surface != null;
        MediaFormat f = media.getTrackFormat(track);
        // This decoder is driving the visible movie, not a background export.
        if (video) f.setInteger(MediaFormat.KEY_PRIORITY, 0);
        else f.setInteger(MediaFormat.KEY_PCM_ENCODING, AudioFormat.ENCODING_PCM_16BIT);
        long startUs = epoch.positionMs * 1000L;
        media.seekTo(video ? startUs : Math.max(0L, startUs - 100_000L), MediaExtractor.SEEK_TO_PREVIOUS_SYNC);
        epoch.check();
        if (turn.failed()) throw new IOException();
        CinemaVideoQueue queue = async ?
            new CinemaVideoQueue(epoch, (c, index) -> input(media, c, index)) : null;
        stats = queue == null ? null : queue.stats;
        MediaCodec codec = MediaCodec.createDecoderByType(f.getString(MediaFormat.KEY_MIME));
        try {
            if (queue != null) queue.attach(codec);
            codec.configure(f, surface, null, 0);
            if (video && displaySurface) {
                // Diagnostic only. Older codecs may batch or omit callbacks. Never delay playback
                // or treat their absence as a stall.
                try {
                    codec.setOnFrameRenderedListener((ignored, pts, rendered) -> epoch.rendered(pts, rendered),
                        new android.os.Handler(android.os.Looper.getMainLooper()));
                } catch (RuntimeException unsupported) { /* Decoding does not require feedback. */ }
            }
            codec.start();
            if (video) epoch.videoMode(queue != null);
            MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
            boolean ended = false;
            long progress = System.nanoTime();
            while (true) {
                epoch.check();
                boolean fed = false;
                if (queue == null && !ended) {
                    int index = codec.dequeueInputBuffer(0);
                    if (index >= 0) {
                        fed = true;
                        ended = input(media, codec, index);
                    }
                }
                int index = queue == null ? codec.dequeueOutputBuffer(info, fed ? 0 : 8000) : queue.next(info);
                if (index < 0) {
                    if (System.nanoTime() - progress > 10_000_000_000L) throw new IOException();
                    continue;
                }
                epoch.check();
                if (info.size > 0 && (info.flags & MediaCodec.BUFFER_FLAG_CODEC_CONFIG) == 0) {
                    long ptsUs = info.presentationTimeUs;
                    if (ptsUs < -60_000_000L || ptsUs > source.durationMs * 1000L + 60_000_000L)
                        throw new IOException();
                    hasOutput = true;
                    lastPtsUs = ptsUs;
                    if (video) video(codec, index, ptsUs, queue);
                    else audio(codec, index, info);
                } else codec.releaseOutputBuffer(index, false);
                if ((info.flags & MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0 ||
                    (samples != null && samples.complete())) break;
                progress = System.nanoTime();
            }
            epoch.check();
            if (turn.failed()) throw new IOException();
            if (video) {
                if (!hasOutput || source.durationMs * 1000L - lastPtsUs > 2_000_000L) throw new IOException();
                if (!primed) preview(codec);
                epoch.videoEnded();
            } else {
                if (!hasOutput && epoch.positionMs == 0) throw new IOException();
                if (samples == null) samples = pcm(f);
                samples.finish();
            }
        } finally {
            transferred = queue != null && queue.retire(() -> {
                // The input thread has now returned from its last native call. Never let
                // a vendor teardown failure escape this background thread.
                try {
                    codec.release();
                    released.countDown();
                } catch (RuntimeException ignored) { /* Keep the old Surface unavailable. */ }
                try { media.release(); } catch (RuntimeException ignored) {}
            });
            if (!transferred) {
                releaseFailed = true;
                codec.release();
                releaseFailed = false;
            }
        }
    }

    private CinemaPcm pcm(MediaFormat f) throws IOException {
        if (f.containsKey(MediaFormat.KEY_PCM_ENCODING) &&
            f.getInteger(MediaFormat.KEY_PCM_ENCODING) != AudioFormat.ENCODING_PCM_16BIT) throw new IOException();
        return new CinemaPcm(f.getInteger(MediaFormat.KEY_SAMPLE_RATE), f.getInteger(MediaFormat.KEY_CHANNEL_COUNT),
            epoch.positionMs, source.durationMs, source.videoTrack < 0, (ms, bytes) -> {
                epoch.awaitAudio(ms);
                output.frame(epoch, ms, bytes);
            });
    }

    private void audio(MediaCodec codec, int index, MediaCodec.BufferInfo info)
            throws IOException, InterruptedException {
        if (samples == null) samples = pcm(codec.getOutputFormat(index));
        ByteBuffer data = codec.getOutputBuffer(index);
        if (data == null) throw new IOException();
        data.limit(info.offset + info.size);
        data.position(info.offset);
        samples.append(info.presentationTimeUs, data);
        codec.releaseOutputBuffer(index, false);
    }

    private void preview(MediaCodec codec) throws InterruptedException {
        epoch.check();
        if (preview != -1) codec.releaseOutputBuffer(preview, true);
        preview = -1;
        primed = true;
        output.primed(epoch);
    }

    private void video(MediaCodec codec, int index, long ptsUs, CinemaVideoQueue queue)
            throws InterruptedException, IOException {
        // Hold at most the last picture before the requested instant while decoding from a keyframe.
        // Only that still can be visible before play. A track that starts later waits for its own PTS.
        if (!primed) {
            long delta = ptsUs - epoch.positionMs * 1000L;
            if (delta <= 0) {
                if (preview != -1) codec.releaseOutputBuffer(preview, false);
                preview = index;
                if (delta == 0) preview(codec);
                return;
            }
            preview(codec);
        }
        // A SurfaceView schedules the timestamp against VSYNC. Give it about two refreshes
        // on a 60 Hz TV. Keep the shorter hand-off for the phone TextureView.
        long due = epoch.videoTime(ptsUs, displaySurface ? 32_000_000L : 15_000_000L, queue);
        epoch.check();
        long now = System.nanoTime();
        boolean discarded = now - due > CinemaTimeline.DROP_NS;
        if (stats != null) stats.release.begin(now);
        if (discarded) codec.releaseOutputBuffer(index, false);
        else {
            if (displaySurface) epoch.submitted(ptsUs, due);
            codec.releaseOutputBuffer(index, due);
        }
        if (stats != null) {
            long returned = System.nanoTime();
            stats.release.end(returned);
            stats.returned(returned, discarded);
            if (discarded) stats.drops.add(now, now - due);
        }
        epoch.released(now, discarded);
    }
}
