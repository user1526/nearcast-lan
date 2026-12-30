package lan.nearcast;

import android.app.Activity;
import android.app.AlertDialog;
import android.graphics.Color;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.View;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

/** TV remotes may have just a D-pad, OK and Back. Keep the phone's IME and the original field intact. */
final class SenderCodePad {
    private final EditText field;
    private final AlertDialog dialog;
    private final TextView count;
    private final StringBuilder draft = new StringBuilder(6);
    private final Button first;

    SenderCodePad(Activity owner, EditText field) {
        this.field = field;
        RoomUi ui = new RoomUi(owner);
        ScrollView panel = new ScrollView(owner);
        panel.setForceDarkAllowed(false); // Projection UI is available on API 29+.
        panel.setBackgroundColor(Color.WHITE);
        LinearLayout keys = ui.column();
        keys.setPadding(ui.dp(12), ui.dp(8), ui.dp(12), ui.dp(12));
        panel.addView(keys, RoomUi.MATCH, RoomUi.WRAP);
        count = ui.text(keys, "", 16, RoomUi.INK, true, 0);
        count.setGravity(Gravity.CENTER);
        count.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        String[][] labels = {{"1", "2", "3", "删除"}, {"4", "5", "6", "清空"}, {"7", "8", "9", "0"}};
        for (String[] line : labels) {
            LinearLayout row = ui.row();
            ui.add(keys, row, 5);
            for (String key : line) {
                Button button = ui.button(key, RoomUi.MINT, key.length() == 1 ? 20 : 15, () -> press(key));
                ui.share(row, button, row.getChildCount() == 0 ? 0 : 5);
            }
        }
        first = (Button)((LinearLayout)keys.getChildAt(1)).getChildAt(0);
        dialog = new AlertDialog.Builder(owner).setTitle("输入主机配对码").setView(panel)
            .setNegativeButton("取消", null).setPositiveButton("完成", (d, which) -> {
                if (draft.length() == 6 || draft.length() == 0) {
                    field.setText(draft.toString());
                    field.setSelection(field.length());
                }
            })
            .setOnKeyListener((d, key, event) -> {
                if (RoomUi.cancelKey(d, key, event)) return true;
                String typed;
                if (key >= KeyEvent.KEYCODE_0 && key <= KeyEvent.KEYCODE_9)
                    typed = String.valueOf(key - KeyEvent.KEYCODE_0);
                else if (key >= KeyEvent.KEYCODE_NUMPAD_0 && key <= KeyEvent.KEYCODE_NUMPAD_9)
                    typed = String.valueOf(key - KeyEvent.KEYCODE_NUMPAD_0);
                else if (key == KeyEvent.KEYCODE_DEL) typed = "删除";
                else return false;
                if (event.getAction() == KeyEvent.ACTION_DOWN && event.getRepeatCount() == 0) press(typed);
                return true;
            }).create();
        dialog.getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        dialog.setOnDismissListener(d -> draft.setLength(0));
        field.setShowSoftInputOnFocus(false);
        field.setOnClickListener(v -> show());
        field.setOnKeyListener((v, key, event) -> {
            if (key != KeyEvent.KEYCODE_DPAD_CENTER && key != KeyEvent.KEYCODE_BUTTON_A &&
                key != KeyEvent.KEYCODE_ENTER && key != KeyEvent.KEYCODE_NUMPAD_ENTER) return false;
            if (event.getAction() == KeyEvent.ACTION_UP && !event.isCanceled()) show();
            return true;
        });
    }

    private void show() {
        if (dialog.isShowing() || !field.isEnabled()) return;
        draft.setLength(0);
        draft.append(field.getText());
        dialog.show();
        refresh();
        first.requestFocus();
    }

    void dismiss() { if (dialog.isShowing()) dialog.dismiss(); }

    private void press(String key) {
        if ("清空".equals(key)) draft.setLength(0);
        else if ("删除".equals(key)) draft.setLength(Math.max(0, draft.length() - 1));
        else if (draft.length() < 6) draft.append(key);
        refresh();
        if (draft.length() == 6) dialog.getButton(AlertDialog.BUTTON_POSITIVE).requestFocus();
    }

    private void refresh() {
        count.setText(draft.length() == 0 ? "已记住的设备可以留空" : "已输入 " + draft.length() + " / 6 位");
        dialog.getButton(AlertDialog.BUTTON_POSITIVE).setEnabled(draft.length() == 6 || draft.length() == 0);
    }
}
