package lan.nearcast;

import android.content.Context;
import android.media.AudioManager;
import android.os.Handler;
import android.os.Looper;
import java.util.function.Consumer;

/** Read-only observation while a room or the sender's controls are visible. */
final class MediaVolume implements Runnable {
    private final Handler main = new Handler(Looper.getMainLooper());
    private final AudioManager manager;
    private final Consumer<MediaVolume> changed;
    int current = -1, max;
    boolean fixed, muted;
    private boolean watching;

    MediaVolume(Context context, Consumer<MediaVolume> changed) {
        manager = context.getSystemService(AudioManager.class);
        this.changed = changed;
    }

    void watch(boolean visible) {
        if (visible == watching) return;
        watching = visible;
        main.removeCallbacks(this);
        if (visible) run();
    }

    @Override public void run() {
        if (!watching || manager == null) return;
        // Android has no public stream-volume change broadcast. Read the active route rather
        // than incrementing a second local volume when the OS or a Bluetooth remote changes it.
        main.postDelayed(this, 600);
        int stream = AudioManager.STREAM_MUSIC;
        try {
            int value = manager.getStreamVolume(stream);
            int ceiling = manager.getStreamMaxVolume(stream);
            boolean silent = value == 0 || manager.isStreamMute(stream);
            boolean locked = manager.isVolumeFixed();
            if (value < 0 || ceiling <= 0 || value > ceiling) {
                unavailable();
                return;
            }
            if (current == value && max == ceiling && muted == silent && fixed == locked) return;
            current = value;
            max = ceiling;
            muted = silent;
            fixed = locked;
        } catch (RuntimeException error) {
            unavailable();
            return;
        }
        changed.accept(this);
    }

    private void unavailable() {
        if (current == -1) return;
        current = -1;
        changed.accept(this);
    }

    String label() {
        if (current < 0) return "系统媒体音量暂不可读";
        return "系统媒体音量  " + current + "/" + max + (muted ? " · 已静音" : "") +
            (fixed ? " · 固定音量，请在外接设备调节" : " · 用本机音量键调节");
    }
}
