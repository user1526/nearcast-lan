package lan.nearcast;

import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

/** One seek generation. The browser requests a bounded, exclusive audio horizon and maps the
 * seek position to local wall time. All frame waits after that conversion use the monotonic clock. */
final class CinemaTimeline {
    static final long DROP_NS = 100_000_000L;
    private static final long STOPPED = Long.MIN_VALUE;
    final long id, positionMs;
    private final boolean recovery;
    private final long durationMs;
    private long untilMs;
    private volatile long decodedUntilMs, bridgedUntilMs;
    private volatile long anchorNs = STOPPED, pictureUs;
    private volatile boolean cancelled, finished;
    private volatile boolean asynchronous;
    private volatile VideoStats videoStats;
    private final PictureWatch watch = new PictureWatch();
    private final DisplayStats display = new DisplayStats();

    CinemaTimeline(long id, long positionMs, long durationMs) {
        this(id, positionMs, durationMs, false);
    }

    CinemaTimeline(long id, long positionMs, long durationMs, boolean recovery) {
        this.id = id;
        this.recovery = recovery;
        this.positionMs = positionMs;
        this.durationMs = durationMs;
        pictureUs = positionMs * 1000;
        untilMs = decodedUntilMs = bridgedUntilMs = positionMs;
    }

    synchronized void read(long targetMs) {
        // Keep the request, including a final request made before the presentation clock starts.
        untilMs = Math.max(untilMs, Math.min(durationMs, targetMs));
        notifyAll();
    }

    synchronized void awaitAudio(long position) throws InterruptedException {
        while (true) {
            check();
            if (position >= untilMs) { wait(); continue; }
            if (position < positionMs + 6000) return;
            if (anchorNs == STOPPED) { wait(); continue; }
            // Opposite adjustments can separate the screen and one speaker by ten seconds.
            // Enforce the moving ceiling even when no further read commands arrive.
            long delay = anchorNs + (position - positionMs - 13600) * 1_000_000L - System.nanoTime();
            if (delay < 0) return;
            wait(delay / 1_000_000L + 1);
        }
    }

    synchronized void play(long localMs) {
        // Read the two clocks as a pair. If this thread was pre-empted between them, use
        // the shortest sample instead of converting the scheduling pause into picture offset.
        long bestNs = Long.MAX_VALUE, target = 0;
        for (int i = 0; i < 3; i++) {
            long before = System.nanoTime();
            long delta = localMs - System.currentTimeMillis();
            long span = System.nanoTime() - before;
            if (delta < -durationMs - 1000L || delta > 30_000L) return;
            if (span < bestNs) {
                bestNs = span;
                target = before + span / 2 + delta * 1_000_000L;
            }
            if (bestNs < 1_000_000L) break;
        }
        VideoStats stats = videoStats;
        if (stats != null && anchorNs != STOPPED)
            stats.corrections.add(System.nanoTime(), Math.abs(target - anchorNs));
        anchorNs = target;
        notifyAll();
    }

    synchronized void wakeVideo() { notifyAll(); }

    // A still-running input can retain its codec after the playback worker has moved
    // on. Do not let two codecs connect to the same Surface. New seeks cancel this wait.
    boolean awaitRelease(CountDownLatch released, long timeoutMs) throws InterruptedException {
        long deadline = System.nanoTime() + timeoutMs * 1_000_000L;
        while (true) {
            check();
            if (released.getCount() == 0) return true;
            long left = deadline - System.nanoTime();
            if (left <= 0) return false;
            released.await(Math.min(left, 40_000_000L), TimeUnit.NANOSECONDS);
        }
    }

    synchronized long videoTime(long ptsUs, long earlyNs, java.util.function.BooleanSupplier broken)
            throws InterruptedException, java.io.IOException {
        pictureUs = ptsUs;
        while (true) {
            check();
            if (broken != null && broken.getAsBoolean()) throw new java.io.IOException();
            if (anchorNs == STOPPED) { wait(); continue; }
            long due = anchorNs + (ptsUs - positionMs * 1000) * 1000;
            long remaining = due - System.nanoTime();
            if (remaining <= earlyNs) return due;
            // Only submit to the surface just before the deadline. A seek or clock correction
            // wakes this wait, without leaving a long queue of obsolete frames in the compositor.
            wait(Math.max(1, (remaining - earlyNs + 999_999L) / 1_000_000L));
        }
    }

    boolean playing() { return !cancelled && anchorNs != STOPPED; }
    boolean recoveringPreview() { return recovery && !cancelled && anchorNs == STOPPED; }
    boolean active() { return !cancelled; }
    void videoEnded() { finished = true; }

    void decoded(long atMs) { decodedUntilMs = atMs + 40; }
    void bridged(long atMs) { bridgedUntilMs = atMs + 40; }

    // The room also checks the earliest listener. Here we only know the
    // picture clock and the last audio frame handed to the local bridge.
    synchronized boolean audioAhead() {
        if (!playing()) return false;
        long elapsedMs = (System.nanoTime() - anchorNs) / 1_000_000L;
        return elapsedMs >= 0 && bridgedUntilMs > positionMs + elapsedMs + 130;
    }

    // Only relative queue depths. Keep the last sample available after a protective
    // pause, which has already replaced the active decoding generation when inspected.
    synchronized String audioDepth() {
        if (anchorNs == STOPPED) return "";
        long playhead = positionMs + (System.nanoTime() - anchorNs) / 1_000_000L;
        long decoded = decodedUntilMs, sent = bridgedUntilMs;
        return " requestedLeadMs=" + (untilMs - playhead) + " decodedLeadMs=" + (decoded - playhead) +
            " bridgeLeadMs=" + (sent - playhead) + " bridgeBacklogMs=" + (decoded - sent);
    }

    synchronized CinemaTimeline restorePaused() {
        CinemaTimeline replacement = new CinemaTimeline(id, positionMs, durationMs, recovery);
        replacement.read(untilMs);
        cancel();
        return replacement;
    }

    /** Inspect the decoder's actual progress, not just two lateness samples. The UI and
     * the codec may both miss a tick. A run of old frames is bounded even when PTS moves. */
    static final class PictureWatch {
        private long lastTickNs = STOPPED, lastPtsUs = Long.MIN_VALUE;
        private long lateNs, intervalNs, advanceUs;
        private volatile long droppingSinceNs = STOPPED;
        // Owned by the watchdog. A successful video submission ends the streak.
        private long confirmationForNs = STOPPED, confirmationLagNs;

        // One writer (the video decoder). A watchdog sample may fall between two
        // successfully presented frames and is not itself proof that either was dropped.
        void released(long nowNs, boolean discarded) {
            if (!discarded) droppingSinceNs = STOPPED;
            else if (droppingSinceNs == STOPPED) droppingSinceNs = nowNs;
        }

        boolean sample(long nowNs, long lagNs, long ptsUs) {
            long previous = lateNs;
            intervalNs = lastTickNs == STOPPED ? 0 : nowNs - lastTickNs;
            advanceUs = lastPtsUs == Long.MIN_VALUE ? 0 : ptsUs - lastPtsUs;
            lastTickNs = nowNs;
            lastPtsUs = ptsUs;
            lateNs = lagNs;
            if (lagNs <= DROP_NS) return false;
            long since = droppingSinceNs;
            if (since != STOPPED && nowNs - since >= 1_650_000_000L) return true;
            // If the watchdog itself missed several ticks, give an otherwise healthy decoder
            // one turn to discard expired frames. Never wait past the initial pre-roll window.
            if (lagNs >= 1_000_000_000L)
                return !(previous <= DROP_NS && intervalNs >= 650_000_000L && lagNs < 1_650_000_000L);
            // A frozen cursor still pauses at the normal 450 ms limit. A moving one can use
            // the time left to catch up, but cannot silently discard late frames indefinitely.
            if (lagNs > 450_000_000L && previous > 200_000_000L &&
                advanceUs <= 0 && lagNs >= previous - 40_000_000L) return true;
            if (since == STOPPED || nowNs - since < 1_000_000_000L) return false;
            // The cursor moves by whole frames, the watchdog does not. A 25 fps decoder
            // can drain 400 ms in a 381 ms tick. Confirm this small gain over two samples,
            // only once per discard streak. A flat or worsening lag still stops at once.
            if (advanceUs <= 0 || lagNs >= previous) return true;
            if (confirmationForNs == since) {
                long baseline = Math.max(previous, confirmationLagNs);
                confirmationLagNs = 0;
                return baseline - lagNs <= 40_000_000L;
            }
            if (previous - lagNs > 40_000_000L) return false;
            confirmationForNs = since;
            confirmationLagNs = previous;
            return false;
        }

        String summary() {
            return "tickMs=" + intervalNs / 1_000_000L + " lateMs=" + lateNs / 1_000_000L +
                " progressMs=" + advanceUs / 1000;
        }
    }

    boolean stalled() {
        if (!playing() || finished) return false;
        long nowNs = System.nanoTime(), ptsUs = pictureUs;
        return watch.sample(nowNs, nowNs - anchorNs - (ptsUs - positionMs * 1000) * 1000, ptsUs);
    }

    String pictureStatus() {
        long now = System.nanoTime();
        long since = watch.droppingSinceNs;
        VideoStats stats = videoStats;
        return watch.summary() + " dropMs=" + (since == STOPPED ? 0 : (now - since) / 1_000_000L) +
            (stats == null ? "" : stats.summary(now));
    }

    void released(long nowNs, boolean discarded) { watch.released(nowNs, discarded); }

    void submitted(long ptsUs, long dueNs) { display.plan(ptsUs, dueNs); }

    void rendered(long ptsUs, long atNs) {
        long base = anchorNs;
        if (cancelled || base == STOPPED || atNs < base || ptsUs < positionMs * 1000 ||
            ptsUs > durationMs * 1000) return;
        display.record(ptsUs, atNs, display.planned(ptsUs));
    }

    void videoMode(boolean async) {
        asynchronous = async;
        if (!async) videoStats = null;
    }

    VideoStats observeVideo() {
        VideoStats stats = new VideoStats();
        videoStats = stats;
        return stats;
    }

    String renderedCounters(long nowNs) {
        VideoStats stats = videoStats;
        return display.summary(nowNs) + " mode=" + (asynchronous ? "async" : "sync") +
            display.feedback(nowNs) + (stats == null ? "" : stats.submissions());
    }

    // Per TV decoder, diagnostic only. Each stage keeps at most 128 observations from
    // the past two seconds. No media bytes, URLs, or absolute timestamps in reports.
    static final class VideoStats {
        final Stage read = new Stage(), queue = new Stage(), advance = new Stage();
        final Stage output = new Stage(), release = new Stage(), drops = new Stage();
        final Stage corrections = new Stage();
        volatile int offered, taken;
        private long submittedNs = STOPPED, longestGapNs;
        private int submitted, discarded, streak, longestStreak;

        // Some codecs report the requested presentation timestamp. Separately measure
        // when releaseOutputBuffer actually returned. Neither metric measures panel latency.
        synchronized void returned(long now, boolean dropped) {
            if (dropped) {
                discarded++;
                longestStreak = Math.max(longestStreak, ++streak);
            } else {
                if (submittedNs != STOPPED) longestGapNs = Math.max(longestGapNs, now - submittedNs);
                submittedNs = now;
                submitted++;
                streak = 0;
            }
        }

        synchronized String submissions() {
            return " submitted=" + submitted + " discarded=" + discarded + " longestStreak=" +
                longestStreak + " submissionGapMs=" + longestGapNs / 1_000_000L;
        }

        String summary(long now) {
            return " read=" + read.report(now) + " queue=" + queue.report(now) +
                " advance=" + advance.report(now) + " output=" + output.report(now) +
                " pending=" + Math.max(0, offered - taken) + " release=" + release.report(now) +
                " dropped=" + drops.report(now) + " adjust=" + corrections.report(now);
        }
    }

    static final class Stage {
        private final long[] at = new long[128], span = new long[128];
        private int used, next;
        private long start = STOPPED;

        synchronized void begin(long now) { start = now; }
        synchronized void end(long now) {
            add(now, now - start);
            start = STOPPED;
        }

        synchronized void add(long now, long duration) {
            at[next] = now;
            span[next] = duration;
            next = (next + 1) % at.length;
            used = Math.min(at.length, used + 1);
        }

        // Count, max duration and unfinished operation age (in milliseconds).
        synchronized String report(long now) {
            int count = 0;
            long longest = 0;
            for (int i = 0; i < used; i++) {
                if (now - at[i] > 2_000_000_000L || at[i] > now) continue;
                count++;
                longest = Math.max(longest, span[i]);
            }
            return count + "/" + longest / 1_000_000L + "/" +
                (start == STOPPED ? 0 : Math.max(0, now - start) / 1_000_000L);
        }
    }

    // A callback can arrive after a manual correction. Keep only a short ring of deadlines
    // from this playback generation. A missing match does not contribute a timing sample.
    static final class DisplayStats {
        private final int[] histogram = new int[1001];
        private final long[] pts = new long[128], deadlines = new long[128];
        private int next, used;
        private long lastPtsUs = Long.MIN_VALUE, lastNs, maxGapNs;
        private int frames, longGaps, matched, exact;
        private long callbackNs;

        synchronized void plan(long ptsUs, long dueNs) {
            pts[next] = ptsUs;
            deadlines[next] = dueNs;
            next = (next + 1) % pts.length;
            if (used < pts.length) used++;
        }

        synchronized long planned(long ptsUs) {
            for (int i = 1; i <= used; i++) {
                int j = (next + pts.length - i) % pts.length;
                if (pts[j] == ptsUs) return deadlines[j];
            }
            return STOPPED;
        }

        void record(long ptsUs, long atNs, long dueNs) {
            if (ptsUs <= lastPtsUs || (frames != 0 && atNs <= lastNs)) return;
            if (frames != 0) {
                long gap = atNs - lastNs;
                maxGapNs = Math.max(maxGapNs, gap);
                if (gap >= 1_000_000_000L) longGaps++;
            }
            lastPtsUs = ptsUs;
            lastNs = atNs;
            callbackNs = System.nanoTime();
            frames++;
            if (dueNs == STOPPED) return;
            if (atNs == dueNs) exact++;
            int ms = (int)Math.ceil(Math.abs((double)atNs - (double)dueNs) / 1_000_000d);
            histogram[Math.min(1000, ms)]++;
            matched++;
        }

        String feedback(long nowNs) {
            return " callbackAgeMs=" + (frames == 0 ? -1 : Math.max(0, nowNs - callbackNs) / 1_000_000L) +
                " exact=" + exact;
        }

        String summary(long nowNs) {
            long age = frames == 0 ? -1 : Math.max(0, nowNs - lastNs) / 1_000_000L;
            int count = (int)Math.ceil(matched * .95), p95 = 0;
            while (p95 < histogram.length - 1 && count > histogram[p95]) count -= histogram[p95++];
            return "updates=" + frames + " ageMs=" + age + " maxGapMs=" + maxGapNs / 1_000_000L +
                " longGaps=" + longGaps + " renderP95Ms=" + (matched == 0 ? -1 : p95) + " timed=" + matched;
        }
    }

    void check() throws InterruptedException {
        if (cancelled || Thread.currentThread().isInterrupted()) throw new InterruptedException();
    }

    synchronized void cancel() {
        cancelled = true;
        notifyAll();
    }
}
