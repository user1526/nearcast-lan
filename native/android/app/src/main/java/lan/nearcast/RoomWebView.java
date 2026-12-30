package lan.nearcast;

import android.webkit.WebView;

/**
 * This WebView runs the APK's bundled room transport. Audio is rendered by
 * AudioTrack, outside Chromium. A hidden, apparently silent page may otherwise
 * have its WebSocket frozen in the middle of a foreground media session.
 *
 * Keep the transport scheduled only for that session. Android's window and
 * Activity visibility, display power and permission checks stay unchanged.
 * Room UI and video get the real visibility independently via RoomBridge.
 */
final class RoomWebView extends WebView {
    private final RoomActivity room;
    private boolean servingAudio;

    RoomWebView(RoomActivity room) {
        super(room);
        this.room = room;
    }

    void foregroundAudio(boolean enabled) {
        if (servingAudio == enabled) return;
        servingAudio = enabled;
        if (getWindowVisibility() != VISIBLE) refreshTransport();
    }

    boolean servingAudio() { return servingAudio; }

    // WebChromeClient can temporarily hand the renderer to a different view
    // in full screen. Re-apply the current lifecycle on return to this one.
    void refreshTransport() {
        if (room.web == this && isAttachedToWindow())
            super.onWindowVisibilityChanged(servingAudio ? VISIBLE : getWindowVisibility());
    }

    @Override protected void onWindowVisibilityChanged(int visibility) {
        super.onWindowVisibilityChanged(servingAudio ? VISIBLE : visibility);
        if (room != null && room.web == this) room.windowChanged();
    }
}
