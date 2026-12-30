package lan.nearcast;

import java.io.ByteArrayOutputStream;
import java.io.Closeable;
import java.io.IOException;
import java.io.InputStream;
import java.net.DatagramPacket;
import java.net.InetAddress;
import java.net.MulticastSocket;
import java.net.Proxy;
import java.net.SocketTimeoutException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.concurrent.TimeUnit;
import okhttp3.Call;
import okhttp3.HttpUrl;
import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;
import okhttp3.ResponseBody;

/** A single native browser session. Never shares an HTTP client or authentication with a room. */
final class CinemaNetwork implements Closeable {
    // Never pass a server's response text, redirect target or request URL to the UI.
    static final class HttpFailure extends IOException {
        final int status;
        HttpFailure(int status) { this.status = status; }
    }

    private static final MediaType XML = MediaType.get("text/xml; charset=utf-8");
    private static final String DAV = "<?xml version=\"1.0\" encoding=\"utf-8\"?>" +
        "<d:propfind xmlns:d=\"DAV:\"><d:prop><d:displayname/><d:resourcetype/>" +
        "<d:getcontenttype/></d:prop></d:propfind>";
    private static final byte[] SEARCH = ("M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\n" +
        "MAN: \"ssdp:discover\"\r\nMX: 2\r\nST: " + CinemaDirectory.SERVER + "1\r\n\r\n")
        .getBytes(StandardCharsets.US_ASCII);
    private final OkHttpClient http;
    private volatile boolean closed;
    private volatile MulticastSocket socket;
    private volatile Call pending;

    CinemaNetwork() { this(new OkHttpClient.Builder()); }

    CinemaNetwork(OkHttpClient.Builder builder) {
        http = builder.proxy(Proxy.NO_PROXY).followRedirects(false).followSslRedirects(false)
            .retryOnConnectionFailure(false).connectTimeout(4, TimeUnit.SECONDS)
            .readTimeout(6, TimeUnit.SECONDS).callTimeout(10, TimeUnit.SECONDS).build();
    }

    ArrayList<HttpUrl> discover() throws IOException {
        LinkedHashMap<String, HttpUrl> services = new LinkedHashMap<>();
        try (MulticastSocket discovery = new MulticastSocket(0)) {
            socket = discovery;
            if (closed) throw new IOException();
            discovery.setTimeToLive(1);
            discovery.setSoTimeout(250);
            InetAddress localGroup = InetAddress.getByAddress(new byte[]{(byte)239, (byte)255, (byte)255, (byte)250});
            discovery.send(new DatagramPacket(SEARCH, SEARCH.length, localGroup, 1900));
            long end = System.nanoTime() + 2_600_000_000L;
            byte[] bytes = new byte[8193];
            for (int i = 0; i < 256 && services.size() < 32 && !closed && System.nanoTime() < end; i++) {
                DatagramPacket response = new DatagramPacket(bytes, bytes.length);
                try { discovery.receive(response); }
                catch (SocketTimeoutException timeout) { continue; }
                HttpUrl location = CinemaDirectory.announcement(
                    new String(bytes, 0, response.getLength(), StandardCharsets.US_ASCII),
                    response.getAddress().getHostAddress());
                if (location != null) services.put(location.toString(), location);
            }
        } finally {
            socket = null;
        }
        return new ArrayList<>(services.values());
    }

    CinemaDirectory.Page dav(HttpUrl root, String authorization, HttpUrl directory) throws IOException {
        // Recheck at the point of use. Even malicious DAV response entries cannot forward credentials.
        if (!directory.scheme().equals(root.scheme()) || !directory.host().equals(root.host()) ||
            directory.port() != root.port()) throw new IOException();
        Request.Builder request = new Request.Builder().url(CinemaRange.local(directory.toString()))
            .method("PROPFIND", RequestBody.create(DAV, XML)).header("Depth", "1")
            .header("Cache-Control", "no-store");
        if (authorization != null) request.header("Authorization", authorization);
        return CinemaDirectory.dav(directory, execute(request.build(), 207));
    }

    CinemaDirectory.Server describe(HttpUrl location) throws IOException {
        Request request = new Request.Builder().url(CinemaRange.local(location.toString())).build();
        return CinemaDirectory.describe(location, execute(request, 200));
    }

    CinemaDirectory.Page browse(CinemaDirectory.Server server, String object, int offset) throws IOException {
        if (object.length() > 1024 || offset < 0 || offset >= 100_000_000) throw new IOException();
        String id = object.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;");
        String xml = "<?xml version=\"1.0\" encoding=\"utf-8\"?>" +
            "<s:Envelope xmlns:s=\"http://schemas.xmlsoap.org/soap/envelope/\" " +
            "s:encodingStyle=\"http://schemas.xmlsoap.org/soap/encoding/\"><s:Body>" +
            "<u:Browse xmlns:u=\"" + server.service + "\"><ObjectID>" + id + "</ObjectID>" +
            "<BrowseFlag>BrowseDirectChildren</BrowseFlag><Filter>*</Filter><StartingIndex>" + offset +
            "</StartingIndex><RequestedCount>" + CinemaDirectory.PAGE + "</RequestedCount>" +
            "<SortCriteria></SortCriteria></u:Browse></s:Body></s:Envelope>";
        Request request = new Request.Builder().url(CinemaRange.local(server.control.toString()))
            .header("SOAPAction", "\"" + server.service + "#Browse\"")
            .post(RequestBody.create(xml, XML)).build();
        return CinemaDirectory.browse(server, execute(request, 200), offset);
    }

    private String execute(Request request, int status) throws IOException {
        Call call = http.newCall(request);
        pending = call;
        if (closed) call.cancel();
        try (Response response = call.execute()) {
            if (response.code() != status) throw new HttpFailure(response.code());
            ResponseBody body = response.body();
            if (body == null) throw new IOException();
            if (body.contentLength() > CinemaDirectory.LIMIT) throw new CinemaDirectory.TooLarge();
            ByteArrayOutputStream bytes = new ByteArrayOutputStream();
            byte[] buffer = new byte[8192];
            InputStream input = body.byteStream();
            int read;
            while ((read = input.read(buffer)) >= 0) {
                if (closed) throw new IOException();
                if (bytes.size() + read > CinemaDirectory.LIMIT) throw new CinemaDirectory.TooLarge();
                bytes.write(buffer, 0, read);
            }
            return bytes.toString("UTF-8");
        } finally {
            pending = null;
        }
    }

    @Override public void close() {
        closed = true;
        MulticastSocket discovery = socket;
        if (discovery != null) discovery.close();
        Call call = pending;
        if (call != null) call.cancel();
        http.connectionPool().evictAll();
    }
}
