package lan.nearcast;

import android.content.res.ColorStateList;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.StateListDrawable;
import android.os.Build;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.Button;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.TextView;

/** A five-key remote can enter the entire room address without opening the system IME. */
final class TvLobby {
    static final int BACKGROUND = 0xff0b2521;
    private static final int PANEL = 0xff143831, KEY = 0xff215047, INK = 0xfff6fffa,
        MUTED = 0xffb4d2c8, FOCUS = 0xff9af3ce, ERROR = 0xffffb7a8;
    private static final int MATCH = ViewGroup.LayoutParams.MATCH_PARENT;
    private static final int WRAP = ViewGroup.LayoutParams.WRAP_CONTENT;
    private final TvRoomActivity activity;
    private final TvAddressEntry entry;
    private final TextView address;
    private final TextView status;
    private final Button protocol;
    private final int rowHeight;

    TvLobby(TvRoomActivity activity, LinearLayout root) {
        this.activity = activity;
        entry = new TvAddressEntry(activity.lastAddress());
        int height = activity.getResources().getConfiguration().screenHeightDp;
        boolean compact = height < 500, shortScreen = height < 410;
        int padding = shortScreen ? 8 : compact ? 12 : 20;
        rowHeight = shortScreen ? 40 : compact ? 44 : 50;
        int side = Math.max(18, Math.min(48, activity.getResources().getConfiguration().screenWidthDp / 24));
        root.setPadding(dp(side), dp(padding), dp(side), dp(padding));
        root.setGravity(Gravity.CENTER_VERTICAL);
        LinearLayout header = row();
        ImageView mark = new ImageView(activity);
        mark.setImageResource(R.drawable.mark);
        int logoSize = dp(shortScreen ? 32 : 40);
        header.addView(mark, logoSize, logoSize);
        header.addView(text("  邻享电视", 22, INK, true));
        TextView controls = text("方向键移动    确定选择    返回退出", 15, MUTED, false);
        controls.setGravity(Gravity.END | Gravity.CENTER_VERTICAL);
        header.addView(controls, share(1, 0));
        root.addView(header, MATCH, WRAP);

        LinearLayout panels = row();
        LinearLayout info = panel(padding);
        info.setGravity(Gravity.CENTER_VERTICAL);
        panels.addView(info, share(1.12f, 0));
        info.addView(text("连接共享空间", shortScreen ? 21 : 25, INK, true));
        add(info, text("连接同一局域网，输入主机邀请页上的地址。", 15, MUTED, false), shortScreen ? 3 : 6);
        address = text("", 24, INK, true);
        address.setSingleLine(true);
        address.setAutoSizeTextTypeUniformWithConfiguration(14, 24, 1, TypedValue.COMPLEX_UNIT_SP);
        address.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        address.setBackground(shape(BACKGROUND, 0));
        address.setGravity(Gravity.CENTER_VERTICAL);
        address.setPadding(dp(12), dp(8), dp(12), dp(8));
        address.setMinHeight(dp(rowHeight + 4));
        add(info, address, shortScreen ? 7 : 14);
        status = text("", 14, MUTED, false);
        status.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        status.setMinLines(2);
        add(info, status, shortScreen ? 4 : 8);

        LinearLayout actions = row();
        protocol = button("", 15, v -> { entry.switchProtocol(); refresh(); });
        actions.addView(protocol, share(1, 0));
        Button connect = button("连接房间", 18, v -> activity.openRoom(entry.pendingAddress()));
        actions.addView(connect, share(1.1f, 10));
        add(info, actions, 10);
        LinearLayout pad = panel(padding);
        pad.setGravity(Gravity.CENTER_VERTICAL);
        panels.addView(pad, share(1, 18));
        String[][] keys = {
            {"1", "2", "3", TvAddressEntry.DELETE},
            {"4", "5", "6", TvAddressEntry.CLEAR},
            {"7", "8", "9", TvAddressEntry.PREFIX},
            {".", "0", ":", TvAddressEntry.PORT}
        };
        Button first = null;
        for (int i = 0; i < keys.length; i++) {
            LinearLayout line = row();
            for (int j = 0; j < keys[i].length; j++) {
                String key = keys[i][j];
                Button button = button(key, j == 3 ? 16 : 22, v -> type(key));
                if (j == 0) button.setNextFocusLeftId(connect.getId());
                if (i == 0 && j == 0) first = button;
                if (".".equals(key)) button.setContentDescription("小数点");
                if (":".equals(key)) button.setContentDescription("冒号，输入端口");
                line.addView(button, share(j == 3 ? 1.42f : 1, j == 0 ? 0 : 8));
            }
            add(pad, line, i == 0 ? 0 : shortScreen ? 7 : 9);
        }
        connect.setNextFocusRightId(first.getId());
        add(root, panels, padding);

        LinearLayout outputs = row();
        outputs.addView(button("电视音频输出", 16, v -> activity.showAudioOutputs()), share(1, 0));
        outputs.addView(button("系统蓝牙", 16, v -> activity.openBluetooth()), share(1, 12));
        if (Build.VERSION.SDK_INT >= 29) {
            outputs.addView(button("分享电视画面", 16, v -> activity.openSender(false)), share(1, 12));
            outputs.addView(button("分享应用声音", 16, v -> activity.openSender(true)), share(1, 12));
        }
        outputs.addView(button("主机证书", 16, v -> activity.reviewCertificate()), share(1, 12));
        add(root, outputs, padding);
        if (!shortScreen)
            add(root, text(Build.VERSION.SDK_INT < 29
                ? "本机可收听、接收文件和观看画面。分享画面或应用声音需要 Android 10 或更新版本。"
                : "看电影时，在电视的「邻享观影」选片，两部手机在同一页分别选左、右声道并加入收听。",
                14, MUTED, false), 12);
        refresh();
        Button initial = entry.text().isEmpty() ? first : connect;
        root.post(() -> { if (root.isAttachedToWindow()) initial.requestFocusFromTouch(); });
    }

    void error(String message) {
        status.setTextColor(ERROR);
        status.setText(message);
        status.requestRectangleOnScreen(new android.graphics.Rect(0, 0, status.getWidth(), status.getHeight()));
    }

    void type(String key) {
        entry.press(key);
        if (key.equals(TvAddressEntry.CLEAR)) activity.clearLastAddress();
        refresh();
    }

    String pendingAddress() { return entry.pendingAddress(); }

    private void refresh() {
        boolean empty = entry.text().isEmpty();
        address.setTextColor(empty ? MUTED : INK);
        address.setText(empty ? "例如 192.168.1.20:4777" : entry.text());
        protocol.setText("协议  " + entry.protocol());
        protocol.setContentDescription("当前协议 " + entry.protocol() + "，按确定切换");
        status.setTextColor(MUTED);
        status.setText("HTTPS".equals(entry.protocol())
            ? "默认端口 4777。首次核对主机指纹，无需安装证书。仅在个人设备上选择记住。"
            : "HTTP 明文传输，仅限可信网络。省略端口时使用 4777。");
    }

    private int dp(int value) { return activity.dp(value); }

    private LinearLayout row() {
        LinearLayout row = new LinearLayout(activity);
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setGravity(Gravity.CENTER_VERTICAL);
        return row;
    }

    private LinearLayout panel(int padding) {
        LinearLayout panel = new LinearLayout(activity);
        panel.setOrientation(LinearLayout.VERTICAL);
        panel.setPadding(dp(padding), dp(padding), dp(padding), dp(padding));
        panel.setBackground(shape(PANEL, 0));
        return panel;
    }

    private LinearLayout.LayoutParams share(float weight, int left) {
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(0, WRAP, weight);
        lp.leftMargin = dp(left);
        return lp;
    }

    private void add(LinearLayout parent, View child, int top) {
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(MATCH, WRAP);
        lp.topMargin = dp(top);
        parent.addView(child, lp);
    }

    private TextView text(String content, int size, int color, boolean bold) {
        TextView label = new TextView(activity);
        label.setText(content);
        label.setTextSize(size);
        label.setTextColor(color);
        if (bold) label.setTypeface(Typeface.DEFAULT_BOLD);
        return label;
    }

    private GradientDrawable shape(int color, int stroke) {
        GradientDrawable shape = new GradientDrawable();
        shape.setColor(color);
        shape.setCornerRadius(dp(11));
        if (stroke != 0) shape.setStroke(dp(3), stroke);
        return shape;
    }

    private Button button(String label, int size, View.OnClickListener action) {
        Button button = new Button(activity);
        button.setId(View.generateViewId());
        button.setAllCaps(false);
        button.setText(label);
        button.setTypeface(Typeface.DEFAULT_BOLD);
        button.setFocusable(true);
        button.setGravity(Gravity.CENTER);
        button.setPadding(dp(3), dp(5), dp(3), dp(5));
        button.setMinWidth(0);
        button.setMinHeight(dp(rowHeight));
        button.setMinimumHeight(dp(rowHeight));
        button.setSingleLine(true);
        button.setAutoSizeTextTypeUniformWithConfiguration(12, size, 1, TypedValue.COMPLEX_UNIT_SP);
        int[][] states = {{android.R.attr.state_pressed}, {android.R.attr.state_focused}, {}};
        StateListDrawable background = new StateListDrawable();
        background.addState(states[0], shape(0xff64cda9, INK));
        background.addState(states[1], shape(FOCUS, INK));
        background.addState(states[2], shape(KEY, 0));
        button.setBackgroundTintList(null);
        button.setBackground(background);
        button.setTextColor(new ColorStateList(states, new int[]{BACKGROUND, BACKGROUND, INK}));
        button.setOnClickListener(action);
        return button;
    }
}
