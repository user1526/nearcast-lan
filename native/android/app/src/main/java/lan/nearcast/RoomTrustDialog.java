package lan.nearcast;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.res.ColorStateList;
import android.graphics.Color;
import android.graphics.Typeface;
import android.os.Build;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.CheckBox;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import static lan.nearcast.RoomUi.*;

/** A native, remote-friendly comparison. Certificate data is rendered only as digits, never as HTML. */
final class RoomTrustDialog {
    static AlertDialog show(Activity owner, String origin, byte[] previous, byte[] presented,
                            Runnable confirm, Runnable cancel) {
        boolean first = previous == null, changed = !first && presented != null;
        RoomUi ui = new RoomUi(owner);
        ScrollView panel = new ScrollView(owner);
        panel.setBackgroundColor(Color.WHITE);
        if (Build.VERSION.SDK_INT >= 29) panel.setForceDarkAllowed(false);
        LinearLayout card = ui.column();
        card.setPadding(ui.dp(20), ui.dp(14), ui.dp(20), ui.dp(16));
        panel.addView(card, MATCH, WRAP);
        ui.text(card, origin, 16, INK, true, 0);
        if (first) {
            ui.text(card, "请在主机「邀请设备」中核对下面的证书指纹。不一致或无法确认时，请取消连接。", 15, ERROR, true, 7);
            fingerprint(ui, card, "SHA-256", presented);
            ui.text(card, "仅此应用会记住这个地址的证书。主机证书变化时会阻止连接。", 13, GRAY, false, 9);
        } else {
            if (changed) {
                ui.text(card, "证书与上次不同，已阻止连接。可能有人冒充主机。若你没有更换主机或重新生成证书，请取消。", 15, ERROR, true, 7);
                fingerprint(ui, card, "当前证书", presented);
            }
            fingerprint(ui, card, "已保存的证书", previous);
            ui.text(card, "忘记后会删除本机为此地址保存的证书、收发授权和偏好设置。下次连接时须重新核对主机。", 14, GRAY, false, 9);
        }

        CheckBox agreed = new CheckBox(owner);
        agreed.setText(first ? "我已核对主机上的指纹" : "删除本机保存的证书和设备授权");
        agreed.setSaveEnabled(false);
        agreed.setTextSize(15);
        agreed.setTextColor(INK);
        agreed.setButtonTintList(ColorStateList.valueOf(GREEN));
        agreed.setBackground(ui.interactive(MINT, 10));
        agreed.setMinHeight(ui.dp(48));
        agreed.setPadding(ui.dp(8), ui.dp(5), ui.dp(8), ui.dp(5));
        agreed.setFilterTouchesWhenObscured(true);
        ui.add(card, agreed, 12);
        AlertDialog dialog = new AlertDialog.Builder(owner)
            .setTitle(first ? "核对主机证书" : changed ? "主机证书已变化" : "已信任的主机")
            .setView(panel)
            .setNegativeButton("取消", (d, i) -> cancel.run())
            .setOnKeyListener(RoomUi::cancelKey)
            .setOnCancelListener(d -> cancel.run())
            .setPositiveButton(first ? "信任此主机" : "忘记旧证书", (d, i) -> {
                if (agreed.isChecked()) confirm.run();
                else cancel.run();
            }).create();
        dialog.getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        dialog.show();
        Button approve = dialog.getButton(AlertDialog.BUTTON_POSITIVE);
        Button decline = dialog.getButton(AlertDialog.BUTTON_NEGATIVE);
        approve.setFilterTouchesWhenObscured(true);
        approve.setEnabled(false);
        approve.setAlpha(.45f);
        agreed.setOnCheckedChangeListener((button, checked) -> {
            approve.setEnabled(checked);
            approve.setAlpha(checked ? 1f : .45f);
            if (checked && !button.isInTouchMode()) approve.requestFocus();
        });
        // Keep cancellation as the default for a remote's OK key, including after a reconnect.
        decline.requestFocus();
        if ("lan.nearcast.tv".equals(owner.getPackageName())) {
            // The dialog inherits touch mode after pointer input. Leave it once the TV window
            // is attached, without stealing focus after an explicit confirmation.
            decline.setFocusedByDefault(true);
            decline.post(() -> {
                if (dialog.isShowing() && decline.isAttachedToWindow() && !agreed.isChecked())
                    decline.requestFocusFromTouch();
            });
        }
        return dialog;
    }

    private static void fingerprint(RoomUi ui, LinearLayout card, String label, byte[] leaf) {
        String digest = RoomTls.fingerprint(leaf);
        ui.text(card, label + " · 前 12 位", 13, GRAY, false, 10);
        TextView shortValue = ui.text(card, digest.substring(0, 12), 25, GREEN, true, 0);
        shortValue.setTypeface(Typeface.MONOSPACE, Typeface.BOLD);
        StringBuilder full = new StringBuilder();
        for (int index = 0; index < digest.length(); index += 4) {
            if (index > 0) full.append(index % 16 == 0 ? '\n' : ' ');
            full.append(digest, index, index + 4);
        }
        ui.text(card, full.toString(), 13, GRAY, false, 3).setTypeface(Typeface.MONOSPACE);
    }
}
