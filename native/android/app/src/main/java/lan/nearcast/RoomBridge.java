package lan.nearcast;

import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.ServiceConnection;
import android.net.Uri;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.SystemClock;
import android.webkit.WebMessage;
import android.webkit.WebMessagePort;
import android.view.View;
import java.util.Arrays;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/** A top-frame, exact-origin MessagePort. A navigation always destroys this instance and its port. */
final class RoomBridge implements RoomPlaybackService.Listener {
    private final Handler main = new Handler(Looper.getMainLooper());
    private final RoomActivity owner;
    private final RoomWebView view;
    private final RoomHttp room;
    private final RoomFiles files;
    final CinemaBridge cinema;
    final SongBridge song;
    private final boolean[] requested = new boolean[PcmMixer.IDS.length];
    private WebMessagePort port;
    private RoomPlaybackService service;
    private PlaybackSettings settings;
    private float roomGain = 1f;
    private boolean closed, ready, bound;
    private Boolean windowVisible;
    private int attempts;
    private long lastPanel;
    private final Runnable offer = this::offerPort;
    private final Runnable saveCookies;

    RoomBridge(RoomActivity owner, RoomWebView view, RoomHttp room, RoomFiles files, PlaybackSettings settings) {
        this.owner = owner;
        saveCookies = owner::saveDeviceCookies;
        this.view = view;
        this.room = room;
        this.files = files;
        this.settings = settings;
        cinema = new CinemaBridge(owner, view, this::send);
        song = new SongBridge(owner, this::send);
    }

    void offerPort() {
        if (closed || ready || owner.web != view || !room.document(view.getUrl())) return;
        try {
            if (port != null) port.close();
            WebMessagePort[] ports = view.createWebMessageChannel();
            port = ports[0];
            WebMessagePort offered = port;
            port.setWebMessageCallback(new WebMessagePort.WebMessageCallback() {
                @Override public void onMessage(WebMessagePort endpoint, WebMessage message) {
                    if (closed || port != offered || owner.web != view) return;
                    receive(message.getData());
                }
            }, main);
            view.postWebMessage(new WebMessage("nearcast.android", new WebMessagePort[]{ports[1]}),
                Uri.parse(room.pageOrigin()));
            if (++attempts < 7) main.postDelayed(offer, 1100);
            else main.postDelayed(() -> {
                if (!closed && !ready && owner.web == view)
                    owner.notice("房间页未响应。请检查主机版本并更新系统 WebView，再重新进入。");
            }, 1800);
        } catch (RuntimeException unsupported) {
            close();
            owner.notice("系统 WebView 不支持原生收听。请更新 WebView，或在浏览器中打开房间。");
        }
    }

    private void receive(String raw) {
        if (raw == null || raw.length() > 11500) return;
        try {
            JSONObject packet = new JSONObject(raw);
            if (packet.optInt("v", 0) != 1) return;
            String type = packet.getString("type");
            if ("hello".equals(type)) {
                ready = true;
                LiveTrack.local.attach(this, room.origin, () -> main.post(this::senderMonitor), this::openLive);
                main.removeCallbacks(offer);
                sendReady(settings.enabled);
                windowChanged();
                mediaVolume(owner.mediaVolume);
                senderMonitor();
                return;
            }
            if (!ready) return;
            if (type.startsWith("song")) {
                song.receive(type, packet);
                return;
            }
            if (type.startsWith("cinema")) {
                cinema.receive(type, packet);
                return;
            }
            if ("roomGain".equals(type)) {
                float gain = PcmMixer.GainRamp.checked(packet.opt("gain"), -1f);
                Object sequence = packet.opt("seq");
                if (gain < 0 || (packet.has("seq") && (!(sequence instanceof Integer) || (int)sequence <= 0)))
                    return;
                roomGain = gain;
                if (service != null) service.roomGain(this, roomGain);
                if (sequence != null) send("roomGainAck", "seq", sequence);
                return;
            }
            if ("liveSources".equals(type)) {
                JSONArray sources = packet.getJSONArray("ids");
                if (sources.length() > 8) return;
                String[] ids = new String[sources.length()];
                for (int i = 0; i < ids.length; i++) {
                    ids[i] = sources.getString(i);
                    if (!ids[i].matches("[a-fA-F0-9-]{36}")) return;
                }
                String member = packet.optString("member");
                LiveTrack.local.receiving(this, ids, member.matches("[a-f0-9-]{36}") ? member : null);
                senderMonitor();
                return;
            }
            if ("preference".equals(type)) {
                owner.savePreference(packet);
                return;
            }
            if ("cookiesChanged".equals(type)) {
                if (!room.pageOrigin().equals(room.origin)) return; // Stored synchronously by the pinned gateway.
                // Flush once after a device credential was issued or revoked.
                // No cookie, code or token is read by the bridge.
                main.removeCallbacks(saveCookies);
                main.postDelayed(saveCookies, 100);
                return;
            }
            if ("action".equals(type)) {
                if (service != null && (listening() || service.canResumePlaylist()))
                    service.action(packet.optString("action"));
                return;
            }
            if ("settings".equals(type) || "sender".equals(type) || "download".equals(type)) {
                long now = SystemClock.elapsedRealtime();
                if (now - lastPanel < 700 || !owner.canShowPanel()) return;
                lastPanel = now;
                if ("settings".equals(type)) owner.showAudioOutputs();
                else if ("download".equals(type)) files.save(new RoomHttp.Download(packet));
                else {
                    String mode = packet.getString("mode");
                    if (packet.has("id") && !LiveTrack.local.monitored(this).contains(packet.optString("id"))) {
                        senderMonitor();
                        owner.notice("本机回听已结束");
                        return;
                    }
                    if ("screen".equals(mode) || "audio".equals(mode)) owner.openSender("audio".equals(mode));
                }
                return;
            }
            int bus = PcmMixer.index(packet.optString("id"));
            if (bus < 0) return;
            switch (type) {
                case "open":
                    if (requested[bus]) return;
                    if (!settings.enabled || packet.optInt("rate") != PcmMixer.RATE ||
                        packet.optInt("channels") != PcmMixer.CHANNELS) {
                        error(PcmMixer.IDS[bus], "未启用原生输出，或音频格式不受支持");
                        return;
                    }
                    if (!owner.visible() && !listening() &&
                        !(bus == 0 && service != null && service.canResumePlaylist())) {
                        error(PcmMixer.IDS[bus], "请在前台开启收听");
                        return;
                    }
                    requested[bus] = true;
                    if (service != null) service.open(bus, settings);
                    else bind();
                    break;
                case "pcm":
                    if (requested[bus] && service != null)
                        service.pcm(bus, packet.getLong("seq"), packet.getLong("at"), packet.getString("pcm"));
                    break;
                case "standby":
                    Object waiting = packet.opt("waiting");
                    if (bus == PcmMixer.CINEMA && requested[bus] && service != null && waiting instanceof Boolean)
                        service.cinemaStandby(this, (Boolean)waiting);
                    break;
                case "flush":
                    if (requested[bus] && service != null) service.flush(bus);
                    break;
                case "close":
                    requested[bus] = false;
                    if (service != null) service.close(bus, bus == 0 && packet.optBoolean("standby", false));
                    if (!listening()) owner.routeStatus(0, "");
                    break;
                default: break;
            }
        } catch (JSONException | IllegalArgumentException malformed) {
            // The port accepts only bounded protocol messages and exposes no general-purpose native methods.
        }
    }

    private boolean listening() {
        for (boolean value : requested) if (value) return true;
        return false;
    }

    private void bind() {
        if (bound) return;
        try {
            Intent target = new Intent(owner, RoomPlaybackService.class);
            bound = owner.bindService(target, connection, Context.BIND_AUTO_CREATE);
        } catch (RuntimeException ignored) { bound = false; }
        if (!bound) unavailable();
    }

    private void unavailable() {
        view.foregroundAudio(false);
        service = null;
        for (int i = 0; i < requested.length; i++)
            if (requested[i]) error(PcmMixer.IDS[i], "无法连接原生收听服务");
    }

    private final ServiceConnection connection = new ServiceConnection() {
        @Override public void onServiceConnected(ComponentName name, IBinder binder) {
            if (closed) return;
            service = ((RoomPlaybackService.LocalBinder)binder).service();
            service.attach(RoomBridge.this, owner.getClass());
            service.roomGain(RoomBridge.this, roomGain);
            for (int i = 0; i < requested.length; i++) if (requested[i]) service.open(i, settings);
            if (!listening()) idle(); // The user may have stopped while the binding was pending.
        }
        @Override public void onServiceDisconnected(ComponentName name) { unavailable(); }
        @Override public void onBindingDied(ComponentName name) {
            unavailable();
            if (bound) owner.unbindService(this);
            bound = false;
        }
    };

    private void send(String type, Object... fields) {
        if (!ready || closed || port == null) return;
        try {
            JSONObject packet = new JSONObject().put("v", 1).put("type", type);
            for (int i = 0; i < fields.length; i += 2) packet.put((String)fields[i], fields[i + 1]);
            port.postMessage(new WebMessage(packet.toString()));
        } catch (JSONException | IllegalStateException disconnected) { close(); }
    }

    void windowChanged() {
        if (!ready || closed || owner.web != view) return;
        boolean visible = owner.visible() && view.getWindowVisibility() == View.VISIBLE;
        if (windowVisible != null && windowVisible == visible) return;
        windowVisible = visible;
        if (visible && service != null) service.roomVisible();
        if (visible) song.roomVisible();
        send("roomWindow", "visible", visible);
    }

    @Override public void foregroundAudio(boolean enabled) {
        if (!closed && owner.web == view) view.foregroundAudio(enabled);
    }

    @Override public void checkTransport(boolean networkRestored) {
        if (closed || !ready || owner.web != view || !view.servingAudio()) return;
        // Re-apply only the bundled transport's existing media lifecycle. No reload,
        // fresh authentication, roomWindow change or user-initiated play command.
        if (!owner.visible() || view.getWindowVisibility() != View.VISIBLE) view.refreshTransport();
        send(networkRestored ? "networkRestored" : "playbackStalled");
    }

    String diagnostics() {
        return service == null ? "当前没有原生收听任务。" : service.diagnostics();
    }

    @Override public void idle() {
        // stopSelf() alone cannot destroy a bound service. Let the current
        // callback finish (including expiry/error delivery), then recheck any
        // simultaneous subscription, pause hold, or change of output.
        RoomPlaybackService previous = service;
        main.post(() -> {
            if (closed || previous == null || previous != service || listening() ||
                previous.canResumePlaylist()) return;
            service = null;
            previous.detach(this);
            if (bound) owner.unbindService(connection);
            bound = false;
        });
    }

    void mediaVolume(MediaVolume level) {
        if (level.current >= 0) send("mediaVolume", "current", level.current, "max", level.max,
            "muted", level.muted, "fixed", level.fixed);
        else send("mediaVolumeUnavailable");
    }

    private void senderMonitor() {
        send("senderMonitor", "ids", new JSONArray(LiveTrack.local.monitored(this)),
            "shared", new JSONArray(LiveTrack.local.shared(this)));
    }

    private boolean openLive(String id) {
        if (closed || !ready || owner.web != view || owner.isFinishing() || owner.isDestroyed() ||
            !room.document(view.getUrl()) || !LiveTrack.local.shared(this).contains(id)) return false;
        try {
            // Bring the attached singleTask room back without an invite or a new connection.
            owner.startActivity(new Intent(owner, owner.getClass()).addFlags(Intent.FLAG_ACTIVITY_REORDER_TO_FRONT));
            send("liveControls", "id", id);
            return true;
        } catch (RuntimeException unavailable) { return false; }
    }

    private void sendReady(boolean enabled) {
        sendReady(enabled, false);
    }

    private void sendReady(boolean enabled, boolean reconfiguring) {
        send("ready", "platform", owner.isTelevision() ? "tv" : "android",
            "origin", room.origin,
            "reconfiguring", reconfiguring,
            "roomGain", true, "cinemaPcm", true, "cinema", true, "songPcm", true,
            "enabled", enabled, "leadMs", PcmMixer.leadMs(settings.outputs),
            "tailMs", PcmMixer.tailMs(settings.outputs), "outputs", settings.outputs.length);
    }

    void configure(PlaybackSettings next) {
        sendReady(false, true);
        // A paused playlist can still own a standby AudioTrack with the old gain and route.
        if (listening() || (service != null && service.canResumePlaylist())) {
            Arrays.fill(requested, false);
            if (service != null) {
                service.detach(this);
                service.attach(this, owner.getClass());
                service.roomGain(this, roomGain);
            }
        }
        settings = next;
        owner.routeStatus(0, "");
        sendReady(settings.enabled);
        // A route change may detach the last input without a following
        // open (e.g. web playback or playlist standby). Recheck after dispatch.
        if (service != null && !listening()) idle();
    }

    @Override public void active(String id, boolean paused) {
        if (paused) send("active", "id", id, "paused", true);
        else send("active", "id", id);
    }
    @Override public void action(String action) { send("action", "action", action); }
    @Override public void notice(String message) { send("notice", "message", message); }
    @Override public void routes(int count, String status) { owner.routeStatus(count, status); }

    @Override public void error(String id, String reason) {
        int bus = PcmMixer.index(id);
        if (bus >= 0) requested[bus] = false;
        send("error", "id", id, "message", reason);
        if (!listening()) owner.routeStatus(0, reason);
    }

    @Override public void stopped(String message) {
        Arrays.fill(requested, false);
        owner.routeStatus(0, message);
        send("action", "action", "stop");
    }

    void close() {
        if (closed) return;
        closed = true;
        view.foregroundAudio(false);
        song.close();
        cinema.close();
        LiveTrack.local.detach(this);
        main.removeCallbacks(offer);
        main.removeCallbacks(saveCookies);
        if (port != null) {
            try { port.close(); } catch (RuntimeException ignored) {}
            port = null;
        }
        if (service != null) service.detach(this);
        if (bound) owner.unbindService(connection);
        bound = false;
        service = null;
    }
}
