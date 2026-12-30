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
import android.graphics.drawable.Icon;
import android.media.AudioFocusRequest;
import android.media.AudioManager;
import android.media.MediaMetadata;
import android.media.session.MediaSession;
import android.media.session.PlaybackState;
import android.os.Binder;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.SystemClock;

/** Bound by one room, promoted to a foreground service only while native listening is active. */
public final class RoomPlaybackService extends Service {
    static final String CHANNEL = "room_listening";
    private static final int NOTIFICATION = 32;
    private static final String START = "start", PLAY = "play", PAUSE = "pause", STOP = "stop";
    private static final int PLAYLIST = PcmMixer.index("playlist");
    private static final int LIVE = PcmMixer.index("live");
    private static final int CINEMA = PcmMixer.CINEMA;
    private static final long HOLD_MS = 120_000;

    interface Listener {
        void foregroundAudio(boolean enabled);
        void active(String id, boolean paused);
        void error(String id, String message);
        void action(String action);
        void notice(String message);
        void routes(int count, String status);
        void stopped(String message);
        void checkTransport(boolean networkRestored);
        void idle();
    }

    final class LocalBinder extends Binder {
        RoomPlaybackService service() { return RoomPlaybackService.this; }
    }

    private final Handler main = new Handler(Looper.getMainLooper());
    private final PlaybackInputs inputs = new PlaybackInputs();
    private AudioManager manager;
    private AudioFocusRequest focus;
    private NotificationManager notices;
    private MediaSession session;
    private PendingIntent openRoom;
    private MediaLocks locks;
    private PlaybackNetwork network;
    private Listener listener;
    private PlaybackSettings settings;
    private PcmEngine engine;
    private float roomGain = 1f;
    private boolean foreground, starting, paused, resumeOnGain, hasFocus, focusDucked;
    private long pauseCount;
    // A paused playlist owns its deadline even while live or screen audio keeps playing.
    private long playlistHoldUntil;
    private final Runnable expireHold = this::expirePlaylistHold;
    private int routes, generation;
    private String pauseReason = "";
    private int restores, probes;
    private final BroadcastReceiver noisy = new BroadcastReceiver() {
        @Override public void onReceive(Context context, Intent event) {
            if (AudioManager.ACTION_AUDIO_BECOMING_NOISY.equals(event.getAction()))
                pause(false, "耳机或音箱断开，请确认输出设备后继续。");
        }
    };

    @Override public void onCreate() {
        super.onCreate();
        locks = new MediaLocks(this, main, "Nearcast:RoomAudio");
        network = new PlaybackNetwork(this, main, () -> checkTransport(true));
        manager = getSystemService(AudioManager.class);
        notices = getSystemService(NotificationManager.class);
        notices.createNotificationChannel(
            new NotificationChannel(CHANNEL, "房间收听", NotificationManager.IMPORTANCE_LOW));
        session = new MediaSession(this, "Nearcast room");
        session.setPlaybackToLocal(PcmEngine.media());
        session.setCallback(new MediaSession.Callback() {
            @Override public void onPlay() { play(); }
            @Override public void onPause() { pause(false); }
            @Override public void onStop() { stopListening(); }
            @Override public void onCustomAction(String action, android.os.Bundle extras) {
                if (STOP.equals(action)) stopListening();
            }
        }, main);
        IntentFilter filter = new IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY);
        if (Build.VERSION.SDK_INT >= 33) registerReceiver(noisy, filter, Context.RECEIVER_NOT_EXPORTED);
        else registerReceiver(noisy, filter);
    }

    @Override public IBinder onBind(Intent intent) { return new LocalBinder(); }

    void attach(Listener next, Class<?> activity) {
        if (listener != null && listener != next) shutdown();
        listener = next;
        Intent room = new Intent(this, activity).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        openRoom = PendingIntent.getActivity(this, 20, room, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        session.setSessionActivity(openRoom);
    }

    void detach(Listener owner) {
        if (owner != listener) return;
        owner.foregroundAudio(false);
        listener = null;
        shutdown();
    }

    void roomGain(Listener owner, float gain) {
        if (listener != owner) return;
        roomGain = gain;
        applyRoomGain();
    }

    private void applyRoomGain() {
        // Fallback only when Android explicitly asked this player to duck. Retain the
        // latest mute, grant and local limit. The engine ramps only its own AudioTracks.
        if (engine != null) engine.roomGain(focusDucked ? roomGain * 0.2f : roomGain);
    }

    void open(int bus, PlaybackSettings selected) {
        if (listener == null || inputs.requested(bus)) return;
        long now = SystemClock.elapsedRealtime();
        if (expirePause(now)) return;
        if (bus == PLAYLIST) clearPlaylistHold();
        settings = selected;
        inputs.open(bus, now);
        if (engine != null) {
            update();
            if (engine != null) openInput(bus);
        } else if (!starting) {
            starting = true;
            try {
                startForegroundService(new Intent(this, RoomPlaybackService.class).setAction(START));
            } catch (RuntimeException blocked) {
                starting = false;
                failed("系统未允许后台播放，请返回房间重新收听");
            }
        }
    }

    private void openInput(int bus) {
        PlaybackInputs.Input opening = inputs.input(bus);
        engine.open(bus, () -> main.post(() -> {
            // A callback queued before close or reconfiguration cannot activate a new input.
            if (listener == null || !inputs.activate(bus, opening)) return;
            listener.active(PcmMixer.IDS[bus], paused);
        }));
    }

    boolean canResumePlaylist() {
        return playlistHoldUntil > SystemClock.elapsedRealtime() && engine != null && foreground;
    }

    private boolean standby() {
        return inputs.onlyCinemaWaiting() || (!inputs.hasRequests() && canResumePlaylist());
    }

    void cinemaStandby(Listener owner, boolean waiting) {
        if (listener != owner || engine == null) return;
        long now = SystemClock.elapsedRealtime();
        // A delayed handler after sleep must not let a late play bypass the wait limit.
        if (inputs.expired(CINEMA, paused, now)) {
            expireInput(CINEMA);
            return;
        }
        if (!inputs.cinemaStandby(waiting, now)) return;
        if (waiting) engine.flushBus(CINEMA);
        update();
    }

    private void clearPlaylistHold() {
        playlistHoldUntil = 0;
        main.removeCallbacks(expireHold);
    }

    private void expirePlaylistHold() {
        clearPlaylistHold();
        if (!inputs.hasRequests()) shutdown();
    }

    void close(int bus, boolean hold) {
        if (!inputs.requested(bus)) {
            // An explicit leave cancels a previous pause. Repeated pauses never renew it.
            if (bus == PLAYLIST && !hold && playlistHoldUntil != 0) expirePlaylistHold();
            return;
        }
        long now = SystemClock.elapsedRealtime();
        if (bus == PLAYLIST && hold && inputs.active(bus) && engine != null && foreground &&
                !inputs.expired(bus, paused, now)) {
            playlistHoldUntil = now + HOLD_MS;
            main.postDelayed(expireHold, HOLD_MS);
        }
        inputs.close(bus);
        if (!inputs.hasRequests() && !canResumePlaylist()) shutdown();
        else if (engine != null) { engine.stopBus(bus); update(); }
    }

    void pcm(int bus, long seq, long at, String samples) {
        if (engine == null) return;
        PlaybackInputs.Feed feed = inputs.feed(bus);
        if (feed != null) engine.accept(feed, seq, at, samples);
    }

    // A source was removed upstream. This changes no membership, playlist hold, wake lock or watchdog.
    void flush(int bus) {
        if (engine == null || !inputs.requested(bus)) return;
        inputs.flush(bus);
        engine.flushBus(bus);
    }

    @Override protected void dump(java.io.FileDescriptor fd, java.io.PrintWriter out, String[] args) {
        long now = SystemClock.elapsedRealtime();
        long remaining = Math.max(0, playlistHoldUntil - now);
        out.println("Nearcast playback foreground=" + foreground + " paused=" + paused + " standby=" + standby() +
            " routes=" + routes + " buses=" + inputs.buses() +
            " playlistHold=" + (remaining > 0) + " holdRemainingMs=" + remaining +
            " cinemaWaiting=" + inputs.cinemaWaiting() + " cinemaRemainingMs=" + inputs.cinemaRemainingMs(now) +
            " resumeOnGain=" + resumeOnGain + " pauseCount=" + pauseCount + " focusDucked=" + focusDucked +
            " pauseRemainingMs=" + inputs.pauseRemainingMs(now) + " " + locks.counters() +
            " networkRestored=" + restores + " playbackStalled=" + probes);
        PcmEngine current = engine;
        if (current != null) out.println("Nearcast pcm " + current.counters());
    }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent == null ? null : intent.getAction();
        if (START.equals(action)) {
            starting = false;
            try {
                Notification notice = notification();
                if (Build.VERSION.SDK_INT >= 29)
                    startForeground(NOTIFICATION, notice, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK);
                else startForeground(NOTIFICATION, notice);
                foreground = true;
                if (listener == null || !inputs.hasRequests()) shutdown();
                else if (engine == null) startPlayback();
            } catch (RuntimeException failure) { failed("未能启动系统媒体播放，请检查设置"); }
        } else if (engine == null) stopSelf(startId);
        else if (PLAY.equals(action)) play();
        else if (PAUSE.equals(action)) pause(false);
        else if (STOP.equals(action)) stopListening();
        return START_NOT_STICKY;
    }

    private boolean requestFocus() {
        try { return manager.requestAudioFocus(focus) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED; }
        catch (RuntimeException unavailable) { return false; }
    }

    private void startPlayback() {
        int current = ++generation;
        // A notification that allows ducking must not pause the entire stereo group.
        // Ignore focus callbacks still queued for an old room or output configuration.
        focus = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
            .setAudioAttributes(PcmEngine.media()).setWillPauseWhenDucked(false)
            .setOnAudioFocusChangeListener(change -> {
                if (generation == current) focusChanged(change);
            }, main).build();
        hasFocus = requestFocus();
        if (!hasFocus) { failed("系统正忙，无法获得音频焦点"); return; }
        inputs.resume(SystemClock.elapsedRealtime());
        engine = new PcmEngine(manager, settings, new PcmEngine.Events() {
            @Override public void routes(int count, String message) {
                main.post(() -> {
                    if (generation != current || listener == null) return;
                    listener.routes(count, message);
                    routes = count;
                    update();
                });
            }
            @Override public void failed(String message) {
                main.post(() -> {
                    if (generation == current) RoomPlaybackService.this.failed(message);
                });
            }
        });
        applyRoomGain();
        session.setActive(true);
        update();
        for (int i = 0; i < PcmMixer.IDS.length; i++) if (inputs.requested(i)) openInput(i);
        main.postDelayed(watch, 8_000);
    }

    private void focusChanged(int change) {
        if (engine == null) return;
        if (change == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK) {
            if (hasFocus && !focusDucked) {
                focusDucked = true;
                applyRoomGain();
            }
            return;
        }
        hasFocus = change == AudioManager.AUDIOFOCUS_GAIN;
        if (hasFocus) {
            focusDucked = false;
            applyRoomGain();
            if (resumeOnGain) play();
        } else {
            boolean transientLoss = change == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT;
            pause(transientLoss && (!paused || resumeOnGain), transientLoss ?
                "通话或其他应用暂时占用声音。" : "其他应用取得了音频焦点，请手动继续。");
        }
    }

    void action(String action) {
        if (PLAY.equals(action)) play();
        else if (PAUSE.equals(action)) pause(false);
    }

    private void pause(boolean automatic) {
        pause(automatic, "可从系统媒体面板继续。");
    }

    private void pause(boolean automatic, String reason) {
        long now = SystemClock.elapsedRealtime();
        if (!playbackValid(now)) return;
        resumeOnGain = automatic;
        if (paused) {
            if (!automatic && !reason.equals(pauseReason)) {
                pauseReason = reason;
                update();
            }
            return;
        }
        pauseReason = reason;
        paused = true;
        pauseCount++;
        inputs.pause(now);
        // Send pause before returning a hidden WebView to its normal lifecycle.
        if (listener != null) listener.action(PAUSE);
        update();
    }

    private void play() {
        if (!paused || !playbackValid(SystemClock.elapsedRealtime())) return;
        if (!hasFocus) {
            hasFocus = requestFocus();
            if (!hasFocus) {
                // The page may already have optimistically resumed. Correct it without
                // ending subscriptions, resetting the pause deadline or cancelling a
                // pending automatic resume after transient focus loss.
                pauseReason = "暂时无法获得音频焦点，请稍后再试。";
                if (listener != null) listener.action(PAUSE);
                if (listener != null) listener.notice(pauseReason);
                update();
                return;
            }
            focusDucked = false;
            applyRoomGain();
        }
        paused = resumeOnGain = false;
        inputs.resume(SystemClock.elapsedRealtime());
        update();
        if (listener != null) listener.action(PLAY);
    }

    private void stopListening() {
        stopListening("收听已结束，可在房间内重新加入。");
    }

    private void stopListening(String message) {
        if (listener != null && engine != null) listener.stopped(message);
        shutdown();
    }

    private boolean expirePause(long now) {
        if (!inputs.pauseExpired(now)) return false;
        stopListening("本机暂停已满十分钟，收听已结束。请回房间重新加入。");
        return true;
    }

    // Handler delays count uptime. After sleep, enforce the same elapsed deadlines
    // before controls, transport recovery and the periodic check can restart audio.
    private boolean playbackValid(long now) {
        if (engine == null || expirePause(now)) return false;
        if (playlistHoldUntil != 0 && now >= playlistHoldUntil) expirePlaylistHold();
        for (int i = 0; engine != null && i < PcmMixer.IDS.length; i++)
            if (inputs.expired(i, paused, now)) expireInput(i);
        return engine != null;
    }

    void roomVisible() {
        playbackValid(SystemClock.elapsedRealtime());
    }

    private void checkTransport(boolean networkRestored) {
        if (networkRestored && !playbackValid(SystemClock.elapsedRealtime())) return;
        if (listener == null || !foreground || engine == null || paused ||
            (!inputs.hasRequests() && !canResumePlaylist())) return;
        if (networkRestored) restores++;
        else probes++;
        listener.checkTransport(networkRestored);
    }

    private void failed(String reason) {
        if (listener != null) {
            // Never send private audio to the phone speaker when an explicitly selected route disappears.
            if (settings != null && settings.outputs[0].device != 0) listener.action(PAUSE);
            for (int i = 0; i < PcmMixer.IDS.length; i++)
                if (inputs.requested(i)) listener.error(PcmMixer.IDS[i], reason);
        }
        shutdown();
    }

    private void expireInput(int bus) {
        String reason = bus == CINEMA && inputs.cinemaWaiting() ? "观影等待已满十分钟，请重新加入收听"
            : bus == LIVE ? "应用声音重连超时，请回到房间重新收听"
            : "超过一分钟没有收到音频，请回到房间重新收听";
        // Losing one input is not an output failure. Keep the other buses and local pause intact.
        close(bus, false);
        if (listener != null) listener.error(PcmMixer.IDS[bus], reason);
    }

    private final Runnable watch = new Runnable() {
        @Override public void run() {
            long now = SystemClock.elapsedRealtime();
            if (!playbackValid(now)) return;
            if (inputs.probeDue(now)) checkTransport(false);
            if (engine == null) return;
            long next = paused || standby() ? 15_000 : 8_000;
            if (paused) next = Math.min(next, inputs.pauseRemainingMs(now));
            if (inputs.cinemaWaiting()) next = Math.min(next, inputs.cinemaRemainingMs(now));
            main.postDelayed(this, next);
        }
    };

    String diagnostics() {
        if (engine == null || !foreground) return "当前没有原生收听任务。";
        if (paused) return "本机已暂停。" + pauseReason;
        if (standby()) return description();
        return "原生收听中 · " + description() + "\n" + engine.diagnostics();
    }

    private void shutdown() {
        if (listener != null) listener.foregroundAudio(false);
        ++generation;
        clearPlaylistHold();
        main.removeCallbacks(watch);
        inputs.clear();
        if (engine != null) { engine.close(); engine = null; }
        if (session != null) {
            session.setPlaybackState(new PlaybackState.Builder()
                .setState(PlaybackState.STATE_STOPPED, PlaybackState.PLAYBACK_POSITION_UNKNOWN, 0f).build());
            session.setActive(false);
        }
        if (manager != null && focus != null) {
            try { manager.abandonAudioFocusRequest(focus); }
            catch (RuntimeException unavailable) { /* Still release the locks and foreground service. */ }
            focus = null;
        }
        hasFocus = paused = resumeOnGain = focusDucked = false;
        routes = 0;
        network.close();
        locks.close();
        if (foreground) { stopForeground(STOP_FOREGROUND_REMOVE); foreground = false; }
        if (!starting) stopSelf();
        if (listener != null) listener.idle();
    }

    private Notification.Action control(int icon, String label, String action) {
        Intent target = new Intent(this, RoomPlaybackService.class).setAction(action);
        PendingIntent pending = PendingIntent.getService(this, 21, target,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        return new Notification.Action.Builder(Icon.createWithResource(this, icon), label, pending).build();
    }

    private String title() {
        if (paused) return "邻享 · 本机已暂停";
        if (inputs.onlyCinemaWaiting()) return "邻享 · 观影待播";
        return standby() ? "邻享 · 房间已暂停" : "邻享 · 本机收听";
    }

    private String description() {
        if (paused) return "最长保留十分钟 · " + pauseReason;
        if (inputs.onlyCinemaWaiting()) return "等待影片播放 · 最多保留十分钟";
        if (standby()) return "等待房间继续同播 · 最多保留两分钟";
        StringBuilder text = new StringBuilder();
        for (int i = 0; i < PcmMixer.IDS.length; i++) if (inputs.requested(i)) {
            if (text.length() != 0) text.append("、");
            text.append(PcmMixer.LABELS[i]);
            if (i == CINEMA && inputs.cinemaWaiting()) text.append("（待播）");
        }
        if (routes > 0) text.append(" · ").append(routes).append(" 路输出");
        return text.length() == 0 ? "准备播放" : text.toString();
    }

    private Notification notification() {
        boolean stopOnly = standby() && !paused;
        Notification.Builder builder = new Notification.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.notify).setOnlyAlertOnce(true).setOngoing(true).setShowWhen(false)
            .setContentIntent(openRoom).setVisibility(Notification.VISIBILITY_PUBLIC)
            .setContentTitle(title()).setContentText(description()).setCategory(Notification.CATEGORY_TRANSPORT);
        if (Build.VERSION.SDK_INT >= 31)
            builder.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE);
        if (!stopOnly) builder.addAction(paused ? control(android.R.drawable.ic_media_play, "继续", PLAY) :
                control(android.R.drawable.ic_media_pause, "暂停", PAUSE));
        return builder.addAction(control(android.R.drawable.ic_menu_close_clear_cancel, "结束收听", STOP))
            .setStyle(new Notification.MediaStyle().setMediaSession(session.getSessionToken())
                .setShowActionsInCompactView(stopOnly ? new int[]{0} : new int[]{0, 1})).build();
    }

    private void update() {
        if (!foreground || engine == null) return;
        boolean waiting = standby();
        boolean transporting = !paused && (inputs.hasRequests() || canResumePlaylist());
        engine.pause(paused || waiting);
        if (transporting) {
            locks.hold(!waiting);
            network.start();
        } else {
            network.close();
            locks.close();
        }
        if (listener != null) listener.foregroundAudio(transporting);
        session.setMetadata(new MediaMetadata.Builder()
            .putString(MediaMetadata.METADATA_KEY_TITLE, title())
            .putString(MediaMetadata.METADATA_KEY_ARTIST, description()).build());
        PlaybackState.Builder state = new PlaybackState.Builder()
            .setActions(waiting && !paused ? PlaybackState.ACTION_STOP : PlaybackState.ACTION_PLAY_PAUSE | PlaybackState.ACTION_PLAY |
                PlaybackState.ACTION_PAUSE | PlaybackState.ACTION_STOP)
            .setState(paused || waiting ? PlaybackState.STATE_PAUSED : PlaybackState.STATE_PLAYING,
                PlaybackState.PLAYBACK_POSITION_UNKNOWN, paused || waiting ? 0f : 1f);
        // API 33+ builds the visible controls from PlaybackState, not Notification actions.
        if (Build.VERSION.SDK_INT >= 33)
            state.addCustomAction(STOP, "结束收听", android.R.drawable.ic_menu_close_clear_cancel);
        session.setPlaybackState(state.build());
        notices.notify(NOTIFICATION, notification());
    }

    @Override public void onTaskRemoved(Intent rootIntent) { shutdown(); }
    @Override public void onDestroy() {
        shutdown();
        listener = null;
        unregisterReceiver(noisy);
        session.release();
        super.onDestroy();
    }
}
