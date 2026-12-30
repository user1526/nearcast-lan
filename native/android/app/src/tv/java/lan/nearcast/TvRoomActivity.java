package lan.nearcast;

import android.app.AlertDialog;
import android.os.Build;
import android.view.KeyEvent;
import android.view.View;
import android.webkit.WebView;
import android.widget.LinearLayout;
import android.widget.Toast;

/** TV entry point. Networking, trust checks, files, media and output routing stay in RoomActivity. */
public final class TvRoomActivity extends RoomActivity {
    private TvLobby lobby;
    private boolean pendingBack;

    @Override protected boolean isTelevision() { return true; }
    @Override protected int lobbyWidthDp() { return 1160; }
    @Override protected int backgroundColor() { return TvLobby.BACKGROUND; }
    @Override protected View buildToolbar() { return null; }
    @Override protected String pendingAddress() {
        return lobby == null ? super.pendingAddress() : lobby.pendingAddress();
    }

    @Override protected void buildLobby(LinearLayout root) {
        pendingBack = false;
        lobby = new TvLobby(this, root);
    }

    @Override protected void showConnectionError(String message) {
        if (lobby != null) lobby.error(message);
        else super.showConnectionError(message);
    }

    @Override protected void onRoomReady(WebView room) {
        lobby = null;
        room.setFocusable(true);
        room.setFocusableInTouchMode(true);
        room.requestFocus();
    }

    private static String cinemaCommand(int key) {
        switch (key) {
            case KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE: return "toggle";
            case KeyEvent.KEYCODE_MEDIA_PLAY: return "play";
            case KeyEvent.KEYCODE_MEDIA_PAUSE: return "pause";
            case KeyEvent.KEYCODE_MEDIA_FAST_FORWARD: return "forward";
            case KeyEvent.KEYCODE_MEDIA_REWIND: return "backward";
            default: return null;
        }
    }

    @Override public boolean dispatchKeyEvent(KeyEvent event) {
        int key = event.getKeyCode();
        boolean down = event.getAction() == KeyEvent.ACTION_DOWN;
        if (isInRoom()) {
            String command = cinemaCommand(key);
            if (command != null && (down || event.getAction() == KeyEvent.ACTION_UP) && canControlCinema()) {
                // Consume the whole press, but issue only one command even when the key is held.
                if (down && event.getRepeatCount() == 0 && !event.isCanceled())
                    web.evaluateJavascript("window.nearcastTV && window.nearcastTV.cinemaKey && " +
                        "window.nearcastTV.cinemaKey('" + command + "')", null);
                return true;
            }
            if (key == KeyEvent.KEYCODE_MENU) {
                if (down && event.getRepeatCount() == 0) menu();
                return true;
            }
            if (key == KeyEvent.KEYCODE_BUTTON_B) {
                if (down && event.getRepeatCount() == 0) onBackPressed();
                return true;
            }
            if (key == KeyEvent.KEYCODE_DPAD_CENTER || key == KeyEvent.KEYCODE_BUTTON_A) {
                // Use actual Android key events to retain activation for file pickers and media.
                return super.dispatchKeyEvent(new KeyEvent(event.getDownTime(), event.getEventTime(),
                    event.getAction(), KeyEvent.KEYCODE_ENTER, event.getRepeatCount(),
                    event.getMetaState(), event.getDeviceId(), event.getScanCode(),
                    event.getFlags(), event.getSource()));
            }
        } else if (lobby != null && !isConnecting()) {
            String typed = null;
            if (key >= KeyEvent.KEYCODE_0 && key <= KeyEvent.KEYCODE_9)
                typed = String.valueOf(key - KeyEvent.KEYCODE_0);
            else if (key >= KeyEvent.KEYCODE_NUMPAD_0 && key <= KeyEvent.KEYCODE_NUMPAD_9)
                typed = String.valueOf(key - KeyEvent.KEYCODE_NUMPAD_0);
            else if (key == KeyEvent.KEYCODE_PERIOD || key == KeyEvent.KEYCODE_NUMPAD_DOT)
                typed = ".";
            else if (event.getUnicodeChar() == ':') typed = ":";
            else if (key == KeyEvent.KEYCODE_DEL) typed = TvAddressEntry.DELETE;
            if (typed != null) {
                if (down && (event.getRepeatCount() == 0 || key == KeyEvent.KEYCODE_DEL))
                    lobby.type(typed);
                return true;
            }
        }
        // Volume, mute and all other media keys stay with Android's audio session.
        return super.dispatchKeyEvent(event);
    }

    @Override public void onBackPressed() {
        if (!isInRoom() || web == null) {
            super.onBackPressed();
            return;
        }
        if (pendingBack || exitFullscreen()) return;
        WebView room = web;
        pendingBack = true;
        room.evaluateJavascript("!!(window.nearcastTV && window.nearcastTV.back())", result -> {
            pendingBack = false;
            if (!"true".equals(result) && isInRoom() && web == room && !isFinishing() && !isDestroyed())
                menu();
        });
    }

    private void menu() {
        String[] items = Build.VERSION.SDK_INT >= 29
            ? new String[]{"音箱组与声道", "电视音频输出", "系统蓝牙", "更换房间", "分享电视画面", "分享应用声音"}
            : new String[]{"音箱组与声道", "电视音频输出", "系统蓝牙", "更换房间"};
        new AlertDialog.Builder(this)
            .setTitle("电视菜单")
            .setItems(items, (dialog, index) -> {
                switch (index) {
                    case 0:
                        if (web != null)
                            web.evaluateJavascript("!!(window.nearcastTV && window.nearcastTV.speakers())",
                                result -> {
                                    if (!"true".equals(result))
                                        Toast.makeText(this, "请先加入共享空间", Toast.LENGTH_SHORT).show();
                                });
                        break;
                    case 1: showAudioOutputs(); break;
                    case 2: openBluetooth(); break;
                    case 3: super.onBackPressed(); break;
                    case 4: openSender(false); break;
                    case 5: openSender(true); break;
                    default: break;
                }
            })
            .setNegativeButton("继续使用", null)
            .show();
    }
}
