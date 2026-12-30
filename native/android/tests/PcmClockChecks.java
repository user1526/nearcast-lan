package lan.nearcast;

import static lan.nearcast.PcmMixer.*;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.util.Arrays;
import java.util.Locale;
import java.util.Random;

/** Deterministic receiver checks. No Android runtime, network, audio device or real-time waits. */
final class PcmClockChecks {
    private static final long EPOCH = 1_750_000_000_000L;

    private static void check(boolean ok, String why) {
        if (!ok) throw new AssertionError(why);
    }

    private static final class Device {
        final PcmClock clock = new PcmClock();
        final Random noise;
        final double speed, latency;
        long pollAt = 250, oldPollAt = 250, oldCursor, oldOffset, previousEnd;
        int spikes, misses;
        double error, oldError;

        Device(int ppm, int latencyMs) {
            speed = 1 + ppm / 1_000_000.0;
            latency = latencyMs;
            noise = new Random(ppm);
        }

        void block(int i) {
            long submitted = 2L * RATE + (long)i * BLOCK_FRAMES;
            double elapsed = i * BLOCK_MS / speed;
            double now = elapsed + noise.nextDouble() * 4; // wake-up jitter
            double due = elapsed + 74 + latency;
            long ms = (long)now, wall = EPOCH + ms;
            long nanos = 8_000_000_000L + Math.round(now * 1e6);
            long head = submitted - Math.round((due - latency - now) * FRAMES_MS * speed);
            head -= head % (7 * FRAMES_MS); // stepped playback head
            long pending = Math.round((due - now + 16) * FRAMES_MS * speed);
            double jitter = (noise.nextDouble() - noise.nextDouble()) * .75;
            // Both algorithms see the same stream, including outages and isolated spikes.
            boolean missing = ms % 6100 > 5800, spike = i % 397 < 8;
            if (spike) jitter += 24;
            long stamp = nanos + Math.round((due - now - pending / (FRAMES_MS * speed) + jitter) * 1e6);

            // Baseline uses the old 10 s sampling and the exact old block cursor guard.
            long backlog = (submitted - head) / FRAMES_MS;
            if (ms >= oldPollAt) {
                if (missing) oldPollAt = ms + 1000;
                else {
                    oldOffset = (stamp - nanos) / 1_000_000 + pending / FRAMES_MS - backlog;
                    oldPollAt = ms + 10_000;
                }
            }
            oldCursor = blockCursor(oldCursor, 0, wall + backlog + oldOffset);
            oldError = oldCursor - EPOCH - due;
            oldCursor += BLOCK_MS;

            if (ms >= pollAt) {
                if (missing) {
                    misses++;
                    pollAt = ms + 1000;
                } else {
                    if (spike) spikes++;
                    pollAt = ms + clock.observe(ms, wall, nanos, stamp, submitted - pending, submitted, head);
                }
            }
            clock.begin(ms, wall, submitted, head, MAX_PRESENTATION_MS, ms < 1400);
            if (ms >= 1400) check(clock.cursor == previousEnd, "jump in active output");
            check(Math.abs(clock.span - BLOCK_FRAMES) <= MAX_SLEW, "unbounded rate correction");
            error = (clock.cursor - EPOCH * FRAMES_MS) / (double)FRAMES_MS - due;
            previousEnd = clock.cursor + clock.span;
            clock.advance();
        }
    }

    private static void pair() {
        Device l = new Device(155, 26), r = new Device(-130, 7);
        double[] before = new double[12000], after = new double[before.length];
        for (int i = 0; i < before.length + 150; i++) {
            l.block(i);
            r.block(i);
            if (i < 150) continue;
            before[i - 150] = Math.abs(l.oldError - r.oldError);
            after[i - 150] = Math.abs(l.error - r.error);
        }
        Arrays.sort(before);
        Arrays.sort(after);
        check(l.misses > 0 && r.misses > 0 && l.spikes > 0 && r.spikes > 0, "missed fault injection");
        int p95 = after.length * 95 / 100, last = after.length - 1;
        System.out.printf(Locale.ROOT,
            "PCM simulated 120 s L/R |error| ms, +155/-130 ppm: p95 %.3f -> %.3f, max %.3f -> %.3f%n",
            before[p95], after[p95], before[last], after[last]);
        check(after[p95] < 1 && after[last] < 2 && after[p95] < before[p95] / 5, "pair drift/jitter");
    }

    private static PcmClock wrappedClock() {
        PcmClock clock = new PcmClock();
        // A timestamp straddles the low-32-bit wrap. The reported head is 25 ms
        // ahead of the presentation point. Wall time is sampled half way through a ms.
        long initial = (1L << 32) - 190 * FRAMES_MS;
        long first = (EPOCH + 105) * FRAMES_MS;
        clock.reset(first - 25 * FRAMES_MS, false);
        for (int ms = 0; ms <= 200; ms += 100) {
            long submitted = initial + ms * FRAMES_MS, played = submitted - 80 * FRAMES_MS;
            long nanos = (ms + 2000L) * 1_000_000L;
            long position = (submitted - 120 * FRAMES_MS) & 0xffffffffL;
            clock.observe(ms, EPOCH + ms, nanos, nanos - 15_500_000L, position, submitted, played);
            clock.begin(ms, EPOCH + ms, submitted, played, MAX_PRESENTATION_MS, true);
            if (ms < 200) {
                for (int n = 0; n < 10; n++) clock.advance();
            }
        }
        check(clock.cursor == first + 200 * FRAMES_MS, "wrap or startup lock failed");
        return clock;
    }

    private static void recovery() {
        long submitted = (1L << 32) + 10 * FRAMES_MS, played = submitted - 80 * FRAMES_MS;
        PcmClock stalled = wrappedClock();
        stalled.begin(1200, EPOCH + 1200, submitted, submitted, MAX_PRESENTATION_MS, false);
        check(stalled.cursor == (EPOCH + 1225) * FRAMES_MS, "stalled hardware clock lost route latency");
        PcmClock expired = wrappedClock();
        expired.begin(2200, EPOCH + 2200, submitted + 2020 * FRAMES_MS, played + 2020 * FRAMES_MS,
            MAX_PRESENTATION_MS, true);
        check(expired.cursor == (EPOCH + 2305) * FRAMES_MS, "expired hardware clock still steering");
        PcmClock clock = wrappedClock();
        long nanos = 2_200_000_000L;
        for (long age : new long[]{15_500_000L, 501_000_000L, -400_000_000L, -300_000_000L})
            check(clock.observe(200, EPOCH + 200, nanos, nanos - age,
                (submitted - 120 * FRAMES_MS + 1) & 0xffffffffL, submitted, played) == 500,
                "duplicate, stale or implausible timestamp");
        // Trusted small phase errors are corrected progressively. A short write and
        // a subsequent routing callback cannot change a block already in progress.
        clock.cursor -= 8 * FRAMES_MS;
        long start = clock.cursor;
        clock.begin(200, EPOCH + 200, submitted, played, 90, false);
        check(clock.span == BLOCK_FRAMES && clock.cursor == start, "clamped lead changed speed");
        clock.begin(200, EPOCH + 200, submitted, played, MAX_PRESENTATION_MS, false);
        int span = clock.span;
        check(span > BLOCK_FRAMES && clock.cursor == start, "failed to slew a sustained error");
        clock.reroute();
        check(clock.span == span && clock.cursor == start, "partial block changed on reroute");
        clock.advance();
        check(clock.cursor == start + span, "partial span advanced incorrectly");
        clock.reset(0, false);
        clock.begin(210, EPOCH + 210, 0, 0, MAX_PRESENTATION_MS, true);
        check(clock.cursor == (EPOCH + 210) * FRAMES_MS, "flush retained old route");
        for (int elapsed = 0; elapsed < 24_000; elapsed += 10) {
            // 8 ms accepted every 10 ms, with no timestamps, as in ClientChecks.shortWrites.
            long accepted = RATE + (elapsed / 10L * 8 + 1) * FRAMES_MS;
            int partial = (int)(accepted % BLOCK_FRAMES);
            if (partial + 8 * FRAMES_MS < BLOCK_FRAMES) continue;
            long next = accepted + BLOCK_FRAMES - partial;
            clock.advance();
            clock.begin(elapsed, EPOCH + elapsed, next, accepted - 80 * FRAMES_MS, 120, false);
            long expected = (EPOCH + elapsed + 80) * FRAMES_MS + next - accepted;
            check(Math.abs(clock.cursor - expected) <= 35 * FRAMES_MS, "coarse short-write recovery");
        }
        System.out.println("PASS timestamp validation, frame wrap, partial writes, clamped lead, reroute and fallback");
    }

    private static void continuity() {
        PcmMixer mixer = new PcmMixer();
        mixer.setEnabled(CINEMA, true);
        for (int packet = 0; packet < 5; packet++) {
            ByteBuffer pcm = ByteBuffer.allocate(FRAME_BYTES).order(ByteOrder.LITTLE_ENDIAN);
            for (int frame = 0; frame < FRAME_MS * FRAMES_MS; frame++) {
                int value = 100 + 3 * (packet * FRAME_MS * FRAMES_MS + frame);
                pcm.putShort((short)value).putShort((short)-value);
            }
            check(mixer.offer(CINEMA, packet, EPOCH + packet * FRAME_MS, pcm.array(), EPOCH), "ramp");
        }
        short[] samples = new short[BLOCK_SAMPLES];
        for (int delay = -1; delay <= 1; delay++) {
            Output output = new Output(0, REAR_RIGHT, 100, delay);
            long first = EPOCH * FRAMES_MS + 1801;
            for (int d = -MAX_SLEW; d <= MAX_SLEW; d++) {
                int span = BLOCK_FRAMES + d;
                check(mixer.renderFrames(first, span, output, samples) == 1 << CINEMA, "movie source");
                for (int i = 0; i < BLOCK_FRAMES; i++) {
                    long expected = 100 + 3 * (first - (EPOCH + delay) * FRAMES_MS) + 3 * i * span / BLOCK_FRAMES;
                    check(samples[i * 2] == expected && samples[i * 2 + 1] == -expected,
                        "source discontinuity, double mapping or lost 1 ms calibration");
                }
                first += span;
            }
        }
        System.out.println("PASS continuous stereo interpolation across packet boundaries and +/-48-frame calibration");
    }

    private static void refill() {
        PcmMixer mixer = new PcmMixer();
        mixer.setEnabled(CINEMA, true);
        Output route = new Output(0, STEREO, 100, 0);
        Output advanced = new Output(0, STEREO, 100, -1000);
        byte[] frame = new byte[FRAME_BYTES];
        Arrays.fill(frame, (byte)1);
        short[] out = new short[BLOCK_SAMPLES];
        for (int ms : new int[]{-1, 1}) {
            int seq = ms < 0 ? 0 : 100;
            mixer.flush(CINEMA);
            check(mixer.awaitingCinema(EPOCH, route), "would queue silence before replacement PCM");
            mixer.setEnabled(1, true);
            check(!mixer.awaitingCinema(EPOCH, route), "movie refill held up live audio");
            mixer.setEnabled(1, false);
            for (int at = 0; at < 400; at += FRAME_MS)
                check(mixer.offer(CINEMA, seq++, EPOCH + at + ms, frame, EPOCH), "refill");
            check(!mixer.awaitingCinema(EPOCH + 8, route), "ready route was held");
            check(mixer.awaitingCinema(EPOCH + 8, advanced), "advanced route needs more pre-read");
            mixer.render(EPOCH - 2, route, out);
            int start = (ms + 2) * SAMPLES_MS;
            check(out[start - 1] == 0 && out[start] == 257, "lost 1 ms change after flush");
            for (int at = 8; at < 88; at += BLOCK_MS) {
                check(mixer.render(EPOCH + at, route, out) == 1 << CINEMA, "silent replacement block");
                for (short sample : out) check(sample == 257, "gap after refill");
            }
        }
        System.out.println("PASS movie-only refill, 1 ms retime, 80 ms non-silent replacement and live bypass");
    }

    // Measure the actual media boundary after five minutes of slow room/phone
    // clock slip. Each side changes its local clock by about 30 ms over the run.
    private static void movieDrift() {
        short[] out = new short[BLOCK_SAMPLES];
        byte[][] data = {new byte[FRAME_BYTES], new byte[FRAME_BYTES]};
        Arrays.fill(data[0], (byte)1);
        Arrays.fill(data[1], (byte)2);
        int peak = 0, roundedPeak = 0;
        for (boolean continuous : new boolean[]{false, true}) for (int dir : new int[]{-1, 1}) {
            PcmMixer mixer = new PcmMixer();
            mixer.setEnabled(CINEMA, true);
            Output[] routes = {new Output(0, STEREO, 100, -1000), new Output(0, STEREO, 100, 0),
                new Output(0, STEREO, 100, 5000)};
            long start = EPOCH + 1440;
            for (int i = 0; i < 7700; i++) {
                long now = EPOCH + i * (long)FRAME_MS;
                long packet = start + i * FRAME_MS + dir * ((i + (continuous ? 125 : 0)) / 250);
                mixer.prune(now, 5000);
                check(mixer.offer(CINEMA, i, packet, data[i % 2], now, 5000), "movie drift input");
                for (Output route : routes) {
                    int idx = i - (1440 + route.delay) / FRAME_MS;
                    if (idx < 1) continue;
                    long expected = (start + idx * FRAME_MS + route.delay) * FRAMES_MS
                        + dir * (continuous ? (idx * FRAMES_MS + 125) / 250 : (idx / 250) * FRAMES_MS);
                    check(mixer.renderFrames(expected - 5 * FRAMES_MS, BLOCK_FRAMES, route, out)
                        == 1 << CINEMA, "prebuffer was discarded");
                    int level = idx % 2 == 0 ? 257 : 514;
                    int change = 0;
                    while (change < out.length && out[change] == 771 - level) change++;
                    check(change > 0 && change < out.length, "missing boundary");
                    for (int n = change; n < out.length; n++) check(out[n] == level, "silence or overlap");
                    int error = Math.abs(change / CHANNELS - 5 * FRAMES_MS);
                    if (continuous) roundedPeak = Math.max(roundedPeak, error);
                    else peak = Math.max(peak, error);
                }
            }
        }
        check(peak <= FRAMES_MS && roundedPeak <= FRAMES_MS, "media boundary drift exceeded one millisecond");
        System.out.println("PASS movie +/-100 ppm over 300 s, -1000/0/+5000 ms routes, peak " +
            peak + " stepped, " + roundedPeak + " continuous frames");
    }

    static void run() {
        pair();
        recovery();
        continuity();
        refill();
        movieDrift();
    }
}
