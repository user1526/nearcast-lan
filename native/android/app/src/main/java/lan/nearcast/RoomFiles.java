package lan.nearcast;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.ClipData;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Process;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient.FileChooserParams;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;
import java.io.IOException;
import java.io.OutputStream;
import java.util.ArrayList;
import java.util.concurrent.ExecutorService;

/** All filesystem access goes through user-chosen Storage Access Framework documents. */
final class RoomFiles {
    private static final int PICK = 730, CREATE = 731;
    private final RoomActivity activity;
    private final RoomHttp room;
    private final ExecutorService io;
    private ValueCallback<Uri[]> upload;
    private RoomHttp.Download download;
    private AlertDialog progress;
    private boolean multiple, closed;
    private volatile boolean cancelled;

    RoomFiles(RoomActivity owner, RoomHttp room, ExecutorService io) {
        this.activity = owner;
        this.room = room;
        this.io = io;
    }

    boolean choose(ValueCallback<Uri[]> accept, FileChooserParams params) {
        if (closed || download != null || upload != null || !activity.canShowPanel() ||
            (params.getMode() != FileChooserParams.MODE_OPEN &&
             params.getMode() != FileChooserParams.MODE_OPEN_MULTIPLE)) {
            accept.onReceiveValue(null);
            return true;
        }
        upload = accept;
        multiple = params.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE;
        String[] requested = params.getAcceptTypes();
        String type = "*/*";
        if (requested != null && requested.length == 1 && requested[0] != null &&
            requested[0].matches("(image|audio|video)/(\\*|[a-zA-Z0-9.+-]+)")) type = requested[0];
        Intent picker = new Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
            .setType(type).putExtra(Intent.EXTRA_ALLOW_MULTIPLE, multiple)
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        try {
            activity.startActivityForResult(picker, PICK);
        } catch (RuntimeException noDocuments) {
            try {
                activity.startActivityForResult(picker.setAction(Intent.ACTION_GET_CONTENT), PICK);
            } catch (RuntimeException noChooser) {
                upload = null;
                accept.onReceiveValue(null);
                activity.notice("系统没有可用的文件选择器");
            }
        }
        return true;
    }

    void save(RoomHttp.Download file) {
        if (closed || !activity.canShowPanel()) return;
        if (download != null || upload != null) {
            activity.notice("请先完成当前的文件操作");
            return;
        }
        download = file;
        Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
            .setType("application/octet-stream").putExtra(Intent.EXTRA_TITLE, file.name)
            .addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
        try { activity.startActivityForResult(intent, CREATE); }
        catch (RuntimeException unavailable) {
            download = null;
            activity.notice("系统没有可用的文件保存位置");
        }
    }

    private boolean granted(Uri uri, int mode) {
        return uri != null && "content".equals(uri.getScheme()) && uri.getAuthority() != null &&
            activity.checkUriPermission(uri, Process.myPid(), Process.myUid(), mode) ==
                PackageManager.PERMISSION_GRANTED;
    }

    private Uri[] selection(Intent data) {
        ClipData clips = data.getClipData();
        int count = clips == null ? 1 : clips.getItemCount();
        if (count < 1 || count > (multiple ? 24 : 1)) return null;
        ArrayList<Uri> values = new ArrayList<>();
        for (int i = 0; i < count; i++) {
            Uri uri = clips == null ? data.getData() : clips.getItemAt(i).getUri();
            if (!granted(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION)) return null;
            if (!values.contains(uri)) values.add(uri);
        }
        return values.toArray(new Uri[0]);
    }

    void result(int request, int code, Intent data) {
        if (closed) return;
        boolean accepted = code == Activity.RESULT_OK && data != null;
        if (request == PICK && upload != null) {
            ValueCallback<Uri[]> accept = upload;
            upload = null;
            Uri[] values = accepted ? selection(data) : null;
            if (accepted && values == null) activity.notice("请选择系统允许读取的文件，每次最多 24 个");
            accept.onReceiveValue(values);
        } else if (request == CREATE && download != null) {
            if (!accepted || !granted(data.getData(), Intent.FLAG_GRANT_WRITE_URI_PERMISSION)) {
                if (accepted) activity.notice("请选择系统允许写入的文档");
                download = null;
            } else transfer(download, data.getData());
        }
    }

    private void transfer(RoomHttp.Download file, Uri target) {
        RoomUi ui = new RoomUi(activity);
        LinearLayout body = ui.column();
        body.setPadding(ui.dp(24), ui.dp(12), ui.dp(24), ui.dp(6));
        TextView percent = ui.text(body, "正在连接主机", 15, RoomUi.INK, true, 0);
        ProgressBar bar = new ProgressBar(activity, null, android.R.attr.progressBarStyleHorizontal);
        bar.setMax(100);
        ui.add(body, bar, 10);
        cancelled = false;
        progress = new AlertDialog.Builder(activity).setTitle("保存到本机")
            .setView(body).setNegativeButton("取消下载", (dialog, which) -> cancelTransfer())
            .setOnCancelListener(dialog -> cancelTransfer()).show();
        io.execute(() -> {
            boolean success;
            try {
                room.download(file, new RoomHttp.Destination() {
                    @Override public OutputStream open() throws IOException {
                        if (cancelled) throw new IOException("已取消");
                        return activity.getContentResolver().openOutputStream(target, "w");
                    }
                    @Override public void progress(int value) {
                        activity.runOnUiThread(() -> {
                            if (closed || download != file || cancelled) return;
                            percent.setText("正在保存 · " + value + "%");
                            bar.setProgress(value);
                        });
                    }
                });
                success = true;
            } catch (IOException | RuntimeException failed) { success = false; }
            String message = success ? "文件已保存" : "保存未完成，请检查网络、可用空间和不完整文件";
            activity.runOnUiThread(() -> {
                if (closed) return;
                if (progress != null) progress.dismiss();
                progress = null;
                download = null;
                if (!cancelled) activity.notice(message);
            });
        });
    }

    private void cancelTransfer() {
        cancelled = true;
        room.cancelCalls();
        activity.notice("已取消下载，保存位置可能留有不完整文件");
    }

    void close() {
        closed = cancelled = true;
        if (progress != null) progress.dismiss();
        if (upload != null) upload.onReceiveValue(null);
        upload = null;
        download = null;
    }
}
