package lan.nearcast;

import android.content.Context;
import android.content.SharedPreferences;
import android.media.AudioManager;
import android.os.Handler;
import android.os.SystemClock;
import java.util.UUID;
import java.util.function.Consumer;

/** Owned by ProjectionService's worker for one capture grant. Never restores autoplay on a new share. */
final class SenderMonitor implements AutoCloseable {
    static final int CONFIRM_ON = 10, OFF = 11, SHOW = 12, HIDE = 13, LINK = 14, GAIN = 15, MUTE = 16;
    enum Screen { NONE, WHOLE, HIDDEN, READY }

    static final class State {
        final String session, message;
        final MonitorTimeline.Delay delay, picture;
        final boolean enabled, audio, linked, muted, roomListening, nativeSync;
        final int pictureMs, gain, audience, followers;
        final Screen screen;
        final PreviewTimeline preview;

        State(SenderMonitor owner) {
            session = owner.session;
            message = owner.previous;
            delay = owner.delay;
            picture = owner.picture;
            pictureMs = owner.pictureTarget();
            enabled = owner.timeline != null;
            audio = owner.hasAudio();
            screen = owner.screen;
            linked = owner.linked;
            muted = owner.muted;
            gain = owner.gain;
            roomListening = LiveTrack.local.receiverTrack(session) != null;
            nativeSync = owner.nativeSync;
            String local = LiveTrack.local.receiverMember(session);
            RoomLink.Audience listeners = owner.room.audienceSnapshot();
            audience = listeners.total(local);
            followers = listeners.following(local);
            preview = owner.preview;
        }
    }

    private final String session = UUID.randomUUID().toString();
    private final Handler worker;
    private final AudioManager audio;
    private final RoomLink room;
    private final String origin;
    private final LiveTrack[] tracks;
    private final boolean nativeSync;
    private final Consumer<State> report;
    private final Runnable tick = this::tick;
    private final SharedPreferences prefs;
    private MonitorTimeline.Delay delay, picture;
    private int gain;
    private boolean muted;
    private Screen screen;
    private PreviewTimeline preview;
    private boolean linked;
    private MonitorTimeline timeline;
    private volatile PcmEngine output;
    private String route = "";
    private String previous = "";

    SenderMonitor(Context context, Handler worker, RoomLink room, ShareSpec spec, boolean nativeSync,
                  Screen screen, Consumer<State> report) {
        this.audio = context.getSystemService(AudioManager.class);
        this.worker = worker;
        this.room = room;
        this.origin = spec.address;
        this.tracks = spec.tracks;
        this.nativeSync = nativeSync;
        this.screen = screen;
        this.report = report;
        // Persist only local levels and timing. A new projection always starts in send-only mode.
        prefs = context.getSharedPreferences(spec.screen ? "monitor-screen" : "monitor-audio", Context.MODE_PRIVATE);
        int center = prefs.getInt("center", 3000);
        delay = MonitorTimeline.Delay.restore(center, prefs.getInt("audio", 0));
        picture = MonitorTimeline.Delay.restore(center, prefs.getInt("video", 0));
        gain = Math.max(0, Math.min(100, prefs.getInt("gain", 100)));
        muted = prefs.getBoolean("muted", false);
        if (nativeSync) room.announceWindow(delay.center);
        publish("只发送 · 本机回听已关，原声尚未核验");
        if (tracks.length > 0) {
            LiveTrack.local.watch(session, origin, tracks, () -> worker.post(() -> {
                if (LiveTrack.local.watching(session)) audienceChanged();
            }));
            audienceChanged();
        }
    }

    private void publish(String text) {
        previous = text;
        if (preview != null) preview.adjust(pictureTarget());
        report.accept(new State(this));
    }

    private int pictureTarget() {
        // Link affects only the controls. Hardware reserve must always apply to both media.
        return timeline != null ? picture.pairedWith(delay) : picture.requested();
    }

    private boolean hasAudio() {
        for (LiveTrack track : tracks) if (track.approved && !track.removed) return true;
        return false;
    }

    private boolean window() { return screen == Screen.HIDDEN || screen == Screen.READY; }

    void audienceChanged() { report.accept(new State(this)); }

    void visible(boolean visible) {
        if (!window() || visible == (screen == Screen.READY)) return;
        screen = visible ? Screen.READY : Screen.HIDDEN;
        if (!visible) hide();
        publish(previous);
    }

    private void hide() {
        room.preview(null);
        preview = null;
    }

    void change(String session, int command, boolean video, int value) {
        if (!this.session.equals(session)) return;
        if (command == CONFIRM_ON) {
            if (timeline == null && hasAudio()) start();
        } else if (command == OFF) {
            stop();
            publish("已关闭回听，其他设备继续收听");
        } else if (command == SHOW) {
            if (screen != Screen.READY || (preview != null && !preview.closed())) return;
            preview = new PreviewTimeline(pictureTarget(), SystemClock::elapsedRealtime);
            room.preview(preview);
            publish(previous);
        } else if (command == HIDE) {
            hide();
            publish(previous);
        } else if (command == LINK) {
            linked = !linked && window() && timeline != null;
            publish(previous);
        } else if (command == GAIN || command == MUTE) {
            if (timeline == null || value < 0 || value > (command == MUTE ? 1 : 100)) return;
            if (command == GAIN) gain = value;
            else muted = value == 1;
            output.monitorGain(muted ? 0f : gain / 100f);
            prefs.edit().putInt("gain", gain).putBoolean("muted", muted).apply();
            publish(previous);
        } else {
            if (command == 1 || command == 3 || command == 5) {
                delay = delay.window(command);
                picture = picture.window(command);
                if (nativeSync) room.announceWindow(delay.center);
            } else if (video ? !window() : timeline == null) {
                return; // A stale click must not change a disabled local control.
            } else if (linked) {
                // Keep lip sync when either slider hits an edge. Reset zeros both.
                if (command != 0 && (delay.step(command).offset - delay.offset != command ||
                    picture.step(command).offset - picture.offset != command)) return;
                delay = delay.step(command);
                picture = picture.step(command);
            } else if (video) picture = picture.step(command);
            else delay = delay.step(command);
            prefs.edit().putInt("center", delay.center).putInt("audio", delay.offset)
                .putInt("video", picture.offset).apply();
            if (timeline == null) publish(previous);
            else {
                timeline.adjust(delay);
                publish(timeline.status() + route);
            }
        }
    }

    private void start() {
        if (!LiveTrack.local.claim(this, origin, tracks)) {
            publish("只发送 · 本机回听已关");
            return;
        }
        MonitorTimeline next = new MonitorTimeline(tracks, delay, SystemClock::elapsedRealtime, nativeSync);
        timeline = next;
        route = "";
        try {
            publish(next.status());
            room.monitor(next);
            output = PcmEngine.sender(audio, next, new PcmEngine.Events() {
                @Override public void routes(int count, String message) {
                    worker.post(() -> { if (timeline == next) route = "\n" + message; });
                }
                @Override public void failed(String message) {
                    worker.post(() -> { if (timeline == next) fail(message); });
                }
            });
            output.monitorGain(muted ? 0f : gain / 100f);
            output.open(0, null);
            tick();
        } catch (RuntimeException unavailable) { fail("系统无法启动回听，分享仍在继续"); }
    }

    private void tick() {
        if (timeline == null) return;
        String problem = timeline.problem();
        if (problem != null) { fail(problem); return; }
        room.calibrate();
        String text = timeline.status() + route;
        if (!text.equals(previous)) publish(text);
        worker.postDelayed(tick, 400);
    }

    private void fail(String reason) {
        stop();
        publish(reason);
    }

    void trackEnded() {
        LiveTrack.local.refresh(session);
        if (!hasAudio()) {
            linked = false;
            stop();
            publish("声音分享已结束");
        } else {
            if (output != null) output.discardMonitorOutput();
            audienceChanged();
        }
    }

    void disconnected() {
        if (timeline != null) fail("耳机或音箱已断开，已关闭回听。分享仍在继续");
    }

    String counters() {
        PcmEngine current = output;
        return current == null ? "inactive" : current.counters();
    }

    private void stop() {
        linked = false;
        worker.removeCallbacks(tick);
        room.monitor(null);
        timeline = null;
        if (output != null) output.close();
        output = null;
        LiveTrack.local.release(this);
    }

    @Override public void close() {
        LiveTrack.local.unwatch(session);
        hide();
        stop();
        report.accept(null);
    }
}
