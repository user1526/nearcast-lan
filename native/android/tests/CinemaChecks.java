package lan.nearcast;

import java.io.IOException;
import java.io.InterruptedIOException;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.concurrent.ConcurrentLinkedQueue;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.FutureTask;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicInteger;
import okhttp3.Call;
import okhttp3.HttpUrl;
import okhttp3.OkHttpClient;
import okhttp3.Protocol;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.ResponseBody;
import okio.Buffer;

/** Host-only tests. Fake HTTP responses are returned by application interceptors before any network I/O. */
public final class CinemaChecks {
    private static final String BASE = "http://192.168.1.8:8090/";
    private static final String AUTH = "Basic dGVzdA==";
    private static int checks;

    private static synchronized void ensure(boolean valid) {
        checks++;
        if (!valid) throw new AssertionError("cinema check " + checks);
    }
    private interface Task { void run() throws Exception; }
    private static void reject(Task task) throws Exception {
        try { task.run(); }
        catch (IllegalArgumentException | IOException invalid) { checks++; return; }
        throw new AssertionError("accepted malformed input");
    }

    private static ByteBuffer signal(int frames, int channels) {
        ByteBuffer bytes = ByteBuffer.allocate(frames * channels * 2).order(ByteOrder.LITTLE_ENDIAN);
        for (int i = 0; i < frames; i++) {
            bytes.putShort((short)-17001);
            if (channels == 2) bytes.putShort((short)23002);
        }
        bytes.flip();
        return bytes;
    }

    private static void samples() throws Exception {
        ArrayList<byte[]> frames = new ArrayList<>();
        CinemaPcm pcm = new CinemaPcm(48000, 2, 1203, 1294, (position, bytes) -> {
            ensure(position == 1203 + frames.size() * 40 && bytes.length == 7680);
            frames.add(bytes.clone());
        });
        // The compressed seek starts a few ms early, audio then has a 40 ms timestamp gap.
        pcm.append(1200000, signal(43 * 48, 2));
        pcm.append(1283000, signal(11 * 48, 2));
        pcm.finish();
        ensure(frames.size() == 3);
        ensure(Arrays.equals(frames.get(0), signal(1920, 2).array()));
        ensure(Arrays.equals(frames.get(1), new byte[7680]));
        ensure(Arrays.equals(frames.get(2), Arrays.copyOf(signal(11 * 48, 2).array(), 7680)));

        // Non-integer AAC packet durations must not accumulate an offset or shift channels.
        for (int rate : new int[]{44100, 48000, 96000}) {
            frames.clear();
            CinemaPcm mono = new CinemaPcm(rate, 1, 0, 1040, (position, bytes) -> {
                ensure(position == frames.size() * 40);
                frames.add(bytes.clone());
            });
            for (int n = 0; n < rate; n += 1024)
                mono.append(40000 + Math.round(n * 1e6 / rate), signal(Math.min(1024, rate - n), 1));
            mono.finish();
            ensure(frames.size() == 26 && Arrays.equals(frames.get(0), new byte[7680]));
            for (int n = 1; n < frames.size(); n++)
                ensure(Arrays.equals(frames.get(n), signal(3840, 1).array()));
        }
        frames.clear();
        CinemaPcm clipped = new CinemaPcm(24000, 2, 0, 1, (position, bytes) -> frames.add(bytes.clone()));
        ByteBuffer ramp = ByteBuffer.allocate(200).order(ByteOrder.LITTLE_ENDIAN);
        for (int i = 0; i < 50; i++) ramp.putShort((short)(i * 100)).putShort((short)(-i * 100));
        ramp.flip();
        clipped.append(0, ramp);
        ensure(clipped.complete() && ramp.hasRemaining());
        clipped.finish();
        ByteBuffer result = ByteBuffer.wrap(frames.get(0)).order(ByteOrder.LITTLE_ENDIAN);
        for (int i = 0; i < 48; i++) ensure(result.getShort() == i * 50 && result.getShort() == -i * 50);
        ensure(result.getInt() == 0);
        reject(() -> new CinemaPcm(48000, 6, 0, 1000, null));
    }

    private static FutureTask<Boolean> waitFor(Task task) {
        FutureTask<Boolean> job = new FutureTask<>(() -> {
            try { task.run(); return true; } catch (InterruptedException cancelled) { return false; }
        });
        Thread runner = new Thread(job);
        runner.setDaemon(true);
        runner.start();
        return job;
    }

    private static void blocked(FutureTask<Boolean> job) throws Exception {
        try { job.get(40, TimeUnit.MILLISECONDS); throw new AssertionError("unexpected progress"); }
        catch (TimeoutException expected) { checks++; }
    }

    private static void timeline() throws Exception {
        CinemaTimeline.PictureWatch watch = new CinemaTimeline.PictureWatch();
        long t = 0;
        for (long ms : new long[]{-100, 24, 477, 15, 780, 615, 472, 84, 0, 235, 440})
            ensure(!watch.sample(t += 200_000_000L, ms * 1_000_000L, 0));
        ensure(watch.sample(t += 200_000_000L, 640_000_000L, 0));
        ensure(!watch.sample(t += 200_000_000L, 0, 0));
        ensure(!watch.sample(t += 200_000_000L, 456_000_000L, 0));
        ensure(watch.sample(t += 200_000_000L, 456_000_000L, 0));
        ensure(!watch.sample(t += 200_000_000L, 0, 0));
        ensure(watch.sample(t += 200_000_000L, 1_210_000_000L, 0));

        // Replay the three delayed but progressing frames from the TV load trace.
        watch = new CinemaTimeline.PictureWatch();
        ensure(!watch.sample(0, 79_000_000L, 0));
        ensure(!watch.sample(388_000_000L, 228_000_000L, 240000));
        ensure(!watch.sample(620_000_000L, 300_000_000L, 400000));
        ensure(!watch.sample(1_077_000_000L, 598_000_000L, 560000));
        ensure(!watch.sample(1_277_000_000L, 58_000_000L, 1300000));
        // One long scheduling gap can recover. A repeated stall may not.
        ensure(!watch.sample(2_677_000_000L, 1_458_000_000L, 1300000));
        ensure(!watch.sample(2_877_000_000L, 18_000_000L, 2940000));
        ensure(!watch.sample(4_277_000_000L, 1_418_000_000L, 2940000));
        ensure(watch.sample(4_477_000_000L, 1_618_000_000L, 2940000));
        ensure(!watch.sample(4_677_000_000L, 0, 4756000));
        ensure(watch.sample(6_377_000_000L, 1_700_000_000L, 4756000));
        // PTS is moving but every output would be too late to show. Stop within one second.
        watch = new CinemaTimeline.PictureWatch();
        watch.released(0, true);
        for (int i = 0; i < 5; i++)
            ensure(!watch.sample(i * 200_000_000L, 200_000_000L, i * 200000));
        ensure(watch.sample(1_000_000_000L, 200_000_000L, 1000000));
        // A fresh frame released 85 ms late may look 115 ms late when sampled 30 ms later.
        // Successful submissions, including intermittent ones, must break the discard streak.
        watch = new CinemaTimeline.PictureWatch();
        for (int i = 0; i < 20; i++) {
            long now = i * 200_000_000L;
            watch.released(now, i < 4 || i % 5 == 1);
            ensure(!watch.sample(now + 30_000_000L, 115_000_000L, i * 200000));
        }
        // A real trace showed 520 ms of progress in 246 ms while catching up.
        watch = new CinemaTimeline.PictureWatch();
        watch.released(0, true);
        ensure(!watch.sample(854_000_000L, 531_000_000L, 323000));
        ensure(!watch.sample(1_100_000_000L, 257_000_000L, 843000));
        watch.released(1_250_000_000L, false);
        ensure(!watch.sample(1_300_000_000L, 18_000_000L, 1282000));
        watch.released(1_400_000_000L, true);
        ensure(!watch.sample(2_300_000_000L, 801_000_000L, 1499000));
        ensure(!watch.sample(2_500_000_000L, 641_000_000L, 1859000));
        ensure(watch.sample(3_050_000_000L, 321_000_000L, 2729000));
        // At 25 fps a 381 ms watch interval covered 400 ms of PTS. The next
        // healthy output must be allowed to land without hiding a flat or worsening lag.
        for (int recovery = 0; recovery < 6; recovery++) {
            watch = new CinemaTimeline.PictureWatch();
            watch.released(0, true);
            ensure(!watch.sample(641_000_000L, 360_000_000L, 281000));
            ensure(!watch.sample(1_022_000_000L, 341_000_000L, 681000));
            switch (recovery) {
                case 0:
                    ensure(!watch.sample(1_222_000_000L, 101_000_000L, 1121000));
                    watch.released(1_225_000_000L, false);
                    ensure(!watch.sample(1_422_000_000L, 21_000_000L, 1401000));
                    break;
                case 1:
                    ensure(watch.sample(1_222_000_000L, 341_000_000L, 881000));
                    break;
                case 2:
                    ensure(watch.sample(1_222_000_000L, 541_000_000L, 681000));
                    break;
                case 3:
                    // Only 38 ms recovered across the two samples, less than one frame.
                    ensure(watch.sample(1_243_000_000L, 322_000_000L, 921000));
                    break;
                case 4:
                    // A second marginal tick can confirm recovery but cannot earn more time.
                    ensure(!watch.sample(1_237_000_000L, 316_000_000L, 921000));
                    ensure(watch.sample(1_452_000_000L, 291_000_000L, 1161000));
                    break;
                default:
                    // A new discard streak is independent. The absolute cutoff still applies.
                    watch.released(1_066_000_000L, false);
                    watch.released(1_200_000_000L, true);
                    ensure(!watch.sample(1_841_000_000L, 360_000_000L, 1481000));
                    ensure(!watch.sample(2_222_000_000L, 341_000_000L, 1881000));
                    ensure(watch.sample(2_850_000_000L, 209_000_000L, 2641000));
            }
        }
        watch = new CinemaTimeline.PictureWatch();
        ensure(!watch.sample(0, 79_000_000L, 0));
        watch.released(80_000_000L, true);
        ensure(watch.sample(1_800_000_000L, 1_479_000_000L, 400000));
        CinemaTimeline.DisplayStats stats = new CinemaTimeline.DisplayStats();
        ensure(stats.summary(0).contains("updates=0 ageMs=-1"));
        for (int i = 0; i < 100; i++) {
            long render = (i + 1) * 40_000_000L;
            stats.record(i * 40000L, render, render + (i < 95 ? 14_000_000L : 90_000_000L));
        }
        stats.record(0, 6_000_000_000L, 0); // stale callback
        stats.record(4000000, 1_000_000_000L, 0); // older clock
        ensure(stats.summary(4_003_000_000L).equals("updates=100 ageMs=3 maxGapMs=40 longGaps=0 renderP95Ms=14 timed=100"));
        stats.record(4000000, 5_004_000_000L, 5_004_000_000L);
        ensure(stats.feedback(System.nanoTime()).endsWith("exact=1"));
        ensure(stats.summary(5_008_000_000L).equals("updates=101 ageMs=4 maxGapMs=1004 longGaps=1 renderP95Ms=14 timed=101"));
        stats = new CinemaTimeline.DisplayStats();
        stats.record(0, 10_000_001L, 5_000_000L);
        ensure(stats.summary(11_000_001L).endsWith("renderP95Ms=6 timed=1"));
        stats.record(1, 12_000_001L, Long.MIN_VALUE + 1);
        ensure(stats.summary(13_000_001L).endsWith("renderP95Ms=1000 timed=2"));
        stats = new CinemaTimeline.DisplayStats();
        for (int i = 0; i < 130; i++) stats.plan(i, i * 1_000_000L);
        stats.record(1, 3_000_000L, stats.planned(1)); // oldest deadline evicted
        ensure(stats.summary(5_000_000L).endsWith("renderP95Ms=-1 timed=0"));
        stats.record(2, 7_000_000L, stats.planned(2));
        ensure(stats.summary(8_000_000L).endsWith("renderP95Ms=5 timed=1"));
        ensure(stats.planned(129) == 129_000_000L);
        CinemaTimeline clock = new CinemaTimeline(33, 75, 60000);
        clock.read(115);
        clock.awaitAudio(75);
        FutureTask<Boolean> exclusive = waitFor(() -> clock.awaitAudio(115));
        blocked(exclusive);
        clock.read(60000);
        ensure(exclusive.get(2, TimeUnit.SECONDS));
        FutureTask<Boolean> limited = waitFor(() -> clock.awaitAudio(6075));
        blocked(limited);
        clock.play(System.currentTimeMillis());
        ensure(limited.get(2, TimeUnit.SECONDS));
        clock.awaitAudio(13075);
        FutureTask<Boolean> cancelled = waitFor(() -> clock.awaitAudio(50075));
        blocked(cancelled);
        clock.play(System.currentTimeMillis() + 2000);
        FutureTask<Boolean> corrected = waitFor(() -> clock.videoTime(75000, 32_000_000L, null));
        blocked(corrected);
        clock.play(System.currentTimeMillis());
        ensure(corrected.get(2, TimeUnit.SECONDS));
        clock.play(System.currentTimeMillis() - 1000);
        ensure(clock.stalled());
        ensure(!clock.audioAhead());
        clock.decoded(5100);
        ensure(!clock.audioAhead());
        clock.bridged(5100);
        ensure(clock.audioAhead());
        clock.play(System.currentTimeMillis() + 1500);
        ensure(!clock.audioAhead());
        clock.cancel();
        ensure(!clock.audioAhead());
        ensure(!cancelled.get(2, TimeUnit.SECONDS) && !clock.playing());
        CinemaTimeline paused = new CinemaTimeline(34, 0, 2000);
        ensure(!paused.recoveringPreview());
        paused.read(400);
        FutureTask<Boolean> picture = waitFor(() -> paused.videoTime(42000, 15_000_000L, null));
        blocked(picture);
        CinemaTimeline restored = paused.restorePaused();
        ensure(!picture.get(2, TimeUnit.SECONDS));
        ensure(restored.active() && !restored.playing() && restored.id == paused.id);
        ensure(waitFor(() -> restored.awaitAudio(360)).get(2, TimeUnit.SECONDS));
        restored.cancel();
        CinemaTimeline retry = new CinemaTimeline(35, 700, 2000, true);
        ensure(retry.recoveringPreview());
        CinemaTimeline recreated = retry.restorePaused();
        ensure(!retry.recoveringPreview() && recreated.recoveringPreview());
        recreated.play(System.currentTimeMillis() + 1500);
        ensure(!recreated.recoveringPreview());
        recreated.cancel();
        ensure(!recreated.recoveringPreview());
    }

    private static void videoInput() throws Exception {
        CinemaTimeline clock = new CinemaTimeline(7, 0, 120000);
        CinemaTimeline.VideoStats probes = clock.observeVideo();
        probes.returned(0, false);
        probes.returned(144_000_000L, true);
        probes.returned(145_000_000L, true);
        probes.returned(180_000_000L, false);
        probes.returned(290_000_000L, true);
        probes.returned(310_000_000L, false);
        ensure(clock.renderedCounters(320_000_000L).endsWith(
            " submitted=3 discarded=3 longestStreak=2 submissionGapMs=180"));
        ensure(clock.observeVideo().submissions().equals(
            " submitted=0 discarded=0 longestStreak=0 submissionGapMs=0"));
        probes = clock.observeVideo();
        for (int i = 0; i < 130; i++) probes.read.add(1, (130 - i) * 1_000_000L);
        ensure(probes.read.report(1).equals("128/128/0"));
        probes.read.begin(3_000_000_000L);
        ensure(probes.read.report(3_167_000_000L).equals("0/0/167"));
        probes.read.end(3_217_000_000L);
        ensure(probes.read.report(3_628_000_000L).equals("1/217/0"));
        ensure(clock.pictureStatus().contains("pending=0"));
        for (boolean started : new boolean[] {false, true}) {
            if (started) clock.play(System.currentTimeMillis());
            java.util.concurrent.atomic.AtomicBoolean failed = new java.util.concurrent.atomic.AtomicBoolean();
            FutureTask<Boolean> frame = waitFor(() -> clock.videoTime(90_000_000, 32_000_000L, failed::get));
            blocked(frame);
            failed.set(true);
            clock.wakeVideo();
            try { frame.get(1, TimeUnit.SECONDS); throw new AssertionError("ignored decoder failure"); }
            catch (java.util.concurrent.ExecutionException error) { ensure(error.getCause() instanceof IOException); }
            ensure(clock.active());
        }
        clock.cancel();
        AtomicInteger releases = new AtomicInteger();
        CinemaReads.InputLease retired = new CinemaReads.InputLease();
        ensure(retired.begin() && !retired.begin());
        ensure(retired.retire(releases::incrementAndGet, 1));
        ensure(releases.get() == 0 && !retired.begin());
        retired.finish();
        ensure(releases.get() == 1 && !retired.begin());
        CinemaReads.InputLease free = new CinemaReads.InputLease();
        ensure(free.begin());
        free.finish();
        ensure(free.begin());
        FutureTask<Boolean> pending = waitFor(() -> ensure(!free.retire(releases::incrementAndGet, 2000)));
        blocked(pending);
        free.finish();
        ensure(pending.get(1, TimeUnit.SECONDS) && releases.get() == 1 && !free.begin());
        CinemaTimeline next = new CinemaTimeline(8, 0, 120000);
        CountDownLatch surface = new CountDownLatch(1);
        ensure(!next.awaitRelease(surface, 5));
        FutureTask<Boolean> waiting = waitFor(() -> ensure(next.awaitRelease(surface, 2000)));
        blocked(waiting);
        surface.countDown();
        ensure(waiting.get(1, TimeUnit.SECONDS));
        ensure(next.awaitRelease(surface, 0));
        FutureTask<Boolean> superseded = waitFor(() -> next.awaitRelease(new CountDownLatch(1), 2000));
        blocked(superseded);
        next.cancel();
        ensure(!superseded.get(1, TimeUnit.SECONDS));
    }

    private static Response.Builder reply(Request request, int code, byte[] bytes) {
        return new Response.Builder().protocol(Protocol.HTTP_1_1).request(request).code(code)
            .message("test").body(ResponseBody.create(bytes, null));
    }

    private static CinemaRange movie(int length, AtomicInteger calls) {
        OkHttpClient.Builder fake = new OkHttpClient.Builder().addInterceptor(chain -> {
            Request request = chain.request();
            if (calls.incrementAndGet() > 1) ensure("\"movie\"".equals(request.header("If-Range")));
            String[] span = request.header("Range").substring(6).split("-");
            int start = Integer.parseInt(span[0]), end = Integer.parseInt(span[1]);
            byte[] body = new byte[end - start + 1];
            Arrays.fill(body, (byte)(start / 262144));
            return reply(request, 206, body).header("ETag", "\"movie\"")
                .header("Content-Range", "bytes " + start + "-" + end + "/" + length).build();
        });
        return new CinemaRange(BASE, null, fake);
    }

    // Fill exactly the expected number of slots (including the tail probe). One
    // additional distinct read must evict at least one of the original blocks.
    private static void cacheBudget(int mbps, long heap, long available, int slots) throws Exception {
        final int length = mbps * 2500000, block = 262144;
        AtomicInteger calls = new AtomicInteger();
        try (CinemaRange media = movie(length, calls)) {
            ensure(media.open() == length);
            media.configureTvCache(20000, heap, available);
            byte[] out = new byte[1];
            for (int pass = 0; pass < 2; pass++) {
                for (int i = 0; i < slots - 1; i++) media.read(i * block, out, 0, 1);
                media.read(length - 1, out, 0, 1);
                ensure(calls.get() == slots);
            }
            media.read((slots - 1) * block, out, 0, 1);
            for (int i = 0; i < slots - 1 && calls.get() == slots + 1; i++)
                media.read(i * block, out, 0, 1);
            ensure(calls.get() == slots + 2);
        }
    }

    // Simulate an interleaved 25 fps movie without retaining a whole file. Each 40 ms
    // frame starts with 640 audio bytes (128 kb/s). Keep speculation off for
    // pressure and baseline checks so worker timing cannot alter demand counts.
    private static void interleaved(int mbps, int heapMiB, boolean spike) throws Exception {
        final int block = 262144, frame = mbps * 5000, duration = 20000;
        final int length = duration / 40 * frame;
        AtomicInteger calls = new AtomicInteger();
        try (CinemaRange media = movie(length, calls)) {
            ensure(media.open() == length && calls.get() == 2);
            media.configureTvCache(duration, (long)heapMiB << 20, 64L << 20);
            if (mbps >= 15 && heapMiB == 128 && !spike) media.playing();
            CinemaReads.Turn turn = media.reads.current();
            CinemaReads.Input audio = media.cursor(), video = media.cursor();
            byte[] data = new byte[frame];
            int lead = 3400 + CinemaRange.audioReserveMs(length, duration);
            int ahead = 0;
            for (int ms = 0; ms < duration; ms += 40) {
                if (ms % 320 == 0) {
                    int target = ms + lead + (spike && ms == 8000 ? 1000 : 0);
                    while (ahead < Math.min(target, duration)) {
                        int at = ahead / 40 * frame;
                        ensure(turn.read(audio, at, data, 0, 640) == 640 && data[0] == (byte)(at / block));
                        ahead += 40;
                    }
                }
                int at = ms / 40 * frame;
                ensure(turn.read(video, at + 640, data, 640, frame - 640) == frame - 640 &&
                    data[640] == (byte)((at + 640) / block) && data[frame - 1] == (byte)((at + frame - 1) / block));
            }
            int distinct = (length + block - 1) / block;
            System.out.println(mbps + " Mb/s " + heapMiB + " MiB heap" + (spike ? " burst" : "") + " " +
                calls.get() + " GETs for " + distinct + " blocks");
            if (mbps == 5) ensure(calls.get() <= 76); // Unchanged 24-block LRU baseline.
            else if (heapMiB == 64) ensure(calls.get() <= 478); // 25 Mb/s on the original budget.
            else if (spike) ensure(calls.get() < distinct * 5 / 4); // Recover after temporary pressure.
            else ensure(calls.get() == distinct);

            // Seek back across two evicted blocks. An old cursor cannot read either
            // one. The new turn can share the newly verified bytes across tracks.
            int before = calls.get(), position = 11 * block - 4;
            media.reads.advance();
            reject(() -> turn.read(video, position, data, 0, 8));
            for (int i = 0; i < 2; i++) {
                ensure(media.reads.current().read(media.cursor(), position, data, 0, 8) == 8);
                ensure(data[0] == 10 && data[3] == 10 && data[4] == 11 && data[7] == 11);
            }
            ensure(calls.get() == before + 2);
        }
    }

    private static void tvRanges() throws Exception {
        long mib = 1024L * 1024;
        cacheBudget(5, 256 * mib, 128 * mib, 24);
        cacheBudget(15, 128 * mib, 64 * mib, 33);
        cacheBudget(20, 128 * mib, 40 * mib, 40);
        cacheBudget(24, 128 * mib, 64 * mib, 47);
        cacheBudget(25, 256 * mib, 128 * mib, 48);
        cacheBudget(25, 64 * mib, 64 * mib, 24);
        cacheBudget(25, 256 * mib, 16 * mib, 24);
        cacheBudget(25, 256 * mib, 45 * mib, 24); // No space for a partial block.
        cacheBudget(25, 256 * mib, 46 * mib, 46);
        cacheBudget(25, Long.MAX_VALUE, 128 * mib, 24);
        cacheBudget(25, 128 * mib, 129 * mib, 24);
        cacheBudget(50, 256 * mib, 128 * mib, 24);
        for (int rate : new int[]{5, 15, 20, 24, 25}) interleaved(rate, 128, false);
        interleaved(25, 64, false);
        interleaved(25, 128, true);
    }

    private static void ranges() throws Exception {
        ensure(CinemaRange.audioReserveMs(50465315, 120000) == 2600);
        ensure(CinemaRange.audioReserveMs(4 * 1024 * 1024, 5039) == 1600);
        ensure(CinemaRange.audioReserveMs(30L * 1024 * 1024 * 1024, 7200000) == 0);
        ensure(CinemaRange.audioReserveMs(0, 120000) == 0);
        ensure(CinemaRange.audioReserveMs(2400000, 0) == 0);
        ensure(CinemaRange.audioReserveMs(Long.MAX_VALUE, 86400000) == 0);
        for (String invalid : new String[]{"https://example.org/file", "http://127.0.0.1/",
            "http://169.254.169.254/", "https://172.32.0.1/", "file:///sdcard/a", "http://10.0.0.2:0/",
            "http://10.1.2.3@192.168.1.8/", "http://10.1.1.1/#fragment", "http://10.1.1.01/",
            "http://192.168.1.8\\@example.org/"}) reject(() -> CinemaRange.local(invalid));
        ensure(CinemaRange.local("https://172.16.0.1/a.mp4?token=abc").isHttps());
        byte[] file = new byte[3 * 262144 + 71];
        for (int i = 0; i < file.length; i++) file[i] = (byte)(i + i / 113);
        AtomicInteger calls = new AtomicInteger();
        OkHttpClient.Builder fake = new OkHttpClient.Builder().addInterceptor(chain -> {
            Request req = chain.request();
            ensure("GET".equals(req.method()) && AUTH.equals(req.header("Authorization")));
            ensure(req.header("Cookie") == null && "identity".equals(req.header("Accept-Encoding")));
            if (calls.incrementAndGet() > 1) ensure("\"same\"".equals(req.header("If-Range")));
            String[] range = req.header("Range").substring(6).split("-");
            int start = Integer.parseInt(range[0]), end = Math.min(file.length - 1, Integer.parseInt(range[1]));
            return reply(req, 206, Arrays.copyOfRange(file, start, end + 1))
                .header("Content-Range", "bytes " + start + "-" + end + "/" + file.length)
                .header("ETag", "\"same\"").build();
        });
        CinemaRange media = new CinemaRange(BASE + "movie.mp4", AUTH, fake);
        ensure(media.open() == file.length && calls.get() == 2);
        ensure(media.canRevalidate());
        byte[] out = new byte[812];
        ensure(media.read(262100, out, 4, 800) == 800);
        ensure(Arrays.equals(Arrays.copyOfRange(out, 4, 804), Arrays.copyOfRange(file, 262100, 262900)));
        ensure(media.read(file.length - 10, out, 0, 60) == 10 && calls.get() == 3);
        ensure(media.read(file.length, out, 0, 1) == -1);
        media.reads.advance();
        ensure(media.read(0, out, 0, 60) == 60 && calls.get() == 3);
        media.reads.advance();
        media.clearForRecovery();
        ensure(media.read(0, out, 0, 60) == 60 && calls.get() == 4);
        media.close();
        reject(() -> media.read(1, out, 0, 5));

        // Weak tags without a usable date are fine for manually selected media,
        // but insufficient for an automatic restart.
        for (String date : new String[] { "", "bad date", "Tue, 14 Nov 2023 22:13:20 GMT" }) {
            OkHttpClient.Builder dated = new OkHttpClient.Builder().addInterceptor(chain -> {
                Request req = chain.request();
                Response.Builder res = reply(req, 206, new byte[]{1}).header("ETag", "W/\"v1\"")
                    .header("Content-Range", "bytes 0-0/1");
                if (!date.isEmpty()) res.header("Last-Modified", date);
                return res.build();
            });
            try (CinemaRange partial = new CinemaRange(BASE, null, dated)) {
                ensure(partial.open() == 1);
                ensure(partial.canRevalidate() == date.endsWith("GMT"));
            }
        }

        AtomicInteger reconnects = new AtomicInteger();
        OkHttpClient.Builder stale = new OkHttpClient.Builder().addInterceptor(chain -> {
            Request req = chain.request();
            int n = reconnects.incrementAndGet();
            if (n == 1) return reply(req, 206, Arrays.copyOf(file, 262144)).header("ETag", "\"v1\"")
                .header("Content-Range", "bytes 0-262143/262145").build();
            ensure("\"v1\"".equals(req.header("If-Range")));
            ensure("bytes=262144-262144".equals(req.header("Range")));
            if (n == 2) throw new java.net.SocketException("idle connection");
            return reply(req, 206, new byte[]{42}).header("ETag", "\"v1\"")
                .header("Content-Range", "bytes 262144-262144/262145").build();
        });
        try (CinemaRange resumed = new CinemaRange(BASE, AUTH, stale)) {
            ensure(resumed.open() == 262145 && reconnects.get() == 3);
            ensure(resumed.read(262144, out, 0, 1) == 1 && out[0] == 42);
        }

        // The connection may drop after headers but before finishing the very first response.
        AtomicInteger probes = new AtomicInteger();
        OkHttpClient.Builder interrupted = new OkHttpClient.Builder().addInterceptor(chain -> {
            Request request = chain.request();
            ensure("bytes=0-262143".equals(request.header("Range")) && AUTH.equals(request.header("Authorization")));
            boolean first = probes.incrementAndGet() == 1;
            if (!first) ensure("\"v1\"".equals(request.header("If-Range")));
            Response.Builder response = reply(request, 206, new byte[2])
                .header("Content-Range", "bytes 0-1/2").header("ETag", first ? "\"v1\"" : "\"v2\"");
            if (first) response.body(ResponseBody.create(new Buffer().writeByte(1), null, -1));
            return response.build();
        });
        try (CinemaRange changed = new CinemaRange(BASE, AUTH, interrupted)) {
            reject(changed::open);
            ensure(probes.get() == 2);
        }

        for (String fault : new String[]{"redirect", "stream", "offset", "gzip", "short", "changed"}) {
            OkHttpClient.Builder broken = new OkHttpClient.Builder().addInterceptor(chain -> {
                Request req = chain.request();
                boolean first = req.header("Range").startsWith("bytes=0-");
                int status = fault.equals("redirect") ? 302 : fault.equals("stream") ? 200 : 206;
                byte[] body = new byte[first ? fault.equals("short") ? 7 : 262144 : 1];
                return reply(req, status, body).header("Location", "http://10.1.1.2/movie.mp4")
                    .header("Content-Range", first ? fault.equals("offset") ? "bytes 1-262144/262145" :
                        "bytes 0-262143/262145" : "bytes 262144-262144/262145")
                    .header("Content-Encoding", fault.equals("gzip") ? "gzip" : "identity")
                    .header("ETag", !first && fault.equals("changed") ? "\"changed\"" : "\"same\"").build();
            });
            try (CinemaRange invalid = new CinemaRange(BASE, null, broken)) { reject(invalid::open); }
        }
    }

    private static void ignoreInterrupts(CountDownLatch release) {
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(10);
        while (System.nanoTime() < deadline) {
            try {
                if (release.await(1, TimeUnit.SECONDS)) return;
            } catch (InterruptedException ignored) { /* Simulate an uncooperative kernel or NAS. */ }
        }
        throw new AssertionError("test did not release a blocked operation");
    }

    private static FutureTask<Boolean> interruptedRead(CinemaReads.Turn old, Task task) {
        return waitFor(() -> {
            try { task.run(); }
            catch (InterruptedIOException expected) {
                ensure(!old.failed());
                return;
            }
            throw new AssertionError("obsolete read returned data");
        });
    }

    private static void rangeRecovery() throws Exception {
        final int block = 262144, length = block * 5 + 1;
        CountDownLatch entered = new CountDownLatch(2), release = new CountDownLatch(1);
        CountDownLatch left = new CountDownLatch(2);
        ConcurrentLinkedQueue<Call> blocked = new ConcurrentLinkedQueue<>();
        AtomicInteger calls = new AtomicInteger(), failures = new AtomicInteger();
        OkHttpClient.Builder fake = new OkHttpClient.Builder().addInterceptor(chain -> {
            Request req = chain.request();
            int n = calls.incrementAndGet();
            ensure(req.url().toString().equals(BASE + "file") && AUTH.equals(req.header("Authorization")));
            if (n > 1) ensure("\"stable\"".equals(req.header("If-Range")));
            String[] range = req.header("Range").substring(6).split("-");
            int first = Integer.parseInt(range[0]), last = Integer.parseInt(range[1]);
            byte[] body = new byte[last - first + 1];
            body[0] = (byte)(first / block);
            if (n == 3 || n == 4) {
                blocked.add(chain.call());
                entered.countDown();
                try {
                    ignoreInterrupts(release);
                    if (n == 3) throw new java.net.SocketException("old request failed late");
                    body[0] = 99;
                } finally { left.countDown(); }
            }
            if (first == 3 * block && failures.incrementAndGet() <= 2)
                throw new java.net.SocketException("current request failed");
            return reply(req, 206, body).header("ETag", "\"stable\"")
                .header("Content-Range", "bytes " + first + "-" + last + "/" + length).build();
        });
        try (CinemaRange media = new CinemaRange(BASE + "file", AUTH, fake)) {
            ensure(media.open() == length && calls.get() == 2);
            CinemaReads.Turn old = media.reads.current();
            FutureTask<Boolean> sound = interruptedRead(old, () -> old.read(media, block, new byte[1], 0, 1));
            FutureTask<Boolean> picture = interruptedRead(old, () -> old.read(media, block * 2, new byte[1], 0, 1));
            ensure(entered.await(2, TimeUnit.SECONDS));
            media.reads.advance();
            ensure(blocked.size() == 2);
            for (Call call : blocked) ensure(call.isCanceled());
            ensure(sound.get(1, TimeUnit.SECONDS) && picture.get(1, TimeUnit.SECONDS));
            byte[] result = new byte[1];
            // Re-read the very same offsets while BOTH old HTTP workers are still blocked.
            ensure(media.read(block, result, 0, 1) == 1 && result[0] == 1);
            ensure(media.read(2 * block, result, 0, 1) == 1 && result[0] == 2);
            release.countDown();
            ensure(left.await(2, TimeUnit.SECONDS));
            reject(() -> old.read(media, 0, result, 0, 1));
            ensure(media.read(block, result, 0, 1) == 1 && result[0] == 1);
            ensure(media.read(2 * block, result, 0, 1) == 1 && result[0] == 2);
            ensure(calls.get() == 6 && !media.reads.current().failed());
            CinemaReads.Turn current = media.reads.current();
            reject(() -> current.read(media, 3 * block, result, 0, 1));
            ensure(current.failed() && "SocketException".equals(current.failure()));
            reject(() -> current.read(media, 3 * block, result, 0, 1));
            ensure(calls.get() == 8 && failures.get() == 2);
            media.reads.cancel();
            reject(() -> media.read(0, result, 0, 1));
            media.reads.advance();
            ensure(!media.reads.current().failed());
            ensure(media.read(3 * block, result, 0, 1) == 1 && result[0] == 3 && calls.get() == 9);
        } finally { release.countDown(); }

        AtomicInteger tlsCalls = new AtomicInteger();
        try (CinemaRange denied = new CinemaRange(BASE, AUTH, new OkHttpClient.Builder().addInterceptor(chain -> {
            tlsCalls.incrementAndGet();
            throw new javax.net.ssl.SSLHandshakeException("test");
        }))) {
            reject(denied::open);
            ensure(tlsCalls.get() == 1);
        }
    }

    private static void sequentialRanges() throws Exception {
        final int block = 262144, length = 32 * block - 7;
        for (String outcome : new String[]{"ok", "idle", "offline", "changed", "seek", "close"}) {
            CountDownLatch entered = new CountDownLatch(1), release = new CountDownLatch(1);
            CountDownLatch left = new CountDownLatch(1), extra = new CountDownLatch(1);
            ConcurrentLinkedQueue<Call> speculative = new ConcurrentLinkedQueue<>();
            AtomicInteger calls = new AtomicInteger();
            OkHttpClient.Builder fake = new OkHttpClient.Builder().addInterceptor(chain -> {
                Request req = chain.request();
                int n = calls.incrementAndGet();
                String[] range = req.header("Range").substring(6).split("-");
                int start = Integer.parseInt(range[0]), last = Integer.parseInt(range[1]);
                ensure(start % block == 0 && start < length && last == Math.min(length, start + block) - 1);
                ensure(AUTH.equals(req.header("Authorization")) && req.header("Cookie") == null);
                if (n > 1) ensure("\"stable\"".equals(req.header("If-Range")));
                String tag = "\"stable\"";
                byte[] bytes = new byte[last - start + 1];
                bytes[0] = (byte)(start / block);
                if (n == 3) {
                    ensure(start == block);
                    speculative.add(chain.call());
                    entered.countDown();
                    try {
                        ignoreInterrupts(release);
                        if (outcome.equals("offline")) throw new java.net.SocketException("transient");
                        if (outcome.equals("changed")) tag = "\"other\"";
                        if (!outcome.equals("ok") && !outcome.equals("idle")) bytes[0] = 99;
                    } finally { left.countDown(); }
                } else if (n > 3 && start != block) extra.countDown();
                return reply(req, 206, bytes).header("ETag", tag)
                    .header("Content-Range", "bytes " + start + "-" + last + "/" + length).build();
            });
            try (CinemaRange media = new CinemaRange(BASE + "movie", AUTH, fake)) {
                ensure(media.open() == length && calls.get() == 2);
                // This test checks eviction at the 24-block fallback on any JVM.
                // At 32 blocks / 2 s even the maximum 48 blocks cannot cover
                // a 3.4 s lead. Growth with ample heap is exercised separately.
                ensure(media.prepareTv(2000) == 0 && calls.get() == 2);
                CinemaReads.Turn turn = media.reads.current();
                CinemaReads.Input video = media.cursor(), audio = media.cursor();
                byte[] out = new byte[16384];
                // A paused preview can parse a large MP4 index without triggering a third GET.
                for (int i = 0; i < 5; i++) turn.read(video, i * out.length, out, 0, out.length);
                media.playing();
                ensure(turn.read(video, length - 1, out, 0, 2) == 1);
                ensure(turn.read(video, length, out, 0, 1) == -1);
                for (int i = 0; i < 3; i++) turn.read(video, 0, out, 0, out.length);
                // Two independent cursors, a jump, and repeated probes cannot combine into a run.
                turn.read(video, block / 2, out, 0, out.length);
                turn.read(audio, block / 2 + out.length, out, 0, out.length);
                turn.read(video, block / 2 + 2 * out.length, out, 0, out.length);
                ensure(!entered.await(40, TimeUnit.MILLISECONDS) && calls.get() == 2);
                turn.read(video, block / 2 + 3 * out.length, out, 0, out.length);
                ensure(entered.await(2, TimeUnit.SECONDS));
                // The next block is in flight before demand. Another sample need not wait.
                turn.read(video, block / 2 + 4 * out.length, out, 0, out.length);
                if (outcome.equals("idle")) {
                    // Finishing a download must never trigger the next download on its own.
                    release.countDown();
                    ensure(left.await(2, TimeUnit.SECONDS) && !extra.await(80, TimeUnit.MILLISECONDS));
                    ensure(media.read(block, out, 0, 1) == 1 && out[0] == 1 && calls.get() == 3);
                    media.reads.advance();
                    CinemaReads.Input preview = media.cursor();
                    for (int i = 0; i < 4; i++)
                        media.reads.current().read(preview, block + i * out.length, out, 0, out.length);
                    ensure(!extra.await(40, TimeUnit.MILLISECONDS) && calls.get() == 3);
                    continue;
                }
                boolean cancel = outcome.equals("seek") || outcome.equals("close");
                Task read = () -> ensure(turn.read(media, block, out, 0, 1) == 1 && out[0] == 1);
                FutureTask<Boolean> waiter = cancel ? interruptedRead(turn, read) : waitFor(read);
                blocked(waiter);
                ensure(calls.get() == 3);
                if (cancel) {
                    if (outcome.equals("seek")) media.reads.advance();
                    else media.close();
                    ensure(speculative.element().isCanceled() && waiter.get(1, TimeUnit.SECONDS));
                    if (outcome.equals("seek")) {
                        // Even a worker ignoring cancel cannot block the same read in a new turn.
                        ensure(media.read(block, out, 0, 1) == 1 && out[0] == 1);
                    }
                }
                release.countDown();
                ensure(left.await(2, TimeUnit.SECONDS) && waiter.get(2, TimeUnit.SECONDS));
                ensure(!turn.failed() && !extra.await(40, TimeUnit.MILLISECONDS));
                if (outcome.equals("close")) reject(() -> media.read(block, out, 0, 1));
                else ensure(media.read(block, out, 0, 1) == 1 && out[0] == 1);
                ensure(calls.get() == (outcome.equals("ok") || outcome.equals("close") ? 3 : 4));
                if (outcome.equals("ok")) {
                    // The prefetched block shares the same 24-entry LRU, including the tail probe.
                    for (int i = 2; i <= 23; i++) media.read((long)i * block, out, 0, 1);
                    ensure(calls.get() == 25);
                    ensure(media.read(length - 1, out, 0, 1) == 1 && calls.get() == 26);
                }
            } finally { release.countDown(); }
        }
    }

    private static void providerRecovery() throws Exception {
        reject(() -> new CinemaReads.File(Long.MAX_VALUE, 1, (buffer, at) -> 1));
        reject(() -> new CinemaReads.File(0, -1, (buffer, at) -> 1));
        reject(() -> new CinemaReads.File(0, 100, (buffer, at) -> 0));
        CinemaReads reads = new CinemaReads();
        CountDownLatch entered = new CountDownLatch(2), release = new CountDownLatch(1);
        CountDownLatch left = new CountDownLatch(2);
        CinemaReads.File file = new CinemaReads.File(31, 41, (buffer, at) -> {
            ensure(at >= 31 && at + buffer.length <= 72);
            if (at == 31 || at == 32) {
                entered.countDown();
                ignoreInterrupts(release);
                buffer[0] = 99;
                left.countDown();
            } else buffer[0] = (byte)at;
            return buffer.length;
        });
        try {
            CinemaReads.Turn old = reads.current();
            byte[] reused = new byte[4];
            FutureTask<Boolean> audio = interruptedRead(old, () -> old.read(file, 0, reused, 0, 1));
            FutureTask<Boolean> video = interruptedRead(old, () -> old.read(file, 1, reused, 1, 1));
            ensure(entered.await(2, TimeUnit.SECONDS));
            reads.cancel();
            ensure(audio.get(1, TimeUnit.SECONDS) && video.get(1, TimeUnit.SECONDS));
            reads.advance();
            ensure(reads.current().read(file, 39, reused, 1, 3) == 2);
            ensure(reads.current().read(file, 41, reused, 0, 0) == 0);
            ensure(reads.current().read(file, 41, reused, 0, 1) == -1);
            // A second source should continue to make progress even if two old preads never return.
            CinemaReads next = new CinemaReads();
            FutureTask<Boolean> parallel = waitFor(() -> {
                byte[] other = new byte[1];
                for (int i = 0; i < 100; i++) ensure(next.current().read(file, 9, other, 0, 1) == 1);
            });
            for (int i = 0; i < 100; i++) ensure(next.current().read(file, 7, reused, 0, 1) == 1);
            ensure(parallel.get(2, TimeUnit.SECONDS));
            release.countDown();
            ensure(left.await(2, TimeUnit.SECONDS) && reused[0] == 38 && reused[1] == 70);
        } finally { release.countDown(); }

        ThreadPoolExecutor pool = CinemaReads.readWorkers("test bounded reads", 2);
        CountDownLatch finish = new CountDownLatch(1);
        try {
            CinemaReads.Turn turn = new CinemaReads().current();
            reject(() -> turn.run(pool, 100, () -> { ignoreInterrupts(finish); return 0; }));
            ensure(new CinemaReads().current().run(pool, 1000, () -> 42) == 42);
            reject(() -> turn.run(pool, 100, () -> { ignoreInterrupts(finish); return 0; }));
            reject(() -> turn.run(pool, 1000, () -> 0));
            ensure(pool.getLargestPoolSize() == 2 && pool.getQueue().isEmpty());
        } finally {
            finish.countDown();
            pool.shutdown();
            ensure(pool.awaitTermination(2, TimeUnit.SECONDS));
        }
    }

    private static void sharedRangeClose() throws Exception {
        CountDownLatch first = new CountDownLatch(1), second = new CountDownLatch(1);
        CountDownLatch release = new CountDownLatch(1);
        AtomicInteger calls = new AtomicInteger();
        OkHttpClient.Builder fake = new OkHttpClient.Builder().addInterceptor(chain -> {
            Request req = chain.request();
            calls.incrementAndGet();
            String[] span = req.header("Range").substring(6).split("-");
            int start = Integer.parseInt(span[0]), end = Integer.parseInt(span[1]);
            if (start == 262144) {
                first.countDown();
                ignoreInterrupts(release);
            }
            return reply(req, 206, new byte[end - start + 1])
                .header("Content-Range", "bytes " + start + "-" + end + "/524289").build();
        });
        try (CinemaRange source = new CinemaRange(BASE, null, fake)) {
            ensure(source.open() == 524289);
            CinemaReads.Turn turn = source.reads.current();
            FutureTask<Boolean> video = interruptedRead(turn, () -> turn.read(source, 262144, new byte[1], 0, 1));
            ensure(first.await(2, TimeUnit.SECONDS));
            FutureTask<Boolean> audio = interruptedRead(turn, () -> {
                second.countDown();
                turn.read(source, 262145, new byte[1], 0, 1);
            });
            ensure(second.await(2, TimeUnit.SECONDS));
            blocked(audio);
            source.close();
            ensure(video.get(1, TimeUnit.SECONDS) && audio.get(1, TimeUnit.SECONDS));
            ensure(calls.get() == 3); // Two probe blocks, one shared transfer.
        } finally { release.countDown(); }
    }

    private static String davItem(String href, boolean folder) {
        return "<d:response><d:href>" + href + "</d:href><d:propstat><d:prop><d:resourcetype>" +
            (folder ? "<d:collection/>" : "") + "</d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status>" +
            "</d:propstat></d:response>";
    }

    private static String escape(String text) {
        return text.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;");
    }

    private static String resource(String url, String options) {
        return "<res protocolInfo=\"http-get:*:video/mp4:" + options + "\">" + url + "</res>";
    }

    private static void resources(CinemaDirectory.Server server, String soap, String didl) throws Exception {
        String stream = resource("/stream.mp4", "DLNA.ORG_OP=00;DLNA.ORG_CI=0");
        String seek = resource("/bytes.mp4", "DLNA.ORG_OP=01");
        String choices = "<DIDL-Lite><item>" + stream + seek + "</item><item>" +
            resource("/converted.mp4", "DLNA.ORG_OP=11;DLNA.ORG_CI=1") +
            resource("/original.mp4", "DLNA.ORG_PN=AVC;dlna.org_ci=0; DLNA.ORG_OP=01") + "</item><item>" +
            resource("/time.mp4", "DLNA.ORG_OP=10") + resource("/unknown.mp4", "*") +
            resource("http://10.0.0.7/foreign.mp4", "DLNA.ORG_OP=01") +
            resource("http://user:pass@192.168.1.8/credential.mp4", "DLNA.ORG_OP=01") + "</item></DIDL-Lite>";
        CinemaDirectory.Page ranked = CinemaDirectory.browse(server, soap.replace(escape(didl), escape(choices)), 0);
        ensure(ranked.items.size() == 3 && ranked.next == 3);
        ensure(ranked.items.get(0).url.encodedPath().equals("/bytes.mp4"));
        ensure(ranked.items.get(1).url.encodedPath().equals("/original.mp4"));
        ensure(ranked.items.get(2).url.encodedPath().equals("/unknown.mp4"));
        HttpUrl secure = HttpUrl.get(BASE.replace("http:", "https:"));
        CinemaDirectory.Server tls = new CinemaDirectory.Server("TLS", server.service, secure, secure);
        choices = "<DIDL-Lite><item>" + resource(BASE + "downgrade.mp4", "DLNA.ORG_OP=01") + stream +
            "</item></DIDL-Lite>";
        ranked = CinemaDirectory.browse(tls, soap.replace(escape(didl), escape(choices)), 0);
        ensure(ranked.items.size() == 1 && ranked.items.get(0).url.isHttps() &&
            ranked.items.get(0).url.encodedPath().equals("/stream.mp4"));
    }

    private static void listings() throws Exception {
        String ssdp = "HTTP/1.1 200 OK\r\nST: " + CinemaDirectory.SERVER + "1\r\nLOCATION: " + BASE + "root.xml\r\n\r\n";
        HttpUrl location = CinemaDirectory.announcement(ssdp, "192.168.1.8");
        ensure(location != null && location.encodedPath().equals("/root.xml"));
        ensure(CinemaDirectory.announcement(ssdp, "192.168.1.9") == null);
        ensure(CinemaDirectory.announcement(ssdp.replace("MediaServer", "MediaRenderer"), "192.168.1.8") == null);
        String dav = "<d:multistatus xmlns:d=\"DAV:\">" + davItem("/dav/", true) +
            davItem("/dav/%E7%94%B5%E5%BD%B1.mp4", false) + davItem("shows", true) +
            davItem("/other/a.mp4", false) + davItem("/dav/no.txt", false) +
            davItem("http://192.168.1.8:8091/dav/elsewhere.mp4", false) +
            davItem("http://10.0.0.2/dav/elsewhere.mp4", false) + "</d:multistatus>";
        HttpUrl root = HttpUrl.get(BASE + "dav/");
        try (CinemaNetwork denied = new CinemaNetwork(new OkHttpClient.Builder().addInterceptor(chain ->
            reply(chain.request(), 401, new byte[0]).build()))) {
            reject(() -> denied.dav(root, AUTH, root));
        }
        String service = "urn:schemas-upnp-org:service:ContentDirectory:1";
        String device = "<root><device><deviceType>" + CinemaDirectory.SERVER + "1</deviceType>" +
            "<friendlyName>NAS</friendlyName><serviceList><service><serviceType>" + service +
            "</serviceType><controlURL>/control</controlURL></service></serviceList></device></root>";
        String didl = "<DIDL-Lite xmlns:dc=\"urn:test\"><container id=\"a&amp;b\"><dc:title>视频</dc:title></container>" +
            "<item><dc:title>片名</dc:title><res protocolInfo=\"http-get:*:video/mp4:*\">" +
            "http://192.168.1.8:9000/media?id=5</res></item>" +
            "<item><res protocolInfo=\"http-get:*:video/mp4:*\">http://10.1.1.2/a.mp4</res></item></DIDL-Lite>";
        String soap = "<s:Envelope xmlns:s=\"urn:soap\"><s:Body><BrowseResponse><Result>" + escape(didl) +
            "</Result><NumberReturned>3</NumberReturned><TotalMatches>10</TotalMatches></BrowseResponse></s:Body></s:Envelope>";
        AtomicInteger count = new AtomicInteger();
        OkHttpClient.Builder fake = new OkHttpClient.Builder().addInterceptor(chain -> {
            Request req = chain.request();
            count.incrementAndGet();
            if (req.method().equals("PROPFIND")) {
                ensure("1".equals(req.header("Depth")) && AUTH.equals(req.header("Authorization")));
                return reply(req, 207, dav.getBytes(StandardCharsets.UTF_8)).build();
            }
            ensure(req.header("Authorization") == null);
            if (req.method().equals("POST")) {
                ensure(req.url().encodedPath().equals("/control"));
                ensure(("\"" + service + "#Browse\"").equals(req.header("SOAPAction")));
                Buffer payload = new Buffer();
                req.body().writeTo(payload);
                ensure(payload.readUtf8().contains("<ObjectID>a&amp;b</ObjectID>"));
                return reply(req, 200, soap.getBytes(StandardCharsets.UTF_8)).build();
            }
            return reply(req, 200, device.getBytes(StandardCharsets.UTF_8)).build();
        });
        try (CinemaNetwork browser = new CinemaNetwork(fake)) {
            CinemaDirectory.Page page = browser.dav(root, AUTH, root);
            ensure(page.items.size() == 2 && page.items.get(0).folder);
            ensure(page.items.get(0).url.encodedPath().equals("/dav/shows/"));
            ensure(page.items.get(1).title.equals("电影.mp4"));
            reject(() -> browser.dav(root, AUTH, HttpUrl.get("http://10.0.0.1/dav/")));
            CinemaDirectory.Server server = browser.describe(location);
            CinemaDirectory.Page videos = browser.browse(server, "a&b", 0);
            ensure(count.get() == 3 && videos.items.size() == 2 && videos.next == 3);
            ensure(videos.items.get(0).id.equals("a&b") && videos.items.get(1).url.port() == 9000);
            ensure(videos.items.get(1).title.equals("片名"));
            resources(server, soap, didl);
            reject(() -> CinemaDirectory.describe(location, device.replace("/control", "http://10.0.0.1/control")));
            String declaration = "<!DOCTYPE d [<!ENTITY test 'ignored'>]>";
            reject(() -> CinemaDirectory.dav(root, declaration + dav));
            reject(() -> CinemaDirectory.browse(server, soap.replace(escape(didl), escape(declaration + didl)), 0));
            StringBuilder deep = new StringBuilder();
            for (int i = 0; i < 32; i++) deep.append("<x>");
            for (int i = 0; i < 32; i++) deep.append("</x>");
            reject(() -> CinemaDirectory.dav(root, dav.replace("</d:multistatus>", deep + "</d:multistatus>")));
            StringBuilder wide = new StringBuilder("<multistatus>");
            for (int i = 0; i < 12000; i++) wide.append("<entry/>");
            for (String oversized : new String[]{wide.append("</multistatus>").toString(),
                new String(new char[CinemaDirectory.LIMIT + 1])}) {
                try { CinemaDirectory.dav(root, oversized); throw new AssertionError("accepted oversized XML"); }
                catch (CinemaDirectory.TooLarge expected) { checks++; }
            }
        }
    }

    public static void main(String[] args) throws Exception {
        samples();
        timeline();
        videoInput();
        ranges();
        tvRanges();
        rangeRecovery();
        sequentialRanges();
        sharedRangeClose();
        providerRecovery();
        listings();
        System.out.println("Android cinema offline checks passed (" + checks + " assertions)");
    }
}
