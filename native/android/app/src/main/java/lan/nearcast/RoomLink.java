package lan.nearcast;

import java.io.IOException;
import java.util.HashSet;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import javax.net.ssl.SSLException;
import okhttp3.Call;
import okhttp3.Callback;
import okhttp3.Dispatcher;
import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;
import okhttp3.WebSocket;
import okhttp3.WebSocketListener;
import okio.ByteString;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/** LAN-only HTTP + web socket transport. Never reconnect or re-capture without a new user grant. */
final class RoomLink extends WebSocketListener {
    interface Events {
        void ready();
        default void audienceChanged() {}
        void trackEnded(LiveTrack track);
        void stopped(String reason);
    }
    private static final MediaType JSON = MediaType.get("application/json");
    private static final MediaType JPEG = MediaType.get("image/jpeg");
    private static final int VERSION = 3;
    private final ShareSpec spec;
    private final boolean television;
    private final Events events;
    private final OkHttpClient client;
    private final AtomicBoolean ended = new AtomicBoolean();
    private final AtomicBoolean posting = new AtomicBoolean();
    private final AtomicInteger failures = new AtomicInteger();
    private volatile String token, member, relay;
    private volatile WebSocket socket;
    private volatile MonitorTimeline monitor;
    private volatile PreviewTimeline preview;
    private volatile boolean subscribed;
    private volatile Audience audience = new Audience();
    private boolean announced, started, requestedAudio;

    RoomLink(ShareSpec spec, Events events) {
        this(spec, false, null, events);
    }

    RoomLink(ShareSpec spec, boolean television, byte[] leaf, Events events) {
        this.television = television;
        this.spec = spec;
        this.events = events;
        OkHttpClient.Builder transport = new OkHttpClient.Builder()
            .followRedirects(false).followSslRedirects(false)
            .proxy(java.net.Proxy.NO_PROXY)
            .connectTimeout(6, TimeUnit.SECONDS).readTimeout(9, TimeUnit.SECONDS)
            .writeTimeout(7, TimeUnit.SECONDS).pingInterval(6, TimeUnit.SECONDS)
            .retryOnConnectionFailure(false);
        if (spec.address.startsWith("https://") != (leaf != null))
            throw new IllegalArgumentException("请重新验证主机证书");
        if (leaf != null) {
            try { new RoomTls(spec.address, leaf).configure(transport); }
            catch (IOException invalid) { throw new IllegalArgumentException("主机证书无效", invalid); }
        }
        client = transport.build();
    }

    private Request.Builder request(String path) {
        return new Request.Builder().url(spec.address + path)
                .header("User-Agent", "NearcastAndroid").header("X-Nearcast", "1").header("Origin", spec.address);
    }

    void open() { open(null,0); }
    void open(DeviceCookie authorization,int period) {
        if (ended.get()) return;
        if (authorization!=null && !authorization.matches(spec.address)) {stop("设备授权与房间地址不匹配");return;}
        try {
            boolean restore = spec.code.isEmpty();
            String path = restore ? "/api/device" : "/api/join";
            String cookie = authorization == null ? null : authorization.header(path);
            if (restore && cookie == null) { stop("已记住的授权不可用，请重新输入配对码"); return; }
            if (period != 0 && authorization == null) { stop("此房间不支持记住发送端"); return; }
            JSONObject identity = new JSONObject().put("name",spec.name)
                .put("kind",television ? "desktop" : "phone");
            if (!restore) {
                identity.put("code",spec.code);
                if (period==1 || period==2) identity.put("remember",true);
                if (period==2) identity.put("permanent",true);
            }
            Request.Builder builder = request(path+"?sender=1");
            if (cookie != null) builder.header("Cookie",cookie);
            Request req = builder.post(RequestBody.create(identity.toString(),JSON)).build();
            client.newCall(req).enqueue(new Callback() {
                @Override public void onFailure(Call call, IOException error) { networkFailure(error); }
                @Override public void onResponse(Call call, Response response) {
                    try (Response ignored = response) {
                        if (ended.get()) return;
                        if (authorization!=null) {
                            try { authorization.update(path,cookie,response); }
                            catch (IOException failure) { stop("无法保存设备授权，请检查本机安全存储"); return; }
                        }
                        if (!response.isSuccessful()) {
                            stop(response.code() == 401 ? "授权已失效，请重新输入配对码" :
                                response.code() == 409 ? "该设备已在分享，或房间人数已满" :
                                response.code() == 403 ? "配对码不正确或房间已锁定" :
                                response.code() == 429 ? "配对过于频繁，请稍后再试" : "无法加入，请确认地址和房间人数");
                            return;
                        }
                        String body = response.peekBody(4096).string();
                        JSONObject data = new JSONObject(body);
                        member = data.getString("id");
                        token = data.getString("token");
                        if (!member.matches("[0-9a-f-]{36}") || !token.matches("[A-Za-z0-9_-]{43}"))
                            throw new IOException("invalid session");
                        synchronized (RoomLink.this) {
                            if (ended.get()) return;
                            // Stopping cancels outstanding JPEG uploads immediately. A separate
                            // dispatcher lets the leave message and the close handshake finish.
                            socket = client.newBuilder().dispatcher(new Dispatcher()).build()
                                    .newWebSocket(request("/ws").build(),RoomLink.this);
                        }
                    } catch (Exception error) { stop("主机响应不完整，请确认邻享版本"); }
                }
            });
        } catch (IOException | JSONException error) { stop("无法读取配对信息"); }
    }

    private void networkFailure(Throwable error) {
        stop(error instanceof SSLException ? "HTTPS 验证失败，请在主机上核对证书与地址" : "无法连接主机，请检查同一 Wi-Fi 和房间地址");
    }

    void announceWindow(int center) {
        if (center!=1000 && center!=3000 && center!=5000) return;
        try { send(new JSONObject().put("type","sync.window").put("scope","both").put("centerMs",center)); }
        catch (JSONException ignored) {}
    }

    // Built on the socket thread and published as a single snapshot. The room
    // page may hold a separate seat on this device, identified only locally.
    static final class Audience {
        private final HashSet<String> receivers = new HashSet<>(), followers = new HashSet<>();
        private boolean known = true;

        boolean add(JSONObject source, String owner) {
            JSONArray listeners = source.optJSONArray("listeners");
            JSONArray reports = source.optJSONArray("followers");
            if (reports == null) known = false;
            HashSet<String> following = new HashSet<>();
            for (int i = 0; reports != null && i < reports.length(); i++) following.add(reports.optString(i));
            boolean monitor = false;
            for (int i = 0; listeners != null && i < listeners.length(); i++) {
                String id = listeners.optString(i);
                if (owner.equals(id)) monitor = true;
                else if (id.length() == 36) {
                    receivers.add(id);
                    if (following.contains(id)) followers.add(id);
                }
            }
            return monitor;
        }

        int total(String local) { return receivers.size() - (receivers.contains(local) ? 1 : 0); }
        int following(String local) {
            return known ? followers.size() - (followers.contains(local) ? 1 : 0) : -1;
        }
        boolean same(Audience other) {
            return known == other.known && receivers.equals(other.receivers) && followers.equals(other.followers);
        }
    }

    int audience() { return audience.total(null); }
    Audience audienceSnapshot() { return audience; }

    private boolean send(JSONObject command) {
        WebSocket channel = socket;
        if (ended.get() || channel == null) return false;
        if (channel.send(command.toString())) return true;
        stop("房间连接已结束");
        return false;
    }

    @Override public synchronized void onOpen(WebSocket channel, Response response) {
        if (ended.get()) { channel.cancel(); return; }
        try {
            send(new JSONObject().put("type","session.hello").put("token",token).put("version",VERSION));
        } catch (JSONException error) { stop("无法验证房间"); }
    }

    private void announceAudio() throws JSONException {
        requestedAudio = true;
        for (LiveTrack source : spec.tracks) {
            if (!send(new JSONObject().put("type","live.publish").put("id",source.id)
                    .put("label",source.label).put("source",source.uid == -1 ? "system" : "app"))) return;
        }
    }

    // Keep upload and return audio on the same authenticated member. Subscription
    // errors and output failures are local to the monitor, never a reason to end capture.
    synchronized void monitor(MonitorTimeline next) {
        if (monitor == next) return;
        if (monitor != null) monitor.close();
        if (subscribed) subscribe(null);
        subscribed = false;
        if (ended.get()) {
            if (next != null) next.close();
            return;
        }
        monitor = next;
        if (next != null) calibrate();
    }

    private void subscribe(MonitorTimeline next) {
        try {
            for (LiveTrack track : spec.tracks) {
                if (!track.approved || track.removed) continue;
                JSONObject listen = new JSONObject().put("type", "live.listen")
                    .put("id", track.id).put("enabled", next != null);
                if (next != null) listen.put("monitor", true).put("bufferMs", next.backfill());
                if (!send(listen)) return;
            }
        } catch (JSONException error) {
            if (next != null) next.fail("无法请求本机回听");
        }
    }

    private synchronized void calibrated(MonitorTimeline current, JSONObject message) {
        if (current == null || current != monitor || ended.get()) return;
        boolean valid = current.pong(message.optLong("sentAt", -1), message.optLong("receivedAtServer", -1),
            message.optLong("sentAtServer", -1));
        if (!subscribed && valid) {
            // The first valid round trip separates this generation from any prior
            // unsubscription. Even the oldest returned packet can now be clocked.
            subscribed = true;
            subscribe(current);
        }
    }

    synchronized void calibrate() {
        MonitorTimeline current = monitor;
        if (current == null || ended.get()) return;
        long sent = current.ping();
        if (sent < 0) return;
        try { send(new JSONObject().put("type", "clock.ping").put("sentAt", sent)); }
        catch (JSONException ignored) { current.fail("无法请求主机校时"); }
    }

    @Override public void onMessage(WebSocket channel, ByteString packet) {
        MonitorTimeline current = monitor;
        if (current != null && !ended.get() && packet.size() == 52 + LiveTrack.BYTES)
            current.accept(packet.toByteArray());
    }

    // A full 80 × 4000 board can contain six-character JSON escapes for every code unit.
    static final int MAX_STATE_CHARS = 2 * 1024 * 1024;

    @Override public void onMessage(WebSocket channel, String text) {
        if (ended.get()) return;
        if (text.length() > MAX_STATE_CHARS) { stop("主机返回的状态过大"); return; }
        try {
            JSONObject message = new JSONObject(text);
            String type = message.getString("type");
            MonitorTimeline currentMonitor = monitor;
            if ("clock.pong".equals(type)) {
                calibrated(currentMonitor, message);
                return;
            }
            if ("error".equals(type)) {
                String request = message.optString("request");
                if ("sync.window".equals(request)) return;
                if ("live.listen".equals(request) || "clock.ping".equals(request) ||
                    (currentMonitor != null && request.isEmpty() && "invalid".equals(message.optString("code")))) {
                    if (currentMonitor != null && (subscribed || !"live.listen".equals(request)))
                        currentMonitor.fail("主机未接受回听，分享仍在继续");
                    return;
                }
                stop("screen.start".equals(request) ? "已有其他设备在共享屏幕" :
                    "live.publish".equals(request) ? "房间声音通道不足，请减少音轨或稍后重试" :
                    "主机拒绝了本次共享，请确认版本和配对状态");
                return;
            }
            if (!"room.state".equals(type)) return;
            JSONObject room = message.getJSONObject("room");
            JSONArray members = room.getJSONArray("members");
            boolean found = false;
            for (int i = 0; i < members.length(); i++)
                if (member.equals(members.getJSONObject(i).getString("id"))) found = true;
            if (!found) { stop("当前设备已不在房间"); return; }
            if (!announced) {
                announced = true;
                if (spec.screen) {
                    if (!room.isNull("screenOwnerId")) { stop("已有设备在共享屏幕"); return; }
                    send(new JSONObject().put("type","screen.start").put("mode","relay"));
                    return;
                }
            }
            if (spec.screen) {
                boolean own = member.equals(room.optString("screenOwnerId"));
                String current = room.optString("relayId","");
                if (relay != null && (!own || !relay.equals(current))) { stop("主机已结束屏幕共享"); return; }
                if (!own) return;
                if (!current.matches("[0-9a-f-]{36}")) { stop("房间不支持画面中转"); return; }
                relay = current;
            }
            if (!requestedAudio && spec.tracks.length > 0) { announceAudio(); return; }
            JSONArray sources = room.optJSONArray("live");
            int approved = 0;
            Audience next = new Audience();
            for (LiveTrack track : spec.tracks) {
                if (track.removed) continue;
                boolean active = false, listening = false;
                for (int i = 0; sources != null && i < sources.length(); i++) {
                    JSONObject source = sources.getJSONObject(i);
                    if (member.equals(source.getString("ownerId")) && track.id.equals(source.getString("id"))) {
                        active = true;
                        listening = next.add(source, member);
                        break;
                    }
                }
                if (track.approved && !active) {
                    track.removed = true;
                    events.trackEnded(track);
                }
                track.approved = active;
                if (currentMonitor != null) currentMonitor.confirm(track, listening);
                if (active) approved++;
            }
            if (!audience.same(next)) {
                audience = next;
                if (started) events.audienceChanged();
            }
            if (started && !spec.screen && approved == 0) { stop("主机已结束声音分享"); return; }
            if (!started && approved == spec.tracks.length && !ended.get()) {
                started = true;
                events.ready();
            }
        } catch (JSONException failure) { stop("房间协议不兼容，请更新主机或发送端"); }
    }

    void audio(LiveTrack track, byte[] pcm) {
        WebSocket channel = socket;
        if (ended.get() || channel == null || !track.approved || track.removed) return;
        byte[] packet = track.encode(pcm);
        if (channel.queueSize() < 192 * 1024 && !channel.send(ByteString.of(packet)))
            stop("声音传输已中断");
    }

    boolean canSendFrame() { return relay != null && !ended.get() && !posting.get(); }

    synchronized void preview(PreviewTimeline next) {
        if (preview != null) preview.close();
        if (ended.get() && next != null) next.close();
        preview = ended.get() ? null : next;
    }

    void image(byte[] bytes) {
        if (bytes.length > 512 * 1024 || !canSendFrame() || !posting.compareAndSet(false,true)) return;
        PreviewTimeline local = preview;
        long sent = local == null ? 0 : local.now();
        Request request = request("/api/screen/" + relay).header("Authorization","Bearer " + token)
                .post(RequestBody.create(bytes,JPEG)).build();
        client.newCall(request).enqueue(new Callback() {
            @Override public void onFailure(Call call, IOException error) { complete(false); }
            @Override public void onResponse(Call call, Response response) {
                try (Response ignored = response) {
                    if (response.code() == 401 || response.code() == 403) { stop("共享授权已失效"); return; }
                    if (response.code() == 204 && local != null && local == preview && !ended.get())
                        local.uploaded(bytes, sent, response.header("X-Frame-Time"), monitor);
                    complete(response.code() == 204);
                }
            }
            private void complete(boolean ok) {
                if (ok) failures.set(0);
                else if (failures.incrementAndGet() >= 3) stop("画面传输失败，已停止共享");
                posting.set(false);
            }
        });
    }

    @Override public void onClosing(WebSocket channel, int code, String reason) {
        channel.close(1000,null);
        stop(code == 4003 ? "主机已移除此设备" : "主机已断开连接");
    }
    @Override public void onClosed(WebSocket channel, int code, String reason) { stop("房间已关闭"); }
    @Override public void onFailure(WebSocket channel, Throwable error, Response response) { networkFailure(error); }

    synchronized void stop(String reason) {
        if (!ended.compareAndSet(false,true)) return;
        preview(null);
        if (monitor != null) monitor.close();
        monitor = null;
        subscribed = false;
        for (LiveTrack track : spec.tracks) track.approved = false;
        WebSocket channel = socket;
        socket = null;
        if (channel != null) {
            channel.send("{\"type\":\"session.leave\"}");
            channel.close(1000,null);
        }
        RoomTls.shutdown(client, null);
        events.stopped(reason);
    }
}
