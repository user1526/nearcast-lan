package lan.nearcast;

import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.util.Random;

/** Compare each emitted packet and each input cursor with a scalar movie clock. */
public final class CinemaPcmBulkChecks {
    private static final int PACKET = 7680;
    private static final Random random = new Random(64048000);
    private static int packets, buffers;

    private final int rate, channels;
    private final long start, end;
    private final CinemaPcm pcm;
    private final ByteBuffer expected;
    private long clock, previous = Long.MIN_VALUE;
    private int left, right, sent;

    private CinemaPcmBulkChecks(int rate, int channels, long start, int lengthMs) {
        this.rate = rate;
        this.channels = channels;
        this.start = start;
        clock = start * 48 * rate;
        end = (start + lengthMs) * 48 * rate;
        expected = ByteBuffer.allocate((lengthMs + 39) / 40 * PACKET).order(ByteOrder.LITTLE_ENDIAN);
        pcm = new CinemaPcm(rate, channels, start, start + lengthMs, (ms, bytes) -> {
            check(ms == start + sent * 40L && bytes.length == PACKET);
            for (int i = 0; i < PACKET; i++)
                if (bytes[i] != expected.get(sent * PACKET + i))
                    throw new AssertionError("PCM mismatch at " + ms + " ms, byte " + i);
            sent++;
            packets++;
        });
    }

    private static void check(boolean valid) {
        if (!valid) throw new AssertionError("PCM cursor or packet index at input " + buffers);
    }

    // The source advances 48000 ticks per sample. Compute output samples individually
    // and leave silence and final packet padding in the zero-initialized reference.
    private void until(long tick, int a, int b) {
        while (clock < tick && clock < end) {
            if (previous == Long.MIN_VALUE || clock >= previous + 48000) {
                expected.position(expected.position() + 4);
            } else {
                long delta = tick > previous + 48000 ? 0 : clock - previous;
                expected.putShort((short)(left + (a - left) * delta / 48000));
                expected.putShort((short)(right + (b - right) * delta / 48000));
            }
            clock += rate;
        }
    }

    private void append(long ptsUs, int frames) throws InterruptedException {
        // Nonzero, sometimes unaligned codec offsets and bytes outside the visible limit.
        int offset = 1 + random.nextInt(13), limit = offset + frames * channels * 2;
        byte[] bytes = new byte[limit + 7];
        random.nextBytes(bytes);
        ByteBuffer input = random.nextBoolean() ? ByteBuffer.wrap(bytes)
            : ByteBuffer.allocateDirect(bytes.length).put(bytes);
        if (random.nextBoolean()) input = input.asReadOnlyBuffer();
        input.position(offset).limit(limit);
        ByteBuffer source = input.duplicate().order(ByteOrder.LITTLE_ENDIAN);
        long tick = Math.round(ptsUs * (0.048 * rate));
        if (previous != Long.MIN_VALUE && Math.abs(tick - previous - 48000) < rate * 48L)
            tick = previous + 48000;
        for (; source.hasRemaining() && clock < end; tick += 48000) {
            int a = source.getShort(), b = channels == 2 ? source.getShort() : a;
            if (tick <= previous) continue;
            until(tick, a, b);
            left = a;
            right = b;
            previous = tick;
        }
        buffers++;
        pcm.append(ptsUs, input);
        check(input.position() == source.position() && input.limit() == limit);
        check(input.order() == ByteOrder.LITTLE_ENDIAN);
        check(pcm.complete() == (clock >= end) && sent == expected.position() / PACKET);
    }

    private void finish() throws InterruptedException {
        until(end, left, right);
        pcm.finish();
        check(pcm.complete() && sent * PACKET == expected.capacity());
    }

    private static void sliced(int rate, int channels, int offsetUs, int lengthMs) throws InterruptedException {
        long start = 3_600_013;
        CinemaPcmBulkChecks test = new CinemaPcmBulkChecks(rate, channels, start, lengthMs);
        int count = (int)((long)rate * lengthMs / 1000);
        for (int i = 0; i < count; ) {
            int size = Math.min(count - i, 1 + random.nextInt(4096));
            long drift = i == 0 ? 0 : random.nextInt(1999) - 999;
            test.append(start * 1000 + offsetUs + Math.round(i * 1e6 / rate) + drift, size);
            i += size;
        }
        test.finish();
    }

    private static void boundaries() throws InterruptedException {
        CinemaPcm pcm = new CinemaPcm(48000, 2, 0, 80, (ms, bytes) -> {
            check(ms == 0);
            throw new InterruptedException();
        });
        pcm.append(0, ByteBuffer.allocate(4));
        ByteBuffer data = ByteBuffer.allocateDirect(3 * PACKET).asReadOnlyBuffer();
        for (long invalid : new long[]{-60_000_001, 60_080_001}) {
            try {
                pcm.append(invalid, data);
                throw new AssertionError("invalid PTS accepted");
            } catch (IllegalArgumentException expected) { check(data.position() == 0); }
        }
        try {
            pcm.append(21, data);
            throw new AssertionError("missing cancellation at packet boundary");
        } catch (InterruptedException expected) {
            check(data.position() == PACKET && !pcm.complete());
        }
    }

    public static void main(String[] args) throws InterruptedException {
        boundaries();
        // Seek before the first output, then straddle packet and duration boundaries.
        for (int length : new int[]{0, 1, 39, 40, 41, 79, 80, 81, 183, 247, 248}) {
            CinemaPcmBulkChecks test = new CinemaPcmBulkChecks(48000, 2, 1203, length);
            test.append(1_200_000, 145);
            test.append(1_203_021, 1919);
            test.append(1_243_000, 0);
            test.append(1_243_000, 1);
            test.append(1_243_021, 10_000);
            test.finish();
        }
        // A late start, both sides of the 1 ms tolerance, duplicates, overlaps and a hole.
        CinemaPcmBulkChecks jumps = new CinemaPcmBulkChecks(48000, 2, 0, 311);
        jumps.append(12_000, 960);
        jumps.append(32_999, 960);
        jumps.append(51_001, 960);
        jumps.append(73_000, 960);
        jumps.append(73_000, 960);
        jumps.append(50_000, 2400);
        jumps.append(99_000, 960);
        jumps.append(189_333, 1024);
        jumps.append(210_666, 1024);
        jumps.append(245_000, 240);
        jumps.append(250_000, 3000);
        jumps.finish();

        CinemaPcmBulkChecks aac = new CinemaPcmBulkChecks(48000, 2, 0, 10_000);
        for (int i = -960; i < 480000; i += 1024)
            aac.append(Math.round(i * 1e6 / 48000), 1024);
        aac.finish();

        sliced(48000, 2, 0, 30_000);
        for (int rate : new int[]{8000, 44100, 48000, 96000, 192000})
            for (int channels : new int[]{1, 2})
                for (int offset : new int[]{-32_000, -11_333, 0, 13_007, 21_000})
                    sliced(rate, channels, offset, 307);
        System.out.println("Cinema PCM matched " + buffers + " input buffers and " + packets * PACKET + " bytes");
    }
}
