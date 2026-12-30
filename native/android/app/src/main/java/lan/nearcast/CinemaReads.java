package lan.nearcast;

import java.io.IOException;
import java.io.InterruptedIOException;
import java.util.HashSet;
import java.util.concurrent.Callable;
import java.util.concurrent.CancellationException;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Executor;
import java.util.concurrent.FutureTask;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.SynchronousQueue;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;

/** Read lifetime for one movie. Even a restored pause with the same public epoch gets a new turn. */
final class CinemaReads {
    static final Executor PROVIDERS = readWorkers("Cinema provider", 4);
    private volatile Turn current = new Turn();

    Turn current() { return current; }

    // Only the player control thread advances or cancels a turn. Workers retain their own token.
    void advance() {
        cancel();
        current = new Turn();
    }

    void cancel() { current.cancel(); }

    /** Only one codec input operation can own the extractor. If its native read outlives
     * a seek, give that reader responsibility for releasing both native objects. */
    static final class InputLease {
        private boolean busy, closed;
        private Runnable deferred;

        synchronized boolean begin() {
            if (closed || busy) return false;
            busy = true;
            return true;
        }

        void finish() {
            Runnable release;
            synchronized (this) {
                busy = false;
                release = deferred;
                deferred = null;
                notifyAll();
            }
            if (release != null) release.run();
        }

        // Called once by the decoder worker. Allow a just-cancelled read to hand back
        // the Surface before the new decoder starts. Never join a blocked provider.
        synchronized boolean retire(Runnable release, long graceMs) {
            closed = true;
            long deadline = System.nanoTime() + graceMs * 1_000_000L;
            while (busy) {
                long remaining = deadline - System.nanoTime();
                if (remaining <= 0) break;
                try { TimeUnit.NANOSECONDS.timedWait(this, remaining); }
                catch (InterruptedException stop) { Thread.currentThread().interrupt(); break; }
            }
            if (!busy) return false;
            deferred = release;
            return true;
        }
    }

    // Process-wide limits also cover abandoned activities. A stuck native call occupies one slot,
    // never an unbounded queue of subsequent movies. Other sources may still use their own pool.
    static ThreadPoolExecutor workers(String name, int count) {
        return new ThreadPoolExecutor(0, count, 15, TimeUnit.SECONDS, new SynchronousQueue<>(), job -> {
            Thread worker = new Thread(job, name);
            worker.setDaemon(true);
            return worker;
        });
    }

    static ThreadPoolExecutor readWorkers(String name, int count) {
        ThreadPoolExecutor pool = workers(name, count);
        // Future.get can return just before the worker parks to accept its next request. Allow
        // a short direct handoff on extractor threads only. UI submissions always fail fast.
        pool.setRejectedExecutionHandler((job, executor) -> {
            try {
                if (!executor.isShutdown() && executor.getQueue().offer(job, 100, TimeUnit.MILLISECONDS))
                    return;
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
            }
            throw new RejectedExecutionException();
        });
        return pool;
    }

    interface Pread { int read(byte[] target, long at) throws IOException; }
    interface Input {
        int read(Turn turn, long position, byte[] output, int start, int size) throws IOException;
    }

    /** A provider can return a slice inside another file. Never read outside its declared bounds. */
    static final class File implements Input {
        final long offset, length;
        private final Pread pread;

        File(long offset, long length, Pread pread) throws IOException {
            if (length <= 0 || offset < 0 || offset > Long.MAX_VALUE - length) throw new IOException();
            this.offset = offset;
            this.length = length;
            this.pread = pread;
            // Called inside the bounded provider open task. Reject pipes and truncated slices.
            if (pread.read(new byte[1], offset + length - 1) != 1) throw new IOException();
        }

        @Override public int read(Turn turn, long position, byte[] output, int start, int size) throws IOException {
            turn.check();
            if (position < 0 || start < 0 || size < 0 || size > output.length - start) throw new IOException();
            if (size == 0) return 0;
            if (position >= length) return -1;
            // The caller can immediately recycle its buffer after a seek or timeout, even if
            // an old pread is still running in the kernel.
            byte[] scratch = new byte[(int)Math.min(Math.min(256 * 1024, size), length - position)];
            int count = turn.run(PROVIDERS, 8000, () -> pread.read(scratch, offset + position));
            if (count <= 0 || count > scratch.length) throw new IOException();
            System.arraycopy(scratch, 0, output, start, count);
            return count;
        }
    }

    static final class Turn {
        private final HashSet<Runnable> pending = new HashSet<>();
        private volatile boolean cancelled;
        private volatile String failure;

        void check() throws InterruptedIOException {
            if (cancelled || Thread.currentThread().isInterrupted()) throw new InterruptedIOException();
        }

        int read(Input input, long position, byte[] output, int offset, int count) throws IOException {
            check();
            if (failed()) throw new IOException();
            try {
                int result = input.read(this, position, output, offset, count);
                check();
                return result;
            } catch (IOException error) {
                synchronized (this) {
                    // Keep only a diagnostic category. Never retain URLs, filenames or credentials.
                    if (!cancelled && !failed()) failure = error.getClass().getSimpleName();
                }
                throw error;
            }
        }

        boolean failed() { return failure != null; }
        String failure() { return failure; }

        synchronized void track(Runnable stop) throws IOException {
            check();
            pending.add(stop);
        }

        synchronized void done(Runnable stop) { pending.remove(stop); }

        private void cancel() {
            Runnable[] stops;
            synchronized (this) {
                cancelled = true;
                stops = pending.toArray(new Runnable[0]);
                pending.clear();
            }
            for (Runnable stop : stops) stop.run();
        }

        // A provider may ignore thread interrupts. Cancelling the Future also wakes its waiting
        // extractor immediately. The worker must only write to buffers it owns until it returns.
        <T> T run(Executor pool, long timeoutMs, Callable<T> operation) throws IOException {
            return await(pool, timeoutMs, new FutureTask<>(() -> {
                check();
                return operation.call();
            }));
        }

        // Only the first reader of a shared range submits its job. Both waiters are cancellable.
        <T> T await(Executor submit, long timeoutMs, FutureTask<T> job) throws IOException {
            Runnable stop = () -> job.cancel(true);
            track(stop);
            try {
                if (submit != null) submit.execute(job);
                T value = job.get(timeoutMs, TimeUnit.MILLISECONDS);
                check();
                return value;
            } catch (CancellationException cancelled) {
                throw new InterruptedIOException();
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                throw new InterruptedIOException();
            } catch (ExecutionException error) {
                check();
                Throwable cause = error.getCause();
                if (cause instanceof IOException) throw (IOException)cause;
                throw new IOException(cause);
            } catch (RejectedExecutionException | TimeoutException unavailable) {
                throw new IOException(unavailable);
            } finally {
                stop.run();
                done(stop);
            }
        }
    }
}
