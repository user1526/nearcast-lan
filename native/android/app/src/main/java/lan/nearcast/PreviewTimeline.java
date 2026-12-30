package lan.nearcast;

import java.util.ArrayList;
import java.util.function.LongSupplier;

/** One foreground preview. Only immutable, already cropped and uploaded JPEGs enter this queue. */
final class PreviewTimeline {
    static final int MAX_BYTES = 8 * 1024 * 1024, MAX_FRAMES = 50;
    private static final int MAX_JPEG = 512 * 1024;

    static final class Frame {
        final long at;
        final byte[] jpeg;
        Frame(long at, byte[] jpeg) { this.at = at; this.jpeg = jpeg; }
    }

    private final LongSupplier elapsed;
    private final ArrayList<Frame> history = new ArrayList<>(MAX_FRAMES);
    private int target, bytes;
    private long shown = Long.MIN_VALUE;
    private long sampleAt = -1, bestTrip, serverOffset;
    private volatile boolean closed;

    PreviewTimeline(int delay, LongSupplier elapsed) {
        this.elapsed = elapsed;
        adjust(delay);
    }

    long now() { return elapsed.getAsLong(); }
    boolean closed() { return closed; }

    synchronized void adjust(int delay) {
        if (target == delay) return;
        target = Math.max(0, Math.min(MonitorTimeline.HISTORY, delay));
        shown = Long.MIN_VALUE;
    }

    synchronized void uploaded(byte[] jpeg, long sent, String frameTime, MonitorTimeline clock) {
        if (closed || jpeg == null || jpeg.length == 0 || jpeg.length > MAX_JPEG) return;
        long received = now();
        long at = sent + (received - sent) / 2;
        if (frameTime != null) {
            try {
                long server = Long.parseLong(frameTime);
                if (server > 0 && server <= 9007199254740991L) {
                    // A picture-only preview does not need an audio subscription.
                    // Date it using the most punctual upload until a pong is available.
                    long trip = received - sent;
                    if (sampleAt < 0 || received - sampleAt > 15000 || trip < bestTrip ||
                        Math.abs(server - serverOffset - at) > 1000) {
                        sampleAt = received;
                        bestTrip = trip;
                        serverOffset = server - at;
                    }
                    long estimate = server - serverOffset;
                    if (estimate >= sent && estimate <= received) at = estimate;
                    if (clock != null) at = clock.localFrameTime(server, at);
                }
            }
            catch (NumberFormatException ignored) { /* Legacy rooms use the request midpoint. */ }
        }
        if (at < received - MonitorTimeline.HISTORY ||
            (!history.isEmpty() && at <= history.get(history.size() - 1).at)) return;
        long cutoff = at - MonitorTimeline.HISTORY;
        while (!history.isEmpty() && history.get(0).at < cutoff) {
            // At the ten-second edge a new upload can beat the display tick by
            // a few milliseconds. Keep the currently due frame until that tick.
            long first = history.get(0).at;
            if (target == MonitorTimeline.HISTORY && first > shown && cutoff - first <= 200 &&
                (history.size() == 1 || history.get(1).at > cutoff)) break;
            remove(0);
        }
        // Keep both ends of the interval. Thin the most closely spaced interior
        // samples first so a large image never shortens a requested ten-second delay.
        while (history.size() >= MAX_FRAMES || bytes + jpeg.length > MAX_BYTES) {
            int index = 1;
            long shortest = Long.MAX_VALUE;
            for (int i = 1; i < history.size(); i++) {
                long next = i + 1 < history.size() ? history.get(i + 1).at : at;
                long gap = next - history.get(i - 1).at;
                if (gap <= shortest) { shortest = gap; index = i; }
            }
            remove(index);
        }
        history.add(new Frame(at, jpeg));
        bytes += jpeg.length;
    }

    private void remove(int n) { bytes -= history.remove(n).jpeg.length; }

    synchronized Frame due() {
        long latest = now() - target;
        for (int n = history.size() - 1; n >= 0; n--) {
            Frame frame = history.get(n);
            if (frame.at > latest) continue;
            if (frame.at <= shown) return null;
            shown = frame.at;
            return frame;
        }
        return null;
    }

    synchronized boolean current(Frame frame) { return !closed && frame.at == shown; }

    synchronized String status() {
        if (history.isEmpty() || now() - history.get(history.size() - 1).at > 3000) return "等待新的共享画面";
        long left = history.get(0).at + target - now();
        if (shown == Long.MIN_VALUE && left > 0) return "画面缓冲中，约剩 " + ((left + 999) / 1000) + " 秒";
        return "轻触画面或按确定键放大";
    }

    synchronized int bytes() { return bytes; }
    synchronized int frames() { return history.size(); }

    synchronized void close() {
        closed = true;
        history.clear();
        bytes = 0;
    }
}
