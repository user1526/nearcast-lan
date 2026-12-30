package lan.nearcast;

import java.io.BufferedReader;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStreamReader;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.Proxy;
import java.net.Socket;
import java.net.SocketAddress;
import java.net.UnknownHostException;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.security.cert.CertificateFactory;
import javax.net.SocketFactory;
import javax.net.ssl.SSLContext;
import javax.net.ssl.TrustManagerFactory;
import javax.net.ssl.X509TrustManager;
import okhttp3.Credentials;
import okhttp3.HttpUrl;
import okhttp3.OkHttpClient;

/** Run with cinema-https.mjs. Only the TCP destination changes, preserving the IP for TLS and HTTP. */
public final class CinemaHttpsChecks {
    private static final class Loopback extends SocketFactory {
        private final InetSocketAddress expected, local;

        Loopback(HttpUrl root) {
            expected = new InetSocketAddress(root.host(), root.port());
            local = new InetSocketAddress("127.0.0.1", root.port());
        }

        @Override public Socket createSocket() {
            return new Socket(Proxy.NO_PROXY) {
                @Override public void connect(SocketAddress address, int timeout) throws IOException {
                    if (!expected.equals(address)) throw new IOException("Unexpected destination");
                    super.connect(local, timeout);
                }
            };
        }

        @Override public Socket createSocket(String h, int p) throws IOException { throw new IOException(); }
        @Override public Socket createSocket(InetAddress h, int p) throws IOException { throw new IOException(); }
        @Override public Socket createSocket(String h, int p, InetAddress a, int b) throws IOException {
            throw new IOException();
        }
        @Override public Socket createSocket(InetAddress h, int p, InetAddress a, int b) throws IOException {
            throw new IOException();
        }
    }

    private static OkHttpClient.Builder client(HttpUrl root, String certificate) throws Exception {
        KeyStore trust = KeyStore.getInstance("PKCS12");
        trust.load(null, null);
        try (FileInputStream input = new FileInputStream(certificate)) {
            trust.setCertificateEntry("cinema", CertificateFactory.getInstance("X.509").generateCertificate(input));
        }
        TrustManagerFactory factory = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm());
        factory.init(trust);
        X509TrustManager manager = (X509TrustManager)factory.getTrustManagers()[0];
        SSLContext tls = SSLContext.getInstance("TLS");
        tls.init(null, new X509TrustManager[]{manager}, null);
        return new OkHttpClient.Builder().socketFactory(new Loopback(root)).proxy(Proxy.NO_PROXY)
            .dns(name -> { throw new UnknownHostException(); })
            .sslSocketFactory(tls.getSocketFactory(), manager);
    }

    private static void expect(boolean ok, String message) {
        if (!ok) throw new AssertionError(message);
    }

    public static void main(String[] args) throws Exception {
        HttpUrl root = CinemaRange.local(args[0]);
        expect(root.isHttps(), "HTTPS required");
        BufferedReader input = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
        String auth = Credentials.basic(input.readLine(), input.readLine(), StandardCharsets.UTF_8);
        OkHttpClient.Builder client = client(root, args[1]);
        CinemaDirectory.Entry movie;
        try (CinemaNetwork browser = new CinemaNetwork(client)) {
            try {
                browser.dav(root, null, root);
                throw new AssertionError("Anonymous access succeeded");
            } catch (CinemaNetwork.HttpFailure failure) {
                expect(failure.status == 401, "Expected login challenge");
            }
            CinemaDirectory.Page page = browser.dav(root, auth, root);
            expect(page.items.size() == 1, "Expected one video");
            movie = page.items.get(0);
            expect(!movie.folder && movie.url.equals(root.newBuilder().addPathSegment("影片 demo.mp4").build()),
                "Unexpected WebDAV path");
        }
        try (CinemaRange range = new CinemaRange(movie.url.toString(), auth, client)) {
            long length = range.open();
            expect(length == 2 * 256 * 1024 + 73, "Unexpected length");
            byte[] data = new byte[4];
            expect(range.read(0, data, 0, 4) == 4 && "head".equals(new String(data, StandardCharsets.US_ASCII)),
                "Unexpected first bytes");
            expect(range.read(length - 4, data, 0, 4) == 4 &&
                "tail".equals(new String(data, StandardCharsets.US_ASCII)), "Unexpected last bytes");
        }
    }
}
