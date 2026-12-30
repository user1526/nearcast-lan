package lan.nearcast;

import android.media.MediaCodec;
import android.media.MediaFormat;
import android.os.Handler;
import android.os.HandlerThread;
import java.io.IOException;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.Semaphore;
import java.util.concurrent.TimeUnit;
import java.util.function.BooleanSupplier;

/**
 * TV only. Do not make delivery of an already-decoded frame wait for the next
 * extractor read. The codec owns all video memory. Queues contain only indices
 * and timestamps. Each playback generation has its own codec and callbacks.
 */
final class CinemaVideoQueue extends MediaCodec.Callback implements BooleanSupplier {
    interface Input {
        boolean fill(MediaCodec codec, int index) throws IOException, InterruptedException;
    }

    private static final class Picture {
        final int index, offset, size, flags;
        final long ptsUs;

        Picture(int index, MediaCodec.BufferInfo info) {
            this.index = index;
            offset = info.offset;
            size = info.size;
            flags = info.flags;
            ptsUs = info.presentationTimeUs;
        }
    }

    private static final Semaphore SLOTS = new Semaphore(2);
    private final CinemaReads.InputLease lease = new CinemaReads.InputLease();
    private final ArrayBlockingQueue<Picture> pictures = new ArrayBlockingQueue<>(64);
    private final HandlerThread callbacks = new HandlerThread("Cinema codec");
    private final HandlerThread reads = new HandlerThread("Cinema video input");
    private final Input input;
    private final CinemaTimeline epoch;
    final CinemaTimeline.VideoStats stats;
    private Handler reader;
    private boolean ended, acquired;
    private long previousOutputNs = Long.MIN_VALUE;
    private volatile boolean failed, closed;

    CinemaVideoQueue(CinemaTimeline epoch, Input input) {
        this.epoch = epoch;
        this.input = input;
        stats = epoch.observeVideo();
    }

    void attach(MediaCodec codec) {
        if (!SLOTS.tryAcquire()) throw new IllegalStateException();
        acquired = true;
        reads.start();
        callbacks.start();
        reader = new Handler(reads.getLooper());
        codec.setCallback(this, new Handler(callbacks.getLooper()));
    }

    @Override public boolean getAsBoolean() { return failed; }

    private void fail() {
        if (closed) return;
        failed = true;
        // A preview can be paused indefinitely. Wake it without cancelling the epoch
        // so its controller receives a real failure instead of a silent seek.
        epoch.wakeVideo();
    }

    @Override public void onInputBufferAvailable(MediaCodec codec, int index) {
        // The codec cannot issue another request for this index until fill() returns it.
        if (!closed && !failed && !reader.post(() -> {
            if (closed || failed || ended || !lease.begin()) return;
            try { ended = input.fill(codec, index); }
            catch (InterruptedException | IOException | RuntimeException unavailable) { fail(); }
            finally { lease.finish(); }
        })) fail();
    }

    @Override public void onOutputBufferAvailable(MediaCodec codec, int index, MediaCodec.BufferInfo info) {
        if (closed || failed) return;
        stats.offered++;
        long now = System.nanoTime();
        stats.output.add(now, previousOutputNs == Long.MIN_VALUE ? 0 : now - previousOutputNs);
        previousOutputNs = now;
        if (!pictures.offer(new Picture(index, info))) fail();
    }

    @Override public void onOutputFormatChanged(MediaCodec codec, MediaFormat format) {}
    @Override public void onError(MediaCodec codec, MediaCodec.CodecException exception) { fail(); }

    int next(MediaCodec.BufferInfo info) throws InterruptedException, IOException {
        if (failed) throw new IOException();
        Picture picture = pictures.poll(40, TimeUnit.MILLISECONDS);
        if (failed) throw new IOException();
        if (picture == null) return MediaCodec.INFO_TRY_AGAIN_LATER;
        stats.taken++;
        info.set(picture.offset, picture.size, picture.ptsUs, picture.flags);
        return picture.index;
    }

    boolean retire(Runnable release) {
        closed = true;
        if (!acquired) return false;
        callbacks.quit();
        reads.quit();
        pictures.clear();
        // Input, unlike the callback thread, calls native methods. If it is still inside
        // one, transfer cleanup to its finally block. SLOTS also counts stuck readers.
        if (lease.retire(() -> {
            try { release.run(); }
            finally { SLOTS.release(); }
        }, 80)) return true;
        SLOTS.release();
        return false;
    }
}
