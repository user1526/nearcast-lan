package lan.nearcast;

import java.util.concurrent.TimeUnit;

/** One song play or seek. Audio is paced from the first decoded frame, independent of
 * the room return. Credits span both the Android main queue and the WebView port. */
final class SongFlow {
    static final int WINDOW = 8;
    private static final long TIMEOUT_NS = 4_000_000_000L;
    final CinemaTimeline timeline;
    private int pending;
    private long anchorNs;
    private boolean started;

    SongFlow(long epoch, long positionMs, long durationMs) {
        timeline = new CinemaTimeline(epoch, positionMs, durationMs);
        timeline.read(durationMs);
        timeline.play(System.currentTimeMillis());
    }

    synchronized void cancel() {
        timeline.cancel();
        notifyAll();
    }

    synchronized void ack() {
        if (pending > 0) {
            pending--;
            notifyAll();
        }
    }

    // Don't flood a slow receiver to catch up after a provider stall. Short scheduling
    // delays do not move the clock, so the cadence cannot drift one sleep at a time.
    private long delay(long positionMs, long now) {
        long delta = (positionMs - timeline.positionMs) * 1_000_000L;
        if (!started || now - anchorNs - delta > 120_000_000L) {
            anchorNs = now - delta;
            started = true;
        }
        return anchorNs + delta - now;
    }

    synchronized void await(long positionMs, boolean end) throws InterruptedException {
        long deadline = System.nanoTime() + TIMEOUT_NS;
        while (true) {
            timeline.check();
            long now = System.nanoTime();
            long remaining = deadline - now;
            if (remaining <= 0) throw new IllegalStateException("song receiver stalled");
            long delay = delay(positionMs, now);
            if (pending >= (end ? 1 : WINDOW)) delay = remaining;
            if (delay <= 0) break;
            TimeUnit.NANOSECONDS.timedWait(this, Math.min(delay, remaining));
        }
        if (!end) pending++;
    }
}
