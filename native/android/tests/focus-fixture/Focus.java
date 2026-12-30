package lan.nearcast.fixture.focus;

import android.app.Activity;
import android.content.Intent;
import android.media.AudioAttributes;
import android.media.AudioFocusRequest;
import android.media.AudioManager;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.view.WindowManager;
import java.io.FileDescriptor;
import java.io.PrintWriter;

/** Silent foreground focus owner. No notification, audio track or runtime permissions. */
public final class Focus extends Activity {
    private final Handler main = new Handler(Looper.getMainLooper());
    private final Runnable timeout = () -> abandon(false);
    private AudioManager manager;
    private AudioFocusRequest request;
    private String step = "ready", state = "idle", pending;
    private int result;
    private long started, duration;
    private boolean interrupted, resumed;

    @Override protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        manager = getSystemService(AudioManager.class);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
    }

    // The first launch only backgrounds the listener. Explicit subsequent intents
    // target this same top activity so window changes cannot masquerade as focus loss.
    @Override protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        pending = intent.getStringExtra("step");
    }

    @Override protected void onResume() {
        super.onResume();
        resumed = true;
        dispatch();
    }

    @Override protected void onPause() {
        resumed = false;
        super.onPause();
    }

    @Override public void onWindowFocusChanged(boolean focused) {
        super.onWindowFocusChanged(focused);
        if (focused) dispatch();
    }

    private void dispatch() {
        if (pending == null || !resumed || !hasWindowFocus()) return;
        String command = pending;
        pending = null;
        if ("release".equals(command)) {
            abandon(true);
            return;
        }
        if ("held".equals(state) || !("duck".equals(command) ||
                "transient".equals(command) || "manual".equals(command))) return;
        step = command;
        int gain = "duck".equals(step) ? AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK :
            AudioManager.AUDIOFOCUS_GAIN_TRANSIENT;
        request = new AudioFocusRequest.Builder(gain)
            .setAudioAttributes(new AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_NOTIFICATION)
                .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION).build())
            .setOnAudioFocusChangeListener(change -> {
                if (change < 0) interrupted = true;
            }, main).build();
        interrupted = false;
        duration = 0;
        result = manager.requestAudioFocus(request);
        started = SystemClock.elapsedRealtime();
        if (result == AudioManager.AUDIOFOCUS_REQUEST_GRANTED) {
            state = "held";
            main.postDelayed(timeout, 20000);
        } else state = "denied";
    }

    private void abandon(boolean commanded) {
        if (!"held".equals(state)) return;
        main.removeCallbacks(timeout);
        duration = SystemClock.elapsedRealtime() - started;
        int status = manager.abandonAudioFocusRequest(request);
        state = commanded && status == AudioManager.AUDIOFOCUS_REQUEST_GRANTED ? "released" : "aborted";
    }

    @Override protected void onStop() {
        abandon(false);
        super.onStop();
    }

    @Override public void dump(String prefix, FileDescriptor fd, PrintWriter out, String[] args) {
        long ms = "held".equals(state) ? SystemClock.elapsedRealtime() - started : duration;
        out.println(prefix + "QA focus step=" + step + " state=" + state +
            " focused=" + (resumed && hasWindowFocus()) + " result=" + result +
            " gain=" + (request == null ? 0 : request.getFocusGain()) +
            " usage=" + (request == null ? 0 : request.getAudioAttributes().getUsage()) +
            " interrupted=" + interrupted + " heldMs=" + ms);
    }
}
