package lan.nearcast;

import android.content.Context;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.NetworkRequest;
import android.os.Handler;
import android.os.SystemClock;
import java.util.HashSet;

/** Listen passively, including on a LAN with no internet. Never request or bind to a network. */
final class PlaybackNetwork implements AutoCloseable {
    private final ConnectivityManager manager;
    private final Handler main;
    private final Runnable restored;
    private Watch watch;

    PlaybackNetwork(Context context, Handler main, Runnable restored) {
        manager = context.getSystemService(ConnectivityManager.class);
        this.main = main;
        this.restored = restored;
    }

    void start() {
        if (watch != null || manager == null) return;
        try {
            NetworkRequest request = new NetworkRequest.Builder()
                .addTransportType(NetworkCapabilities.TRANSPORT_WIFI)
                .addTransportType(NetworkCapabilities.TRANSPORT_ETHERNET).build();
            watch = new Watch();
            manager.registerNetworkCallback(request, watch, main);
        } catch (RuntimeException restricted) {
            // Dated TV firmware may not implement a passive LAN callback.
            watch = null;
        }
    }

    @Override public void close() {
        Watch old = watch;
        watch = null;
        if (old == null) return;
        main.removeCallbacks(old);
        try { manager.unregisterNetworkCallback(old); }
        catch (RuntimeException ignored) {}
    }

    private final class Watch extends ConnectivityManager.NetworkCallback implements Runnable {
        private final HashSet<Network> usable = new HashSet<>();
        private long next;
        private boolean interrupted;

        @Override public void onAvailable(Network network) {
            if (watch != this) return;
            // Registration can enumerate both Ethernet and Wi-Fi on a TV.
            if (usable.add(network) && interrupted) schedule();
        }

        @Override public void onLost(Network network) {
            if (watch != this) return;
            interrupted = true;
            usable.remove(network);
            if (!usable.isEmpty()) schedule(); // Link handover in the opposite callback order.
        }

        @Override public void onBlockedStatusChanged(Network network, boolean blocked) {
            if (watch != this) return;
            if (blocked) onLost(network);
            else onAvailable(network);
        }

        private void schedule() {
            main.removeCallbacks(this);
            main.postDelayed(this, Math.max(500, next - SystemClock.elapsedRealtime()));
        }

        @Override public void run() {
            if (watch != this || usable.isEmpty()) return;
            interrupted = false;
            next = SystemClock.elapsedRealtime() + 6_000;
            restored.run();
        }
    }
}
