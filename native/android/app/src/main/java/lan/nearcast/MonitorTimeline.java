package lan.nearcast;

import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.ArrayDeque;
import java.util.Arrays;
import java.util.function.LongSupplier;

/**
 * Return audio for one explicit sender-side subscription. The server dates each NCL1
 * packet 1500 ms ahead. Queue source times, so changing the target moves the read
 * cursor immediately instead of smearing a 50 ms adjustment as sample-clock drift.
 * All local times use the same monotonic clock as the Android audio renderer.
 */
final class MonitorTimeline {
    static final int LEAD = 1500, MINIMUM = 500, HISTORY = 10000;
    private static final int FRAME = PcmMixer.FRAME_MS, MAX_FUTURE = 1000;
    // A burst can already contain up to one second of upcoming source time. Reserve it
    // separately so the first frame of a ten-second delay survives until presentation.
    private static final int LIMIT = (HISTORY + MAX_FUTURE) / FRAME + 1;
    private static final long MAX_SAFE = 9007199254740991L;

    static final class Delay {
        final int center, offset;

        Delay() { this(3000, 0); }

        static Delay restore(int center, int offset) {
            if (center != 1000 && center != 3000 && center != 5000) return new Delay();
            return new Delay(center, offset % 50 == 0 && offset >= -center && offset <= center ? offset : 0);
        }

        private Delay(int center, int offset) {
            this.center = center;
            this.offset = Math.max(-center, Math.min(center, offset));
        }

        Delay window(int seconds) {
            return seconds == 1 || seconds == 3 || seconds == 5 ? new Delay(seconds * 1000, offset) : this;
        }

        Delay step(int ms) {
            if (ms == 0) return new Delay(center, 0);
            return ms == -1000 || ms == -50 || ms == 50 || ms == 1000 ? new Delay(center, offset + ms) : this;
        }

        int requested() { return center + offset; }
        int actual() { return Math.max(MINIMUM, requested()); }
        int pairedWith(Delay audio) {
            return Math.min(HISTORY, requested() + audio.actual() - audio.requested());
        }
    }

    private static final class Frame {
        final long at, sequence;
        final byte[] pcm;
        Frame(long at, long sequence, byte[] pcm) {
            this.at = at;
            this.sequence = sequence;
            this.pcm = pcm;
        }
    }

    private static final class Channel {
        final LiveTrack source;
        final ArrayDeque<Frame> queue = new ArrayDeque<>();
        boolean listening;
        long sequence = -1, staged = -1;

        Channel(LiveTrack source) { this.source = source; }
        boolean active() { return source.approved && !source.removed; }
        void prune(long now) {
            while (!queue.isEmpty() && queue.getFirst().at + FRAME <= now - HISTORY) queue.removeFirst();
        }
    }

    private final Channel[] channels;
    private final PcmMixer mixer = new PcmMixer();
    private final LongSupplier elapsed;
    private final long started;
    private final int history;
    private int target;
    private long probe = -1, synced = -1, bestAt = -1, bestRtt = Long.MAX_VALUE, offset;
    private long lastCursor = Long.MIN_VALUE, lastPacket = -1, silentSince = -1;
    private long accepted, rejected;
    private boolean closed;
    private String failure;

    MonitorTimeline(LiveTrack[] tracks, Delay delay, LongSupplier elapsed) {
        this(tracks, delay, elapsed, false);
    }

    MonitorTimeline(LiveTrack[] tracks, Delay delay, LongSupplier elapsed, boolean nativeSync) {
        if (tracks.length == 0 || tracks.length > 3) throw new IllegalArgumentException();
        channels = new Channel[tracks.length];
        for (int n = 0; n < tracks.length; n++) channels[n] = new Channel(tracks[n]);
        this.elapsed = elapsed;
        history = nativeSync ? HISTORY : 5000;
        started = elapsed.getAsLong();
        target = delay.actual();
    }

    synchronized void adjust(Delay delay) {
        if (target == delay.actual()) return;
        target = delay.actual();
        // A manual adjustment is a seek. Re-stage from the last ten seconds, including
        // samples already heard, but never resurrect a revoked or previous subscription.
        lastCursor = Long.MIN_VALUE;
        silentSince = -1;
        for (int n = 0; n < channels.length; n++) {
            channels[n].staged = -1;
            mixer.setEnabled(n, channels[n].listening);
        }
    }

    // 0.4 rooms accept at most 5 s. Larger targets fill from the ongoing subscription.
    synchronized int backfill() { return Math.min(history, target); }

    synchronized long localFrameTime(long server, long estimated) {
        if (closed || synced < 0 || server < 1 || server > MAX_SAFE) return estimated;
        long local = server - offset;
        return Math.abs(local - estimated) <= 1000 ? local : estimated;
    }

    /** Take several quick samples at startup, then keep the clock calibrated while sharing. */
    synchronized long ping() {
        long now = elapsed.getAsLong();
        long interval = synced < probe ? 2000 : now - started < 1500 ? 300 : 5000;
        if (closed || (probe >= 0 && now - probe < interval)) return -1;
        return probe = now;
    }

    synchronized boolean pong(long echoed, long received, long sent) {
        long now = elapsed.getAsLong();
        if (closed || echoed < 0 || echoed != probe || synced >= probe ||
            received <= 0 || received > sent || sent > MAX_SAFE) return false;
        long rtt = now - echoed - (sent - received);
        if (rtt < 0 || rtt > 1000 || now - echoed > 2000) return false;
        synced = now;
        if (bestAt >= 0 && now - bestAt < 15000 && rtt > bestRtt + 3) return true;
        bestRtt = rtt;
        bestAt = now;
        long sample = ((received - echoed) + (sent - now)) / 2;
        if (Math.abs(offset - sample) > 150) {
            // Wall-clock steps on the host start a new timeline. Never drain stale audio.
            for (int n = 0; n < channels.length; n++) clear(n);
            lastCursor = Long.MIN_VALUE;
            lastPacket = silentSince = -1;
        }
        offset = sample;
        return true;
    }

    synchronized void confirm(LiveTrack track, boolean subscribed) {
        for (int n = 0; n < channels.length; n++) {
            Channel channel = channels[n];
            if (channel.source != track) continue;
            // A pong ordered before this subscription is also a barrier against an old
            // enable/disable round still in flight on the same socket.
            boolean allow = !closed && synced >= 0 && subscribed && channel.active();
            if (allow == channel.listening) return;
            channel.listening = allow;
            clear(n);
            return;
        }
    }

    private void clear(int n) {
        Channel channel = channels[n];
        channel.queue.clear();
        channel.sequence = channel.staged = -1;
        mixer.setEnabled(n, channel.listening);
    }

    synchronized boolean accept(byte[] packet) {
        boolean valid = decode(packet);
        if (valid) accepted++;
        else rejected++;
        return valid;
    }

    private boolean decode(byte[] packet) {
        if (closed || synced < 0 || packet == null || packet.length != 52 + LiveTrack.BYTES) return false;
        ByteBuffer header = ByteBuffer.wrap(packet);
        if (header.getInt() != 0x4e434c31) return false;
        String id = new String(packet, 4, 36, StandardCharsets.US_ASCII);
        long sequence = header.getInt(40) & 0xffffffffL;
        double playAt = header.getDouble(44);
        if (playAt <= LEAD || playAt > MAX_SAFE || playAt != (long)playAt) return false;
        long now = elapsed.getAsLong();
        long at = (long)playAt - LEAD - offset;
        if (at < now - target - FRAME || at > now + MAX_FUTURE || at + FRAME <= lastCursor) return false;
        for (Channel channel : channels) {
            if (!channel.listening || !channel.active() || !channel.source.id.equals(id)) continue;
            if (channel.sequence >= 0) {
                long step = (sequence - channel.sequence) & 0xffffffffL;
                if (step == 0 || step >= 0x80000000L) return false;
                sequence = channel.sequence + step;
            }
            channel.prune(now);
            if (channel.queue.size() >= LIMIT) channel.queue.removeFirst();
            channel.queue.addLast(new Frame(at, sequence, Arrays.copyOfRange(packet, 52, packet.length)));
            channel.sequence = sequence;
            lastPacket = now;
            return true;
        }
        return false;
    }

    /** Called only by the dedicated AudioTrack thread, with the estimated speaker presentation time. */
    synchronized void render(long presentation, PcmMixer.Output output, short[] samples) {
        long at = presentation - target;
        // A nonblocking AudioTrack write can accept zero samples. The same cursor
        // must render the same samples on a retry until a whole block is consumed.
        if (closed || at < lastCursor) {
            Arrays.fill(samples, (short)0);
            return;
        }
        for (int n = 0; n < channels.length; n++) {
            Channel channel = channels[n];
            if (!channel.listening) continue;
            if (!channel.active()) {
                channel.listening = false;
                clear(n);
                continue;
            }
            for (Frame frame : channel.queue) {
                if (frame.sequence <= channel.staged) continue;
                if (frame.at > at + 200) break;
                if (frame.at + FRAME > at) mixer.offer(n, frame.sequence, frame.at, frame.pcm, at);
                channel.staged = frame.sequence;
            }
        }
        mixer.prune(at, 0);
        mixer.render(at, output, samples);
        lastCursor = at;
        if (silentSince < 0) silentSince = presentation;
        for (short sample : samples) {
            if (sample != 0) { silentSince = -1; break; }
        }
    }

    synchronized int queued(int n) {
        channels[n].prune(elapsed.getAsLong());
        int pending = 0;
        for (Frame frame : channels[n].queue) if (frame.sequence > channels[n].staged) pending++;
        return pending;
    }

    synchronized String counters() {
        int pending = 0, history = 0;
        for (int n = 0; n < channels.length; n++) {
            pending += queued(n);
            history += channels[n].queue.size();
        }
        return "accepted=" + accepted + " rejected=" + rejected + " queued=" + pending + " history=" + history +
            " ageMs=" + (lastPacket < 0 ? -1 : elapsed.getAsLong() - lastPacket);
    }

    synchronized String status() {
        long now = elapsed.getAsLong();
        if (synced < 0) return "正在与主机校时";
        int subscribed = 0;
        long first = Long.MAX_VALUE;
        for (Channel channel : channels) {
            if (!channel.listening) continue;
            subscribed++;
            if (!channel.queue.isEmpty()) first = Math.min(first, channel.queue.getFirst().at);
        }
        if (subscribed == 0) return "正在请求本机回听";
        if (first == Long.MAX_VALUE || now - lastPacket > 2000) return "等待主机回传声音";
        long remaining = first + target - now;
        if (remaining > 200) return "正在缓冲，约剩 " + ((remaining + 999) / 1000) + " 秒";
        if (silentSince >= 0 && now - Math.max(silentSince, first + target) > 2500)
            return "收到静音，请确认来源正在播放、允许录制且没有被静音";
        return "本机同步收听中 · " + subscribed + " 路声音";
    }

    synchronized String problem() {
        if (failure != null) return failure;
        long now = elapsed.getAsLong();
        if (synced >= 0 && now - synced > 20000) return "主机校时中断，已关闭回听";
        if (now - Math.max(started, lastPacket) > 60000) return "超过一分钟没有收到声音，已关闭回听";
        if (now - started > 8000) {
            if (synced < 0) return "无法与主机校时，已关闭回听";
            for (Channel channel : channels) {
                if (channel.active() && !channel.listening) return "主机未确认回听，已关闭";
            }
        }
        return null;
    }

    synchronized void fail(String reason) { failure = reason; close(); }

    synchronized void close() {
        closed = true;
        for (int n = 0; n < channels.length; n++) {
            channels[n].listening = false;
            clear(n);
        }
    }
}
