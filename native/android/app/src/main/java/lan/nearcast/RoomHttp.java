package lan.nearcast;

import java.io.Closeable;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.Proxy;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.TimeUnit;
import java.util.regex.Pattern;
import okhttp3.Call;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.ResponseBody;
import org.json.JSONException;
import org.json.JSONObject;

/** One explicitly selected origin for the lifetime of one WebView. No cookies, redirects or URL tokens. */
final class RoomHttp implements Closeable {
    private static final int PROTOCOL = 3;
    private static final Pattern FILE_ID = Pattern.compile(
        "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}");
    private static final Pattern SECRET = Pattern.compile("[A-Za-z0-9_-]{43}");
    private static final Pattern BAD_NAME = Pattern.compile(
        "[/\\\\\\p{Cc}\\u202a-\\u202e\\u2066-\\u2069]");
    private volatile OkHttpClient client = new OkHttpClient.Builder()
        .followRedirects(false).followSslRedirects(false).proxy(Proxy.NO_PROXY)
        .connectTimeout(6, TimeUnit.SECONDS).readTimeout(20, TimeUnit.SECONDS)
        .connectionPool(new okhttp3.ConnectionPool(5, 3, TimeUnit.SECONDS))
        .retryOnConnectionFailure(false).build();
    final String origin;
    volatile boolean nativeSync;
    volatile boolean canPersist;
    private volatile String pageOrigin;
    private volatile byte[] verifiedLeaf;
    private volatile boolean closed;
    private volatile Call probeCall;

    RoomHttp(String address) { pageOrigin = origin = RoomAddress.normalize(address); }

    String pageOrigin() { return pageOrigin; }
    byte[] verifiedLeaf() { return verifiedLeaf == null ? null : verifiedLeaf.clone(); }

    OkHttpClient pinnedClient() throws IOException {
        if (closed || verifiedLeaf == null) throw new IOException("未验证主机");
        return client;
    }

    void serveLocally(int port) {
        if (verifiedLeaf == null || port < 1024 || port > 65535) throw new IllegalStateException();
        pageOrigin = "http://127.0.0.1:" + port;
    }

    boolean document(String url) {
        if (url == null) return false;
        int hash = url.indexOf('#');
        if (hash >= 0) {
            String page = url.substring(hash + 1);
            if (!page.isEmpty() && !page.matches("overview|history|screen|audio|cinema|bluetooth|settings")) return false;
            url = url.substring(0, hash);
        }
        return pageOrigin.equals(url) || (pageOrigin + "/").equals(url) || (pageOrigin + "/index.html").equals(url);
    }

    boolean resource(String url) {
        if (url == null) return false;
        if (url.startsWith("data:image/png;base64,") || url.startsWith("data:image/jpeg;base64,")) return true;
        if (url.startsWith("blob:" + pageOrigin + "/")) return true;
        if (!url.startsWith(pageOrigin + "/")) return false;
        try {
            String path = new URI(url).getRawPath();
            if (path == null || path.contains("..") || path.contains("%") || path.contains("//")) return false;
            switch (path) {
                case "/": case "/index.html": case "/app.css": case "/app.js":
                case "/mark.svg": case "/live-processor.js": case "/receiver-processor.js": return true;
                default: return path.startsWith("/api/");
            }
        } catch (java.net.URISyntaxException invalid) { return false; }
    }

    private Request.Builder request(String path) throws IOException {
        if (closed) throw new IOException("连接已关闭");
        return new Request.Builder().url(origin + path).header("Origin", origin).header("X-Nearcast", "1")
            .header("User-Agent", "NearcastAndroid");
    }

    /** Only a compatible guest room can be opened. Every HTTPS request uses the approved leaf. */
    boolean probe() throws IOException { return probe(null); }

    boolean probe(byte[] pinned) throws IOException {
        RoomTls tls = origin.startsWith("https://") ? new RoomTls(origin, pinned) : null;
        if (tls != null) client = tls.configure(client.newBuilder()).build();
        Call call = client.newCall(request("/api/info").build());
        call.timeout().timeout(9, TimeUnit.SECONDS);
        // The room's single probe can be cancelled before OkHttp registers it with the dispatcher.
        probeCall = call;
        try {
            if (closed) throw new IOException("连接已关闭");
            try (Response response = call.execute()) {
                if (response.code() != 200 || !response.header("Content-Type", "").startsWith("application/json"))
                    return false;
                JSONObject info = new JSONObject(response.peekBody(16384).string());
                if (!compatible(origin, info) || closed) return false;
                if (tls != null) {
                    byte[] leaf = tls.verified();
                    // Even the first system-trusted connection is bound to this exact certificate thereafter.
                    if (pinned == null) client = new RoomTls(origin, leaf).configure(client.newBuilder()).build();
                    verifiedLeaf = leaf;
                }
                nativeSync = Boolean.TRUE.equals(info.opt("nativeSync"));
                canPersist = Boolean.TRUE.equals(info.opt("canRememberPermanently"));
                return true;
            }
        } catch (IOException failure) {
            if (!closed && tls != null && tls.challenge() != null) throw tls.challenge();
            throw failure;
        } catch (JSONException invalid) { return false; }
        finally { probeCall = null; }
    }

    static boolean compatible(String origin, JSONObject info) {
        for (String key : new String[]{"remembered", "android", "tv", "speakers", "nativeSync", "musicSync", "cinema",
                "canRememberPermanently", "permanent"}) {
            if (info.has(key) && !(info.opt(key) instanceof Boolean)) return false;
        }
        if (info.has("deviceMemory") && !"month".equals(info.opt("deviceMemory")) &&
            !"room".equals(info.opt("deviceMemory"))) return false;
        if (info.has("roomId") && (!(info.opt("roomId") instanceof String) ||
            !FILE_ID.matcher(info.optString("roomId")).matches())) return false;
        return Integer.valueOf(PROTOCOL).equals(info.opt("version")) && Boolean.TRUE.equals(info.opt("lan")) &&
            Boolean.FALSE.equals(info.opt("local")) && Boolean.valueOf(origin.startsWith("https://")).equals(info.opt("tls")) &&
            info.opt("locked") instanceof Boolean && !info.has("code") && !info.has("certificate") && !info.has("leafFingerprint") &&
            (!info.has("publicOrigin") || origin.equals(info.opt("publicOrigin"))) &&
            info.optJSONArray("addresses") != null && info.optJSONArray("addresses").length() == 0;
    }

    static final class Download {
        final String id, token, name;
        final long size;

        Download(JSONObject packet) throws JSONException {
            id = packet.getString("id");
            token = packet.getString("token");
            name = packet.getString("name").trim();
            size = packet.getLong("size");
            boolean segmented = packet.getBoolean("segmented");
            if (!FILE_ID.matcher(id).matches() || !SECRET.matcher(token).matches() ||
                name.isEmpty() || ".".equals(name) || "..".equals(name) || BAD_NAME.matcher(name).find() ||
                name.getBytes(StandardCharsets.UTF_8).length > 240 ||
                size < 0 || size > (segmented ? 1024L : 64L) * 1024 * 1024) {
                throw new IllegalArgumentException("下载信息无效");
            }
        }
    }

    interface Destination {
        OutputStream open() throws IOException;
        void progress(int percent);
    }

    // The authenticated /api/files route streams both ordinary and segmented attachments.
    void download(Download file, Destination target) throws IOException {
        Request req = request("/api/files/" + file.id).header("Authorization", "Bearer " + file.token)
            .header("Accept-Encoding", "identity").build();
        try (Response response = client.newBuilder().retryOnConnectionFailure(true).build().newCall(req).execute()) {
            ResponseBody body = response.body();
            if (closed || response.code() != 200 || body == null || body.contentLength() != file.size ||
                !response.header("Content-Type", "").startsWith("application/octet-stream")) {
                throw new IOException("文件已过期或下载授权已失效");
            }
            try (InputStream input = body.byteStream(); OutputStream output = target.open()) {
                if (output == null) throw new IOException("无法打开保存位置");
                byte[] buffer = new byte[64 * 1024];
                long received = 0;
                int count, progress = -1;
                while ((count = input.read(buffer)) != -1) {
                    if (closed || received + count > file.size) throw new IOException("传输已取消");
                    output.write(buffer, 0, count);
                    received += count;
                    int percent = (int) (100L * received / Math.max(1, file.size));
                    if (percent != progress) target.progress(progress = percent);
                }
                if (received != file.size) throw new IOException("文件传输中断");
                output.flush();
            }
        }
    }

    void cancelCalls() { RoomTls.cancelCurrent(client); }

    @Override public void close() {
        closed = true;
        RoomTls.shutdown(client, probeCall);
    }
}
