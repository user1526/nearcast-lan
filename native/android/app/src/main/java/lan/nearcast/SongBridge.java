package lan.nearcast;

import android.app.Activity;
import android.content.ClipData;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Process;
import android.os.SystemClock;
import org.json.JSONObject;

/** The room may request a picker, never specify a URI. Only this bridge can consume
 * the result, and reopening the room invalidates all pending selections and frames. */
final class SongBridge implements SongPlayer.Events {
    private static int nextCode = 64000; // Disjoint from uploads and CinemaPicker.
    private final RoomActivity owner;
    private final CinemaBridge.Port port;
    private long lastPick = -1000;
    private int request = -1;
    private String id;
    private SongPlayer player;

    SongBridge(RoomActivity owner, CinemaBridge.Port port) {
        this.owner = owner;
        this.port = port;
    }

    void receive(String type, JSONObject packet) {
        Object key = packet.opt("id");
        if (!(key instanceof String)) return;
        if ("songPick".equals(type)) {
            String next = (String)key;
            if (!next.matches("[0-9a-f]{32}")) return;
            long now = SystemClock.elapsedRealtime();
            if (id != null || !owner.canShowPanel() || now - lastPick < 700) {
                if (!next.equals(id)) port.send("songCancel", "id", next);
                return;
            }
            lastPick = now;
            id = next;
            request = nextCode++;
            if (nextCode >= 65535) nextCode = 64000;
            Intent pick = new Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
                .setType("audio/*").addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            try { owner.startActivityForResult(pick, request); }
            catch (RuntimeException noDocuments) {
                try { owner.startActivityForResult(pick.setAction(Intent.ACTION_GET_CONTENT), request); }
                catch (RuntimeException unavailable) { failed("系统没有可用的音乐文件选择器。"); }
            }
            return;
        }
        if (!key.equals(id)) return;
        if ("songClose".equals(type)) { close(); return; }
        if (player == null) return;
        if ("songPrepare".equals(type)) { player.prepare(); return; }
        long epoch = CinemaBridge.integer(packet, "epoch");
        if (epoch <= 0) return;
        if ("songAck".equals(type)) player.ack(epoch);
        else if ("songPlay".equals(type))
            player.control(epoch, true, CinemaBridge.integer(packet, "positionMs"), owner.visible());
        else if ("songPause".equals(type)) player.control(epoch, false, 0, false);
    }

    void activityResult(int code, int status, Intent data) {
        if (request < 0 || request != code) return;
        request = -1;
        if (status != Activity.RESULT_OK || data == null) {
            port.send("songCancel", "id", id);
            close();
            return;
        }
        try {
            Uri uri = data.getData();
            ClipData clips = data.getClipData();
            if (clips != null) {
                if (clips.getItemCount() != 1 ||
                    (uri != null && !uri.equals(clips.getItemAt(0).getUri()))) {
                    failed("请选择一个音乐文件。");
                    return;
                }
                uri = clips.getItemAt(0).getUri();
            }
            if (uri == null || !"content".equals(uri.getScheme()) || uri.getAuthority() == null ||
                owner.checkUriPermission(uri, Process.myPid(), Process.myUid(), Intent.FLAG_GRANT_READ_URI_PERMISSION)
                    != PackageManager.PERMISSION_GRANTED) {
                failed("未授予音乐文件读取权限，请重新选择。");
                return;
            }
            CinemaSource source = new CinemaSource(owner.getApplicationContext().getContentResolver(),
                uri, null, null, null);
            player = new SongPlayer(source, this);
            player.open();
        } catch (RuntimeException unavailable) {
            failed("暂时无法打开所选音乐，请稍后重试。");
        }
    }

    @Override public void ready(String name, long durationMs) {
        port.send("songReady", "id", id, "name", name, "durationMs", durationMs);
    }

    @Override public void frame(long epoch, long positionMs, String pcm) {
        port.send("songFrame", "id", id, "epoch", epoch, "positionMs", positionMs, "pcm", pcm);
    }

    @Override public void end(long epoch) {
        port.send("songEnd", "id", id, "epoch", epoch);
    }

    @Override public void failed(String message) {
        // A fatal error revokes the document even if a new seek is crossing the port.
        port.send("songError", "id", id, "message", message);
        close();
    }

    void roomVisible() {
        if (player != null) player.expired();
    }

    void close() {
        request = -1;
        id = null;
        if (player != null) player.close();
        player = null;
    }
}
