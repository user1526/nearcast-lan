package lan.nearcast;

import android.app.Activity;
import android.app.Dialog;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Color;
import android.media.AudioManager;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.Looper;
import android.view.View;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

/** Never creates a capture surface or an overlay. Both displays are inside FLAG_SECURE windows. */
final class SenderPreview {
    private final Activity activity;
    private final LinearLayout box;
    private final TextView guidance, progress;
    private final Button toggle;
    private final ImageView image;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final Runnable disable;
    private Decoder decoder;
    private Dialog dialog;
    private ImageView large;

    SenderPreview(Activity activity, RoomUi ui, LinearLayout parent, Runnable enable, Runnable disable) {
        this.activity = activity;
        this.disable = disable;
        box = ui.column();
        ui.add(parent, box, 8);
        guidance = ui.text(box, "", 13, RoomUi.GRAY, false, 0);
        toggle = ui.button("开启延时预览", RoomUi.MINT, 15, () -> {
            if (decoder == null) enable.run();
            else disable.run();
        });
        ui.add(box, toggle, 6);
        image = new ImageView(activity);
        image.setScaleType(ImageView.ScaleType.FIT_CENTER);
        image.setBackgroundColor(Color.BLACK);
        image.setAdjustViewBounds(true);
        image.setMaxHeight(ui.dp(240));
        image.setContentDescription("放大本机延时预览");
        image.setFocusable(true);
        image.setOnClickListener(v -> enlarge());
        ui.add(box, image, 6);
        progress = ui.text(box, "", 13, RoomUi.GREEN, false, 6);
        clear();
    }

    void show(SenderMonitor.State state) {
        SenderMonitor.Screen mode = state == null ? SenderMonitor.Screen.NONE : state.screen;
        box.setVisibility(mode == SenderMonitor.Screen.NONE ? View.GONE : View.VISIBLE);
        PreviewTimeline stream = state == null ? null : state.preview;
        if (decoder != null && (stream != decoder.stream || stream.closed())) clear();
        if (mode == SenderMonitor.Screen.NONE) return;
        if (mode == SenderMonitor.Screen.WHOLE) {
            guidance.setText("整屏共享可能重复录入预览画面，已停用本机预览。Android 14 及以上可改用单个应用分享。");
            toggle.setVisibility(View.GONE);
            return;
        }
        boolean ready = mode == SenderMonitor.Screen.READY;
        guidance.setText(ready ? "仅在系统面板选了单个应用时开启，整屏可能造成画面递归。请分屏保持来源可见，离开本页即清空预览。"
            : "来源不可见，预览已暂停。请用系统分屏同时显示来源应用和本页，并关闭邻享房间页。");
        toggle.setVisibility(View.VISIBLE);
        toggle.setEnabled(ready);
        toggle.setAlpha(ready ? 1f : .55f);
        if (decoder == null && ready && stream != null && !stream.closed()) {
            toggle.setText("关闭本机预览");
            progress.setVisibility(View.VISIBLE);
            decoder = new Decoder(stream);
            decoder.reader.post(decoder);
        }
    }

    private void enlarge() {
        if (dialog != null || decoder == null || decoder.stream.closed() || image.getDrawable() == null) return;
        dialog = new Dialog(activity, android.R.style.Theme_Black_NoTitleBar_Fullscreen);
        dialog.setVolumeControlStream(AudioManager.STREAM_MUSIC);
        dialog.getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        large = new ImageView(activity);
        large.setImageDrawable(image.getDrawable());
        large.setScaleType(ImageView.ScaleType.FIT_CENTER);
        large.setFocusable(true);
        large.setContentDescription("按返回键退出放大预览");
        large.setOnClickListener(v -> { if (dialog != null) dialog.dismiss(); });
        dialog.setContentView(large);
        dialog.setOnDismissListener(d -> {
            if (d == dialog) { large = null; dialog = null; }
        });
        dialog.show();
    }

    void clear() {
        if (decoder != null) {
            decoder.stream.close();
            decoder.thread.quitSafely();
            decoder = null;
        }
        if (large != null) large.setImageDrawable(null);
        if (dialog != null) dialog.dismiss();
        dialog = null;
        large = null;
        image.setImageDrawable(null);
        image.setVisibility(View.GONE);
        progress.setVisibility(View.GONE);
        toggle.setText("开启延时预览");
    }

    /** One JPEG decode in flight. Do not enqueue a backlog on either the UI or media handler. */
    private final class Decoder implements Runnable {
        final PreviewTimeline stream;
        final HandlerThread thread = new HandlerThread("Nearcast preview");
        final Handler reader;
        final BitmapFactory.Options options = new BitmapFactory.Options();
        String last = "";

        Decoder(PreviewTimeline stream) {
            this.stream = stream;
            options.inPreferredConfig = Bitmap.Config.RGB_565;
            thread.start();
            reader = new Handler(thread.getLooper());
        }

        @Override public void run() {
            if (stream.closed()) {
                main.post(() -> { if (decoder == this) clear(); });
                return;
            }
            PreviewTimeline.Frame frame = stream.due();
            String label = stream.status();
            if (frame == null && label.equals(last)) {
                reader.postDelayed(this, 25);
                return;
            }
            last = label;
            try {
                Bitmap bitmap = frame == null ? null :
                    BitmapFactory.decodeByteArray(frame.jpeg, 0, frame.jpeg.length, options);
                main.post(() -> {
                    if (decoder != this) return;
                    if (stream.closed()) { clear(); return; }
                    if (bitmap != null && stream.current(frame)) {
                        image.setImageBitmap(bitmap);
                        image.setVisibility(View.VISIBLE);
                        if (large != null) large.setImageBitmap(bitmap);
                    }
                    progress.setText(label);
                    reader.postDelayed(this, 25);
                });
            } catch (RuntimeException | OutOfMemoryError unavailable) {
                main.post(() -> {
                    if (decoder != this) return;
                    clear();
                    disable.run();
                    Toast.makeText(activity, "预览资源不足，分享仍在继续", Toast.LENGTH_SHORT).show();
                });
            }
        }
    }
}
