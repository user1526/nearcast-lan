package lan.nearcast;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.ContentUris;
import android.content.Intent;
import android.content.pm.ActivityInfo;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.os.CancellationSignal;
import android.os.Process;
import android.provider.MediaStore;
import android.text.InputFilter;
import android.text.InputType;
import android.view.WindowManager;
import android.view.inputmethod.EditorInfo;
import android.widget.EditText;
import android.widget.LinearLayout;
import java.util.ArrayList;
import java.util.concurrent.Executor;
import java.util.concurrent.RejectedExecutionException;

/** User-driven, native-only source selection. Neither an address nor a content URI crosses the port. */
final class CinemaPicker implements CinemaNetworkPicker.Callback {
    interface Result {
        void file(Uri document, String url, String authorization, String name);
        void cancel();
    }

    private static final int PAGE = 40;
    private static final String MANAGE_VIDEOS = "管理可访问的视频";
    private static int nextCode = 2000;
    private final int request = nextCode++;
    private final RoomActivity owner;
    private final Executor worker;
    private final Result result;
    private final CancellationSignal signal = new CancellationSignal();
    private AlertDialog dialog;
    private CinemaNetworkPicker network;
    private boolean choosing, asking, closed;

    CinemaPicker(RoomActivity owner, Executor worker, Result result) {
        if (nextCode >= 64000) nextCode = 2000;
        this.owner = owner;
        this.worker = worker;
        this.result = result;
    }

    private AlertDialog.Builder panel(String title) {
        return new AlertDialog.Builder(owner).setTitle(title)
            .setOnKeyListener(RoomUi::cancelKey).setOnCancelListener(d -> cancel())
            .setNegativeButton("取消", (d, i) -> cancel());
    }

    void show() {
        if (closed) return;
        String[] choices = {"系统文件 · 本机或 U 盘", "文件管理器或网盘应用",
            "视频媒体库 · 含已扫描的 U 盘", "浏览 WebDAV 或 DLNA", "输入局域网视频直链"};
        dialog = panel("选择观影片源").setItems(choices, (d, i) -> {
            if (closed) return;
            if (i == 0 || i == 1) document(i == 0);
            else if (i == 2) library();
            else if (i == 3) network = CinemaNetworkPicker.show(owner, this);
            else address();
        }).show();
    }

    private void retry(String reason) {
        if (closed) return;
        dialog = panel("暂时无法选择").setMessage(reason)
            .setPositiveButton("换个方式", (d, i) -> show()).show();
    }

    private void document(boolean system) {
        Intent intent = new Intent(system ? Intent.ACTION_OPEN_DOCUMENT : Intent.ACTION_GET_CONTENT)
            .addCategory(Intent.CATEGORY_OPENABLE).setType("video/*")
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        if (system) { launch(intent); return; }
        // Several versions of Android route GET_CONTENT straight to Photos even
        // inside a chooser. Offer only the installed openable-video handlers.
        dialog = panel("文件管理器或网盘应用").setMessage("正在查找可选片的应用…").show();
        try {
            worker.execute(() -> {
                ArrayList<Intent> targets = new ArrayList<>();
                ArrayList<String> names = new ArrayList<>();
                PackageManager pm = owner.getPackageManager();
                try {
                    for (ResolveInfo item : pm.queryIntentActivities(intent, PackageManager.MATCH_DEFAULT_ONLY)) {
                        if (signal.isCanceled()) return;
                        ActivityInfo info = item.activityInfo;
                        if (info == null || !info.exported || !info.enabled || info.packageName.equals(owner.getPackageName()) ||
                            info.permission != null && owner.checkSelfPermission(info.permission) != PackageManager.PERMISSION_GRANTED)
                            continue;
                        String name = RoomAddress.label(item.loadLabel(pm).toString(), "文件应用");
                        targets.add(new Intent(intent).setClassName(info.packageName, info.name));
                        names.add(name + " · " + info.packageName);
                    }
                } catch (RuntimeException restricted) {
                    // Some vendor images limit queries but can still open a system picker.
                }
                owner.runOnUiThread(() -> {
                    if (closed) return;
                    dialog.dismiss();
                    if (targets.isEmpty()) { launch(intent); return; }
                    names.add("由系统选择");
                    dialog = panel("选择文件管理器或网盘应用")
                        .setItems(names.toArray(new String[0]), (d, index) ->
                            launch(index < targets.size() ? targets.get(index) : intent))
                        .setNeutralButton("换个方式", (d, i) -> show()).show();
                    dialog.getListView().requestFocus();
                });
            });
        } catch (RejectedExecutionException busy) {
            dialog.dismiss();
            launch(intent);
        }
    }

    private void launch(Intent intent) {
        if (closed) return;
        try {
            choosing = true;
            owner.startActivityForResult(intent, request);
        } catch (RuntimeException unavailable) {
            choosing = false;
            retry("系统没有对应的文件选择器。可试试视频媒体库或局域网片源。");
        }
    }

    void activityResult(int code, int status, Intent data) {
        if (closed || !choosing || request != code) return;
        choosing = false;
        if (status != Activity.RESULT_OK || data == null) { cancel(); return; }
        Uri uri = data.getData();
        if (uri == null && data.getClipData() != null && data.getClipData().getItemCount() == 1)
            uri = data.getClipData().getItemAt(0).getUri();
        if (uri == null || !"content".equals(uri.getScheme()) || uri.getAuthority() == null ||
            owner.checkUriPermission(uri, Process.myPid(), Process.myUid(), Intent.FLAG_GRANT_READ_URI_PERMISSION)
                != PackageManager.PERMISSION_GRANTED) {
            retry("该应用没有授予视频读取权限。请用系统文件选择器或视频媒体库选择。");
            return;
        }
        result.file(uri, null, null, null);
    }

    private boolean fullLibrary() {
        String permission = Build.VERSION.SDK_INT >= 33 ? Manifest.permission.READ_MEDIA_VIDEO
            : Manifest.permission.READ_EXTERNAL_STORAGE;
        return owner.checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED;
    }

    private boolean partialLibrary() {
        return Build.VERSION.SDK_INT >= 34 && !fullLibrary() &&
            owner.checkSelfPermission(Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED) == PackageManager.PERMISSION_GRANTED;
    }

    private void library() {
        if (fullLibrary() || partialLibrary()) videos(0);
        else requestVideos();
    }

    // Explicit user action, including reselecting the allowed videos on Android 14+.
    private void requestVideos() {
        if (closed || asking) return;
        String[] permissions = Build.VERSION.SDK_INT >= 34
            ? new String[]{Manifest.permission.READ_MEDIA_VIDEO, Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED}
            : new String[]{Build.VERSION.SDK_INT >= 33 ? Manifest.permission.READ_MEDIA_VIDEO
                : Manifest.permission.READ_EXTERNAL_STORAGE};
        try {
            asking = true;
            owner.requestPermissions(permissions, request);
        } catch (RuntimeException unavailable) {
            asking = false;
            retry("无法申请视频媒体库权限。仍可从系统文件或局域网选择视频。");
        }
    }

    void permissionResult(int code) {
        if (closed || !asking || code != request) return;
        asking = false;
        if (fullLibrary() || partialLibrary()) videos(0);
        else retry("未授予视频媒体库权限。仍可从系统文件或局域网选择视频。");
    }

    private void videos(int offset) {
        if (closed) return;
        dialog = panel("视频媒体库").setMessage("正在读取视频列表…").show();
        Runnable query = () -> {
            Uri collection = MediaStore.Video.Media.EXTERNAL_CONTENT_URI;
            ArrayList<Uri> uris = new ArrayList<>();
            ArrayList<String> names = new ArrayList<>();
            String[] columns = {MediaStore.Video.Media._ID, MediaStore.Video.Media.DISPLAY_NAME};
            boolean more = false;
            try (Cursor cursor = owner.getContentResolver().query(collection, columns, null, null,
                MediaStore.Video.Media.DATE_ADDED + " DESC, _id DESC", signal)) {
                if (cursor != null && cursor.moveToPosition(offset)) {
                    do {
                        if (uris.size() == PAGE) { more = true; break; }
                        uris.add(ContentUris.withAppendedId(collection, cursor.getLong(0)));
                        names.add(CinemaDirectory.title(cursor.getString(1), "视频 " + (offset + names.size() + 1)));
                    } while (cursor.moveToNext());
                }
            } catch (RuntimeException unavailable) {
                uris.clear();
            }
            final boolean next = more;
            owner.runOnUiThread(() -> {
                if (closed) return;
                dialog.dismiss();
                boolean partial = partialLibrary();
                if (uris.isEmpty()) {
                    if (partial) {
                        dialog = panel("视频媒体库").setMessage("当前仅可访问已选视频，暂时没有可读取的视频。")
                            .setPositiveButton(MANAGE_VIDEOS, (d, i) -> requestVideos())
                            .setNeutralButton("换个方式", (d, i) -> show()).show();
                        return;
                    }
                    retry("媒体库没有可读取的视频。请确认 U 盘已被系统扫描，或换用系统文件选择器。");
                    return;
                }
                // A list row stays accessible even when all three buttons are used for paging and cancel.
                ArrayList<String> rows = new ArrayList<>();
                if (partial) rows.add(MANAGE_VIDEOS);
                rows.addAll(names);
                AlertDialog.Builder list = panel("视频媒体库 · 第 " + (offset / PAGE + 1) + " 页" +
                    (partial ? " · 仅限已选视频" : ""))
                    .setItems(rows.toArray(new String[0]), (d, i) -> {
                        if (closed) return;
                        if (partial && i == 0) { requestVideos(); return; }
                        int index = partial ? i - 1 : i;
                        result.file(uris.get(index), null, null, names.get(index));
                    });
                if (next) list.setPositiveButton("下一页", (d, i) -> videos(offset + PAGE));
                if (offset > 0) list.setNeutralButton("上一页", (d, i) -> videos(offset - PAGE));
                dialog = list.show();
                dialog.getListView().requestFocus();
            });
        };
        try {
            worker.execute(query);
        } catch (RejectedExecutionException busy) {
            dialog.dismiss();
            retry("暂时无法读取视频媒体库，请稍后重试。");
        }
    }

    private void address() {
        RoomUi ui = new RoomUi(owner);
        LinearLayout body = ui.column();
        body.setPadding(ui.dp(22), ui.dp(8), ui.dp(22), ui.dp(6));
        ui.text(body, "填写支持分段读取的局域网 HTTP 或 HTTPS 视频地址。仅在可信网络使用明文 HTTP。" +
            "地址只在本机使用，不会发给房间。", 15, RoomUi.GRAY, false, 0);
        EditText editor = new EditText(owner);
        editor.setHint("http://192.168.1.8/movie.mp4");
        editor.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI |
            InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);
        editor.setImportantForAutofill(EditText.IMPORTANT_FOR_AUTOFILL_NO);
        editor.setImeOptions(EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING);
        editor.setSaveEnabled(false);
        editor.setSingleLine(true);
        editor.setFilters(new InputFilter[]{new InputFilter.LengthFilter(8192)});
        ui.add(body, editor, 8);
        dialog = panel("局域网视频直链").setView(body).setPositiveButton("打开", null).create();
        if (dialog.getWindow() != null) dialog.getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        dialog.show();
        dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener(view -> {
            if (closed) return;
            String address = editor.getText().toString().trim();
            try { CinemaRange.local(address); }
            catch (IllegalArgumentException invalid) {
                editor.setError("请用局域网 IPv4 视频直链，地址中不能包含用户名、密码或 #。");
                editor.requestFocus();
                return;
            }
            selected(address, null, "局域网视频");
        });
        editor.requestFocus();
    }

    @Override public void selected(String url, String authorization, String name) {
        if (!closed) result.file(null, url, authorization, name);
    }

    @Override public void cancel() {
        if (!closed) result.cancel();
    }

    void close() {
        closed = true;
        if (dialog != null) dialog.dismiss();
        if (network != null) network.close();
        signal.cancel();
        if (choosing) {
            try { owner.finishActivity(request); } catch (RuntimeException ignored) {}
        }
    }
}
