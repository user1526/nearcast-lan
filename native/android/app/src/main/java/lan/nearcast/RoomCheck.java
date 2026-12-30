package lan.nearcast;

import android.app.Activity;
import android.app.AlertDialog;
import java.io.Closeable;
import java.io.IOException;
import java.security.MessageDigest;
import java.util.concurrent.ExecutorService;
import javax.net.ssl.SSLException;

/** The receiver and the separate projection sender share one certificate decision.
 * A challenge has no open connection. A confirmation starts a fresh, pinned handshake. */
final class RoomCheck implements Closeable {
    interface Events {
        void ready(RoomTrust trust, boolean migrate);
        void failed(String reason);
    }

    private final Activity owner;
    private final ExecutorService io;
    private final RoomHttp room;
    private final RoomTrust trust;
    private final Events events;
    private volatile boolean stopped;
    private AlertDialog prompt;

    RoomCheck(Activity owner, ExecutorService io, RoomHttp room, Events events) {
        this.owner = owner;
        this.io = io;
        this.room = room;
        this.events = events;
        this.trust = room.origin.startsWith("https://") ? new RoomTrust(owner, room.origin) : null;
    }

    private void post(Runnable task) {
        owner.runOnUiThread(() -> {
            if (!stopped && !owner.isFinishing() && !owner.isDestroyed()) task.run();
        });
    }

    private void fail(String reason) { post(() -> events.failed(reason)); }

    void start() { verify(null); }

    private void verify(byte[] confirmed) {
        io.execute(() -> {
            if (stopped) return;
            try {
                byte[] saved = trust == null ? null : trust.certificate();
                if (confirmed != null && saved != null && !MessageDigest.isEqual(confirmed, saved)) {
                    fail("核对期间主机证书已变化，请重新连接。");
                    return;
                }
                if (!room.probe(confirmed == null ? saved : confirmed)) {
                    fail("该地址没有返回兼容的邻享房间。请核对主机版本、协议和端口。");
                    return;
                }
                if (stopped) return;
                if (trust != null) trust.bind(room.verifiedLeaf(), confirmed != null);
                post(() -> events.ready(trust, trust != null && confirmed == null));
            } catch (RoomTls.Challenge challenge) {
                if (confirmed != null) fail("核对期间主机证书已变化，请重新连接。");
                else present(challenge.previous, challenge.presented);
            } catch (SSLException invalid) {
                fail("HTTPS 验证失败。请在主机上核对证书有效期和局域网 IP 地址。");
            } catch (IOException | RuntimeException failure) {
                fail(trust == null ? "无法连接房间。请检查局域网地址和主机服务。" :
                    "无法验证房间。请检查局域网地址、主机服务和本机安全存储。");
            }
        });
    }

    /** Reviewing a stored certificate never contacts the host. */
    void review() {
        io.execute(() -> {
            try {
                byte[] saved = trust.certificate();
                if (saved == null) fail("本机尚未保存这个地址的证书。");
                else present(saved, null);
            } catch (IOException | RuntimeException failure) {
                fail("无法读取已保存的主机证书，请检查本机安全存储。");
            }
        });
    }

    private void present(byte[] previous, byte[] presented) {
        post(() -> prompt = RoomTrustDialog.show(owner, room.origin, previous, presented, () -> {
            prompt = null;
            if (stopped || owner.isFinishing() || owner.isDestroyed()) return;
            if (previous == null) verify(presented);
            else io.execute(() -> {
                try {
                    trust.forget(previous);
                    fail("已删除本机保存的证书和设备授权。请重新连接并核对指纹。");
                } catch (IOException | RuntimeException failure) {
                    fail("未能删除主机证书。请检查本机安全存储或重新打开证书。");
                }
            });
        }, () -> {
            prompt = null;
            fail("");
        }));
    }

    @Override public void close() {
        stopped = true;
        if (prompt != null) prompt.dismiss();
        prompt = null;
    }
}
