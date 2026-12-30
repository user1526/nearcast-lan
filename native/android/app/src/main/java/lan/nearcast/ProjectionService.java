package lan.nearcast;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.ServiceInfo;
import android.content.res.Configuration;
import android.graphics.Rect;
import android.media.AudioManager;
import android.media.projection.MediaProjection;
import android.media.projection.MediaProjectionManager;
import android.os.Build;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.IBinder;
import java.util.ArrayList;
import java.util.Iterator;
import java.util.List;
import java.util.concurrent.atomic.AtomicBoolean;

/** A single explicit Android projection grant. Never sticky and never restarted in the background. */
public final class ProjectionService extends Service {
    static final String STOP = "lan.nearcast.STOP";
    static final String STATUS = "lan.nearcast.STATUS";
    static final String MONITOR = "lan.nearcast.MONITOR";
    static final String MONITOR_STATUS = "lan.nearcast.MONITOR_STATUS";
    private static final String ROOM_VISIBILITY = "lan.nearcast.ROOM_VISIBILITY";
    private static final String CHANNEL = "nearcast_projection";
    private static final int NOTIFICATION = 31;
    static volatile boolean running;
    static volatile boolean sharingScreen;
    private static volatile boolean roomVisible;
    static volatile String message = "等待连接";
    static volatile SenderMonitor.State monitorState;
    static volatile boolean senderVisible;
    private final HandlerThread thread = new HandlerThread("Nearcast Media");
    private final AtomicBoolean ending = new AtomicBoolean();
    private final List<PlaybackSource> captures = new ArrayList<>();
    private Handler worker;
    private MediaLocks audioLocks;
    private MediaProjection projection;
    private volatile RoomLink room;
    private ScreenSource picture;
    private volatile SenderMonitor monitor;
    private boolean systemVisible = true;
    private boolean visibilityKnown, window, nativeSync;
    private volatile ShareSpec spec;
    private final Runnable deadline = () -> finish("连接房间超时，已停止共享");
    // Shield the whole frame, including system input surfaces, while the local room is visible.
    static void roomVisibility(Context context, boolean visible) {
        roomVisible = visible;
        if (sharingScreen) context.sendBroadcast(new Intent(ROOM_VISIBILITY).setPackage(context.getPackageName()));
    }

    private void updatePictureVisibility() {
        if (monitor != null) monitor.visible(visibilityKnown && systemVisible && !roomVisible);
        if (picture != null) picture.visibility(systemVisible && !roomVisible);
    }

    private final BroadcastReceiver screenEvents = new BroadcastReceiver() {
        @Override public void onReceive(Context context, Intent intent) {
            if (ROOM_VISIBILITY.equals(intent.getAction())) worker.post(ProjectionService.this::updatePictureVisibility);
            else if (AudioManager.ACTION_AUDIO_BECOMING_NOISY.equals(intent.getAction()))
                worker.post(() -> { if (!ending.get() && monitor != null) monitor.disconnected(); });
            else if (Intent.ACTION_SCREEN_OFF.equals(intent.getAction()) && spec != null && spec.screen)
                finish("屏幕已关闭，为保护隐私已停止共享");
        }
    };
    private final MediaProjection.Callback projectionEvents = new MediaProjection.Callback() {
        @Override public void onStop() {
            finish("系统已结束本次共享。锁屏可能中止录制，继续分享需要重新授权。");
        }
        @Override public void onCapturedContentResize(int width,int height) { resize(width,height); }
        @Override public void onCapturedContentVisibilityChanged(boolean visible) {
            visibilityKnown = true;
            systemVisible = visible;
            updatePictureVisibility();
        }
    };

    private void resize(int width,int height) {
        try { if (picture != null) picture.resize(width,height); }
        catch (RuntimeException error) { finish("无法适配屏幕方向，已停止共享"); }
    }

    @Override public void onConfigurationChanged(Configuration config) {
        super.onConfigurationChanged(config);
        if (Build.VERSION.SDK_INT < 34 && worker != null && !ending.get()) {
            Rect bounds = ScreenSource.bounds(this);
            worker.post(() -> resize(bounds.width(),bounds.height()));
        }
    }

    @Override public void onCreate() {
        super.onCreate();
        thread.start();
        worker = new Handler(thread.getLooper());
        audioLocks = new MediaLocks(this, worker, "Nearcast:SharedAudio");
        getSystemService(NotificationManager.class).createNotificationChannel(
            new NotificationChannel(CHANNEL,"屏幕和应用声音共享",NotificationManager.IMPORTANCE_LOW));
        IntentFilter filter = new IntentFilter(Intent.ACTION_SCREEN_OFF);
        filter.addAction(ROOM_VISIBILITY);
        filter.addAction(AudioManager.ACTION_AUDIO_BECOMING_NOISY);
        if (Build.VERSION.SDK_INT >= 33) registerReceiver(screenEvents,filter,Context.RECEIVER_NOT_EXPORTED);
        else registerReceiver(screenEvents,filter);
    }

    private Notification notification(String status) {
        return notification(status, monitorState);
    }

    private Notification notification(String status, SenderMonitor.State state) {
        Intent cancel = new Intent(this,ProjectionService.class).setAction(STOP);
        int flags = PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT;
        PendingIntent stop = PendingIntent.getService(this,0,cancel,flags);
        PendingIntent open = PendingIntent.getActivity(this,1,new Intent(this,MainActivity.class),flags);
        Notification.Builder notice = new Notification.Builder(this,CHANNEL)
            .setSmallIcon(R.drawable.notify).setOngoing(true).setOnlyAlertOnce(true)
            .setContentTitle("邻享 · 共享控制").setContentIntent(open)
            .setVisibility(Notification.VISIBILITY_PRIVATE)
            .addAction(new Notification.Action.Builder(null,"停止共享",stop).build());
        if (Build.VERSION.SDK_INT >= 31)
            notice.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE);
        if (state != null && state.enabled) {
            Intent disable = new Intent(this,ProjectionService.class).setAction(MONITOR)
                .putExtra("session", state.session).putExtra("command", SenderMonitor.OFF);
            status += " · 本机回听";
            notice.addAction(new Notification.Action.Builder(null, "关闭回听",
                PendingIntent.getService(this, 2, disable, flags)).build());
        }
        return notice.setContentText(status).setStyle(new Notification.BigTextStyle().bigText(status)).build();
    }

    private void update(String status) {
        message = status;
        sendBroadcast(new Intent(STATUS).setPackage(getPackageName()));
        if (running && !ending.get())
            getSystemService(NotificationManager.class).notify(NOTIFICATION,notification(status));
    }

    private void monitorStatus(SenderMonitor.State state) {
        boolean wasPlaying = monitorState != null && monitorState.enabled;
        boolean playing = state != null && state.enabled;
        if (!ending.get() && playing != wasPlaying) {
            int type = ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION;
            if (playing) type |= ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK;
            try { startForeground(NOTIFICATION, notification(message, state), type); }
            catch (RuntimeException denied) {
                if (playing) throw denied; // SenderMonitor keeps the existing capture alive.
            }
        }
        monitorState = state;
        sendBroadcast(new Intent(MONITOR_STATUS).setPackage(getPackageName()));
    }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        if (Build.VERSION.SDK_INT < 29 || intent == null || STOP.equals(intent.getAction())) {
            finish("共享已停止");
            return START_NOT_STICKY;
        }
        if (MONITOR.equals(intent.getAction())) {
            if (!running) finish("共享已停止");
            else worker.post(() -> {
                int command = intent.getIntExtra("command", -1);
                if (!ending.get() && monitor != null &&
                    (command != SenderMonitor.SHOW || (senderVisible && !roomVisible)))
                    monitor.change(intent.getStringExtra("session"), command, intent.getBooleanExtra("video", false),
                        intent.getIntExtra("value", -1));
            });
            return START_NOT_STICKY;
        }
        if (running || ending.get()) return START_NOT_STICKY;
        try {
            startForeground(NOTIFICATION,notification("正在验证房间"),
                ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION);
            running = true;
            spec = new ShareSpec(intent.getStringExtra("address"),intent.getStringExtra("code"),
                intent.getStringExtra("name"),intent.getBooleanExtra("screen",false),
                intent.getIntArrayExtra("insets"),intent.getIntArrayExtra("uids"),intent.getStringArrayExtra("tracks"),
                intent.getBooleanExtra("nativeSync",false));
            sharingScreen = spec.screen;
            window = spec.screen && Build.VERSION.SDK_INT >= 34 && intent.getBooleanExtra("window", false);
            nativeSync = intent.getBooleanExtra("nativeSync", false);
            Intent grant = Build.VERSION.SDK_INT >= 33 ? intent.getParcelableExtra("grant",Intent.class)
                : intent.getParcelableExtra("grant");
            if (grant == null) throw new IllegalArgumentException("没有录屏授权");
            projection = getSystemService(MediaProjectionManager.class)
                .getMediaProjection(android.app.Activity.RESULT_OK,grant);
            if (projection == null) throw new IllegalStateException("录屏授权已失效");
            update("正在验证房间");
            room = new RoomLink(spec,"lan.nearcast.tv".equals(getPackageName()),intent.getByteArrayExtra("roomLeaf"),new RoomLink.Events() {
                @Override public void ready() { worker.post(ProjectionService.this::begin); }
                @Override public void audienceChanged() {
                    worker.post(() -> {
                        if (!ending.get() && monitor != null) monitor.audienceChanged();
                    });
                }
                @Override public void trackEnded(LiveTrack track) { worker.post(() -> drop(track)); }
                @Override public void stopped(String reason) { finish(reason); }
            });
            worker.post(() -> {
                if (ending.get()) return;
                try {
                    projection.registerCallback(projectionEvents,worker);
                    if (!ending.get()) {
                        worker.postDelayed(deadline,16_000);
                        if (nativeSync && spec.address.startsWith("https://")) {
                            RoomTrust trust = new RoomTrust(this,spec.address);
                            byte[] leaf = intent.getByteArrayExtra("roomLeaf");
                            DeviceCookie authorization = intent.getBooleanExtra("receiverAuth",false)
                                ? trust.rememberedRoom(leaf) : trust.sender(leaf);
                            room.open(authorization,intent.getIntExtra("memory",0));
                        } else room.open();
                    }
                } catch (java.io.IOException unavailable) { finish("设备授权不可用，请重新核对主机证书"); }
                  catch (RuntimeException error) { finish("共享授权已过期，请重新开始"); }
            });
        } catch (RuntimeException error) { finish("无法启动系统录制，请检查授权并重新开始"); }
        return START_NOT_STICKY;
    }

    private void drop(LiveTrack track) {
        Iterator<PlaybackSource> entries = captures.iterator();
        while (entries.hasNext()) {
            PlaybackSource entry = entries.next();
            if (entry.owns(track)) { entry.close(); entries.remove(); }
        }
        if (captures.isEmpty() && picture == null && monitor != null) {
            monitor.close();
            monitor = null;
        } else if (monitor != null) monitor.trackEnded();
        if (!ending.get()) update(label());
    }

    private String label() {
        int quiet = 0;
        for (PlaybackSource capture : captures) if (capture.quiet()) quiet++;
        return (picture == null ? "仅共享应用声音" : "正在共享画面") +
               (captures.isEmpty() ? "" : " · " + captures.size() + " 路声音") +
               (quiet == 0 ? "" : "\n" + quiet + " 路采集已连续 8 秒接近无声。若正在播放，请取消源应用静音，并确认它允许录制。");
    }

    private void signalChanged() {
        worker.post(() -> {
            if (ending.get()) return;
            String status = label();
            if (!message.equals(status)) update(status);
        });
    }

    private void begin() {
        if (ending.get()) return;
        worker.removeCallbacks(deadline);
        try {
            for (LiveTrack track : spec.tracks)
                if (track.approved && !track.removed)
                    captures.add(new PlaybackSource(track, projection, room, this::signalChanged));
        } catch (RuntimeException error) {
            finish("系统拒绝播放采集，请检查授权或减少同时采集的应用");
            return;
        }
        try {
            if (spec.screen) {
                picture = new ScreenSource(this,projection,worker,room,spec.insets);
                updatePictureVisibility();
            }
            if (picture == null && captures.isEmpty()) { finish("未能启用共享"); return; }
            if (!ending.get()) {
                // Screen sharing already stops on display-off. Audio-only sharing
                // may continue until Android revokes its per-session grant.
                if (picture == null) audioLocks.hold(true);
                SenderMonitor.Screen mode = picture == null ? SenderMonitor.Screen.NONE :
                    window ? SenderMonitor.Screen.HIDDEN : SenderMonitor.Screen.WHOLE;
                monitor = new SenderMonitor(this, worker, room, spec, nativeSync, mode, this::monitorStatus);
                updatePictureVisibility();
            }
            if (!ending.get()) update(label());
        } catch (RuntimeException error) { finish("未能创建共享画面，请重新授权"); }
    }

    private void finish(String reason) {
        if (!ending.compareAndSet(false,true)) return;
        RoomLink dying=room;
        if (dying != null) dying.stop(reason);
        worker.post(() -> {
            try {
                audioLocks.close();
                worker.removeCallbacks(deadline);
                if (monitor != null) {
                    monitor.close();
                    monitor = null;
                }
                if (picture != null) {
                    try { picture.close(); } catch(RuntimeException ignored) {}
                    picture = null;
                }
                for (PlaybackSource capture : captures) {
                    try { capture.close(); } catch(RuntimeException ignored) {}
                }
                captures.clear();
            } finally {
                if (projection != null) {
                    try { projection.unregisterCallback(projectionEvents); } catch (RuntimeException ignored) {}
                    try { projection.stop(); } catch (RuntimeException ignored) {}
                    projection = null;
                }
                room = null;
                spec = null;
                sharingScreen = false;
                running = false;
                update(reason);
                stopForeground(STOP_FOREGROUND_REMOVE);
                stopSelf();
                thread.quitSafely();
            }
        });
    }
    @Override public void onDestroy() {
        unregisterReceiver(screenEvents);
        finish("共享已结束");
        super.onDestroy();
    }
    @Override protected void dump(java.io.FileDescriptor fd, java.io.PrintWriter out, String[] args) {
        SenderMonitor current = monitor;
        SenderMonitor.State state = monitorState;
        out.println("Nearcast monitor enabled=" + (state != null && state.enabled) +
            " targetMs=" + (state == null ? -1 : state.delay.actual()) + " " +
            (current == null ? "inactive" : current.counters()));
        out.println("Nearcast sharing " + audioLocks.counters());
        if (state != null && state.preview != null)
            out.println("Nearcast preview targetMs=" + state.pictureMs +
                " frames=" + state.preview.frames() + " bytes=" + state.preview.bytes());
    }
    @Override public IBinder onBind(Intent intent) { return null; }
}
