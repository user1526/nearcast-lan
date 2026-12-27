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
    private static final String CHANNEL = "nearcast_projection";
    private static final int NOTIFICATION = 31;
    static volatile boolean running;
    static volatile String message = "等待连接";
    private final HandlerThread thread = new HandlerThread("Nearcast Media");
    private final AtomicBoolean ending = new AtomicBoolean();
    private final List<PlaybackSource> captures = new ArrayList<>();
    private Handler worker;
    private MediaProjection projection;
    private volatile RoomLink room;
    private ScreenSource picture;
    private volatile ShareSpec spec;
    private final Runnable deadline = () -> finish("连接房间超时，已停止共享");
    private final BroadcastReceiver screenOff = new BroadcastReceiver() {
        @Override public void onReceive(Context context, Intent intent) {
            if (spec != null && spec.screen) finish("屏幕已关闭，为保护隐私已停止共享");
        }
    };
    private final MediaProjection.Callback projectionEvents = new MediaProjection.Callback() {
        @Override public void onStop() { finish("系统已结束本次共享"); }
        @Override public void onCapturedContentResize(int width,int height) { resize(width,height); }
        @Override public void onCapturedContentVisibilityChanged(boolean visible) {
            if (picture != null) picture.visibility(visible);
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
        getSystemService(NotificationManager.class).createNotificationChannel(
            new NotificationChannel(CHANNEL,"屏幕和应用声音共享",NotificationManager.IMPORTANCE_LOW));
        IntentFilter filter = new IntentFilter(Intent.ACTION_SCREEN_OFF);
        if (Build.VERSION.SDK_INT >= 33) registerReceiver(screenOff,filter,Context.RECEIVER_NOT_EXPORTED);
        else registerReceiver(screenOff,filter);
    }

    private Notification notification(String status) {
        Intent cancel = new Intent(this,ProjectionService.class).setAction(STOP);
        int flags = PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT;
        PendingIntent stop = PendingIntent.getService(this,0,cancel,flags);
        PendingIntent open = PendingIntent.getActivity(this,1,new Intent(this,MainActivity.class),flags);
        return new Notification.Builder(this,CHANNEL)
            .setSmallIcon(R.drawable.notify).setOngoing(true).setOnlyAlertOnce(true)
            .setContentTitle("邻享 · 共享控制").setContentText(status).setContentIntent(open)
            .setVisibility(Notification.VISIBILITY_PRIVATE)
            .addAction(new Notification.Action.Builder(null,"停止共享",stop).build()).build();
    }

    private void update(String status) {
        message = status;
        sendBroadcast(new Intent(STATUS).setPackage(getPackageName()));
        if (running && !ending.get())
            getSystemService(NotificationManager.class).notify(NOTIFICATION,notification(status));
    }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent == null || STOP.equals(intent.getAction())) {
            finish("共享已停止");
            return START_NOT_STICKY;
        }
        if (running || ending.get()) return START_NOT_STICKY;
        try {
            startForeground(NOTIFICATION,notification("正在验证房间"),
                ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION);
            running = true;
            spec = new ShareSpec(intent.getStringExtra("address"),intent.getStringExtra("code"),
                intent.getStringExtra("name"),intent.getBooleanExtra("screen",false),
                intent.getIntArrayExtra("insets"),intent.getIntArrayExtra("uids"),intent.getStringArrayExtra("tracks"));
            Intent grant = Build.VERSION.SDK_INT >= 33 ? intent.getParcelableExtra("grant",Intent.class)
                : intent.getParcelableExtra("grant");
            if (grant == null) throw new IllegalArgumentException("没有录屏授权");
            projection = getSystemService(MediaProjectionManager.class)
                .getMediaProjection(android.app.Activity.RESULT_OK,grant);
            if (projection == null) throw new IllegalStateException("录屏授权已失效");
            update("正在验证房间");
            room = new RoomLink(spec,new RoomLink.Events() {
                @Override public void ready() { worker.post(ProjectionService.this::begin); }
                @Override public void trackEnded(LiveTrack track) { worker.post(() -> drop(track)); }
                @Override public void stopped(String reason) { finish(reason); }
            });
            worker.post(() -> {
                if (ending.get()) return;
                try {
                    projection.registerCallback(projectionEvents,worker);
                    if (!ending.get()) {
                        worker.postDelayed(deadline,16_000);
                        room.open();
                    }
                } catch (RuntimeException error) { finish("共享授权已过期，请重新开始"); }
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
        if (!ending.get()) update(label());
    }

    private String label() {
        return (picture == null ? "仅共享应用声音" : "正在共享画面") +
               (captures.isEmpty() ? "" : " · " + captures.size() + " 路声音");
    }

    private void begin() {
        if (ending.get()) return;
        worker.removeCallbacks(deadline);
        try {
            for (LiveTrack track : spec.tracks)
                if (track.approved && !track.removed) captures.add(new PlaybackSource(track,projection,room));
        } catch (RuntimeException error) {
            finish("系统拒绝播放采集，请检查授权或减少同时采集的应用");
            return;
        }
        try {
            if (spec.screen) picture = new ScreenSource(this,projection,worker,room,spec.insets);
            if (picture == null && captures.isEmpty()) { finish("未能启用共享"); return; }
            if (!ending.get()) update(label());
        } catch (RuntimeException error) { finish("未能创建共享画面，请重新授权"); }
    }

    private void finish(String reason) {
        if (!ending.compareAndSet(false,true)) return;
        RoomLink dying=room;
        if (dying != null) dying.stop(reason);
        worker.post(() -> {
            try {
                worker.removeCallbacks(deadline);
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
                running = false;
                update(reason);
                stopForeground(STOP_FOREGROUND_REMOVE);
                stopSelf();
                thread.quitSafely();
            }
        });
    }
    @Override public void onDestroy() {
        unregisterReceiver(screenOff);
        finish("共享已结束");
        super.onDestroy();
    }
    @Override public IBinder onBind(Intent intent) { return null; }
}
