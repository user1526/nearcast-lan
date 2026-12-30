package lan.nearcast;

import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.util.Arrays;

/** Stereo PCM16 on the movie's time axis. A packet is always 40 ms, even across seeks and gaps. */
final class CinemaPcm {
    private static final int RATE = 48000, SAMPLES = RATE / 25;
    private static final int BYTES = SAMPLES * 4;
    private static final int MAX_SONG_GAP = RATE * 2;
    static final class SongGap extends IllegalArgumentException {}
    interface Sink { void frame(long positionMs, byte[] pcm) throws InterruptedException; }

    private final int rate, channels;
    private final long end;
    private final Sink sink;
    private final boolean song;
    private final byte[] packet = new byte[BYTES];
    private int used, lastLeft, lastRight;
    private long next, previous;
    private boolean havePrevious;

    CinemaPcm(int rate, int channels, long positionMs, long durationMs, Sink sink) {
        this(rate, channels, positionMs, durationMs, false, sink);
    }

    CinemaPcm(int rate, int channels, long positionMs, long durationMs, boolean song, Sink sink) {
        if (rate < 8000 || rate > 192000 || channels < 1 || channels > 2)
            throw new IllegalArgumentException();
        this.rate = rate;
        this.channels = channels;
        next = positionMs * 48;
        end = durationMs * 48;
        this.sink = sink;
        this.song = song;
    }

    // Use integer sub-sample units: input samples are 48000 ticks apart, output samples 'rate'
    // ticks apart. Preserve the source PTS (including a late start), not decoder arrival times.
    void append(long ptsUs, ByteBuffer input) throws InterruptedException {
        if (input.remaining() % (channels * 2) != 0 || ptsUs < -60_000_000L ||
            ptsUs > end * 1000 / 48 + 60_000_000L) throw new IllegalArgumentException();
        input.order(ByteOrder.LITTLE_ENDIAN);
        long tick = Math.round(ptsUs * (0.048 * rate));
        // Movies may legitimately outlast their soundtrack or contain long
        // silent edits. A song must not turn a corrupt PTS into hours of silence.
        if (song && input.hasRemaining()) {
            long limit = (long)MAX_SONG_GAP * rate;
            long gap = havePrevious ? Math.abs(tick - previous - RATE) : tick - next * rate;
            if (gap > limit) throw new SongGap();
        }
        if (havePrevious && Math.abs(tick - previous - RATE) < rate * 48L)
            tick = previous + RATE; // ignore timestamp rounding at decoder buffer boundaries
        if (rate == RATE && channels == 2 && havePrevious &&
            previous == next * RATE && tick == previous + RATE) {
            copyAligned(input);
            return;
        }
        while (input.hasRemaining() && next < end) {
            int left = input.getShort();
            int right = channels == 2 ? input.getShort() : left;
            if (!havePrevious || tick > previous) {
                while (next < end && next * rate < tick) {
                    long delta = next * rate - previous;
                    if (!havePrevious || delta >= RATE) put(0, 0);
                    else if (tick - previous > RATE) put(lastLeft, lastRight);
                    else {
                        put(interpolate(lastLeft, left, delta), interpolate(lastRight, right, delta));
                    }
                }
                lastLeft = left;
                lastRight = right;
                previous = tick;
                havePrevious = true;
            }
            tick += RATE;
        }
    }

    // The held stereo sample matches the output clock and this buffer directly follows it.
    // As in the scalar loop, consume one sample ahead and keep it for the next PTS or finish().
    private void copyAligned(ByteBuffer input) throws InterruptedException {
        while (input.hasRemaining() && next < end) {
            int count = (int)Math.min(end - next, Math.min(input.remaining(), BYTES - used) / 4);
            write(lastLeft, lastRight);
            int bytes = (count - 1) * 4;
            if (bytes > 0) {
                input.get(packet, used, bytes);
                used += bytes;
            }
            lastLeft = input.getShort();
            lastRight = input.getShort();
            previous += (long)count * RATE;
            advance(count);
        }
    }

    boolean complete() { return next >= end; }

    void finish() throws InterruptedException {
        if (song && end * rate - (havePrevious ? previous + RATE : next * rate) >
            (long)MAX_SONG_GAP * rate) throw new SongGap();
        while (next < end) {
            if (havePrevious && next * rate < previous + RATE) put(lastLeft, lastRight);
            else put(0, 0);
        }
        if (used > 0) {
            Arrays.fill(packet, used, BYTES, (byte)0);
            sink.frame((next - used / 4) / 48, packet);
            used = 0;
        }
    }

    private static int interpolate(int a, int b, long delta) {
        return a + (int)((b - a) * delta / RATE);
    }

    private void put(int left, int right) throws InterruptedException {
        write(left, right);
        advance(1);
    }

    private void write(int left, int right) {
        packet[used++] = (byte)left;
        packet[used++] = (byte)(left >> 8);
        packet[used++] = (byte)right;
        packet[used++] = (byte)(right >> 8);
    }

    private void advance(int count) throws InterruptedException {
        next += count;
        if (used == BYTES) {
            sink.frame((next - SAMPLES) / 48, packet);
            used = 0;
        }
    }
}
