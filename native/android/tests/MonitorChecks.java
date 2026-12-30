package lan.nearcast;

import java.nio.ByteBuffer;
import java.util.function.LongSupplier;

/** Deterministic checks with an unrelated phone and server clock. No Android or sound device required. */
final class MonitorChecks implements LongSupplier {
    private static final long OFFSET = 1_900_000_000_000L;
    private long now = 900_000L;
    private final LiveTrack left = new LiveTrack(12001, "Left"), right = new LiveTrack(12002, "Right");
    private final LiveTrack[] tracks = { left, right };
    private final PcmMixer.Output speaker = new PcmMixer.Output(0, PcmMixer.STEREO, 100, 0);
    private final short[] block = new short[PcmMixer.BLOCK_SAMPLES];
    private final MonitorTimeline.Delay normal = new MonitorTimeline.Delay();
    private final MonitorTimeline timeline = new MonitorTimeline(tracks, normal, this);

    public long getAsLong() { return now; }

    public static void main(String[] args) { run(); }

    static void run() {
        new MonitorChecks().exclusive();
        new MonitorChecks().windows();
        new MonitorChecks().transport();
        new MonitorChecks().schedule();
        new MonitorChecks().fullBuffer();
        new MonitorChecks().burstAtMaximumDelay();
        new MonitorChecks().clock();
        new MonitorChecks().preview();
        new MonitorChecks().continuity();
        System.out.println("ANDROID_MONITOR_TIMELINE_OK");
    }

    private void exclusive() {
        LiveTrack.LocalPlayback gates = new LiveTrack.LocalPlayback();
        Object page = new Object(), sender = new Object(), next = new Object();
        int[] changes = {0};
        left.approved = right.approved = true;
        gates.attach(page, "first", () -> changes[0]++);
        gates.receiving(page, new String[]{left.id});
        require(!gates.claim(sender, "first", tracks), "block duplicate sender playback");
        require(gates.monitored(page).isEmpty(), "denied monitor remains off");
        gates.receiving(page, new String[]{"another"});
        require(gates.claim(sender, "first", tracks), "different sources can play");
        require(gates.monitored(page).size() == 2 && changes[0] == 1, "block later room subscription");
        left.removed = true;
        gates.refresh(sender);
        require(gates.monitored(page).size() == 1 && gates.monitored(page).contains(right.id),
            "one source removed");
        gates.attach(next, "second", () -> changes[0]++);
        gates.detach(page);
        require(gates.monitored(next).isEmpty(), "do not expose source IDs to an unrelated room");
        gates.receiving(next, new String[]{right.id});
        require(gates.monitored(next).contains(right.id), "same source on another LAN address");
        gates.release(page);
        require(!gates.monitored(next).isEmpty(), "stale session cannot release sender");
        gates.release(sender);
        require(gates.monitored(next).isEmpty() && changes[0] == 3, "notify on monitor stop");
        require(!gates.claim(sender, "first", tracks), "still receiving on the new page");
        gates.detach(next);
        require(gates.claim(sender, "first", tracks), "close releases page subscription");
        gates.release(sender);
        require(changes[0] == 3, "no callbacks to a closed page");
    }

    private static void require(boolean result, String label) {
        if (!result) throw new AssertionError(label);
    }

    private void windows() {
        MonitorTimeline.Delay saved = MonitorTimeline.Delay.restore(1000, -150);
        require(saved.requested() == 850 && saved.center == 1000, "saved sender timing");
        require(MonitorTimeline.Delay.restore(5000, 5001).offset == 0 &&
            MonitorTimeline.Delay.restore(1000, 23).offset == 0 &&
            MonitorTimeline.Delay.restore(2000, 50).center == 3000, "invalid sender timing");
        require(normal.center == 3000 && normal.offset == 0 && normal.actual() == 3000, "default");
        for (int seconds : new int[] {1, 3, 5}) {
            MonitorTimeline.Delay delay = normal.window(seconds);
            for (int i = 0; i < 7; i++) delay = delay.step(1000);
            require(delay.requested() == seconds * 2000, "upper bound");
            require(delay.step(-50).offset == seconds * 1000 - 50, "fine step");
            require(delay.step(0).offset == 0, "reset");
            for (int i = 0; i < 14; i++) delay = delay.step(-1000);
            require(delay.requested() == 0 && delay.actual() == 500, "lower bound");
        }
        require(normal.step(1000).step(50).window(1).offset == 1000, "clamp window");
        require(normal.window(5).step(-50).window(3).offset == -50, "preserve offset");
        require(normal.step(1) == normal && normal.window(2) == normal, "unsupported values");
        MonitorTimeline.Delay fast = normal.window(1).step(-1000);
        require(fast.pairedWith(fast) == 500, "apply audio reserve to preview once");
        require(fast.step(50).pairedWith(fast) == 550, "preserve lip sync after compensation");
        require(normal.pairedWith(normal) == 3000, "no extra host lead");
        MonitorTimeline.Delay longest = normal.window(5);
        for (int i = 0; i < 5; i++) longest = longest.step(1000);
        require(longest.pairedWith(fast) == 10000, "reserve bounded to ten seconds");
    }

    private void sync() {
        for (LiveTrack track : tracks) track.approved = true;
        long sent = timeline.ping();
        now += 24;
        timeline.pong(sent, sent + OFFSET + 10, sent + OFFSET + 14);
    }

    private static byte[] packet(LiveTrack source, long sequence, long at, int sample) {
        byte[] pcm = new byte[LiveTrack.BYTES];
        for (int n = 0; n < pcm.length; n += 2) {
            pcm[n] = (byte)sample;
            pcm[n + 1] = (byte)(sample >> 8);
        }
        byte[] packet = source.encode(pcm);
        ByteBuffer.wrap(packet).putInt(40, (int)sequence).putDouble(44, at + OFFSET + 1500);
        return packet;
    }

    private void expect(long at, int sample) {
        timeline.render(at, speaker, block);
        for (short actual : block) {
            if (actual != sample) throw new AssertionError("sample at " + at + ": " + actual + " != " + sample);
        }
    }

    private void transport() {
        byte[] packet = packet(left, 1, now, 30);
        left.approved = true;
        timeline.confirm(left, true);
        require(!timeline.accept(packet), "before clock confirmation");
        sync();
        require(!timeline.accept(packet), "stale subscription acknowledgement");
        timeline.confirm(left, true);
        require(!timeline.accept(packet(right, 1, now, 1)), "not requested");
        require(!timeline.accept(packet(new LiveTrack(99, "unknown"), 1, now, 1)), "foreign source");
        require(!timeline.accept(new byte[1]), "short packet");
        byte[] bad = packet.clone();
        bad[0] = 0;
        require(!timeline.accept(bad), "bad signature");
        for (double stamp : new double[] {0, -1, Double.NaN, Double.POSITIVE_INFINITY, OFFSET + .5}) {
            bad = packet.clone();
            ByteBuffer.wrap(bad).putDouble(44, stamp);
            require(!timeline.accept(bad), "bad timestamp");
        }
        require(!timeline.accept(packet(left, 10, now - 4000, 10)), "stale history");
        require(!timeline.accept(packet(left, 10, now + 4000, 10)), "unreasonable future");
        require(timeline.accept(packet) && !timeline.accept(packet), "dedup");
        require(!timeline.accept(packet(left, 0, now, 1)), "old sequence");
        timeline.confirm(left, false);
        require(timeline.queued(0) == 0 && !timeline.accept(packet), "revoked listener");
        timeline.confirm(left, true);
        require(timeline.accept(packet(left, 0xffffffffL, now, 1)) &&
            timeline.accept(packet(left, 0, now + 40, 2)), "sequence rollover");
        timeline.fail("monitor refused");
        require(timeline.queued(0) == 0 && "monitor refused".equals(timeline.problem()), "monitor failure");
        require(left.approved && !left.removed, "failure must not stop sharing");
    }

    private void schedule() {
        sync();
        for (LiveTrack track : tracks) timeline.confirm(track, true);
        long first = now;
        for (int i = 0; i < 12; i++) {
            require(timeline.accept(packet(left, i, now, 100 + i)), "first track");
            require(timeline.accept(packet(right, i, now, 20)), "second track");
            now += 40;
        }
        require(timeline.status().contains("缓冲"), "progress");
        expect(first + 2990, 0);
        expect(first + 3000, 120); // playAt - 1500 + 3000, no extra server lead
        expect(first + 3000, 120); // zero-sample nonblocking write retry
        timeline.adjust(normal.step(50));
        expect(first + 3010, 0);
        expect(first + 3050, 120); // intentional rewind into retained history
        expect(first + 3060, 120);
        timeline.adjust(normal);
        expect(first + 3070, 121); // 50 ms forward even when already staged in the mixer
        timeline.adjust(normal.step(-50));
        expect(first + 3080, 123);
        left.removed = true;
        expect(first + 3090, 20);
        require(timeline.queued(0) == 0 && timeline.queued(1) > 0, "separate queues");
        timeline.close();
        expect(first + 3100, 0);
        require(!timeline.accept(packet(right, 20, now, 20)), "closed generation");
    }

    private void fullBuffer() {
        sync();
        timeline.confirm(left, true);
        MonitorTimeline.Delay max = normal.window(5);
        for (int n = 0; n < 5; n++) max = max.step(1000);
        timeline.adjust(max);
        require(max.actual() == 10000 && timeline.backfill() == 5000, "legacy backfill limit");
        require(new MonitorTimeline(tracks,max,this,true).backfill() == 10000, "native backfill limit");
        for (int i = 0; i < 500; i++) {
            require(timeline.accept(packet(left, i, now, i)), "ten second queue");
            now += 40;
        }
        require(timeline.queued(0) == 250, "bounded queue");
        expect(now, 250);
        timeline.adjust(normal.window(1).step(-1000));
        expect(now + 10, 487);
        require(timeline.queued(0) < 15, "skip obsolete history");
        timeline.adjust(max);
        expect(now + 20, 250); // an explicit backward seek must not add ten seconds of silence
    }

    private void burstAtMaximumDelay() {
        MonitorTimeline.Delay max = normal.window(5);
        for (int n = 0; n < 5; n++) max = max.step(1000);
        MonitorTimeline receiver = new MonitorTimeline(tracks, max, this, true);
        left.approved = true;
        require(receiver.pong(receiver.ping(), now + OFFSET, now + OFFSET), "burst clock");
        receiver.confirm(left, true);
        long start = now;
        // LiveRoom.forward dates an initial batch of 18 frames at +0, +40, ... +680 ms.
        for (int i = 0; i < 18; i++)
            require(receiver.accept(packet(left, i, start + 40L * i, i + 1)), "initial burst");
        for (int tick = 1; tick <= 500; tick++) {
            now = start + tick * 40L;
            require(receiver.accept(packet(left, tick + 17, now + 680, tick + 18)), "steady packet");
            int wanted = tick < 250 ? 0 : tick - 250 + 1;
            for (int ms = 0; ms < 40; ms += 10) {
                receiver.render(now + ms, speaker, block);
                for (short sample : block)
                    if (sample != wanted) throw new AssertionError("ten-second burst at " + tick + " + " + ms);
            }
        }
        require(receiver.counters().contains("history=268 "), "ten seconds plus pending burst only");
        receiver.close();
    }

    private void clock() {
        sync();
        timeline.confirm(left, true);
        long origin = now;
        now += 500;
        long probe = timeline.ping();
        timeline.pong(probe - 1, probe + OFFSET + 1000, probe + OFFSET + 1000);
        now += 200;
        timeline.pong(probe, probe + OFFSET + 200, probe + OFFSET + 200);
        require(timeline.accept(packet(left, 1, origin, -99)), "clock sample");
        expect(origin + 3000, -99); // high RTT must not move a better estimate
        now += 25000;
        require(timeline.problem() != null, "clock expiry");
    }

    private void preview() {
        sync();
        PreviewTimeline video = new PreviewTimeline(3000, this);
        byte[] one = {1}, two = {2};
        long sent = now;
        now += 40;
        video.uploaded(one, sent, Long.toString(sent + 30 + OFFSET), timeline);
        now += 200;
        video.uploaded(two, now - 40, null, timeline);
        now = sent + 3029;
        require(video.due() == null, "do not present before host timestamp");
        now++;
        PreviewTimeline.Frame first = video.due();
        require(first != null && first.jpeg == one && video.current(first), "clock-aligned JPEG");
        video.adjust(2800);
        PreviewTimeline.Frame second = video.due();
        require(second != null && second.jpeg == two && second.at == sent + 220, "legacy room midpoint");
        video.adjust(3000);
        require(video.due().jpeg == one && !video.current(second), "manual preview rewind");
        video.close();
        video.uploaded(two, now, null, null);
        require(video.frames() == 0 && video.bytes() == 0 && video.due() == null, "late upload after close");

        video = new PreviewTimeline(10000, this);
        byte[] large = new byte[512 * 1024];
        for (int i = 0; i < 51; i++) {
            video.uploaded(large, now, "bad clock", timeline);
            require(video.frames() <= PreviewTimeline.MAX_FRAMES && video.bytes() <= PreviewTimeline.MAX_BYTES,
                "compressed preview budget");
            if (i < 50) now += 200;
        }
        require(video.due().at == now - 10000, "preserve the selected window under memory pressure");
        video.adjust(0);
        require(video.due().at == now, "instant preview jump");
        video.close();

        video = new PreviewTimeline(10000, this);
        long start = now;
        for (int i = 0; i < 50; i++) {
            video.uploaded(one, now, null, null);
            now += 200;
        }
        now += 7;
        video.uploaded(two, now, null, null);
        require(video.due().at == start && video.frames() <= 50, "upload just before display tick");
        video.close();
    }

    private void continuity() {
        sync();
        timeline.confirm(left, true);
        timeline.adjust(normal.window(1).step(-1000));
        long start = now;
        for (int n = 0; n < 350; n++) {
            require(timeline.accept(packet(left, n, now, n + 1)), "continuous playback");
            for (int block = 0; block < 4; block++) {
                int wanted = now < start + 500 ? 0 : (int)((now - start - 500) / 40) + 1;
                expect(now, wanted);
                expect(now, wanted); // nonblocking write accepted zero samples
                now += 10;
            }
        }
        require(timeline.counters().contains("history=250 "), "history stays bounded during playback");
    }
}
