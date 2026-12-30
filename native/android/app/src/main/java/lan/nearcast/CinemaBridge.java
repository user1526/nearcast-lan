package lan.nearcast;

import android.app.AlertDialog;
import android.content.Intent;
import android.net.Uri;
import android.os.SystemClock;
import android.webkit.WebView;
import java.util.concurrent.Executor;
import java.util.concurrent.RejectedExecutionException;
import org.json.JSONObject;

/** Lives exactly as long as the top-frame RoomBridge. The port accepts timing and layout, never paths. */
final class CinemaBridge implements CinemaPicker.Result, CinemaPlayer.Events {
    interface Port { void send(String type, Object... fields); }
    private final RoomActivity owner;
    private final WebView web;
    private final Port port;
    // Two independent decode cursors per movie, plus headroom for a retiring pair. A hung
    // native extractor cannot block the picker or queue a replacement indefinitely.
    private static final Executor PLAYERS = CinemaReads.workers("Cinema decode", 4);
    private static final Executor PICKERS = CinemaReads.workers("Cinema library", 2);
    private CinemaPicker picker;
    private CinemaPlayer player;
    private CinemaScreen screen;
    private AlertDialog track;
    private JSONObject bounds;
    private long lastPick = -1000;

    CinemaBridge(RoomActivity owner, WebView web, Port port) {
        this.owner = owner;
        this.web = web;
        this.port = port;
    }

    static long integer(JSONObject packet, String field) {
        Object value = packet.opt(field);
        if (!(value instanceof Number)) return -1;
        Number n = (Number)value;
        long v = n.longValue();
        return v >= 0 && v <= 9007199254740991L && n.doubleValue() == v ? v : -1;
    }

    void receive(String type, JSONObject packet) {
        if ("cinemaClose".equals(type)) {
            clear();
            bounds = null;
        } else if ("cinemaPick".equals(type)) {
            if (picker != null || track != null) return;
            long now = SystemClock.elapsedRealtime();
            if (!owner.canShowPanel() || now - lastPick < 700) { send("cinemaCancel"); return; }
            lastPick = now;
            clear();
            picker = new CinemaPicker(owner, PICKERS, this);
            picker.show();
        } else if ("cinemaRect".equals(type)) {
            bounds = packet;
            if (screen != null) screen.bounds(packet);
        } else if (player != null && screen != null) {
            long id = integer(packet, "epoch");
            if (id < 0) return;
            if ("cinemaSeek".equals(type))
                player.seek(id, integer(packet, "positionMs"), Boolean.TRUE.equals(packet.opt("recoverPicture")));
            if ("cinemaRead".equals(type)) player.read(id, integer(packet, "untilMs"));
            if ("cinemaSuspend".equals(type)) player.suspend(id);
            if ("cinemaPlay".equals(type)) {
                if (owner.visible()) player.play(id, integer(packet, "at"));
                else player.background(true);
            }
        }
    }

    String counters() {
        if (player == null || screen == null) return "idle";
        return owner.isTelevision() ? player.renderedCounters() : screen.counters();
    }

    boolean showingVideo() {
        return player != null && screen != null && screen.showingVideo();
    }

    void activityResult(int code, int status, Intent data) {
        if (picker != null) picker.activityResult(code, status, data);
    }

    void permissionResult(int code) {
        if (picker != null) picker.permissionResult(code);
    }

    @Override public void file(Uri document, String url, String authorization, String name) {
        if (picker == null) return;
        picker.close();
        picker = null;
        try {
            CinemaSource source = new CinemaSource(owner.getApplicationContext().getContentResolver(),
                document, url, authorization, name);
            player = new CinemaPlayer(PLAYERS, source, this, owner.isTelevision());
            player.open();
        } catch (RejectedExecutionException busy) {
            failed("之前的片源仍在退出，请稍后重新选择视频。");
        } catch (RuntimeException invalid) {
            failed("无法打开所选视频。请使用本机文件或有效的局域网视频地址。");
        }
    }

    @Override public void prepared(CinemaSource source) {
        if (source.audioTracks.size() == 1) { ready(source, 0); return; }
        track = new AlertDialog.Builder(owner).setTitle("选择观影音轨")
            .setItems(source.choices.toArray(new String[0]), (d, index) -> ready(source, index))
            .setOnKeyListener(RoomUi::cancelKey).setOnCancelListener(d -> cancel())
            .setNegativeButton("取消", (d, i) -> cancel()).show();
    }

    private void ready(CinemaSource source, int index) {
        track = null;
        if (player == null) return;
        if (!web.isHardwareAccelerated()) { failed("系统未启用视频画面硬件加速。"); return; }
        player.select(index);
        screen = new CinemaScreen(owner, web, source, player);
        if (bounds != null) screen.bounds(bounds);
        send("cinemaReady", "name", source.title, "durationMs", source.durationMs,
            "reserveMs", owner.isTelevision() ? source.audioReserveMs() : 0);
    }

    @Override public void keepScreenOn(boolean enabled) {
        if (screen != null) screen.playing(enabled);
    }

    @Override public void send(String type, Object... fields) { port.send(type, fields); }

    @Override public void cancel() {
        clear();
        send("cinemaCancel");
    }

    @Override public void failed(String message) {
        clear();
        send("cinemaError", "message", message);
    }

    void background() {
        if (player != null) player.background(false);
    }

    private void clear() {
        if (picker != null) picker.close();
        picker = null;
        if (track != null) track.dismiss();
        track = null;
        if (player != null) player.close();
        player = null;
        if (screen != null) screen.close();
        screen = null;
    }

    void close() {
        clear();
    }
}
