package lan.nearcast;

import android.app.Activity;
import android.content.Intent;
import android.graphics.Color;
import android.os.SystemClock;
import android.view.View;
import android.widget.Button;
import android.widget.CheckBox;
import android.widget.LinearLayout;
import android.widget.SeekBar;
import android.widget.TextView;
import android.widget.Toast;

/** Session-local controls. The system recording selector and the room's receiver settings stay independent. */
final class MonitorControls {
    private static final int[] WINDOWS = {1, 3, 5};
    private static final int[] STEPS = {-1000, -50, 0, 50, 1000};
    private static final String[] LABELS = {"−1 s", "−50 ms", "归零", "+50 ms", "+1 s"};
    final LinearLayout card;
    private final Activity activity;
    private final RoomUi ui;
    private final TextView status, audience, offsetHint;
    private final MediaVolume volume;
    private final LinearLayout sound, timing, monitorLevel;
    private final TextView localLabel;
    private final SeekBar gain;
    private final CheckBox mute;
    private boolean dragging;
    private final DelayRow audioRow, videoRow;
    private final CheckBox link;
    private final SenderPreview preview;
    private final Button toggle;
    private final Button[] windows = new Button[WINDOWS.length];
    private SenderMonitor.State current;

    MonitorControls(Activity activity, LinearLayout card) {
        this.activity = activity;
        this.card = card;
        ui = new RoomUi(activity);
        card.setVisibility(View.GONE);
        sound = ui.column();
        ui.add(card, sound, 8);
        status = ui.text(sound, "", 14, RoomUi.GREEN, true, 0);
        TextView media = ui.text(sound, "系统媒体音量暂不可读", 13, RoomUi.GRAY, false, 4);
        volume = new MediaVolume(activity, level -> media.setText(level.label()));
        ui.text(sound, "实时分享不能消除其他应用的原声，也不能推迟它们的画面。静音来源可能让远端也无声。"
            + "若有重声，请关闭回听。", 13, RoomUi.ERROR, false, 6);
        toggle = ui.button("", RoomUi.GREEN, 15, this::toggleMonitor);
        ui.add(sound, toggle, 10);
        monitorLevel = ui.column();
        ui.add(sound, monitorLevel, 7);
        localLabel = ui.text(monitorLevel, "", 14, RoomUi.INK, true, 3);
        gain = new SeekBar(activity);
        gain.setMax(100);
        gain.setKeyProgressIncrement(5);
        gain.setMinHeight(ui.dp(46));
        gain.setContentDescription("本机回听音量");
        ui.focusFrame(gain);
        ui.add(monitorLevel, gain, 0);
        gain.setOnSeekBarChangeListener(new SeekBar.OnSeekBarChangeListener() {
            long last;
            @Override public void onProgressChanged(SeekBar slider, int value, boolean byUser) {
                if (!byUser) return;
                levelLabel(value);
                long now = SystemClock.elapsedRealtime();
                if (!dragging || now - last >= 50) {
                    send(SenderMonitor.GAIN, false, value);
                    last = now;
                }
            }
            @Override public void onStartTrackingTouch(SeekBar slider) { dragging = true; }
            @Override public void onStopTrackingTouch(SeekBar slider) {
                dragging = false;
                send(SenderMonitor.GAIN, false, slider.getProgress());
            }
        });
        mute = new CheckBox(activity);
        mute.setText("仅静音本机回听，继续发送");
        mute.setTextColor(RoomUi.INK);
        mute.setMinHeight(ui.dp(48));
        ui.focusFrame(mute);
        mute.setOnClickListener(v -> send(SenderMonitor.MUTE, false, mute.isChecked() ? 1 : 0));
        ui.add(monitorLevel, mute, 0);
        ui.text(sound, "本机补偿只调回听副本。「邻享观影」只适用于能提前读取的影片文件。", 13, RoomUi.GRAY, false, 5);
        preview = new SenderPreview(activity, ui, card, () -> send(SenderMonitor.SHOW), () -> send(SenderMonitor.HIDE));
        timing = ui.column();
        ui.add(card, timing, 12);
        audience = ui.text(timing, "", 13, RoomUi.GRAY, false, 0);
        LinearLayout presets = ui.row();
        ui.add(timing, presets, 6);
        for (int n = 0; n < WINDOWS.length; n++) {
            int seconds = WINDOWS[n];
            Button button = windows[n] = ui.button("±" + seconds + " s", RoomUi.MINT, 15, () -> send(seconds));
            button.setContentDescription("以 " + seconds + " 秒为中心，前后各 " + seconds + " 秒");
            ui.share(presets, button, n == 0 ? 0 : 6);
        }
        link = new CheckBox(activity);
        link.setText("联动调节画面和声音");
        link.setMinHeight(ui.dp(48));
        link.setTextColor(RoomUi.INK);
        ui.focusFrame(link);
        link.setOnClickListener(v -> send(SenderMonitor.LINK));
        ui.add(timing, link, 4);
        audioRow = new DelayRow(false);
        videoRow = new DelayRow(true);
        offsetHint = ui.text(timing, "偏移只调整本机，归零后回到所选档位的中间值。", 13, RoomUi.GRAY, false, 9);
    }

    private void toggleMonitor() {
        if (current == null) return;
        if (!current.enabled && current.roomListening) {
            if (!LiveTrack.local.open(current.session))
                Toast.makeText(activity, "房间页收听已变化，请返回房间查看", Toast.LENGTH_SHORT).show();
            return;
        }
        send(current.enabled ? SenderMonitor.OFF : SenderMonitor.CONFIRM_ON);
    }

    private void levelLabel(int value) {
        localLabel.setText("本机回听音量  " + value + "%" + (mute.isChecked() || value == 0 ? " · 已静音" : ""));
    }

    private void send(int command) { send(command, false); }

    private void send(int command, boolean video) { send(command, video, -1); }

    private void send(int command, boolean video, int value) {
        if (current == null || !ProjectionService.running) return;
        try {
            activity.startService(new Intent(activity, ProjectionService.class).setAction(ProjectionService.MONITOR)
                .putExtra("session", current.session).putExtra("command", command).putExtra("video", video)
                .putExtra("value", value));
        } catch (RuntimeException blocked) {
            Toast.makeText(activity, "无法调整本机同步，请重新打开共享控制页", Toast.LENGTH_SHORT).show();
        }
    }

    void detach() {
        volume.watch(false);
        dragging = false;
        preview.clear();
        SenderMonitor.State active = ProjectionService.monitorState;
        if (active != null && active.preview != null) {
            active.preview.close();
            send(SenderMonitor.HIDE);
        }
    }

    void show(SenderMonitor.State state) {
        SenderMonitor.State old = current;
        current = state;
        volume.watch(state != null && state.audio);
        card.setVisibility(state == null ? View.GONE : View.VISIBLE);
        preview.show(state);
        if (state == null) return;
        sound.setVisibility(state.audio ? View.VISIBLE : View.GONE);
        boolean other = !state.enabled && state.roomListening;
        status.setText(other ? "房间页已在收听这一路。这里不会重复回听。" : state.message);
        toggle.setText(state.enabled ? "关闭回听 · 继续发送" : other ? "去房间页调节或停止收听" :
            "确认本机原声已停，远端仍有声\n开启本机同步收听");
        monitorLevel.setVisibility(state.enabled ? View.VISIBLE : View.GONE);
        if (!state.enabled) dragging = false;
        mute.setChecked(state.muted);
        if (!dragging) gain.setProgress(state.gain);
        levelLabel(gain.getProgress());
        MonitorTimeline.Delay delay = state.delay;
        boolean video = state.screen == SenderMonitor.Screen.READY || state.screen == SenderMonitor.Screen.HIDDEN;
        timing.setVisibility(state.audio || video ? View.VISIBLE : View.GONE);
        String scope = state.nativeSync ? "分享档位" : "本机档位";
        if (state.audio) {
            scope += " · " + state.audience + " 个收听连接（不含本机回听）";
            if (!state.nativeSync) scope += "\n主机不支持跟随，本机档位不会通知接收端。";
            else {
                scope += state.followers < 0 ? "\n主机未提供跟随统计。" :
                    "\n" + state.followers + " 个接收端跟随档位。低延迟、自选档位和投屏伴音不跟随。";
                if (!state.enabled) scope += "发送端回听已关，切档不会改变本机原声。";
            }
        } else scope = "本机预览档位";
        audience.setText(scope);
        offsetHint.setVisibility(state.enabled || video ? View.VISIBLE : View.GONE);
        link.setVisibility(state.enabled && video ? View.VISIBLE : View.GONE);
        link.setChecked(state.linked);
        if (old != null && delay == old.delay && state.picture == old.picture && state.linked == old.linked &&
            state.audio == old.audio && state.enabled == old.enabled) return;
        for (int n = 0; n < windows.length; n++) {
            boolean selected = WINDOWS[n] * 1000 == delay.center;
            windows[n].setSelected(selected);
            windows[n].setTextColor(selected ? Color.WHITE : RoomUi.GREEN);
            windows[n].setBackground(ui.interactive(selected ? RoomUi.GREEN : RoomUi.MINT, 12));
        }
        audioRow.show(state.enabled, delay, state.picture, delay.actual());
        videoRow.show(video, state.picture, delay, state.pictureMs);
    }

    private final class DelayRow {
        final String title;
        final LinearLayout box = ui.column();
        final TextView target;
        final Button[] buttons = new Button[STEPS.length];

        DelayRow(boolean video) {
            title = video ? "画面" : "声音";
            ui.add(timing, box, 9);
            target = ui.text(box, "", 14, RoomUi.INK, true, 0);
            LinearLayout row = ui.row();
            ui.add(box, row, 7);
            for (int n = 0; n < STEPS.length; n++) {
                int step = STEPS[n];
                Button button = buttons[n] = ui.button(LABELS[n], RoomUi.MINT, 13, () -> send(step, video));
                button.setPadding(0, ui.dp(6), 0, ui.dp(6));
                button.setContentDescription(title + (step == 0 ? "偏移归零" :
                    (step < 0 ? "提前" : "推迟") + Math.abs(step) + " 毫秒"));
                ui.share(row, button, n == 0 ? 0 : 4);
            }
        }

        void show(boolean visible, MonitorTimeline.Delay delay, MonitorTimeline.Delay other, int actual) {
            box.setVisibility(visible ? View.VISIBLE : View.GONE);
            String label = ("声音".equals(title) ? "本机回听" : "本机预览") + " " +
                (delay.offset > 0 ? "+" : "") + delay.offset + " ms  ·  目标 " +
                delay.requested() + " ms";
            if (delay.requested() < actual) label += "\n受实时回听下限限制，目标缓冲 " + actual + " ms";
            target.setText(label);
            for (int n = 0; n < buttons.length; n++) {
                int step = STEPS[n];
                boolean enabled = delay.step(step).offset != delay.offset;
                if (current.linked) enabled = step == 0 ? enabled || other.offset != 0 :
                    delay.step(step).offset - delay.offset == step && other.step(step).offset - other.offset == step;
                enabled &= visible;
                buttons[n].setEnabled(enabled);
                buttons[n].setAlpha(enabled ? 1f : .45f);
            }
        }
    }
}
