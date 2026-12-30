package lan.nearcast;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.net.URI;
import java.security.GeneralSecurityException;
import java.security.KeyStore;
import java.security.MessageDigest;
import java.security.cert.CertificateException;
import java.security.cert.CertificateFactory;
import java.security.cert.X509Certificate;
import java.util.Collection;
import java.util.List;
import java.util.concurrent.Executor;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLException;
import javax.net.ssl.TrustManager;
import javax.net.ssl.TrustManagerFactory;
import javax.net.ssl.X509TrustManager;
import okhttp3.OkHttpClient;

/** One TLS origin. An unknown certificate is observed only during a rejected handshake.
 * Confirmation creates a fresh connection whose only trust anchor is the exact leaf. */
final class RoomTls implements X509TrustManager {
    // Closing an idle SSLSocket can write a TLS close notification. Activity
    // callbacks must hand this work off even if the last request has ended.
    private static final Executor CLEANUP = new ThreadPoolExecutor(0, 1, 8, TimeUnit.SECONDS,
        new LinkedBlockingQueue<>(), task -> {
            Thread thread = new Thread(task, "Nearcast connection cleanup");
            thread.setDaemon(true);
            return thread;
        });

    static void shutdown(OkHttpClient client, okhttp3.Call pending) {
        CLEANUP.execute(() -> {
            if (pending != null) pending.cancel();
            client.dispatcher().cancelAll();
            client.connectionPool().evictAll();
        });
    }

    static void cancelCurrent(OkHttpClient client) {
        List<okhttp3.Call> running = client.dispatcher().runningCalls();
        List<okhttp3.Call> queued = client.dispatcher().queuedCalls();
        CLEANUP.execute(() -> {
            for (okhttp3.Call call : running) call.cancel();
            for (okhttp3.Call call : queued) call.cancel();
        });
    }

    static final class Challenge extends IOException {
        final byte[] previous, presented;
        Challenge(byte[] previous, byte[] presented) {
            super(previous == null ? "请核对主机证书" : "主机证书已变化，已阻止连接");
            this.previous = previous;
            this.presented = presented;
        }
    }

    private final String host;
    private final byte[] pin;
    private final X509TrustManager verifier;
    private final SSLContext context;
    private volatile Challenge challenge;
    private volatile byte[] accepted;

    RoomTls(String origin, byte[] pinned) throws IOException {
        if (!origin.startsWith("https://") || !RoomAddress.normalize(origin).equals(origin))
            throw new IOException("需要局域网 HTTPS 地址");
        host = URI.create(origin).getHost();
        pin = pinned == null ? null : pinned.clone();
        try {
            KeyStore roots = null;
            if (pin != null) {
                roots = KeyStore.getInstance(KeyStore.getDefaultType());
                roots.load(null, null);
                X509Certificate leaf = (X509Certificate) CertificateFactory.getInstance("X.509")
                    .generateCertificate(new ByteArrayInputStream(pin));
                if (!MessageDigest.isEqual(pin, leaf.getEncoded())) throw new CertificateException("无效证书");
                roots.setCertificateEntry("nearcast-leaf", leaf);
            }
            TrustManagerFactory factory = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm());
            factory.init(roots);
            TrustManager[] managers = factory.getTrustManagers();
            if (managers.length != 1 || !(managers[0] instanceof X509TrustManager))
                throw new CertificateException("无法初始化证书验证");
            verifier = (X509TrustManager) managers[0];
            context = SSLContext.getInstance("TLS");
            context.init(null, new TrustManager[]{this}, null);
        } catch (GeneralSecurityException bad) {
            throw new SSLException("无法初始化主机证书", bad);
        }
    }

    /** OkHttp's standard hostname verifier remains enabled for every request and WebSocket. */
    OkHttpClient.Builder configure(OkHttpClient.Builder builder) {
        return builder.sslSocketFactory(context.getSocketFactory(), this);
    }

    @Override public X509Certificate[] getAcceptedIssuers() { return verifier.getAcceptedIssuers(); }

    @Override public void checkClientTrusted(X509Certificate[] chain, String auth) throws CertificateException {
        throw new CertificateException("仅用于验证房间主机");
    }

    @Override public void checkServerTrusted(X509Certificate[] chain, String auth) throws CertificateException {
        if (chain == null || chain.length == 0) throw new CertificateException("缺少证书");
        X509Certificate leaf = chain[0];
        byte[] der = leaf.getEncoded();
        if (der.length == 0 || der.length > 16384) throw new CertificateException("证书长度无效");
        if (pin != null && !MessageDigest.isEqual(pin, der)) {
            challenge = new Challenge(pin, der);
            throw new CertificateException(challenge.getMessage());
        }
        // A directly trusted certificate may skip these checks in the platform path builder.
        leaf.checkValidity();
        if (leaf.getBasicConstraints() != -1 || leaf.hasUnsupportedCriticalExtension())
            throw new CertificateException("需要主机叶证书");
        boolean[] usage = leaf.getKeyUsage();
        List<String> purposes = leaf.getExtendedKeyUsage();
        if (usage != null && !usage[0] ||
            purposes != null && !purposes.contains("1.3.6.1.5.5.7.3.1") && !purposes.contains("2.5.29.37.0"))
            throw new CertificateException("证书不适用于 TLS 主机");
        Collection<List<?>> sans = leaf.getSubjectAlternativeNames();
        boolean matches = false;
        if (sans != null) for (List<?> san : sans)
            if (san.size() == 2 && Integer.valueOf(7).equals(san.get(0)) && host.equals(san.get(1)))
                matches = true;
        if (!matches) throw new CertificateException("证书未包含此局域网 IP");
        try {
            verifier.checkServerTrusted(chain, auth);
        } catch (CertificateException untrusted) {
            if (pin == null) challenge = new Challenge(null, der);
            throw untrusted;
        }
        accepted = der;
    }

    Challenge challenge() { return challenge; }

    byte[] verified() throws IOException {
        byte[] result = accepted;
        if (result == null) throw new SSLException("未验证主机证书");
        return result.clone();
    }

    static String fingerprint(byte[] certificate) {
        try {
            byte[] bytes = MessageDigest.getInstance("SHA-256").digest(certificate);
            String digits = "0123456789ABCDEF";
            StringBuilder value = new StringBuilder(64);
            for (byte b : bytes) value.append(digits.charAt((b & 255) >>> 4)).append(digits.charAt(b & 15));
            return value.toString();
        } catch (GeneralSecurityException unavailable) {
            throw new IllegalStateException(unavailable);
        }
    }
}
