package lan.nearcast;

import java.io.IOException;
import java.nio.ByteBuffer;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicInteger;
import javax.net.ssl.SSLHandshakeException;
import javax.net.ssl.SSLPeerUnverifiedException;
import okhttp3.HttpUrl;
import okhttp3.OkHttpClient;
import okhttp3.Protocol;
import okhttp3.Response;
import okhttp3.ResponseBody;
import okio.Buffer;

/** Run with the compiled app classes, android.jar and OkHttp dependencies on a host JVM.
 *  No Android methods are called. Every request ends in an application interceptor. */
public final class CinemaPickerChecks {
    private static final String BASE = "https://192.168.1.8:8090/dav/";
    private static final HttpUrl ROOT = HttpUrl.get(BASE + "?token=secret");
    private static int checks;

    private static void check(boolean ok) {
        if (!ok) throw new AssertionError("picker check " + (checks + 1));
        checks++;
    }

    private static void problem(int status, ResponseBody body, String hint) throws Exception {
        AtomicInteger requests = new AtomicInteger();
        OkHttpClient.Builder fake = new OkHttpClient.Builder().addInterceptor(chain -> {
            check(requests.incrementAndGet() == 1 && chain.request().url().equals(ROOT));
            check("no-store".equals(chain.request().header("Cache-Control")));
            return new Response.Builder().protocol(Protocol.HTTP_1_1).request(chain.request())
                .code(status).message("secret").header("Location", BASE + "secret/").body(body).build();
        });
        try (CinemaNetwork client = new CinemaNetwork(fake)) {
            client.dav(ROOT, null, ROOT);
            throw new AssertionError("unexpected successful directory");
        } catch (IOException failure) {
            String message = CinemaNetworkPicker.directoryProblem(failure, true);
            check(message.contains(hint) && !message.contains("secret") && !message.contains(ROOT.host()));
            check(requests.get() == 1);
        }
    }

    private static void errors() throws Exception {
        for (int status : new int[]{401, 403, 404, 301, 302, 307, 308}) {
            problem(status, ResponseBody.create("secret", null), status < 400 ? "阻止" : String.valueOf(status));
        }
        problem(405, ResponseBody.create("secret", null), "PROPFIND");
        byte[] oversized = new byte[CinemaDirectory.LIMIT + 1];
        problem(207, ResponseBody.create(oversized, null), "子目录");
        problem(207, ResponseBody.create(new Buffer().write(oversized), null, -1), "子目录");
        StringBuilder many = new StringBuilder("<multistatus>");
        for (int i = 0; i < 12000; i++) many.append("<x/>");
        problem(207, ResponseBody.create(many.append("</multistatus>").toString(), null), "子目录");
        for (IOException error : new IOException[]{new SSLHandshakeException("secret"),
            new SSLPeerUnverifiedException("secret")}) {
            String hint = CinemaNetworkPicker.directoryProblem(error, true);
            check(hint.contains("证书") && !hint.contains("secret"));
        }
        check(CinemaNetworkPicker.retryAddress(ROOT).equals(BASE));
        check(CinemaNetworkPicker.retryAddress(HttpUrl.get(
            "https://name:secret@192.168.1.8:8090/dav/a%20b/?token=secret#secret")).equals(BASE + "a%20b/"));
    }

    private static void navigation() {
        CinemaNetworkPicker.Location dav = new CinemaNetworkPicker.Location("DAV", ROOT, null);
        dav.slice(80);
        dav.row = 19;
        dav.restore(120);
        check(dav.current.number() == 3 && dav.current.page == 80 && dav.row == 19);
        dav.restore(85);
        check(dav.current.number() == 3 && dav.row == 4);
        dav.restore(0);
        check(dav.current.number() == 1 && dav.row == 0);

        CinemaNetworkPicker.Location dlna = new CinemaNetworkPicker.Location("DLNA", null, "0");
        dlna.next(17);
        dlna.next(34);
        dlna.slice(40);
        dlna.row = 12;
        dlna.restore(60);
        check(dlna.current.number() == 4 && dlna.row == 12);
        dlna.next(94);
        check(dlna.current.number() == 5 && dlna.row == 0);
        // Looking up the previous offset before loading must not change the current page.
        check(dlna.previousOffset() == 34 && dlna.current.number() == 5 && dlna.current.offset == 94);
        dlna.rewind();
        check(dlna.current.number() == 4 && dlna.current.page == 40);
        dlna.slice(0);
        check(dlna.previousOffset() == 17 && dlna.current.number() == 3);
        dlna.rewind();
        dlna.next(20);
        check(dlna.previousOffset() == 17 && dlna.current.number() == 3);
        dlna.rewind();
        dlna.rewind();
        check(dlna.current.number() == 1 && dlna.current.offset == 0);
    }

    private static FutureTask<Boolean> waitForSong(SongFlow flow, long at, boolean end) throws Exception {
        FutureTask<Boolean> job = new FutureTask<>(() -> {
            try { flow.await(at, end); return true; }
            catch (InterruptedException cancelled) { return false; }
        });
        Thread thread = new Thread(job);
        thread.setDaemon(true);
        thread.start();
        try { job.get(50, TimeUnit.MILLISECONDS); throw new AssertionError("song advanced without ack"); }
        catch (TimeoutException blocked) { checks++; }
        return job;
    }

    private static void song() throws Exception {
        check(SongPlayer.songType("audio/raw") && SongPlayer.songType("audio/mpeg"));
        check(SongPlayer.songType("audio/mp4a-latm") && SongPlayer.songType("audio/flac"));
        check(!SongPlayer.songType("video/avc") && !SongPlayer.songType("audio/unknown"));
        SongFlow run = new SongFlow(1, 1123, 2000);
        long begin = System.nanoTime();
        for (int i = 0; i < SongFlow.WINDOW; i++) run.await(1123 + 40 * i, false);
        check(System.nanoTime() - begin >= (SongFlow.WINDOW - 1) * 40_000_000L);
        // Only the matching epoch gets an ack. Cancel a seek while its window is full.
        FutureTask<Boolean> next = waitForSong(run, 1123 + SongFlow.WINDOW * 40, false);
        run.ack();
        check(next.get(2, TimeUnit.SECONDS));
        next = waitForSong(run, 1123 + (SongFlow.WINDOW + 1) * 40, false);
        run.cancel();
        check(!next.get(2, TimeUnit.SECONDS));
        SongFlow tail = new SongFlow(3, 1997, 2000);
        tail.ack(); // A premature ack cannot grant extra credit.
        tail.await(1997, false);
        run.ack(); // A late ack cannot drain the new play.
        next = waitForSong(tail, 2000, true);
        tail.ack();
        check(next.get(2, TimeUnit.SECONDS));
        tail.cancel();
    }

    private static void songGaps() throws Exception {
        AtomicInteger packets = new AtomicInteger();
        CinemaPcm.Sink sink = (at, pcm) -> packets.incrementAndGet();
        // Declared duration much larger than the actual decodable samples.
        CinemaPcm truncated = new CinemaPcm(48000, 2, 0, 86400000, true, sink);
        truncated.append(0, ByteBuffer.allocate(48000 * 4));
        int before = packets.get();
        try { truncated.finish(); throw new AssertionError("padded a truncated song"); }
        catch (CinemaPcm.SongGap expected) { check(packets.get() == before); }

        for (long nextUs : new long[]{8_001_000, 3_900_000}) {
            CinemaPcm jump = new CinemaPcm(44100, 1, 5000, 20000, true, sink);
            jump.append(5_000_000, ByteBuffer.allocate(44100 * 2));
            before = packets.get();
            try {
                jump.append(nextUs, ByteBuffer.allocate(2));
                throw new AssertionError("accepted a song PTS jump");
            } catch (CinemaPcm.SongGap expected) { check(packets.get() == before); }
        }
        // Exact two-second gap and tail are allowed. Movies retain their own gap policy.
        packets.set(0);
        CinemaPcm allowed = new CinemaPcm(48000, 2, 0, 6000, true, sink);
        allowed.append(0, ByteBuffer.allocate(48000 * 4));
        allowed.append(3_000_000, ByteBuffer.allocate(48000 * 4));
        allowed.finish();
        check(packets.get() == 150);
        packets.set(0);
        CinemaPcm movie = new CinemaPcm(48000, 2, 0, 8000, sink);
        movie.append(0, ByteBuffer.allocate(4));
        movie.append(4_000_000, ByteBuffer.allocate(4));
        movie.finish();
        check(packets.get() == 200);
    }

    public static void main(String[] args) throws Exception {
        errors();
        navigation();
        song();
        songGaps();
        System.out.println("Offline picker checks passed (" + checks + " assertions)");
    }
}
