package lan.nearcast;

import java.io.IOException;
import java.util.List;
import java.util.Objects;
import java.util.regex.Pattern;
import okhttp3.Cookie;
import okhttp3.HttpUrl;
import okhttp3.Response;

/** The upstream device credential never enters the WebView cookie jar or a local response. */
final class DeviceCookie {
    interface Store {
        String read() throws IOException;
        void write(String record) throws IOException;
        /** All wrappers of the same backing record must share this lock. */
        default Object lock() { return this; }
    }

    private static final Pattern SECRET = Pattern.compile("[a-zA-Z0-9_-]{43}");
    private final Store store;
    private final HttpUrl target;
    private final String name;

    DeviceCookie(String origin, Store store) throws IOException {
        if (!origin.startsWith("https://") || !RoomAddress.normalize(origin).equals(origin))
            throw new IOException("设备授权需要 HTTPS");
        this.store = store;
        target = HttpUrl.get(origin + "/api/info");
        name = cookieName(origin);
        synchronized (store.lock()) { current(); } // Fail before opening a room with corrupt authorization data.
    }

    static String cookieName(String origin) {
        return "__Secure-nearcast-device-" + HttpUrl.get(origin).port();
    }

    boolean matches(String origin) { return (origin + "/api/info").equals(target.toString()); }

    // The sender preflight, projection service and gateway each have their own DeviceCookie
    // instance. Never decide whether to erase or rotate a credential using a cached copy.
    private String current() throws IOException {
        String record = store.read();
        if (record == null) return null;
        String[] parts = record.split(" ", -1);
        if (parts.length != 2 || !SECRET.matcher(parts[0]).matches()) throw new IOException("设备授权不可用");
        long expires;
        try { expires = Long.parseLong(parts[1]); }
        catch (NumberFormatException invalid) { throw new IOException("设备授权不可用"); }
        if (expires > System.currentTimeMillis()) return name + "=" + parts[0];
        store.write(null);
        return null;
    }

    // Only the former system-verified HTTPS origin can supply a v0.4 cookie, once.
    void migrate(String oldHeader) throws IOException {
        if (oldHeader == null) return;
        for (String part : oldHeader.split(";")) {
            String cookie = part.trim();
            if (!cookie.startsWith(name + "=")) continue;
            String value = cookie.substring(name.length() + 1);
            if (SECRET.matcher(value).matches())
                saveIfUnchanged(null, value, System.currentTimeMillis() + 30L * 86400000);
            return;
        }
    }

    String header(String path) throws IOException {
        if (!("/api/info".equals(path) || "/api/join".equals(path) || "/api/device".equals(path) ||
            "/api/device/remember".equals(path) || "/api/device/remember?permanent=1".equals(path))) return null;
        synchronized (store.lock()) { return current(); }
    }

    void update(String path, String sent, Response response) throws IOException {
        HttpUrl source = response.request().url();
        if (!source.isHttps() || !target.host().equals(source.host()) || target.port() != source.port())
            throw new IOException("设备授权来源不匹配");
        if ("/api/device".equals(path) && response.code() == 401) {
            forgetIfUnchanged(sent);
            return;
        }
        if (!response.isSuccessful() ||
            !("/api/join".equals(path) || "/api/device/remember".equals(path) ||
              "/api/device/remember?permanent=1".equals(path) || "/api/device".equals(path))) return;
        List<String> values = response.headers("Set-Cookie");
        if (values.isEmpty()) return;
        if (values.size() != 1) throw new IOException("设备授权格式无效");
        Cookie cookie = Cookie.parse(target, values.get(0));
        if (cookie == null || !cookie.name().equals(name) || !cookie.hostOnly() ||
            !cookie.domain().equals(target.host()) || !cookie.path().equals("/api/") ||
            !cookie.httpOnly() || !cookie.secure() || !cookie.persistent())
            throw new IOException("设备授权来源无效");
        String scope = response.header("X-Nearcast-Device", "");
        if ("clear".equals(scope) || cookie.value().isEmpty() || cookie.expiresAt() <= System.currentTimeMillis()) {
            forgetIfUnchanged(sent);
            return;
        }
        if (!SECRET.matcher(cookie.value()).matches()) throw new IOException("设备授权内容无效");
        saveIfUnchanged(sent, cookie.value(), "permanent".equals(scope) ? Long.MAX_VALUE : cookie.expiresAt());
    }

    void forgetIfUnchanged(String sent) throws IOException {
        if (sent != null) saveIfUnchanged(sent, null, 0);
    }

    private void saveIfUnchanged(String sent, String value, long deadline) throws IOException {
        synchronized (store.lock()) {
            if (!Objects.equals(sent, current())) return;
            store.write(value == null ? null : value + " " + deadline);
        }
    }
}
