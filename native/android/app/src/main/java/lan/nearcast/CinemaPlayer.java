package lan.nearcast;

import android.media.MediaExtractor;
import android.os.Handler;
import android.os.Looper;
import android.util.Base64;
import android.view.Surface;
import java.io.IOException;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executor;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.Semaphore;
import java.util.concurrent.TimeUnit;

/** A pair of extractors with independent decode cursors and one cancellable presentation timeline. */
final class CinemaPlayer implements CinemaDecoder.Output, CinemaScreen.Listener {
    interface Events {
        void prepared(CinemaSource source);
        void send(String type, Object... fields);
        void failed(String message);
        void keepScreenOn(boolean enabled);
    }

    private final Handler main = new Handler(Looper.getMainLooper());
    private final Executor work;
    private final CinemaSource source;
    private final Events events;
    private final boolean displaySurface;
    private final Semaphore queued = new Semaphore(8);
    private final Runnable timeout = this::timedOut;
    private final Runnable watch = this::watch;
    private volatile boolean closed;
    private volatile CinemaTimeline timeline;
    private Surface surface;
    private int audioTrack = -1;
    private String previousDepth = "";

    CinemaPlayer(Executor work, CinemaSource source, Events events, boolean displaySurface) {
        this.work = work;
        this.source = source;
        this.events = events;
        this.displaySurface = displaySurface;
    }

    String renderedCounters() {
        CinemaTimeline current = timeline;
        return current == null ? "idle" : current.renderedCounters(System.nanoTime()) +
            current.audioDepth() + previousDepth;
    }

    void open() {
        main.postDelayed(timeout, 25000);
        work.execute(this::load);
    }

    private void load() {
        if (closed) return;
        String problem = "片源无法提前读取。请选可定位的文件，或支持 HTTP 分段读取的局域网视频直链。";
        try {
            source.open();
            MediaExtractor probe = new MediaExtractor();
            try {
                source.attach(probe, source.reads.current());
                problem = "片源不受支持。请选择未加密的 MP4 视频，建议使用 H.264 画面和 AAC 双声道音轨。";
                source.inspect(probe);
            } finally { probe.release(); }
            if (closed) return;
            work.execute(() -> pump(false));
            main.post(() -> {
                if (closed) return;
                main.removeCallbacks(timeout);
                events.prepared(source);
            });
            pump(true);
        } catch (RejectedExecutionException busy) {
            fail("之前的片源仍在退出，请稍后重新选择视频。");
        } catch (IOException | RuntimeException failed) {
            fail(problem);
        } finally {
            source.releaseFile();
        }
    }

    synchronized void select(int index) {
        audioTrack = source.audioTracks.get(index);
        notifyAll();
    }

    synchronized void seek(long id, long position, boolean recoverPicture) {
        if (closed || audioTrack < 0 || position < 0 || position >= source.durationMs) return;
        if (timeline != null) {
            if (displaySurface && timeline.playing()) previousDepth = " previous" + timeline.audioDepth();
            timeline.cancel();
        }
        source.reads.advance();
        if (displaySurface && recoverPicture) source.refreshForRecovery();
        main.removeCallbacks(watch);
        main.removeCallbacks(timeout);
        main.postDelayed(timeout, 20000);
        events.keepScreenOn(false);
        timeline = new CinemaTimeline(id, position, source.durationMs, displaySurface && recoverPicture);
        notifyAll();
    }

    void read(long id, long untilMs) {
        CinemaTimeline current = timeline;
        if (current != null && current.id == id) current.read(untilMs);
    }

    synchronized void suspend(long id) {
        CinemaTimeline current = timeline;
        if (closed || current == null || current.id != id) return;
        main.removeCallbacks(watch);
        main.removeCallbacks(timeout);
        current.cancel();
        source.reads.cancel();
        events.keepScreenOn(false);
        notifyAll();
    }

    void play(long id, long at) {
        CinemaTimeline current = timeline;
        if (current == null || !current.active() || current.id != id) return;
        boolean started = current.playing();
        current.play(at);
        if (!started && current.playing()) {
            source.playing();
            events.keepScreenOn(true);
            main.postDelayed(watch, 200);
        }
    }

    @Override public synchronized void screen(Surface next) {
        surface = next;
        if (next == null && timeline != null) main.removeCallbacks(timeout);
        if (next == null && !closed && timeline != null && timeline.active()) {
            if (timeline.playing()) stall("画面已中断，请重新开始播放。");
            // A paused movie has no server transition to cause another seek. Recreate its preview
            // on the next Surface, retaining the request and the externally visible seek number.
            else {
                timeline = timeline.restorePaused();
                source.reads.advance();
            }
        } else if (next != null && !closed && timeline != null && timeline.active() && !timeline.playing()) {
            main.removeCallbacks(timeout);
            main.postDelayed(timeout, 20000);
        }
        notifyAll();
    }

    void background(boolean attemptedPlay) {
        if (attemptedPlay || (timeline != null && timeline.playing()))
            stall("观影已切换至后台，返回后请继续播放。");
    }

    private void watch() {
        CinemaTimeline current = timeline;
        if (closed || current == null || !current.playing()) return;
        if (current.stalled()) {
            android.util.Log.w("NearcastCinema", "Picture " + current.pictureStatus() +
                (displaySurface ? " " + renderedCounters() : ""));
            boolean pictureOnly = displaySurface && source.canRefresh() && current.audioAhead();
            stall("画面持续落后，已暂停。请检查播放设备负载或片源后继续。", pictureOnly);
        } else main.postDelayed(watch, 200);
    }

    private void stall(String message) {
        stall(message, false);
    }

    private void stall(String message, boolean pictureOnly) {
        CinemaTimeline current = timeline;
        if (closed || current == null || !current.active()) return;
        current.cancel();
        source.reads.cancel();
        main.removeCallbacks(watch);
        main.removeCallbacks(timeout);
        events.keepScreenOn(false);
        if (pictureOnly)
            events.send("cinemaStall", "epoch", current.id, "message", message, "reason", "picture");
        else events.send("cinemaStall", "epoch", current.id, "message", message);
    }

    private void pump(boolean video) {
        CinemaTimeline epoch = null;
        CountDownLatch previous = null;
        while (!closed) {
            CinemaReads.Turn turn = null;
            try {
                final Surface target;
                synchronized (this) {
                    while (!closed && (timeline == null || timeline == epoch || !timeline.active() ||
                        audioTrack < 0 || (video && surface == null))) wait();
                    if (closed) return;
                    epoch = timeline;
                    turn = source.reads.current();
                    target = video ? surface : null;
                }
                epoch.check();
                if (!video) epoch.awaitAudio(epoch.positionMs);
                if (video && previous != null && !epoch.awaitRelease(previous, 2000)) {
                    CinemaTimeline blocked = epoch;
                    main.post(() -> {
                        if (closed || timeline != blocked || !blocked.active()) return;
                        if (blocked.recoveringPreview()) stall("上一次放映仍在退出，请稍后继续。");
                        else events.failed("上次播放的画面仍在退出，请重新选择视频。");
                    });
                    continue;
                }
                int track = video ? source.videoTrack : audioTrack;
                CinemaDecoder decoder = new CinemaDecoder(source, epoch, turn, this, displaySurface);
                if (video) previous = decoder.released;
                decoder.run(track, target);
            } catch (InterruptedException cancelled) {
                // Discard decoder state on every seek. Coalesce rapid seeks to the latest epoch.
            } catch (IOException | RuntimeException error) {
                CinemaTimeline failed = epoch;
                String failure = turn == null ? null : turn.failure();
                main.post(() -> {
                    if (closed || timeline != failed || failed == null || !failed.active()) return;
                    // The decoder can time out before its outstanding network
                    // request does. Never discard a published movie on an
                    // automatic preview failure, even without a read error yet.
                    if (failed.recoveringPreview()) {
                        stall("未能重新缓冲，已保留进度。请检查片源和网络后继续。");
                    } else if (failure == null) {
                        events.failed("本机无法解码此片源。请尝试未加密的 H.264 和 AAC 双声道 MP4 视频。");
                    } else {
                        android.util.Log.w("NearcastCinema", "Read failed: " + failure);
                        // The room decides whether this is the initial probe (fail)
                        // or a published movie (keep its position for manual retry).
                        stall(failed.playing() ? "片源读取中断，已暂停。请检查网络或片源后继续。"
                            : "暂时无法分段读取。请检查网络和片源权限。若影片已更换，请重新选片。");
                    }
                });
            }
        }
    }

    private void timedOut() {
        if (closed) return;
        if (timeline == null) events.failed("读取视频超时。请检查片源能否定位和提前读取。");
        else stall("预读超时。请检查片源和网络后重试。");
    }

    private void fail(String reason) {
        main.post(() -> { if (!closed) events.failed(reason); });
    }

    @Override public void primed(CinemaTimeline epoch) {
        main.post(() -> {
            if (closed || timeline != epoch || !epoch.active()) return;
            main.removeCallbacks(timeout);
            events.send("cinemaPrimed", "epoch", epoch.id);
        });
    }

    @Override public void frame(CinemaTimeline epoch, long positionMs, byte[] pcm) throws InterruptedException {
        if (displaySurface) epoch.decoded(positionMs);
        while (!queued.tryAcquire(100, TimeUnit.MILLISECONDS)) epoch.check();
        String data = Base64.encodeToString(pcm, Base64.NO_WRAP);
        main.post(() -> {
            queued.release();
            if (closed || timeline != epoch || !epoch.active()) return;
            events.send("cinemaFrame", "epoch", epoch.id, "positionMs", positionMs, "pcm", data);
            if (displaySurface) epoch.bridged(positionMs);
        });
    }

    synchronized void close() {
        closed = true;
        main.removeCallbacks(timeout);
        main.removeCallbacks(watch);
        if (timeline != null) timeline.cancel();
        notifyAll();
        source.close();
    }
}
