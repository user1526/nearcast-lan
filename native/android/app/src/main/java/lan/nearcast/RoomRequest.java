package lan.nearcast;

import java.io.EOFException;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;
import java.util.regex.Pattern;
import okhttp3.MediaType;
import okhttp3.Request;
import okhttp3.RequestBody;
import okio.BufferedSink;

/** A single, fixed-length HTTP/1.1 request from the APK's own WebView. Never a general proxy. */
final class RoomRequest {
    private static final String ID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
    private static final Pattern FILE = Pattern.compile("/api/files/" + ID);
    private static final Pattern PLAY = Pattern.compile("/api/audio/play/[A-Za-z0-9_-]{20,128}(?:\\?download=1)?");
    private static final Pattern NAME = Pattern.compile("/api/files\\?name=(?:[A-Za-z0-9_.!~*'()-]|%[0-9A-Fa-f]{2}){1,240}");
    private static final Pattern READ_FRAME = Pattern.compile("/api/screen/" + ID + "(?:\\?after=[0-9]{1,16})?");
    private static final Pattern FRAME = Pattern.compile("/api/screen/" + ID);
    private static final Pattern LEASE = Pattern.compile("/api/audio/" + ID + "/lease");
    private static final String UPLOAD = "/api/audio/uploads/" + ID;
    private static final Pattern PART = Pattern.compile(UPLOAD + "\\?offset=[0-9]{1,10}");
    private static final Pattern FINISH = Pattern.compile(UPLOAD + "/complete");
    private static final Pattern CANCEL = Pattern.compile(UPLOAD);
    private static final Pattern TOKEN = Pattern.compile("Bearer [A-Za-z0-9_-]{43}");
    private static final Pattern HEADER = Pattern.compile("[a-zA-Z0-9-]{1,80}");
    private static final Pattern RANGE = Pattern.compile("bytes=(?:[0-9]{1,12}-[0-9]{0,12}|-[0-9]{1,12})");

    final String method, path, socketKey;
    private final String authorization, range, type;
    private final int size;

    private static void require(boolean allowed) throws IOException {
        if (!allowed) throw new IOException("拒绝本机请求");
    }

    static String line(InputStream input) throws IOException {
        StringBuilder result = new StringBuilder();
        while (result.length() < 4096) {
            int c = input.read();
            if (c == 13 && input.read() == 10) return result.toString();
            require(c >= 32 && c <= 126);
            result.append((char)c);
        }
        throw new IOException("请求行过长");
    }

    static Map<String, String> headers(InputStream input) throws IOException {
        Map<String, String> result = new HashMap<>();
        int total = 0;
        for (;;) {
            String field = line(input);
            if (field.isEmpty()) return result;
            total += field.length();
            int colon = field.indexOf(':');
            require(total <= 16384 && result.size() < 60 && colon > 0);
            String name = field.substring(0, colon).toLowerCase(Locale.ROOT);
            require(HEADER.matcher(name).matches());
            require(result.put(name, field.substring(colon + 1).trim()) == null);
        }
    }

    private static boolean authorized(String value, String expected) {
        if (value == null) return false;
        int split = expected.indexOf('=');
        boolean valid = false;
        for (String item : value.split(";")) {
            String cookie = item.trim();
            if (!cookie.startsWith(expected.substring(0, split + 1))) continue;
            if (valid || !MessageDigest.isEqual(cookie.getBytes(StandardCharsets.US_ASCII),
                expected.getBytes(StandardCharsets.US_ASCII))) return false;
            valid = true;
        }
        return valid;
    }

    RoomRequest(InputStream input, String localHost, String cookie) throws IOException {
        String[] start = line(input).split(" ", -1);
        require(start.length == 3 && "HTTP/1.1".equals(start[2]));
        method = start[0];
        path = start[1];
        Map<String, String> fields = headers(input);
        require(localHost.equals(fields.get("host")) && authorized(fields.get("cookie"), cookie));
        require(!fields.containsKey("transfer-encoding") && !fields.containsKey("expect") &&
            !fields.containsKey("content-encoding") && !fields.containsKey("service-worker"));
        String origin = fields.get("origin");
        boolean read = "GET".equals(method) || "HEAD".equals(method);
        boolean ws = "/ws".equals(path);
        if (origin != null || !read || ws) require(("http://" + localHost).equals(origin));
        String site = fields.get("sec-fetch-site");
        require(site == null || "same-origin".equals(site) || (ws && "same-site".equals(site)));
        String length = fields.getOrDefault("content-length", "0");
        require(length.matches("0|[1-9][0-9]{0,7}"));
        size = Integer.parseInt(length);
        require(size == 0 || "POST".equals(method));
        authorization = fields.get("authorization");
        range = fields.get("range");
        type = fields.get("content-type");
        if (ws) {
            require("GET".equals(method) && "websocket".equalsIgnoreCase(fields.get("upgrade")) &&
                "upgrade".equalsIgnoreCase(fields.get("connection")) &&
                "13".equals(fields.get("sec-websocket-version")) && !fields.containsKey("sec-websocket-protocol"));
            socketKey = fields.get("sec-websocket-key");
            require(socketKey != null && socketKey.matches("[A-Za-z0-9+/]{22}=="));
            return;
        }
        socketKey = null;
        require(!fields.containsKey("upgrade"));
        boolean play = PLAY.matcher(path).matches();
        boolean info = "/api/info".equals(path) || "/api/v1/capabilities".equals(path);
        boolean file = FILE.matcher(path).matches();
        if (!play) require("1".equals(fields.get("x-nearcast")));
        if (range != null) require(read && (play || file) && RANGE.matcher(range).matches());
        boolean noToken = info || play || "/api/join".equals(path) || "/api/device".equals(path);
        require(noToken ? authorization == null : authorization != null && TOKEN.matcher(authorization).matches());
        if (read) {
            require(play || file || ("GET".equals(method) && (info || READ_FRAME.matcher(path).matches())));
        } else if ("DELETE".equals(method)) {
            require("/api/device".equals(path) || CANCEL.matcher(path).matches());
        } else {
            require("POST".equals(method));
            if (NAME.matcher(path).matches()) require(size > 0 && size <= 64 * 1024 * 1024);
            else if (PART.matcher(path).matches()) require(size > 0 && size <= 2 * 1024 * 1024);
            else if (FRAME.matcher(path).matches()) require(size > 0 && size <= 512 * 1024);
            else if ("/api/join".equals(path) || "/api/device".equals(path) || "/api/audio/uploads".equals(path))
                require(size > 0 && size <= 2048 && type != null && type.split(";", 2)[0].equals("application/json"));
            else require(size == 0 && ("/api/device/remember".equals(path) ||
                "/api/device/remember?permanent=1".equals(path) ||
                LEASE.matcher(path).matches() || FINISH.matcher(path).matches()));
        }
    }

    Request upstream(String origin, InputStream input, String device) throws IOException {
        Request.Builder request = new Request.Builder().url(origin + path).header("X-Nearcast", "1")
            .header("User-Agent", "NearcastAndroid").header("Origin", origin).header("Accept-Encoding", "identity");
        if (device != null) request.header("Cookie", device);
        if (authorization != null) request.header("Authorization", authorization);
        if (range != null) request.header("Range", range);
        RequestBody body = null;
        if ("POST".equals(method)) {
            final MediaType mime;
            if (size == 0) mime = null;
            else {
                require(type != null && type.length() < 256);
                mime = MediaType.parse(type);
                require(mime != null);
            }
            body = new RequestBody() {
                @Override public MediaType contentType() { return mime; }
                @Override public long contentLength() { return size; }
                @Override public boolean isOneShot() { return true; }
                @Override public void writeTo(BufferedSink sink) throws IOException {
                    byte[] data = new byte[Math.min(32768, size)];
                    int remaining = size;
                    while (remaining > 0) {
                        int count = input.read(data, 0, Math.min(remaining, data.length));
                        if (count < 0) throw new EOFException();
                        sink.write(data, 0, count);
                        remaining -= count;
                    }
                }
            };
        }
        return request.method(method, body).build();
    }
}
