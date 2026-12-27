package lan.nearcast;

import java.io.IOException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import javax.net.ssl.SSLException;
import okhttp3.Call;
import okhttp3.Callback;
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
        void trackEnded(LiveTrack track);
        void stopped(String reason);
    }
    private static final MediaType JSON = MediaType.get("application/json");
    private static final MediaType JPEG = MediaType.get("image/jpeg");
    private static final int VERSION = 3;
    private final ShareSpec spec;
    private final Events events;
    private final OkHttpClient client = new OkHttpClient.Builder()
        .followRedirects(false).followSslRedirects(false)
        .proxy(java.net.Proxy.NO_PROXY)
        .connectTimeout(6, TimeUnit.SECONDS).readTimeout(9, TimeUnit.SECONDS)
        .writeTimeout(7, TimeUnit.SECONDS).pingInterval(6, TimeUnit.SECONDS)
        .retryOnConnectionFailure(false).build();
    private final AtomicBoolean ended = new AtomicBoolean();
    private final AtomicBoolean posting = new AtomicBoolean();
    private final AtomicInteger failures = new AtomicInteger();
    private volatile String token, member, relay;
    private volatile WebSocket socket;
    private boolean announced, started, requestedAudio;

    RoomLink(ShareSpec spec, Events events) {
        this.spec = spec;
        this.events = events;
    }

    private Request.Builder request(String path) {
        return new Request.Builder().url(spec.address + path)
                .header("X-Nearcast", "1").header("Origin", spec.address);
    }

    void open() {
        if (ended.get()) return;
        try {
            JSONObject identity = new JSONObject().put("code",spec.code).put("name",spec.name).put("kind","phone");
            Request req = request("/api/join").post(RequestBody.create(identity.toString(),JSON)).build();
            client.newCall(req).enqueue(new Callback() {
                @Override public void onFailure(Call call, IOException error) { networkFailure(error); }
                @Override public void onResponse(Call call, Response response) {
                    try (Response ignored = response) {
                        if (ended.get()) return;
                        if (!response.isSuccessful()) {
                            stop(response.code() == 403 ? "配对码不正确或房间已锁定" :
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
                            socket = client.newWebSocket(request("/ws").build(),RoomLink.this);
                        }
                    } catch (Exception error) { stop("主机响应不完整，请确认邻享版本"); }
                }
            });
        } catch (JSONException error) { stop("无法读取配对信息"); }
    }

    private void networkFailure(Throwable error) {
        stop(error instanceof SSLException ? "HTTPS 验证失败，请在主机上核对证书与地址" : "无法连接主机，请检查同一 Wi-Fi 和房间地址");
    }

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

    // A full 80 × 4000 board can contain six-character JSON escapes for every code unit.
    static final int MAX_STATE_CHARS = 2 * 1024 * 1024;

    @Override public void onMessage(WebSocket channel, String text) {
        if (ended.get()) return;
        if (text.length() > MAX_STATE_CHARS) { stop("主机返回的状态过大"); return; }
        try {
            JSONObject message = new JSONObject(text);
            String type = message.getString("type");
            if ("error".equals(type)) {
                String request = message.optString("request");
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
            for (LiveTrack track : spec.tracks) {
                if (track.removed) continue;
                boolean active = false;
                for (int i = 0; sources != null && i < sources.length(); i++) {
                    JSONObject source = sources.getJSONObject(i);
                    if (member.equals(source.getString("ownerId")) && track.id.equals(source.getString("id")))
                        active = true;
                }
                if (track.approved && !active) {
                    track.removed = true;
                    events.trackEnded(track);
                }
                track.approved = active;
                if (active) approved++;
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

    void image(byte[] bytes) {
        if (bytes.length > 512 * 1024 || !canSendFrame() || !posting.compareAndSet(false,true)) return;
        Request request = request("/api/screen/" + relay).header("Authorization","Bearer " + token)
                .post(RequestBody.create(bytes,JPEG)).build();
        client.newCall(request).enqueue(new Callback() {
            @Override public void onFailure(Call call, IOException error) { complete(false); }
            @Override public void onResponse(Call call, Response response) {
                try (Response ignored = response) {
                    if (response.code() == 401 || response.code() == 403) { stop("共享授权已失效"); return; }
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
        for (LiveTrack track : spec.tracks) track.approved = false;
        WebSocket channel = socket;
        socket = null;
        if (channel != null) {
            channel.send("{\"type\":\"session.leave\"}");
            channel.close(1000,null);
        }
        client.dispatcher().cancelAll();
        client.connectionPool().evictAll();
        events.stopped(reason);
    }
}
