package lan.nearcast;

import android.content.Context;
import android.net.wifi.WifiManager;
import android.os.Build;
import android.os.Handler;
import android.os.PowerManager;

/** Owned by one foreground service. All changes run on that service's handler. */
final class MediaLocks implements AutoCloseable {
    private static final long LEASE_MS = 10 * 60_000L;
    private final Handler handler;
    private final Context context;
    private final String tag;
    private final Runnable renew = this::acquireCpu;
    private PowerManager.WakeLock cpu;
    private WifiManager.WifiLock wifi;
    private boolean active;

    MediaLocks(Context context, Handler handler, String tag) {
        this.context = context.getApplicationContext();
        this.handler = handler;
        this.tag = tag;
    }

    @SuppressWarnings("deprecation")
    void hold(boolean streaming) {
        if (!active) {
            active = true;
            acquireCpu();
        }
        // From API 34 HIGH_PERF is mapped to LOW_LATENCY, which is ineffective
        // with the screen off. Avoid paying for it when the screen is on, too.
        if (!streaming || Build.VERSION.SDK_INT >= 34) {
            releaseWifi();
            return;
        }
        try {
            if (wifi == null) {
                WifiManager network = context.getSystemService(WifiManager.class);
                if (network == null) return;
                wifi = network.createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, tag);
                wifi.setReferenceCounted(false);
            }
            if (!wifi.isHeld()) wifi.acquire();
        } catch (RuntimeException unavailable) { /* Ethernet-only TV or restricted Wi-Fi. */ }
    }

    private void acquireCpu() {
        if (!active) return;
        try {
            if (cpu == null) {
                cpu = context.getSystemService(PowerManager.class)
                    .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, tag);
                cpu.setReferenceCounted(false);
            }
            cpu.acquire(LEASE_MS);
            handler.postDelayed(renew, LEASE_MS - 60_000);
        } catch (RuntimeException restricted) { /* AudioTrack may still be able to play. */ }
    }

    String counters() {
        return "cpuHeld=" + (cpu != null && cpu.isHeld()) + " wifiHeld=" + (wifi != null && wifi.isHeld());
    }

    private void releaseWifi() {
        try { if (wifi != null && wifi.isHeld()) wifi.release(); }
        catch (RuntimeException ignored) {}
    }

    @Override public void close() {
        active = false;
        handler.removeCallbacks(renew);
        try { if (cpu != null && cpu.isHeld()) cpu.release(); }
        catch (RuntimeException ignored) {}
        releaseWifi();
    }
}
