package lan.nearcast;

import static lan.nearcast.PcmMixer.*;

/** Per receiver AudioTrack. All positions are stereo frames, including the local wall clock.
 * A timestamp measures the time of frame zero independently of the (often stepped) playback
 * head. Only fall back to the head when the route cannot provide a fresh hardware clock. */
final class PcmClock {
    private static final int FRESH_MS = 1800;
    private final long[] origins = new long[3];
    private int count, slot;
    private long origin, sampled, lastNs, lastFrame, calibration;
    long cursor;
    int span = BLOCK_FRAMES;

    void reset(long start, boolean keepCalibration) {
        cursor = start;
        span = BLOCK_FRAMES;
        count = slot = 0;
        if (!keepCalibration) calibration = 0;
    }

    void reroute() {
        // Do not change a block that is in the middle of a nonblocking write.
        count = slot = 0;
        calibration = 0;
    }

    /** Returns the next poll interval. Reject stale/duplicate and pre-flush timestamps.
     * Resolve Android's low 32 frame bits relative to the known 64-bit write count. */
    int observe(long now, long wall, long nanoNow, long timestampNs, long position,
                long submitted, long played) {
        long age = nanoNow - timestampNs;
        int pending = (int)(submitted - position);
        long frame = submitted - pending;
        if (now - sampled > FRESH_MS) count = slot = 0;
        if (age < -MAX_PRESENTATION_MS * 1_000_000L || age > 500_000_000L || pending < 0 || frame < 0 ||
            (count != 0 && (timestampNs <= lastNs || frame <= lastFrame))) return 500;
        long ahead = pending - Math.round(age * (FRAMES_MS / 1_000_000.0));
        if (ahead < -20 * FRAMES_MS || ahead > MAX_PRESENTATION_MS * FRAMES_MS) return 500;
        lastNs = timestampNs;
        lastFrame = frame;
        sampled = now;
        // currentTimeMillis truncates to the preceding millisecond. Use its midpoint.
        origins[slot] = wall * FRAMES_MS + FRAMES_MS / 2 + ahead - submitted;
        slot = (slot + 1) % origins.length;
        boolean first = count < origins.length;
        if (first) count++;
        if (count < origins.length) return 100;
        long a = origins[0], b = origins[1], c = origins[2];
        long median = Math.max(Math.min(a, b), Math.min(Math.max(a, b), c));
        // An isolated HAL spike cannot set the phase. Average small residual noise, while
        // a confirmed route/underrun step can be handled immediately by begin().
        if (first || Math.abs(median - origin) > 5 * FRAMES_MS) origin = median;
        else origin += Math.round((median - origin) / 3.0);
        calibration = origin + played - wall * FRAMES_MS;
        return 250;
    }

    /** Only called at a block boundary. Corrections change the block's source duration,
     * never its output size. Advance only after the entire block has actually been written. */
    void begin(long now, long wall, long submitted, long played, int limitMs, boolean silent) {
        long base = wall * FRAMES_MS, limit = (long)limitMs * FRAMES_MS;
        long ahead = origin + submitted - base;
        // After an underrun the old origin can place new audio in the past even before
        // the timestamp expires. Keep the measured route latency while reacquiring it.
        if (count == origins.length && (now - sampled > FRESH_MS || ahead < -20 * FRAMES_MS))
            count = slot = 0;
        boolean locked = count == origins.length;
        if (!locked) ahead = Math.max(0, submitted - played) + calibration;
        long target = base + Math.max(0, Math.min(limit, ahead));
        long error = target - cursor;
        span = BLOCK_FRAMES;
        // A clamped horizon protects real-time inputs. Never convert this moving ceiling
        // (or the quantized playback head) into a continuous sample-rate correction.
        boolean precise = locked && ahead >= 0 && ahead <= limit;
        if (cursor == 0 || Math.abs(error) > 35 * FRAMES_MS || (precise && silent)) cursor = target;
        else if (precise && Math.abs(error) > 3) {
            int step = Math.min(MAX_SLEW, 1 + (int)Math.abs(error) / FRAMES_MS);
            span += Long.signum(error) * step;
        }
    }

    void advance() { cursor += span; }
}
