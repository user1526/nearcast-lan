package lan.nearcast;

import java.io.BufferedInputStream;
import java.io.Closeable;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.security.SecureRandom;
import java.util.Base64;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.SynchronousQueue;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import javax.net.ssl.SSLSocket;
import okhttp3.ConnectionPool;
import okhttp3.Dispatcher;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.ResponseBody;
import org.json.JSONException;
import org.json.JSONObject;

/** One verified HTTPS endpoint, one random loopback listener, one opaque HttpOnly capability.
 * The bundled page and its scripts are loaded from the APK, never served by this socket. */
final class RoomGateway implements Closeable {
    private static final String CLOSE = "Connection: close\r\nCache-Control: no-store\r\n";
    private static final String COOKIE_FLAGS = "; Path=/; HttpOnly; SameSite=Strict";
    private static final String[] FORWARD = {"Accept-Ranges", "Content-Range", "X-Frame-Seq", "X-Frame-Time"};
    private final String origin, localHost, cookieName, capability;
    private final DeviceCookie device;
    private final OkHttpClient remote;
    private final OkHttpClient downloads;
    private final ServerSocket listener;
    private final Set<Socket> active = ConcurrentHashMap.newKeySet();
    private final ThreadPoolExecutor workers = new ThreadPoolExecutor(0, 16, 15, TimeUnit.SECONDS,
        new SynchronousQueue<>(), task -> {
            Thread thread = new Thread(task, "Nearcast loopback");
            thread.setDaemon(true);
            return thread;
        });

    RoomGateway(RoomHttp room, DeviceCookie device) throws IOException {
        this.device = device;
        origin = room.origin;
        if (!device.matches(origin)) throw new IOException("设备授权来源不匹配");
        // A cancelled file download must not interrupt a room or a media stream.
        // The room retires idle HTTP sockets after a few seconds. An old TLS
        // connection must not eat the first download after pairing or standby.
        remote = room.pinnedClient().newBuilder().dispatcher(new Dispatcher())
            .connectionPool(new ConnectionPool(5, 3, TimeUnit.SECONDS))
            .readTimeout(90, TimeUnit.SECONDS).writeTimeout(90, TimeUnit.SECONDS).build();
        downloads = remote.newBuilder().retryOnConnectionFailure(true).build();
        byte[] nonce = new byte[32];
        new SecureRandom().nextBytes(nonce);
        listener = new ServerSocket();
        listener.setReuseAddress(false);
        listener.bind(new InetSocketAddress(InetAddress.getByAddress(new byte[]{127, 0, 0, 1}), 0), 12);
        int port = listener.getLocalPort();
        localHost = "127.0.0.1:" + port;
        cookieName = "nearcast-view-" + port;
        capability = cookieName + "=" + Base64.getUrlEncoder().withoutPadding().encodeToString(nonce);
        room.serveLocally(port);
        workers.execute(this::accept);
    }

    String sessionCookie() { return capability + COOKIE_FLAGS; }
    String expiredCookie() { return cookieName + "=; Max-Age=0" + COOKIE_FLAGS; }

    private void accept() {
        while (!listener.isClosed()) {
            try {
                Socket local = listener.accept();
                active.add(local);
                try { workers.execute(() -> handle(local)); }
                catch (RejectedExecutionException busy) { release(local); }
            } catch (IOException stopped) { close(); }
        }
    }

    private static void write(OutputStream output, String ascii) throws IOException {
        output.write(ascii.getBytes(StandardCharsets.US_ASCII));
    }

    private static void reject(OutputStream output, int code) throws IOException {
        write(output, "HTTP/1.1 " + code + " Rejected\r\n" + CLOSE + "Content-Length: 0\r\n\r\n");
    }

    private void handle(Socket local) {
        try {
            if (listener.isClosed()) return;
            local.setSoTimeout(5000);
            local.setTcpNoDelay(true);
            InputStream in = new BufferedInputStream(local.getInputStream());
            OutputStream out = local.getOutputStream();
            RoomRequest request;
            try { request = new RoomRequest(in, localHost, capability); }
            catch (IOException | IllegalArgumentException denied) { reject(out, 403); return; }
            local.setSoTimeout(90_000);
            if (request.socketKey != null) tunnel(local, request.socketKey, in, out);
            else forward(request, in, out);
        } catch (IOException | RuntimeException disconnected) {
            // Closed requests are normal during seeks or navigation. Never log cookies, headers or URLs.
        } finally { release(local); }
    }

    private void forward(RoomRequest local, InputStream in, OutputStream out) throws IOException {
        String sent = device.header(local.path);
        Request request = local.upstream(origin, in, sent);
        if (listener.isClosed()) return;
        // The retry policy applies only to reads, never pairing or uploads.
        OkHttpClient transport = "GET".equals(local.method) || "HEAD".equals(local.method) ? downloads : remote;
        try (Response response = transport.newCall(request).execute()) {
            int status = response.code();
            ResponseBody body = response.body();
            if (status < 200 || status >= 300 && status < 400 || body == null ||
                !"identity".equalsIgnoreCase(response.header("Content-Encoding", "identity"))) {
                reject(out, 502);
                return;
            }
            device.update(local.path, sent, response);
            byte[] metadata = null;
            if ("/api/info".equals(local.path) && status == 200) {
                metadata = publicInfo(response, sent);
                if (metadata == null) { reject(out, 502); return; }
            }
            StringBuilder header = new StringBuilder("HTTP/1.1 ").append(status).append(" Response\r\n")
                .append(CLOSE).append("X-Content-Type-Options: nosniff\r\n")
                .append("Cross-Origin-Resource-Policy: same-origin\r\n")
                .append("Content-Security-Policy: default-src 'none'; sandbox\r\n");
            String type = response.header("Content-Type", "application/octet-stream");
            if (!type.matches("(?i)(?:application/json(?:; ?charset=utf-8)?|application/octet-stream|audio/[a-z0-9.+_-]+|image/jpeg)"))
                type = "application/octet-stream";
            if (status != 204) {
                header.append("Content-Type: ").append(type).append("\r\n");
                long length = metadata == null ? body.contentLength() : metadata.length;
                if ("HEAD".equals(local.method)) {
                    String size = response.header("Content-Length", "");
                    length = size.matches("[0-9]{1,12}") ? Long.parseLong(size) : -1;
                }
                if (length >= 0) header.append("Content-Length: ").append(length).append("\r\n");
            }
            for (String name : FORWARD) {
                String value = response.header(name);
                if (value != null && value.matches("[a-z0-9 */.-]{1,96}"))
                    header.append(name).append(": ").append(value).append("\r\n");
            }
            write(out, header.append("\r\n").toString());
            if ("HEAD".equals(local.method) || status == 204) return;
            if (metadata != null) out.write(metadata);
            else pump(body.byteStream(), out);
        }
    }

    private byte[] publicInfo(Response response, String sent) throws IOException {
        try {
            byte[] data = response.peekBody(16385).bytes();
            if (data.length > 16384) return null;
            JSONObject info = new JSONObject(new String(data, StandardCharsets.UTF_8));
            if (!RoomHttp.compatible(origin, info)) return null;
            if (!Boolean.TRUE.equals(info.opt("remembered"))) device.forgetIfUnchanged(sent);
            JSONObject result = new JSONObject().put("publicOrigin", origin);
            for (String key : new String[]{"version", "roomId", "local", "tls", "lan", "addresses",
                    "locked", "deviceMemory", "remembered", "android", "tv", "speakers",
                    "nativeSync", "musicSync", "cinema", "canRememberPermanently", "permanent"})
                if (info.has(key)) result.put(key, info.get(key));
            return result.toString().getBytes(StandardCharsets.UTF_8);
        } catch (JSONException malformed) { return null; }
    }

    // Offer no extensions or subprotocols. Rebuild both upgrade headers and relay framed bytes only
    // after TLS, the hostname and the RFC 6455 challenge have all been verified.
    private void tunnel(Socket local, String key, InputStream localIn, OutputStream localOut) throws IOException {
        URI room = URI.create(origin);
        String host = room.getHost();
        int port = room.getPort() == -1 ? 443 : room.getPort();
        Socket network = new Socket();
        active.add(network);
        try {
            if (listener.isClosed()) return;
            network.setTcpNoDelay(true);
            network.connect(new InetSocketAddress(host, port), 6000);
            try (SSLSocket tls = (SSLSocket) remote.sslSocketFactory().createSocket(network, host, port, true)) {
                tls.setSoTimeout(9000);
                tls.startHandshake();
                if (!remote.hostnameVerifier().verify(host, tls.getSession())) throw new IOException("主机不匹配");
                InputStream upstream = new BufferedInputStream(tls.getInputStream());
                OutputStream downstream = tls.getOutputStream();
                write(downstream, "GET /ws HTTP/1.1\r\nHost: " + room.getRawAuthority() + "\r\nOrigin: " +
                    origin + "\r\nUser-Agent: NearcastAndroid\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\n" +
                    "Sec-WebSocket-Key: " + key + "\r\n\r\n");
                if (!RoomRequest.line(upstream).startsWith("HTTP/1.1 101 ")) { reject(localOut, 502); return; }
                Map<String, String> response = RoomRequest.headers(upstream);
                String accept = acceptKey(key);
                if (!"websocket".equalsIgnoreCase(response.get("upgrade")) ||
                    !"upgrade".equalsIgnoreCase(response.get("connection")) ||
                    !accept.equals(response.get("sec-websocket-accept")) ||
                    response.containsKey("sec-websocket-extensions") || response.containsKey("sec-websocket-protocol")) {
                    reject(localOut, 502);
                    return;
                }
                write(localOut, "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
                    "Sec-WebSocket-Accept: " + accept + "\r\n\r\n");
                tls.setSoTimeout(0);
                local.setSoTimeout(0);
                workers.execute(() -> {
                    try { pump(localIn, downstream); }
                    catch (IOException disconnected) { /* remote or browser closed */ }
                    finally { release(network); }
                });
                pump(upstream, localOut);
            }
        } finally { release(network); }
    }

    private static String acceptKey(String key) throws IOException {
        try {
            byte[] challenge = (key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").getBytes(StandardCharsets.US_ASCII);
            return Base64.getEncoder().encodeToString(MessageDigest.getInstance("SHA-1").digest(challenge));
        } catch (NoSuchAlgorithmException unavailable) { throw new IOException(unavailable); }
    }

    private static void pump(InputStream input, OutputStream output) throws IOException {
        byte[] block = new byte[32768];
        int n;
        while ((n = input.read(block)) != -1) output.write(block, 0, n);
    }

    private void release(Socket socket) {
        active.remove(socket);
        try { socket.close(); } catch (IOException ignored) {}
    }

    @Override public void close() {
        try { listener.close(); } catch (IOException ignored) {}
        workers.shutdownNow();
        for (Socket socket : active) release(socket);
        RoomTls.shutdown(remote, null);
    }
}
