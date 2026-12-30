package lan.nearcast;

import android.app.AlertDialog;
import android.graphics.Color;
import android.graphics.drawable.InsetDrawable;
import android.media.AudioDeviceInfo;
import android.media.AudioManager;
import android.os.Build;
import android.util.TypedValue;
import android.view.View;
import android.widget.Button;
import android.widget.CheckBox;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.SeekBar;
import android.widget.Spinner;
import android.widget.Switch;
import android.widget.TextView;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.Map;
import static lan.nearcast.RoomUi.*;

/** Edits a local profile. No device names or Android audio port IDs cross the WebView boundary. */
final class AudioOutputDialog {
    private final RoomActivity owner;
    private final RoomUi ui;
    private final PlaybackSettings original;
    private final Map<Integer, Choice> choices = new LinkedHashMap<>();
    private final SeekBar[] busGains = new SeekBar[PcmMixer.IDS.length];
    private final Switch enabled;
    private final AlertDialog dialog;
    private final TextView route, media;
    private boolean updating;

    AudioOutputDialog(RoomActivity owner, PlaybackSettings original, String status) {
        this.owner = owner;
        this.original = original;
        ui = new RoomUi(owner);
        ScrollView scroll = new ScrollView(owner);
        // Some TVs supply a dark dialog frame even for Theme_Material_Light_Dialog_Alert.
        // Keep the native title and actions, and paint the entire scrolling viewport.
        int inset = ui.dp(8);
        scroll.setBackground(new InsetDrawable(ui.shape(SURFACE, 12, 0), inset, 0, inset, 0));
        scroll.setPadding(inset, 0, inset, 0);
        scroll.setClipToOutline(true);
        if (Build.VERSION.SDK_INT >= 29) scroll.setForceDarkAllowed(false);
        LinearLayout holder = ui.column();
        holder.setPadding(ui.dp(12), ui.dp(8), ui.dp(12), ui.dp(16));
        scroll.addView(holder);

        enabled = new Switch(owner);
        enabled.setText("原生播放与锁屏控制");
        enabled.setTextColor(INK);
        enabled.setTextSize(16);
        enabled.setMinHeight(ui.dp(48));
        enabled.setPadding(inset, 0, inset, 0);
        ui.focusFrame(enabled);
        if (owner.isTelevision()) enabled.setFocusedByDefault(true);
        enabled.setChecked(original.enabled);
        ui.add(holder, enabled, 0);
        media = ui.text(holder, owner.mediaVolume.label(), 14, INK, true, 4);
        ui.text(holder, "关闭后改用网页播放，下方混音和设备音量将停用。切换前请先调低媒体音量。", 13, GRAY, false, 0);
        LinearLayout controls = ui.column();
        ui.add(holder, controls, 8);
        controls.setVisibility(original.enabled ? View.VISIBLE : View.GONE);
        enabled.setOnCheckedChangeListener((button, on) -> controls.setVisibility(on ? View.VISIBLE : View.GONE));
        route = ui.text(controls, "", 14, GREEN, true, 5);
        route.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        route.setBackground(ui.shape(MINT, 10, 0));
        route.setPadding(ui.dp(12), ui.dp(10), ui.dp(12), ui.dp(10));
        status(status);
        ui.text(controls, "选择输出", 17, INK, true, 16);
        ui.text(controls, "可勾选最多 4 个独立输出。连接多个蓝牙音箱后，系统仍可能只提供一路音频。此时可用多台手机分别播放左右声道。", 13, GRAY, false, 5);
        ui.add(controls, ui.button("打开系统蓝牙设置", MINT, 15, () -> {
            dismiss();
            owner.openBluetooth();
        }), 8);
        Map<Integer, AudioDeviceInfo> devices;
        try { devices = PlaybackSettings.devices(owner.getSystemService(AudioManager.class)); }
        catch (RuntimeException unavailable) { devices = new LinkedHashMap<>(); }
        choices.put(0, new Choice(null, "跟随系统媒体输出", controls));
        for (AudioDeviceInfo info : devices.values())
            choices.put(info.getId(), new Choice(info, PlaybackSettings.label(info), controls));
        if (selected() == 0) choices.get(0).toggle.setChecked(true);
        if (selected() < original.outputs.length || original.outputs[0].device != 0 && choices.get(0).toggle.isChecked())
            ui.text(controls, "有设备已断开，请重新选择输出。", 14, ERROR, true, 6);

        ui.text(controls, "本机混音", 17, INK, true, 16);
        for (int i = 0; i < busGains.length; i++)
            busGains[i] = volume(controls, PcmMixer.LABELS[i], original.gains[i]);
        ui.text(controls, "切换输出会沿用较低音量或静音。独立设备需要重新选择。"
            + "已在音箱组分声道时，这里请选择立体声。后置取左右差分并延迟 15 毫秒，左右相同可能无声。"
            + "邻享观影只使用观影面板分配的声道。", 13, GRAY, false, 8);
        dialog = new AlertDialog.Builder(owner, android.R.style.Theme_Material_Light_Dialog_Alert)
            .setTitle("本机音频输出").setView(scroll)
            .setNeutralButton("后台收听", null)
            .setPositiveButton("应用", (d, which) -> apply()).setNegativeButton("取消", null).create();
        dialog.setVolumeControlStream(AudioManager.STREAM_MUSIC);
    }

    void show() {
        dialog.show();
        // Keep unsaved routing edits and the current session intact.
        dialog.getButton(AlertDialog.BUTTON_NEUTRAL).setOnClickListener(v -> owner.showBackgroundHelp());
    }
    void dismiss() { dialog.dismiss(); }
    boolean showing() { return dialog.isShowing(); }

    void mediaVolume(MediaVolume level) { media.setText(level.label()); }

    void status(String text) {
        route.setText(text.isEmpty() ? "开始收听后，这里会显示系统实际采用的输出。" : text);
    }

    private int selected() {
        int n = 0;
        for (Choice choice : choices.values()) if (choice.toggle.isChecked()) n++;
        return n;
    }

    private void select(Choice choice, boolean on) {
        if (updating) return;
        updating = true;
        Choice system = choices.get(0);
        if (on && choice.device == 0) {
            for (Choice other : choices.values()) if (other != choice && other.toggle.isChecked()) {
                system.keepQuieter(other);
                other.toggle.setChecked(false);
            }
        } else if (on) {
            for (Choice other : choices.values())
                if (other != choice && other.toggle.isChecked()) choice.keepQuieter(other);
            system.toggle.setChecked(false);
            if (selected() > PcmMixer.MAX_OUTPUTS) {
                choice.toggle.setChecked(false);
                owner.notice("最多选择 4 个独立输出");
            }
        }
        if (selected() == 0) {
            system.keepQuieter(choice);
            system.toggle.setChecked(true);
        }
        for (Choice entry : choices.values()) entry.visible();
        updating = false;
    }

    private void apply() {
        ArrayList<PcmMixer.Output> outputs = new ArrayList<>();
        for (Choice choice : choices.values()) if (choice.toggle.isChecked()) outputs.add(choice.value());
        int[] gains = new int[busGains.length];
        for (int i = 0; i < gains.length; i++) gains[i] = busGains[i].getProgress();
        owner.configurePlayback(new PlaybackSettings(enabled.isChecked(), outputs.toArray(new PcmMixer.Output[0]), gains));
    }

    private SeekBar volume(LinearLayout parent, String label, int value) {
        TextView caption = ui.text(parent, label + "  " + value + "%", 14, INK, false, 8);
        SeekBar slider = new SeekBar(owner);
        slider.setMax(100);
        slider.setProgress(value);
        slider.setMinHeight(ui.dp(42));
        slider.setKeyProgressIncrement(5);
        slider.setContentDescription(label);
        ui.focusFrame(slider);
        slider.setOnSeekBarChangeListener(new SeekBar.OnSeekBarChangeListener() {
            @Override public void onProgressChanged(SeekBar bar, int progress, boolean fromUser) {
                caption.setText(label + "  " + progress + "%");
            }
            @Override public void onStartTrackingTouch(SeekBar bar) {}
            @Override public void onStopTrackingTouch(SeekBar bar) {}
        });
        ui.add(parent, slider, 0);
        return slider;
    }

    private final class Choice {
        final int device;
        final CheckBox toggle;
        final LinearLayout details;
        final Spinner role;
        final SeekBar gain;
        final TextView value;
        int delay;

        Choice(AudioDeviceInfo info, String label, LinearLayout parent) {
            device = info == null ? 0 : info.getId();
            PcmMixer.Output profile = null;
            for (PcmMixer.Output active : original.outputs) if (active.device == device) profile = active;
            LinearLayout section = ui.column();
            ui.add(parent, section, 8);
            section.setBackground(ui.shape(Color.WHITE, 12, BORDER));
            section.setPadding(ui.dp(8), 0, ui.dp(8), 0);
            toggle = new CheckBox(owner);
            toggle.setMinHeight(ui.dp(48));
            toggle.setTextColor(INK);
            toggle.setTextSize(15);
            toggle.setText(label);
            ui.focusFrame(toggle);
            toggle.setChecked(profile != null);
            if (profile == null) profile = original.inactiveProfile(owner, info);
            ui.add(section, toggle, 0);

            details = ui.column();
            details.setPadding(0, 0, 0, ui.dp(12));
            ui.add(section, details, 0);
            role = new Spinner(owner, Spinner.MODE_DROPDOWN);
            role.setMinimumHeight(ui.dp(46));
            role.setContentDescription(label + " 声道");
            ui.focusFrame(role);
            role.setPopupBackgroundDrawable(ui.shape(Color.WHITE, 10, BORDER));
            role.setAdapter(ui.choices(PcmMixer.ROLES));
            role.setSelection(profile.role);
            ui.add(details, role, 0);
            gain = volume(details, "输出音量", profile.gain);
            value = ui.text(details, "", 14, INK, false, 4);
            value.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
            delay = profile.delay;
            shift(0);
            LinearLayout actions = ui.row();
            ui.add(details, actions, 6);
            int[] steps = {-1000, -50, 0, 50, 1000};
            String[] labels = {"−1 秒", "−50", "归零", "+50", "+1 秒"};
            for (int i = 0; i < steps.length; i++) {
                int step = steps[i];
                Button button = ui.button(labels[i], MINT, 13, () -> shift(step == 0 ? -delay : step));
                button.setContentDescription(step == 0 ? "延迟归零" :
                    (step < 0 ? "提前" : "延后") + Math.abs(step) + "毫秒");
                button.setSingleLine(true);
                button.setPadding(0, 0, 0, 0);
                button.setAutoSizeTextTypeUniformWithConfiguration(9, 13, 1, TypedValue.COMPLEX_UNIT_SP);
                ui.share(actions, button, i == 0 ? 0 : 2);
            }
            LinearLayout fine = ui.row();
            ui.add(details, fine, 6);
            ui.share(fine, ui.button("提前 1 毫秒", MINT, 13, () -> shift(-1)), 0);
            ui.share(fine, ui.button("推迟 1 毫秒", MINT, 13, () -> shift(1)), 6);
            visible();
            toggle.setOnCheckedChangeListener((button, on) -> select(this, on));
        }

        void visible() { details.setVisibility(toggle.isChecked() ? View.VISIBLE : View.GONE); }

        void keepQuieter(Choice previous) {
            gain.setProgress(Math.min(gain.getProgress(), previous.gain.getProgress()));
        }

        void shift(int step) {
            delay = Math.max(PcmMixer.MIN_DELAY, Math.min(PcmMixer.MAX_DELAY, delay + step));
            value.setText("延迟  " + (delay > 0 ? "+" : "") + delay + " 毫秒");
        }

        PcmMixer.Output value() {
            return new PcmMixer.Output(device, role.getSelectedItemPosition(), gain.getProgress(), delay);
        }
    }
}
