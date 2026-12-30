package lan.nearcast;

import android.app.AlertDialog;
import android.content.Context;
import android.net.wifi.WifiManager;
import android.text.InputFilter;
import android.text.InputType;
import android.view.View;
import android.view.WindowManager;
import android.view.inputmethod.EditorInfo;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ListView;
import android.widget.ScrollView;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.function.Consumer;
import javax.net.ssl.SSLException;
import okhttp3.Credentials;
import okhttp3.HttpUrl;

/** Ephemeral TV/phone browser. Only an explicit selection hands a read capability to the player. */
final class CinemaNetworkPicker {
    interface Callback {
        void selected(String url, String authorization, String displayName);
        void cancel();
    }
    private interface Query<T> { T run(CinemaNetwork client) throws IOException; }

    private final RoomActivity owner;
    private final Callback callback;
    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private final ArrayDeque<Location> history = new ArrayDeque<>();
    private CinemaNetwork network;
    // Keep one parent listing for immediate Back, never a full response at every level.
    private CinemaDirectory.Page parentPage;
    private AlertDialog dialog;
    private HttpUrl dav;
    private String authorization;
    private CinemaDirectory.Server server;
    private volatile boolean closed;

    static final class Position {
        final int start, firstPage;
        int offset, step, page;
        Position(int offset, int firstPage) {
            this.start = this.offset = offset;
            this.firstPage = firstPage;
        }
        int number() {
            return firstPage + (step == 0 ? 0 : (offset - start) / step) + page / CinemaDirectory.PAGE;
        }
    }

    static final class Location {
        final String title, id;
        final HttpUrl url;
        final ArrayDeque<Position> previous = new ArrayDeque<>();
        Position current = new Position(0, 1);
        int row;

        Location(String title, HttpUrl url, String id) {
            this.title = title;
            this.url = url;
            this.id = id;
        }

        boolean hasNext(int offset) {
            return id != null && offset > current.offset && offset < 100_000_000;
        }

        void next(int offset) {
            if (!hasNext(offset)) return;
            // Consecutive responses of the same size share one cursor. A DLNA server can
            // change that size or overfill a page, so also retain the last local slice.
            int step = offset - current.offset;
            if (current.page == 0 && (current.offset == current.start || current.step == step)) {
                current.step = step;
                current.offset = offset;
            } else {
                previous.push(current);
                current = new Position(offset, current.number() + 1);
            }
            row = 0;
        }

        int previousOffset() {
            if (current.offset > current.start) return current.offset - current.step;
            return previous.isEmpty() ? 0 : previous.peek().offset;
        }

        void rewind() {
            if (current.offset > current.start) current.offset -= current.step;
            else if (!previous.isEmpty()) current = previous.pop();
            row = 0;
        }

        void slice(int start) {
            current.page = start;
            row = 0;
        }

        // A deeper ancestor may have to be fetched again, and its contents may have shrunk.
        void restore(int count) {
            int last = Math.max(0, count - 1);
            current.page = Math.min(current.page, last / CinemaDirectory.PAGE * CinemaDirectory.PAGE);
            row = Math.min(row, last - current.page);
        }
    }

    static CinemaNetworkPicker show(RoomActivity owner, Callback callback) {
        CinemaNetworkPicker picker = new CinemaNetworkPicker(owner, callback);
        picker.menu();
        return picker;
    }

    private CinemaNetworkPicker(RoomActivity owner, Callback callback) {
        this.owner = owner;
        this.callback = callback;
    }

    private void present(AlertDialog.Builder builder, Runnable back) {
        if (closed) return;
        if (dialog != null) dialog.dismiss();
        dialog = builder.setOnKeyListener(RoomUi::cancelKey).setOnCancelListener(d -> {
            if (!closed && dialog == d) back.run();
        }).setNegativeButton("取消选片", (d, i) -> {
            if (!closed && dialog == d) callback.cancel();
        }).create();
        if (dialog.getWindow() != null) dialog.getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        dialog.show();
        if (dialog.getListView() != null) dialog.getListView().requestFocus();
    }

    private void reset() {
        if (network != null) network.close();
        network = null;
        parentPage = null;
        history.clear();
        authorization = null;
        server = null;
        dav = null;
    }

    private void menu() {
        reset();
        String[] choices = {"打开 WebDAV 文件夹", "搜索同网 DLNA 媒体服务器", "填写 DLNA 设备描述地址"};
        present(new AlertDialog.Builder(owner).setTitle("浏览局域网视频").setItems(choices, (d, i) -> {
            if (i == 1) discover();
            else form(i == 0, "");
        }), callback::cancel);
    }

    private EditText field(RoomUi ui, LinearLayout body, String hint, int variation, int limit) {
        EditText edit = new EditText(owner);
        edit.setHint(hint);
        edit.setInputType(InputType.TYPE_CLASS_TEXT | variation | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);
        edit.setImportantForAutofill(View.IMPORTANT_FOR_AUTOFILL_NO);
        edit.setImeOptions(EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING);
        edit.setSaveEnabled(false);
        edit.setSingleLine(true);
        edit.setFilters(new InputFilter[]{new InputFilter.LengthFilter(limit)});
        ui.add(body, edit, 6);
        return edit;
    }

    private void form(boolean webdav, String initialAddress) {
        reset();
        RoomUi ui = new RoomUi(owner);
        ScrollView scroll = new ScrollView(owner);
        LinearLayout body = ui.column();
        body.setPadding(ui.dp(22), ui.dp(10), ui.dp(22), ui.dp(8));
        scroll.addView(body);
        ui.text(body, webdav ? "填写局域网 IPv4 文件夹地址，可匿名或使用 Basic 登录。账号仅在本次访问中使用。" +
            "HTTP 会明文传输账号、密码和视频，请优先使用 HTTPS。" :
            "填写局域网媒体服务器的设备描述 XML 地址，只连接这台设备。HTTP 会明文传输视频。",
            15, RoomUi.GRAY, false, 0);
        EditText address = field(ui, body, webdav ? "https://192.168.1.8/dav/" :
            "http://192.168.1.8:8200/rootDesc.xml", InputType.TYPE_TEXT_VARIATION_URI, 8192);
        address.setText(initialAddress);
        address.setSelection(address.length());
        EditText user = webdav ? field(ui, body, "用户名（可选）", InputType.TYPE_TEXT_VARIATION_NORMAL, 256) : null;
        EditText pass = webdav ? field(ui, body, "密码（可选）", InputType.TYPE_TEXT_VARIATION_PASSWORD, 512) : null;
        present(new AlertDialog.Builder(owner).setTitle(webdav ? "WebDAV 文件夹" : "DLNA 媒体服务器")
            .setView(scroll).setPositiveButton("浏览", null), this::menu);
        dialog.setOnDismissListener(d -> {
            address.setText("");
            if (webdav) { user.setText(""); pass.setText(""); }
        });
        dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener(v -> {
            if (closed) return;
            HttpUrl url;
            try { url = CinemaRange.local(address.getText().toString().trim()); }
            catch (IllegalArgumentException invalid) {
                address.setError("请填写局域网 IPv4 的 HTTP 或 HTTPS 地址，不要在地址中包含账号或密码。");
                address.requestFocus();
                return;
            }
            if (webdav) {
                String name = user.getText().toString();
                if (name.contains(":") || (name.isEmpty() && pass.length() > 0)) {
                    user.setError("请填写有效的用户名，不能包含冒号。");
                    user.requestFocus();
                    return;
                }
                authorization = name.isEmpty() ? null : Credentials.basic(name, pass.getText().toString(), StandardCharsets.UTF_8);
                user.setText("");
                pass.setText("");
                dav = url;
                open(new Location("WebDAV 视频", url, null), null);
            } else describe(url);
        });
        address.requestFocus();
    }

    private <T> void load(String title, Runnable back, Query<T> task, Consumer<T> ready, Consumer<Exception> failed) {
        if (closed) return;
        if (network == null) network = new CinemaNetwork();
        CinemaNetwork client = network;
        Runnable stop = () -> {
            if (closed || network != client) return;
            client.close();
            network = null;
            back.run();
        };
        present(new AlertDialog.Builder(owner).setTitle(title).setMessage("请稍候…")
            .setNeutralButton("返回", (d, i) -> { if (dialog == d) stop.run(); }), stop);
        AlertDialog loading = dialog;
        worker.execute(() -> {
            try {
                T result = task.run(client);
                owner.runOnUiThread(() -> {
                    if (!closed && dialog == loading && loading.isShowing()) ready.accept(result);
                });
            } catch (Exception invalid) {
                owner.runOnUiThread(() -> {
                    if (!closed && dialog == loading && loading.isShowing()) failed.accept(invalid);
                });
            }
        });
    }

    private void error(String problem) {
        present(new AlertDialog.Builder(owner).setTitle("暂时无法浏览").setMessage(problem)
            .setPositiveButton("重新选择", (d, i) -> menu()), this::menu);
    }

    static String directoryProblem(Exception failure, boolean webdav) {
        if (failure instanceof CinemaDirectory.TooLarge)
            return webdav ? "WebDAV 目录的 XML 超出大小或条目数量限制。请直接填写条目较少的子目录地址。"
                : "DLNA 目录的 XML 超出限制。请在服务器上缩小目录后重试。";
        if (failure instanceof SSLException)
            return "无法建立 HTTPS 安全连接。请检查 NAS 证书是否受信任、在有效期内且与所填 IP 地址匹配。";
        if (failure instanceof CinemaNetwork.HttpFailure) {
            int status = ((CinemaNetwork.HttpFailure) failure).status;
            if (status >= 300 && status < 400)
                return webdav ? "已阻止 WebDAV 重定向。请直接填写最终的局域网文件夹地址，检查末尾是否需要 /。"
                    : "已阻止 DLNA 重定向。请检查媒体服务器的目录地址。";
            if (webdav) {
                if (status == 401) return "WebDAV 登录失败（401）。请核对用户名和密码，并确认服务器支持 Basic 登录。";
                if (status == 403) return "服务器拒绝访问（403）。请检查此账号的目录浏览权限，或改填可访问的文件夹。";
                if (status == 404) return "未找到 WebDAV 文件夹（404）。请核对端口和目录路径。";
                if (status == 405 || status == 501) return "服务器不支持 PROPFIND。请确认已启用 WebDAV，并检查文件夹地址。";
            }
        }
        return webdav ? "无法读取 WebDAV 目录。请检查局域网连接、文件夹地址和服务器的 PROPFIND 支持。"
            : "无法读取 DLNA 媒体目录。请确认服务器允许浏览。";
    }

    static String retryAddress(HttpUrl folder) {
        // Only carry the server and editable path into the next form. Queries may carry tokens.
        return folder.newBuilder().username("").password("").query(null).fragment(null).build().toString();
    }

    private void discover() {
        load("正在搜索同网 DLNA 媒体服务器", this::menu, client -> {
            WifiManager.MulticastLock lock = null;
            try {
                WifiManager manager = (WifiManager) owner.getApplicationContext().getSystemService(Context.WIFI_SERVICE);
                if (manager != null) {
                    lock = manager.createMulticastLock("NearcastCinema");
                    lock.acquire();
                }
            } catch (RuntimeException unavailable) { lock = null; }
            try { return client.discover(); }
            finally { if (lock != null && lock.isHeld()) lock.release(); }
        }, devices -> {
            if (devices.isEmpty()) {
                error("未找到 DLNA 媒体服务器。请在 NAS 启用 DLNA，检查是否同网，或手动填写设备描述地址。");
                return;
            }
            String[] labels = new String[devices.size()];
            for (int i = 0; i < labels.length; i++)
                labels[i] = "媒体服务器 " + (i + 1) + " · " + devices.get(i).host() + ":" + devices.get(i).port();
            present(new AlertDialog.Builder(owner).setTitle("选择 DLNA 媒体服务器")
                .setItems(labels, (d, i) -> describe(devices.get(i))), this::menu);
        }, failure -> error("无法搜索同网设备。请检查本机网络，或手动填写设备描述地址。"));
    }

    private void describe(HttpUrl location) {
        load("正在读取媒体服务器信息", this::menu, client -> client.describe(location), found -> {
            server = found;
            open(new Location(server.title, null, "0"), null);
        }, failure -> error("无法读取 DLNA 设备描述。请检查地址或服务器是否提供内容目录服务。"));
    }

    private void back() {
        if (!history.isEmpty()) history.pop();
        CinemaDirectory.Page cached = parentPage;
        parentPage = null;
        if (history.isEmpty()) menu();
        else if (cached != null) list(history.peek(), cached);
        else fetch(history.peek(), history.peek().current.offset, this::back);
    }

    private void open(Location next, CinemaDirectory.Page parent) {
        if (history.size() >= 128) {
            Location current = history.peek();
            Runnable restore = () -> list(current, parent);
            present(new AlertDialog.Builder(owner).setTitle("浏览层级过多")
                .setPositiveButton("返回", (d, i) -> restore.run()), restore);
            return;
        }
        parentPage = parent;
        history.push(next);
        fetch(next, 0, this::back);
    }

    private void fetch(Location location, int offset, Runnable back) {
        // Use this request's immutable credentials even if Back starts a fresh session.
        HttpUrl root = dav;
        String auth = authorization;
        CinemaDirectory.Server device = server;
        load("正在读取视频目录", back, client -> device == null ?
            client.dav(root, auth, location.url) : client.browse(device, location.id, offset), page -> {
                // Commit server pagination only after a successful read. Back restores the old page.
                if (offset > location.current.offset) location.next(offset);
                else if (offset < location.current.offset) location.rewind();
                list(location, page);
            }, failure -> {
                AlertDialog.Builder problem = new AlertDialog.Builder(owner).setTitle("暂时无法浏览")
                    .setMessage(directoryProblem(failure, device == null))
                    .setNeutralButton("返回", (d, i) -> back.run());
                if (device == null) {
                    String address = retryAddress(location.url);
                    if (history.size() == 1) reset();
                    problem.setPositiveButton("修改并重试", (d, i) -> form(true, address));
                } else problem.setPositiveButton("重试", (d, i) -> fetch(location, offset, back));
                present(problem, back);
            });
    }

    private void list(Location location, CinemaDirectory.Page page) {
        if (closed) return;
        location.restore(page.items.size());
        Position position = location.current;
        ArrayList<String> labels = new ArrayList<>();
        int end = Math.min(page.items.size(), position.page + CinemaDirectory.PAGE);
        for (int i = position.page; i < end; i++) {
            CinemaDirectory.Entry item = page.items.get(i);
            labels.add((item.folder ? "文件夹 · " : "视频 · ") + item.title);
        }
        int number = position.number();
        AlertDialog.Builder list = new AlertDialog.Builder(owner)
            .setTitle(number == 1 ? location.title : location.title + " · 第 " + number + " 页");
        if (labels.isEmpty()) list.setMessage("本页没有可选的视频或文件夹。");
        else list.setItems(labels.toArray(new String[0]), (d, index) -> {
            CinemaDirectory.Entry item = page.items.get(position.page + index);
            location.row = index;
            if (item.folder) open(new Location(item.title, item.url, item.id), page);
            else if (!closed) callback.selected(item.url.toString(), server == null ? authorization : null, item.title);
        });
        list.setNeutralButton(position.page > 0 || position.offset > 0 ? "上一页" : "返回", (d, i) -> {
            if (position.page > 0) {
                location.slice(Math.max(0, position.page - CinemaDirectory.PAGE));
                list(location, page);
            } else if (position.offset > 0) {
                fetch(location, location.previousOffset(), () -> list(location, page));
            } else back();
        });
        if (end < page.items.size() || location.hasNext(page.next)) list.setPositiveButton("下一页", (d, i) -> {
            if (end < page.items.size()) {
                location.slice(end);
                list(location, page);
            } else {
                fetch(location, page.next, () -> list(location, page));
            }
        });
        // Android Back always returns to the parent folder, preserving its position.
        present(list, this::back);
        ListView rows = dialog.getListView();
        if (rows != null && !labels.isEmpty()) rows.setSelection(location.row);
    }

    void close() {
        if (closed) return;
        closed = true;
        if (dialog != null) dialog.dismiss();
        reset();
        worker.shutdownNow();
    }
}
