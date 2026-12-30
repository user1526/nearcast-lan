package lan.nearcast;

import java.io.BufferedReader;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.Proxy;
import java.nio.charset.StandardCharsets;
import java.security.cert.CertificateException;
import java.security.cert.CertificateFactory;
import java.security.cert.X509Certificate;
import java.util.Arrays;
import java.util.Base64;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Protocol;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;
import okhttp3.WebSocket;
import okhttp3.WebSocketListener;
import org.json.JSONObject;

/** Exercises the actual HTTPS, proxy, sender and vault policy with no Android system permissions. */
public final class GatewayChecks {
    private final OkHttpClient browser = new OkHttpClient.Builder().proxy(Proxy.NO_PROXY)
        .followRedirects(false).retryOnConnectionFailure(false).build();
    private static final MediaType JSON = MediaType.get("application/json");
    private static final RequestBody EMPTY = RequestBody.create(new byte[0], null);
    private String page, cookie;
    private final LinkedBlockingQueue<Boolean> screen = new LinkedBlockingQueue<>();

    private static void expect(boolean yes, String message) {
        if (!yes) throw new AssertionError(message);
    }

    private static final class Memory implements DeviceCookie.Store {
        volatile String record;
        public String read() { return record; }
        public void write(String value) { record = value; }

        DeviceCookie.Store handle() {
            // Mirror distinct RoomTrust.record() wrappers sharing the same encrypted store lock.
            return new DeviceCookie.Store() {
                public Object lock() { return Memory.this; }
                public String read() {
                    expect(Thread.holdsLock(lock()), "credential read outside transaction");
                    return record;
                }
                public void write(String value) {
                    expect(Thread.holdsLock(lock()), "credential write outside transaction");
                    record = value;
                }
            };
        }
    }

    private static void concurrentAuthorizations(String origin) throws Exception {
        Memory vault = new Memory();
        String name = DeviceCookie.cookieName(origin) + "=";
        String a = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ";
        String b = "bcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQR";
        String flags = "; Path=/api/; Secure; HttpOnly; SameSite=Strict; Max-Age=300";
        vault.record = a + " " + (System.currentTimeMillis() + 200_000);
        DeviceCookie receiver = new DeviceCookie(origin, vault.handle());
        DeviceCookie sender = new DeviceCookie(origin, vault.handle());
        String sent = sender.header("/api/device");
        expect((name + a).equals(sent), "old sender request");
        Response.Builder response = new Response.Builder().protocol(Protocol.HTTP_1_1)
            .request(new Request.Builder().url(origin + "/api/device/remember?permanent=1").build())
            .code(204).message("OK");
        receiver.update("/api/device/remember?permanent=1", sent, response
            .header("X-Nearcast-Device", "permanent").header("Set-Cookie", name + b + flags).build());
        String promoted = b + " " + Long.MAX_VALUE;
        expect(promoted.equals(vault.record), "new permanent credential");
        sender.forgetIfUnchanged(sent); // stillRemembered() returns false for the old credential
        sender.update("/api/device", sent, response.code(401).build());
        sender.update("/api/device", sent, response.code(204).header("X-Nearcast-Device", "clear")
            .header("Set-Cookie", name + flags).build());
        receiver.update("/api/device/remember", sent, response.header("X-Nearcast-Device", "month")
            .header("Set-Cookie", name + a + flags).build());
        sender.update("/api/join", null, response.build());
        sender.migrate(name + a);
        expect(promoted.equals(vault.record) && (name + b).equals(sender.header("/api/info")),
            "a stale response changed a new credential");
        sender.forgetIfUnchanged(name + b);
        expect(vault.record == null && receiver.header("/api/device") == null, "peer retained revoked secret");
        System.out.println("PASS cross-instance preflight, revocation and stale credential rotation");
    }

    private static void cookiePolicy(String origin) throws Exception {
        Memory store = new Memory();
        DeviceCookie device = new DeviceCookie(origin, store);
        String key = DeviceCookie.cookieName(origin);
        String otherOrigin = "https://10.255.255.254:4777";
        expect(device.matches(origin) && !device.matches(otherOrigin), "credential origin binding");
        String secret = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ";
        String pair = key + "=" + secret;
        String flags = "; Path=/api/; Secure; HttpOnly; SameSite=Strict; Max-Age=300";
        Response.Builder response = new Response.Builder().protocol(Protocol.HTTP_1_1)
            .request(new Request.Builder().url(origin + "/api/join").build()).code(200).message("OK");
        try {
            device.update("/api/join", null, response.header("Set-Cookie", pair + flags).build().newBuilder()
                .request(new Request.Builder().url(otherOrigin + "/api/join").build()).build());
            throw new AssertionError("foreign device cookie accepted");
        } catch (IOException expected) { expect(store.record == null, "foreign cookie persisted"); }
        for (String invalid : new String[]{
                pair + flags.replace("Secure;", ""), pair + flags.replace("HttpOnly;", ""),
                pair + flags.replace("/api/", "/"), pair + flags.replace("Max-Age=300", ""),
                pair + flags + "; Domain=example.org", "wrong=" + secret + flags, key + "=xyz" + flags}) {
            try {
                device.update("/api/join", null, response.header("Set-Cookie", invalid).build());
                throw new AssertionError("malformed device cookie persisted");
            } catch (IOException expected) { expect(store.record == null, "corrupt cookie record"); }
        }
        device.update("/api/join", null, response.header("Set-Cookie", pair + flags).build());
        expect(pair.equals(device.header("/api/device")) && !store.record.endsWith(" " + Long.MAX_VALUE),
            "legacy month expiry");
        expect(device.header("/api/audio/uploads") == null && device.header("/ws") == null,
            "device credential on a non-device API");
        device.forgetIfUnchanged("other");
        expect(store.record != null, "stale reply erased an updated credential");
        store.record = secret + " 1";
        device = new DeviceCookie(origin, store);
        expect(device.header("/api/info") == null && store.record == null, "expired authorization persisted");
        device.migrate("unrelated=old; " + pair);
        expect(pair.equals(device.header("/api/info")), "old system-trusted connection migration");
        System.out.println("PASS device cookie origin, scope, expiry and legacy import");
    }

    private static void verify(RoomHttp room, JSONObject test) throws Exception {
        byte[] leaf;
        try {
            room.probe();
            throw new AssertionError("unknown CA accepted without confirmation");
        } catch (RoomTls.Challenge challenge) {
            expect(challenge.previous == null && room.verifiedLeaf() == null, "first use");
            leaf = challenge.presented;
            expect(test.getString("fingerprint").equals(RoomTls.fingerprint(leaf)), "wrong leaf fingerprint");
        }
        expect(room.probe(leaf) && room.nativeSync, "verified retry or nativeSync");
        expect(Arrays.equals(leaf, room.verifiedLeaf()), "leaf persistence");
        try (RoomHttp second = new RoomHttp(room.origin)) {
            byte[] other = Base64.getDecoder().decode(test.getString("other"));
            try {
                second.probe(other);
                throw new AssertionError("different certificate accepted");
            } catch (RoomTls.Challenge changed) {
                expect(Arrays.equals(changed.previous, other) && Arrays.equals(changed.presented, leaf)
                    && second.verifiedLeaf() == null, "changed certificate state");
            }
        }
        X509Certificate certificate = (X509Certificate) CertificateFactory.getInstance("X.509")
            .generateCertificate(new ByteArrayInputStream(leaf));
        RoomTls wrong = new RoomTls("https://10.255.255.254:4777", leaf);
        try {
            wrong.checkServerTrusted(new X509Certificate[]{certificate}, "RSA");
            throw new AssertionError("wrong IP accepted");
        } catch (CertificateException expected) { expect(wrong.challenge() == null, "IP override offered"); }
        System.out.println("PASS untrusted first contact, host fingerprint, exact leaf retry, change and IP rejection");
    }

    private Request.Builder fromPage(String path) {
        return new Request.Builder().url(page + path).header("Cookie", cookie).header("Origin", page)
            .header("X-Nearcast", "1").header("Sec-Fetch-Site", "same-origin");
    }

    private Response request(Request.Builder builder, int expected) throws IOException {
        Request req = builder.build();
        Response result = browser.newCall(req).execute();
        if (result.code() != expected || result.header("Set-Cookie") != null || result.header("X-Nearcast-Device") != null) {
            result.close();
            throw new AssertionError("unexpected response " + result.code() + " on " + req.method());
        }
        return result;
    }

    private JSONObject json(Request.Builder builder, int code) throws Exception {
        try (Response result = request(builder, code)) { return new JSONObject(result.body().string()); }
    }

    private void policy() throws Exception {
        RequestBody body = RequestBody.create("{}", JSON);
        for (Request.Builder denied : new Request.Builder[]{
                fromPage("/api/info").removeHeader("Cookie"), fromPage("/api/info").header("Cookie", cookie + "x"),
                fromPage("/api/info").header("Cookie", cookie + "; " + cookie),
                fromPage("/api/info").header("Host", "localhost"), fromPage("/api/info").header("Origin", "null"),
                fromPage("/api/info").header("Sec-Fetch-Site", "cross-site"),
                fromPage("/api/info").header("Service-Worker", "script"),
                fromPage("/api/info").removeHeader("X-Nearcast"), fromPage("/api/info?local=1"),
                fromPage("/api/join").post(body).removeHeader("Origin"),
                fromPage("/api/join").post(body).header("Origin", "http://127.0.0.1"),
                fromPage("/ws?query=1"), fromPage("/ws"), fromPage("/api/unknown"),
                fromPage("/app.js"), fromPage("/")}) request(denied, 403).close();
        System.out.println("PASS exact Host, Origin, capability, method and endpoint controls");
    }

    private void awaitScreen(boolean expected) throws Exception {
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(4);
        while (System.nanoTime() < deadline) {
            Boolean present = screen.poll(100, TimeUnit.MILLISECONDS);
            if (present != null && present == expected) return;
        }
        throw new AssertionError(expected ? "receiver missed sender start" : "receiver missed sender leave");
    }

    private void sendAndReceive(RoomHttp room, String code, Memory storage, int period) throws Exception {
        CountDownLatch ready = new CountDownLatch(1);
        AtomicReference<String> error = new AtomicReference<>();
        ShareSpec spec = new ShareSpec(room.origin, code, "native sender", true, new int[4], new int[0], new String[0], true);
        RoomLink.Events callbacks = new RoomLink.Events() {
            public void ready() { ready.countDown(); }
            public void stopped(String reason) { error.set(reason); ready.countDown(); }
            public void trackEnded(LiveTrack track) {}
        };
        try {
            new RoomLink(spec, callbacks);
            throw new AssertionError("unpinned sender accepted");
        } catch (IllegalArgumentException expected) {}
        RoomLink link = new RoomLink(spec, false, room.verifiedLeaf(), callbacks);
        String before = storage.record;
        screen.clear();
        try {
            link.open(new DeviceCookie(room.origin, storage), period);
            expect(ready.await(6, TimeUnit.SECONDS) && error.get() == null && link.canSendFrame(),
                "sender was unable to start a secured screen relay: " + error.get());
            if (code.isEmpty()) expect(before != null && before.equals(storage.record), "restore rotated device authorization");
            else if (period == 0) expect(storage.record == null, "one-time sender persisted");
            else expect(storage.record != null && storage.record.endsWith(" " + Long.MAX_VALUE) == (period == 2),
                "sender credential duration");
            awaitScreen(true);
        } finally { link.stop("test finished"); }
        awaitScreen(false);
    }

    private WebSocket openSocket(String token) throws Exception {
        CountDownLatch hello = new CountDownLatch(1);
        AtomicReference<Throwable> error = new AtomicReference<>();
        String command = new JSONObject().put("type", "session.hello").put("version", 3).put("token", token).toString();
        WebSocket socket = browser.newWebSocket(fromPage("/ws").removeHeader("X-Nearcast").build(),
            new WebSocketListener() {
                @Override public void onOpen(WebSocket channel, Response response) { channel.send(command); }
                @Override public void onMessage(WebSocket channel, String data) {
                    JSONObject event = new JSONObject(data);
                    if ("room.state".equals(event.optString("type"))) {
                        screen.offer(!event.getJSONObject("room").isNull("screenOwnerId"));
                        hello.countDown();
                    }
                }
                @Override public void onFailure(WebSocket channel, Throwable failure, Response response) {
                    error.set(failure);
                    hello.countDown();
                }
            });
        expect(hello.await(6, TimeUnit.SECONDS) && error.get() == null, "secure WebSocket did not return room.state");
        return socket;
    }

    private void transfer(RoomHttp room, String token) throws Exception {
        byte[] sample = new byte[140023];
        for (int i = 0; i < sample.length; i++) sample[i] = (byte)(i * 7 + 3);
        String bearer = "Bearer " + token;
        JSONObject file = json(fromPage("/api/files?name=voice.wav").header("Authorization", bearer)
            .post(RequestBody.create(sample, MediaType.get("audio/wav"))), 201);
        String id = file.getString("id");
        try (Response received = request(fromPage("/api/files/" + id).header("Authorization", bearer), 200)) {
            expect(Arrays.equals(received.body().bytes(), sample), "browser download corruption");
        }
        ByteArrayOutputStream saved = new ByteArrayOutputStream();
        room.download(new RoomHttp.Download(file.put("token", token).put("segmented", false)),
            new RoomHttp.Destination() {
                public OutputStream open() { return saved; }
                public void progress(int amount) {}
            });
        expect(Arrays.equals(saved.toByteArray(), sample), "native direct download corruption");
        String path = json(fromPage("/api/audio/" + id + "/lease").header("Authorization", bearer).post(EMPTY), 200)
            .getString("url");
        try (Response read = request(fromPage(path).removeHeader("X-Nearcast").removeHeader("Origin")
                .header("Range", "bytes=200-1999"), 206)) {
            expect("bytes 200-1999/140023".equals(read.header("Content-Range")), "range header");
            expect(Arrays.equals(read.body().bytes(), Arrays.copyOfRange(sample, 200, 2000)), "range content");
        }
        System.out.println("PASS authenticated upload, web and native downloads, media lease and byte range");
    }

    private void exercise(JSONObject metadata) throws Exception {
        String origin = metadata.getString("origin");
        String code = metadata.getString("code");
        Memory store = new Memory();
        Memory sender = new Memory();
        cookiePolicy(origin);
        concurrentAuthorizations(origin);
        try (RoomHttp room = new RoomHttp(origin)) {
            verify(room, metadata);
            try (RoomGateway gateway = new RoomGateway(room, new DeviceCookie(origin, store))) {
                page = room.pageOrigin();
                cookie = gateway.sessionCookie().split(";", 2)[0];
                expect(page.startsWith("http://127.0.0.1:") && room.document(page + "/") &&
                    !room.document(origin) && !room.resource(origin + "/api/info"), "local document isolation");
                policy();
                JSONObject before = json(fromPage("/api/info").removeHeader("Origin"), 200);
                expect(before.getBoolean("tls") && before.getBoolean("canRememberPermanently") &&
                    before.getBoolean("nativeSync") && before.getBoolean("musicSync") &&
                    !before.has("macMusic") && origin.equals(before.getString("publicOrigin")) &&
                    !before.has("code") && !before.has("certificate") && !before.has("leafFingerprint"), "metadata");
                JSONObject identity = new JSONObject().put("name", "Android test").put("kind", "phone");
                JSONObject join = new JSONObject(identity.toString()).put("code", code)
                    .put("remember", true).put("permanent", true);
                JSONObject session = json(fromPage("/api/join").post(RequestBody.create(join.toString(), JSON)), 200);
                expect(store.record != null && store.record.endsWith(" " + Long.MAX_VALUE), "permanent enrollment");
                JSONObject info = json(fromPage("/api/info"), 200);
                expect(info.getBoolean("permanent") && info.getBoolean("remembered"), "remembered metadata");
                JSONObject restored = json(fromPage("/api/device").post(RequestBody.create(identity.toString(), JSON)), 200);
                String token = restored.getString("token");
                expect(!session.getString("token").equals(token), "ticket must rotate");
                WebSocket socket = openSocket(token);
                try {
                    sendAndReceive(room, code, sender, 0);
                    sendAndReceive(room, code, sender, 1);
                    sendAndReceive(room, "", sender, 0);
                    sendAndReceive(room, code, sender, 2);
                    expect(!store.record.equals(sender.record), "separate sender and receiver identities");
                    sendAndReceive(room, "", sender, 0);
                    System.out.println("PASS sender one-time, month and permanent HTTPS pairing and restore");
                    String receiver = store.record;
                    sendAndReceive(room, "", store, 0);
                    sendAndReceive(room, "", store, 0);
                    expect(receiver.equals(store.record) && json(fromPage("/api/info"), 200).getBoolean("permanent"),
                        "sender leave revoked active receiver authorization");
                    System.out.println("PASS same credential simultaneous receiver and sender REST + WSS, stop and resume");
                    transfer(room, token);
                    request(fromPage("/api/device/remember").header("Authorization", "Bearer " + token)
                        .post(EMPTY), 204).close();
                    expect(!store.record.endsWith(" " + Long.MAX_VALUE), "month scope");
                    request(fromPage("/api/device/remember?permanent=1").header("Authorization", "Bearer " + token)
                        .post(EMPTY), 204).close();
                    expect(store.record.endsWith(" " + Long.MAX_VALUE), "permanent upgrade");
                } finally { socket.close(1000, null); }
            }
            String stale = cookie;
            try (RoomGateway gateway = new RoomGateway(room, new DeviceCookie(origin, store))) {
                page = room.pageOrigin();
                cookie = gateway.sessionCookie().split(";", 2)[0];
                expect(!cookie.equals(stale), "capability reuse");
                request(fromPage("/api/info").header("Cookie", stale), 403).close();
                expect(json(fromPage("/api/info"), 200).getBoolean("permanent"), "persistent enrollment");
                request(fromPage("/api/device").delete(), 204).close();
                expect(store.record == null && !json(fromPage("/api/info"), 200).optBoolean("remembered"),
                    "forget device");
            }
            System.out.println("PASS protected WSS, permanent and monthly authorization, fresh gateway and revocation");
        }
    }

    public static void main(String[] args) {
        try {
            String data = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8)).readLine();
            new GatewayChecks().exercise(new JSONObject(data));
            System.exit(0); // OkHttp's async sender keeps an idle worker for 60 seconds.
        } catch (Throwable problem) {
            problem.printStackTrace();
            System.exit(1);
        }
    }
}
