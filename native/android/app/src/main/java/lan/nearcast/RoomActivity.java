package lan.nearcast;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.media.AudioManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.provider.Settings;
import android.text.InputFilter;
import android.text.InputType;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowInsets;
import android.view.WindowManager;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputMethodManager;
import android.webkit.CookieManager;
import android.webkit.WebChromeClient;
import android.webkit.WebStorage;
import android.webkit.WebView;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;
import java.io.IOException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import static lan.nearcast.RoomUi.*;

/** Phone launcher and shared room lifecycle for the TV flavor. */
public class RoomActivity extends Activity {
    private final ExecutorService io = Executors.newSingleThreadExecutor();
    private final ExecutorService settingsIo = Executors.newSingleThreadExecutor();
    protected RoomWebView web;
    private RoomUi ui;
    private FrameLayout root;
    private EditText address;
    private TextView message;
    private Button outputs;
    private SharedPreferences history;
    private RoomHttp connection;
    private RoomCheck checking;
    private RoomGateway gateway;
    private RoomPreferences roomPreferences;
    private RoomFiles files;
    private RoomBridge bridge;
    private PlaybackSettings playback;
    private AudioOutputDialog outputDialog;
    MediaVolume mediaVolume;
    private View lobbyView, connecting, lobbyFocus;
    private String status = "";
    private View fullscreen;
    private WebChromeClient.CustomViewCallback fullscreenCallback;
    private boolean visible, resumed;
    private LinearLayout sharingStrip;
    private final BroadcastReceiver projectionStatus = new BroadcastReceiver() {
        @Override public void onReceive(Context context, Intent event) { syncProtection(); }
    };

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        setVolumeControlStream(AudioManager.STREAM_MUSIC);
        mediaVolume = new MediaVolume(this, level -> {
            if (bridge != null) bridge.mediaVolume(level);
            if (outputDialog != null && outputDialog.showing()) outputDialog.mediaVolume(level);
        });
        ui = new RoomUi(this);
        history = getSharedPreferences("rooms", MODE_PRIVATE);
        playback = PlaybackSettings.load(this);
        root = new FrameLayout(this);
        LinearLayout shell = ui.column();
        shell.setBackgroundColor(backgroundColor());
        sharingStrip = ui.row();
        sharingStrip.setPadding(dp(12), dp(4), dp(8), dp(4));
        sharingStrip.setBackgroundColor(0xffffefd6);
        TextView warning = new TextView(this);
        warning.setText("正在共享屏幕\n本页已从投屏隐藏");
        warning.setTextSize(14);
        warning.setTextColor(0xff643711);
        warning.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        ui.share(sharingStrip, warning, 0);
        if (Build.VERSION.SDK_INT >= 29)
            sharingStrip.addView(ui.button("停止共享", Color.WHITE, 14, () ->
                startService(new Intent(this, ProjectionService.class).setAction(ProjectionService.STOP))));
        syncProtection();
        shell.addView(sharingStrip, new LinearLayout.LayoutParams(MATCH, WRAP));
        shell.addView(root, new LinearLayout.LayoutParams(MATCH, 0, 1f));
        if (Build.VERSION.SDK_INT >= 35) shell.setOnApplyWindowInsetsListener((view, insets) -> {
            android.graphics.Insets safe = insets.getInsets(WindowInsets.Type.systemBars() |
                WindowInsets.Type.displayCutout() | WindowInsets.Type.ime());
            view.setPadding(safe.left, safe.top, safe.right, safe.bottom);
            return WindowInsets.CONSUMED;
        });
        setContentView(shell);
        showLobby();
        if (state == null) applyRoomIntent(getIntent());
    }

    @Override protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        applyRoomIntent(intent);
    }

    private void applyRoomIntent(Intent intent) {
        if (isTelevision() || intent == null || !Intent.ACTION_VIEW.equals(intent.getAction()) || blockPairing()) return;
        final String origin;
        try { origin = RoomAddress.roomLink(intent.getDataString()); }
        catch (IllegalArgumentException invalid) {
            notice("邀请链接无效，请在连接页填写主机显示的局域网地址");
            return;
        }
        if (connection == null) prefill(origin);
        else if (origin.equals(currentAddress())) notice("当前已打开这个房间地址");
        else new AlertDialog.Builder(this).setTitle("切换房间地址？")
            .setMessage("新地址为 " + origin + "。返回连接页将结束当前收听和未完成的传输。")
            .setNegativeButton("取消", null).setPositiveButton("返回连接页", (d, i) -> {
                if (blockPairing()) return;
                showLobby();
                prefill(origin);
            }).show();
    }

    private void prefill(String origin) {
        address.setText(origin);
        address.setSelection(address.length());
        message.setTextColor(GREEN);
        message.setText("已填入邀请地址。确认是自己的主机后，点「进入房间」。");
    }

    protected boolean isTelevision() { return false; }
    protected int backgroundColor() { return SURFACE; }
    protected int lobbyWidthDp() { return 560; }
    protected int dp(int size) { return ui.dp(size); }
    protected String lastAddress() { return history.getString("origin", ""); }
    protected String pendingAddress() { return address == null ? lastAddress() : address.getText().toString().trim(); }
    protected void clearLastAddress() { history.edit().remove("origin").apply(); }
    protected String currentAddress() { return connection == null ? "" : connection.origin; }
    protected boolean isInRoom() { return web != null; }
    protected final boolean isConnecting() { return connecting != null; }
    protected void onLobbyReady(LinearLayout lobby) {}
    protected void onRoomReady(WebView view) {}

    protected void showLobby() {
        releaseRoom();
        ScrollView scroll = new ScrollView(this);
        lobbyView = scroll;
        scroll.setFillViewport(true);
        LinearLayout lobby = new LinearLayout(this) {
            @Override protected void onMeasure(int width, int height) {
                int w = Math.min(MeasureSpec.getSize(width), dp(lobbyWidthDp()));
                super.onMeasure(MeasureSpec.makeMeasureSpec(w, MeasureSpec.EXACTLY), height);
            }
        };
        lobby.setOrientation(LinearLayout.VERTICAL);
        scroll.addView(lobby, new FrameLayout.LayoutParams(MATCH, WRAP, Gravity.CENTER_HORIZONTAL));
        root.addView(scroll, new FrameLayout.LayoutParams(MATCH, MATCH));
        buildLobby(lobby);
        onLobbyReady(lobby);
    }

    protected void buildLobby(LinearLayout lobby) {
        lobby.setGravity(Gravity.CENTER_VERTICAL);
        lobby.setPadding(dp(20), dp(26), dp(20), dp(26));
        LinearLayout brand = ui.row();
        ui.add(lobby, brand, 0);
        ImageView logo = new ImageView(this);
        logo.setImageResource(R.drawable.mark);
        logo.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        brand.addView(logo, new LinearLayout.LayoutParams(dp(44), dp(44)));
        TextView wordmark = ui.text(brand, "邻享   Nearcast", 20, GREEN, true, 0);
        wordmark.setPadding(dp(12), 0, 0, 0);

        TextView title = ui.text(lobby, "连接房间", 28, INK, true, 24);
        if (Build.VERSION.SDK_INT >= 28) title.setAccessibilityHeading(true);
        ui.text(lobby, "在电脑上点「邀请设备」，填写房间地址。手机与电脑需在同一局域网。", 15, GRAY, false, 8);
        LinearLayout card = ui.column();
        card.setPadding(dp(16), dp(16), dp(16), dp(18));
        card.setBackground(ui.shape(Color.WHITE, 18, BORDER));
        ui.add(lobby, card, 18);
        TextView label = ui.text(card, "房间地址", 15, INK, true, 0);
        address = new EditText(this);
        address.setId(View.generateViewId());
        label.setLabelFor(address.getId());
        address.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI |
            InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);
        address.setSingleLine(true);
        address.setMinHeight(dp(52));
        address.setHint("https://192.168.1.20:4777");
        address.setHintTextColor(0xff62796f);
        address.setTextColor(INK);
        address.setTextSize(16);
        address.setImportantForAutofill(View.IMPORTANT_FOR_AUTOFILL_NO);
        address.setSaveEnabled(false);
        address.setText(lastAddress());
        address.setSelection(address.length());
        address.setFilters(new InputFilter[]{new InputFilter.LengthFilter(160)});
        address.setImeOptions(EditorInfo.IME_ACTION_GO);
        address.setOnEditorActionListener((view, action, event) -> {
            if (action != EditorInfo.IME_ACTION_GO) return false;
            openRoom(address.getText().toString());
            return true;
        });
        ui.add(card, address, 2);
        message = ui.text(card, "只填内网 IP 时默认使用 HTTPS 和 4777 端口。首次核对主机指纹，无需安装证书。", 13, GRAY, false, 4);
        message.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        ui.add(card, ui.button("进入房间", GREEN, 17,
            () -> openRoom(address.getText().toString())), 16);
        LinearLayout help = ui.row();
        ui.add(card, help, 6);
        ui.share(help, ui.button("首次连接帮助", Color.WHITE, 14, this::help), 0);
        ui.share(help, ui.button("清除地址", Color.WHITE, 14, () -> {
            clearLastAddress();
            address.setText("");
            address.requestFocus();
            message.setTextColor(GRAY);
            message.setText("已清除本机地址记录。已记住的设备可在房间内取消授权。");
        }), 4);
        ui.add(card, ui.button("查看或忘记主机证书", Color.WHITE, 14, this::reviewCertificate), 4);

        ui.text(lobby, "本机功能", 16, INK, true, 22);
        LinearLayout audio = ui.row();
        ui.add(lobby, audio, 10);
        ui.share(audio, ui.button("音频输出", MINT, 15, this::showAudioOutputs), 0);
        ui.share(audio, ui.button("蓝牙设置", MINT, 15, this::openBluetooth), 10);
        if (Build.VERSION.SDK_INT >= 29) {
            ui.add(lobby, ui.button("分享屏幕与应用声音", Color.WHITE, 15, () -> openSender(false)), 10);
            ui.text(lobby, "收听、接收文件和观看画面请进入房间。分享时可沿用已记住的房间授权，每次仍需确认系统录制。", 13, GRAY, false, 12);
        } else ui.text(lobby, "本机可收听、接收文件和观看画面。分享屏幕与应用声音需要 Android 10 或更新版本。", 13, GRAY, false, 12);
    }

    private void help() {
        new AlertDialog.Builder(this).setTitle("第一次连接")
            .setMessage("1. 请打开主机上的「邀请设备」，核对 Wi-Fi 与地址。这里不能填写 127.0.0.1。\n\n" +
                "2. 首次使用 HTTPS 时，请对照主机邀请页核对证书指纹。确认一致后，邻享会记住这个地址的证书，无需在系统中安装。\n\n" +
                "3. 首次进入房间时输入主机上显示的六位配对码。证书用于识别主机，配对码用于加入房间。请只在个人设备上选择记住。")
            .setPositiveButton("知道了", null).show();
    }

    protected void showConnectionError(String problem) {
        if (message == null) { notice(problem); return; }
        message.setTextColor(ERROR);
        message.setText(problem);
    }

    protected void openRoom(String value) {
        if (connection != null || isFinishing() || blockPairing()) return;
        String origin;
        try {
            origin = RoomAddress.typedRoom(value);
        } catch (IllegalArgumentException invalid) {
            showConnectionError(invalid.getMessage());
            return;
        }
        View focus = getCurrentFocus();
        if (focus != null) getSystemService(InputMethodManager.class).hideSoftInputFromWindow(focus.getWindowToken(), 0);
        if (origin.startsWith("http://")) {
            new AlertDialog.Builder(this).setTitle("使用明文 HTTP？")
                .setMessage(origin + "\n\n配对码、文件和音视频可能被同网设备读取或篡改。只在可信网络中继续。")
                .setNegativeButton("取消", null).setPositiveButton("继续连接", (d, i) -> connect(origin))
                .setOnKeyListener(RoomUi::cancelKey).show().getButton(AlertDialog.BUTTON_NEGATIVE).requestFocus();
        } else connect(origin);
    }

    private void connect(String origin) {
        prepare(origin, false);
    }

    protected final void reviewCertificate() {
        try {
            String origin = RoomAddress.typedRoom(pendingAddress());
            if (!origin.startsWith("https://")) {
                showConnectionError("请先填写要查看证书的 HTTPS 主机地址。");
                return;
            }
            prepare(origin, true);
        } catch (IllegalArgumentException invalid) { showConnectionError(invalid.getMessage()); }
    }

    private void prepare(String origin, boolean review) {
        if (connection != null || isFinishing() || isDestroyed() || blockPairing()) return;
        RoomHttp next = new RoomHttp(origin);
        connection = next;
        showProbe(next, review);
        checking = new RoomCheck(this, io, next, new RoomCheck.Events() {
            @Override public void ready(RoomTrust trust, boolean migrate) {
                if (!pending(next)) return;
                checking.close();
                checking = null;
                if (trust == null) openPage(next);
                else prepareGateway(next, trust, migrate);
            }
            @Override public void failed(String problem) { abort(next, problem); }
        });
        if (review) checking.review();
        else checking.start();
    }

    private boolean pending(RoomHttp expected) {
        if (connection != expected || !isConnecting() || isFinishing() || isDestroyed()) return false;
        if (blockPairing()) { cancelProbe(expected); return false; }
        return true;
    }

    private void abort(RoomHttp expected, String error) {
        if (connection != expected || !isConnecting()) return;
        cancelProbe(expected);
        if (!error.isEmpty()) showConnectionError(error);
    }

    private void prepareGateway(RoomHttp next, RoomTrust trust, boolean migrate) {
        String legacy;
        try {
            CookieManager manager = CookieManager.getInstance();
            manager.setAcceptCookie(true);
            legacy = migrate ? manager.getCookie(next.origin + "/api/info") : null;
        } catch (RuntimeException unavailable) {
            abort(next, "无法打开系统 WebView 的本机存储。请检查系统 WebView。");
            return;
        }
        settingsIo.execute(() -> {
            try {
                DeviceCookie device = trust.cookies(next.verifiedLeaf(), legacy);
                RoomPreferences preferences = trust.settings(next.verifiedLeaf());
                RoomGateway local = new RoomGateway(next, device);
                runOnUiThread(() -> attachGateway(next, local, preferences, legacy != null));
            } catch (IOException | RuntimeException failure) {
                runOnUiThread(() -> abort(next, "无法建立安全连接，请检查本机安全存储并重试。"));
            }
        });
    }

    private void attachGateway(RoomHttp next, RoomGateway local, RoomPreferences preferences, boolean legacy) {
        if (!pending(next)) { local.close(); return; }
        gateway = local;
        roomPreferences = preferences;
        String error = "无法设置房间的本机访问权限，请检查系统 WebView。";
        try {
            CookieManager manager = CookieManager.getInstance();
            if (legacy) manager.setCookie(next.origin + "/api/info", DeviceCookie.cookieName(next.origin) +
                "=; Path=/api/; Secure; HttpOnly; SameSite=Strict; Max-Age=0", null);
            // Nothing, including the first HTML request, may run until the new capability is installed.
            manager.setCookie(next.pageOrigin() + "/", local.sessionCookie(), installed -> {
                if (!pending(next)) return;
                if (Boolean.TRUE.equals(installed)) openPage(next);
                else abort(next, error);
            });
        } catch (RuntimeException failure) { abort(next, error); }
    }

    private void openPage(RoomHttp next) {
        try { display(next); }
        catch (RuntimeException unavailable) {
            showLobby();
            showConnectionError("无法启动房间页，请检查系统是否已安装并启用 Android System WebView。");
        }
    }

    private void showProbe(RoomHttp next, boolean review) {
        // A fast probe can finish before a separate dialog window has even drawn its first frame.
        // Keep the same window and preserve the hidden lobby's input, scroll position and focus.
        lobbyFocus = root.findFocus();
        lobbyView.setVisibility(View.INVISIBLE);
        ScrollView panel = new ScrollView(this);
        panel.setBackground(ui.shape(Color.WHITE, 18, BORDER));
        panel.setClipToOutline(true);
        if (Build.VERSION.SDK_INT >= 29) panel.setForceDarkAllowed(false);
        LinearLayout card = ui.column();
        card.setMinimumWidth(dp(300));
        card.setPadding(dp(20), dp(20), dp(20), dp(20));
        panel.addView(card, new FrameLayout.LayoutParams(MATCH, WRAP));
        TextView title = ui.text(card, review ? "查看本机保存的证书" : "正在连接房间", 19, INK, true, 0);
        title.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        if (Build.VERSION.SDK_INT >= 28) {
            title.setAccessibilityHeading(true);
            panel.setAccessibilityPaneTitle(title.getText());
        }
        LinearLayout row = ui.row();
        ui.add(card, row, 12);
        ProgressBar progress = new ProgressBar(this);
        progress.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        row.addView(progress, new LinearLayout.LayoutParams(dp(26), dp(26)));
        TextView origin = ui.text(row, next.origin, 15, GRAY, false, 0);
        origin.setPadding(dp(12), 0, 0, 0);
        Button cancel = ui.button("取消", MINT, 16, () -> cancelProbe(next));
        cancel.setFocusableInTouchMode(true);
        cancel.setOnKeyListener((view, key, event) -> {
            if (key != KeyEvent.KEYCODE_ESCAPE && key != KeyEvent.KEYCODE_BUTTON_B) return false;
            if (event.getAction() == KeyEvent.ACTION_UP && !event.isCanceled()) cancelProbe(next);
            return true;
        });
        ui.add(card, cancel, 18);
        FrameLayout.LayoutParams layout = new FrameLayout.LayoutParams(WRAP, WRAP, Gravity.CENTER);
        layout.setMargins(dp(16), dp(16), dp(16), dp(16));
        connecting = panel;
        root.addView(panel, layout);
        cancel.requestFocus();
    }

    private void cancelProbe(RoomHttp expected) {
        if (connection != expected || !isConnecting()) return;
        disconnect();
        root.removeView(connecting);
        connecting = null;
        lobbyView.setVisibility(View.VISIBLE);
        if (lobbyFocus != null) lobbyFocus.requestFocus();
        lobbyFocus = null;
    }

    private void clearContent() {
        connecting = lobbyView = lobbyFocus = null;
        address = null;
        message = null;
        root.removeAllViews();
    }

    private void display(RoomHttp room) {
        clearContent();
        files = new RoomFiles(this, room, io);
        web = new RoomWebView(this);
        RoomPage.configure(this, room, files, web, roomPreferences);
        LinearLayout page = ui.column();
        View toolbar = buildToolbar();
        if (toolbar != null) page.addView(toolbar, new LinearLayout.LayoutParams(MATCH, WRAP));
        page.addView(web, new LinearLayout.LayoutParams(MATCH, 0, 1f));
        root.addView(page, new FrameLayout.LayoutParams(MATCH, MATCH));
        web.requestFocus();
        web.loadUrl(room.pageOrigin() + "/");
    }

    protected View buildToolbar() {
        LinearLayout toolbar = ui.row();
        toolbar.setPadding(dp(4), 0, dp(4), 0);
        toolbar.setBackgroundColor(Color.WHITE);
        ui.share(toolbar, ui.button("返回", Color.WHITE, 14, this::confirmReturn), 0);
        outputs = ui.button("声音", Color.WHITE, 14, this::showAudioOutputs);
        ui.share(toolbar, outputs, 0);
        ui.share(toolbar, ui.button("蓝牙", Color.WHITE, 14, this::openBluetooth), 0);
        if (Build.VERSION.SDK_INT >= 29)
            ui.share(toolbar, ui.button("发送", MINT, 14, () -> openSender(false)), 0);
        return toolbar;
    }

    void pageStarting(WebView source) {
        if (source != web) return;
        if (bridge != null) bridge.close();
        bridge = null;
        routeStatus(0, "");
    }

    void pageReady(WebView source) {
        if (source != web || bridge != null || !connection.document(source.getUrl())) return;
        history.edit().putString("origin", connection.origin).apply();
        bridge = new RoomBridge(this, web, connection, files, playback);
        bridge.offerPort();
        web.requestFocus();
        onRoomReady(web);
    }

    void pageFailed(WebView source, String reason) {
        root.post(() -> {
            if (source != web || isFinishing()) return;
            showLobby();
            showConnectionError(reason);
        });
    }

    protected void showAudioOutputs() {
        if (isFinishing() || (outputDialog != null && outputDialog.showing())) return;
        outputDialog = new AudioOutputDialog(this, playback, status);
        outputDialog.show();
    }

    void showBackgroundHelp() {
        String reason = !playback.enabled ? "当前使用网页播放。请打开「原生播放与锁屏控制」并点「应用」。"
            : bridge == null ? "请进入房间并开始收听。" : bridge.diagnostics();
        BackgroundHelp.show(this, reason);
    }

    void configurePlayback(PlaybackSettings settings) {
        playback = settings;
        settings.save(this);
        if (bridge != null) bridge.configure(settings);
    }

    void routeStatus(int count, String text) {
        status = text;
        if (outputs != null) outputs.setText(count > 0 ? "声音 · " + count : "声音");
        if (outputDialog != null && outputDialog.showing()) outputDialog.status(text);
    }

    protected void openBluetooth() {
        try { startActivity(new Intent(Settings.ACTION_BLUETOOTH_SETTINGS)); }
        catch (RuntimeException noBluetooth) {
            try { startActivity(new Intent(Settings.ACTION_SETTINGS)); }
            catch (RuntimeException unavailable) { notice("请在系统设置里连接蓝牙音箱"); }
        }
    }

    protected void openSender(boolean audio) {
        if (Build.VERSION.SDK_INT < 29) {
            notice("分享屏幕与应用声音需要 Android 10 或更新版本");
            return;
        }
        String target = currentAddress();
        if (target.isEmpty()) target = pendingAddress();
        Intent intent = new Intent(this, MainActivity.class);
        if (!target.isEmpty()) {
            try {
                String origin = RoomAddress.typedRoom(target);
                Uri uri = new Uri.Builder().scheme("nearcast").authority("join")
                    .appendQueryParameter("address", origin).appendQueryParameter("mode", audio ? "audio" : "screen").build();
                intent.setAction(Intent.ACTION_VIEW).setData(uri);
            } catch (IllegalArgumentException invalid) { showConnectionError(invalid.getMessage()); return; }
        }
        startActivity(intent);
    }

    void attachCinema(View screen) {
        root.addView(screen, new FrameLayout.LayoutParams(1, 1));
    }

    void fullscreen(View content, WebChromeClient.CustomViewCallback callback) {
        if (fullscreen != null || web == null) { callback.onCustomViewHidden(); return; }
        fullscreen = content;
        fullscreenCallback = callback;
        content.setBackgroundColor(Color.BLACK);
        root.addView(content, new FrameLayout.LayoutParams(MATCH, MATCH));
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        if (Build.VERSION.SDK_INT >= 30 && getWindow().getInsetsController() != null)
            getWindow().getInsetsController().hide(WindowInsets.Type.systemBars());
        content.requestFocus();
    }

    protected boolean exitFullscreen() {
        if (fullscreen == null) return false;
        root.removeView(fullscreen);
        fullscreen = null;
        WebChromeClient.CustomViewCallback callback = fullscreenCallback;
        fullscreenCallback = null;
        callback.onCustomViewHidden();
        getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        if (Build.VERSION.SDK_INT >= 30 && getWindow().getInsetsController() != null)
            getWindow().getInsetsController().show(WindowInsets.Type.systemBars());
        if (web != null) {
            if (visible()) web.requestFocus();
            web.post(web::refreshTransport);
        }
        return true;
    }

    @Override public void onBackPressed() {
        if (isConnecting()) { cancelProbe(connection); return; }
        if (exitFullscreen()) return;
        if (web == null) { super.onBackPressed(); return; }
        if (!isTelevision() && web.canGoBack()) { web.goBack(); return; }
        confirmReturn();
    }

    private void confirmReturn() {
        new AlertDialog.Builder(this).setTitle("返回连接页？")
            .setMessage("本机收听和未完成的传输会结束。已记住的设备可再次进入房间。")
            .setNegativeButton("留在房间", null).setPositiveButton("返回连接页", (d, i) -> showLobby()).show();
    }

    @Override protected void onActivityResult(int request, int result, Intent data) {
        super.onActivityResult(request, result, data);
        if (files != null) files.result(request, result, data);
        if (bridge != null) bridge.cinema.activityResult(request, result, data);
        if (bridge != null) bridge.song.activityResult(request, result, data);
    }

    @Override public void onRequestPermissionsResult(int request, String[] permissions, int[] grants) {
        super.onRequestPermissionsResult(request, permissions, grants);
        if (bridge != null) bridge.cinema.permissionResult(request);
    }

    protected void notice(String text) { Toast.makeText(this, text, Toast.LENGTH_LONG).show(); }
    boolean visible() { return visible && !isFinishing() && !isDestroyed(); }
    void windowChanged() {
        if (bridge != null) bridge.windowChanged();
    }
    boolean canShowPanel() { return visible() && web != null && hasWindowFocus(); }

    protected boolean canControlCinema() {
        return resumed && canShowPanel() && fullscreen == null && web.isShown() && web.hasFocus() &&
            bridge != null && bridge.cinema.showingVideo();
    }

    private boolean blockPairing() {
        if (Build.VERSION.SDK_INT < 29 || !ProjectionService.sharingScreen) return false;
        notice("请先停止本机屏幕共享，再连接新房间");
        return true;
    }

    private void syncProtection() {
        boolean sharing = Build.VERSION.SDK_INT >= 29 && ProjectionService.sharingScreen;
        // Mark the window before its first frame and keep task previews private during transitions.
        if (sharing || !resumed) getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        else getWindow().clearFlags(WindowManager.LayoutParams.FLAG_SECURE);
        sharingStrip.setVisibility(sharing ? View.VISIBLE : View.GONE);
    }

    @Override protected void onStart() {
        super.onStart();
        visible = true;
        windowChanged();
        mediaVolume.watch(true);
        if (Build.VERSION.SDK_INT >= 29) {
            IntentFilter filter = new IntentFilter(ProjectionService.STATUS);
            if (Build.VERSION.SDK_INT >= 33) registerReceiver(projectionStatus, filter, Context.RECEIVER_NOT_EXPORTED);
            else registerReceiver(projectionStatus, filter);
            ProjectionService.roomVisibility(this, true);
        }
        syncProtection();
    }

    @Override protected void onResume() {
        super.onResume();
        resumed = true;
        syncProtection();
    }

    @Override protected void onPause() {
        resumed = false;
        syncProtection();
        super.onPause();
    }

    void saveDeviceCookies() {
        if (web == null || io.isShutdown()) return;
        CookieManager cookies = CookieManager.getInstance();
        io.execute(cookies::flush);
    }

    void savePreference(org.json.JSONObject packet) throws org.json.JSONException {
        RoomPreferences settings = roomPreferences;
        if (settings == null || settingsIo.isShutdown() || !settings.change(packet)) return;
        settingsIo.execute(() -> {
            try { settings.flush(); }
            catch (IOException | RuntimeException failure) {
                runOnUiThread(() -> {
                    if (roomPreferences == settings && visible()) notice("无法保存本机偏好，请检查本机安全存储。");
                });
            }
        });
    }

    @Override protected void onStop() {
        visible = false;
        windowChanged();
        if (fullscreen != null && web != null && web.servingAudio()) exitFullscreen();
        if (bridge != null) bridge.cinema.background();
        mediaVolume.watch(false);
        if (Build.VERSION.SDK_INT >= 29) {
            unregisterReceiver(projectionStatus);
            ProjectionService.roomVisibility(this, false);
        }
        // Avoid synchronous disk I/O on the UI thread carrying PCM to the foreground service.
        if (web != null) saveDeviceCookies();
        super.onStop();
    }

    private void releaseRoom() {
        exitFullscreen();
        if (outputDialog != null) outputDialog.dismiss();
        outputDialog = null;
        if (bridge != null) bridge.close();
        bridge = null;
        if (files != null) files.close();
        files = null;
        WebView old = web;
        web = null;
        outputs = null;
        status = "";
        if (old != null) {
            CookieManager.getInstance().flush();
            if (old.getParent() instanceof ViewGroup) ((ViewGroup)old.getParent()).removeView(old);
            old.destroy();
        }
        disconnect();
        clearContent();
    }

    private void disconnect() {
        if (checking != null) checking.close();
        checking = null;
        roomPreferences = null;
        if (gateway != null) {
            String local = connection.pageOrigin();
            try {
                CookieManager.getInstance().setCookie(local + "/", gateway.expiredCookie(), null);
                WebStorage.getInstance().deleteOrigin(local);
            } catch (RuntimeException ignored) { /* The listener also revokes the capability. */ }
            gateway.close();
            gateway = null;
        }
        if (connection != null) connection.close();
        connection = null;
    }

    @Override public void dump(String prefix, java.io.FileDescriptor fd, java.io.PrintWriter out, String[] args) {
        if (args != null && args.length == 1 && "nearcast-cinema".equals(args[0])) {
            out.println(prefix + "Nearcast picture " + (bridge == null ? "idle" : bridge.cinema.counters()));
            out.println(prefix + "Nearcast room windowVisible=" +
                (visible() && web != null && web.getWindowVisibility() == View.VISIBLE) +
                " servingAudio=" + (web != null && web.servingAudio()));
            return;
        }
        super.dump(prefix, fd, out, args);
    }

    @Override protected void onDestroy() {
        releaseRoom();
        io.shutdownNow();
        settingsIo.shutdown();
        super.onDestroy();
    }
}
