package lan.nearcast;

import android.annotation.SuppressLint;
import android.graphics.Bitmap;
import android.net.http.SslError;
import android.view.View;
import android.webkit.CookieManager;
import android.webkit.PermissionRequest;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.SslErrorHandler;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.net.Uri;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.SequenceInputStream;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.HashMap;
import java.util.Map;

/** Only a validated room document can receive a single-origin message channel or offer a file picker. */
final class RoomPage extends WebViewClient {
    private final RoomActivity owner;
    private final RoomHttp room;
    private final RoomPreferences preferences;
    private boolean failed;

    private RoomPage(RoomActivity owner, RoomHttp room, RoomPreferences preferences) {
        this.owner = owner;
        this.room = room;
        this.preferences = preferences;
    }

    @SuppressLint("SetJavaScriptEnabled")
    @SuppressWarnings("deprecation")
    static void configure(RoomActivity owner, RoomHttp room, RoomFiles files, WebView view, RoomPreferences preferences) {
        WebSettings settings = view.getSettings();
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setAllowFileAccessFromFileURLs(false);
        settings.setAllowUniversalAccessFromFileURLs(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setGeolocationEnabled(false);
        settings.setSupportMultipleWindows(false);
        settings.setJavaScriptCanOpenWindowsAutomatically(false);
        settings.setCacheMode(WebSettings.LOAD_NO_CACHE);
        settings.setUserAgentString(settings.getUserAgentString() +
            (owner.isTelevision() ? " NearcastAndroid NearcastTV" : " NearcastAndroid"));
        settings.setDomStorageEnabled(true);
        settings.setJavaScriptEnabled(true);
        CookieManager.getInstance().setAcceptCookie(true);
        CookieManager.getInstance().setAcceptThirdPartyCookies(view, false);
        view.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false);
        view.setFocusable(true);
        view.setFocusableInTouchMode(true);
        view.setWebViewClient(new RoomPage(owner, room, preferences));
        view.setWebChromeClient(new WebChromeClient() {
            @Override public void onPermissionRequest(PermissionRequest request) { request.deny(); }

            @Override public boolean onShowFileChooser(WebView source, ValueCallback<Uri[]> callback,
                                                       FileChooserParams params) {
                if (source != owner.web || !owner.canShowPanel() || !room.document(source.getUrl())) {
                    callback.onReceiveValue(null);
                    return true;
                }
                return files.choose(callback, params);
            }

            @Override public void onShowCustomView(View content, CustomViewCallback callback) {
                if (owner.web == view && owner.visible() && view.getWindowVisibility() == View.VISIBLE &&
                    room.document(view.getUrl())) owner.fullscreen(content, callback);
                else callback.onCustomViewHidden();
            }

            @Override public void onHideCustomView() {
                if (owner.web == view) owner.exitFullscreen();
            }
        });
        view.setDownloadListener((url, agent, disposition, mime, size) -> {
            if (owner.web == view) owner.notice("请使用匹配版本的邻享主机，并从房间内选择要保存的文件。");
        });
    }

    @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
        if (view != owner.web || !request.isForMainFrame() || request.isRedirect()) return true;
        String url = request.getUrl().toString();
        if (room.document(url) && "GET".equals(request.getMethod())) return false;
        if (request.hasGesture() && owner.canShowPanel() && url.startsWith("nearcast:")) {
            try {
                RoomAddress.Invite invite = new RoomAddress.Invite(url);
                if (room.origin.equals(invite.address)) owner.openSender(invite.audio);
            } catch (IllegalArgumentException ignored) { /* A link can never change the selected room. */ }
        }
        return true;
    }

    @Override public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
        String url = request.getUrl().toString();
        if (request.isForMainFrame()) {
            if (room.document(url) && "GET".equals(request.getMethod()))
                return asset("index.html", "text/html");
        } else if (room.resource(url)) {
            if (url.startsWith("blob:") || url.startsWith("data:")) return null;
            String path = request.getUrl().getEncodedPath();
            if (path != null && path.startsWith("/api/")) return null;
            if (path != null && request.getUrl().getEncodedQuery() == null && "GET".equals(request.getMethod())) {
                switch (path) {
                    case "/app.js": case "/receiver-processor.js": case "/live-processor.js":
                        return asset(path.substring(1), "application/javascript");
                    case "/mark.svg": return asset("mark.svg", "image/svg+xml");
                    case "/app.css": return asset("app.css", "text/css");
                    default: break;
                }
            }
        }
        return new WebResourceResponse("text/plain", "UTF-8", 403, "Blocked",
            Collections.emptyMap(), new ByteArrayInputStream(new byte[0]));
    }

    // Never fall back to downloaded script. Both HTTP and pinned HTTPS render the same signed APK UI.
    private WebResourceResponse asset(String filename, String type) {
        Map<String, String> headers = new HashMap<>();
        headers.put("Cache-Control", "no-store");
        headers.put("X-Content-Type-Options", "nosniff");
        headers.put("Cross-Origin-Resource-Policy", "same-origin");
        headers.put("Referrer-Policy", "same-origin");
        String origin = room.pageOrigin();
        String processors = origin + "/receiver-processor.js " + origin + "/live-processor.js";
        headers.put("Content-Security-Policy", "default-src 'none'; script-src " + origin + "/app.js " +
            processors + "; worker-src " + processors + "; style-src 'self' 'unsafe-inline'; " +
            "connect-src 'self' " + origin.replaceFirst("^http", "ws") + "/ws; media-src 'self' blob:; " +
            "img-src 'self' data: blob:; font-src 'self'; frame-ancestors 'none'; object-src 'none'; " +
            "base-uri 'none'; form-action 'none'");
        try {
            InputStream stream = owner.getAssets().open("room/" + filename);
            if (preferences != null && "app.js".equals(filename)) {
                stream = new SequenceInputStream(new ByteArrayInputStream(preferences.bootstrap()), stream);
            }
            if ("index.html".equals(filename)) {
                // A no-referrer meta tag can make a same-origin POST use an opaque Origin on some WebViews.
                try (InputStream html = stream; ByteArrayOutputStream bytes = new ByteArrayOutputStream()) {
                    byte[] buffer = new byte[4096];
                    int count;
                    while ((count = html.read(buffer)) != -1) bytes.write(buffer, 0, count);
                    String text = bytes.toString("UTF-8").replace("content=\"no-referrer\"", "content=\"same-origin\"");
                    stream = new ByteArrayInputStream(text.getBytes(StandardCharsets.UTF_8));
                }
            }
            return new WebResourceResponse(type, "UTF-8", 200, "OK", headers, stream);
        } catch (IOException invalid) {
            return new WebResourceResponse("text/plain", "UTF-8", 500, "Missing APK asset", headers,
                new ByteArrayInputStream(new byte[0]));
        }
    }

    @Override public void onPageStarted(WebView view, String url, Bitmap icon) {
        if (view != owner.web) return;
        owner.pageStarting(view);
        if (!room.document(url)) {
            view.stopLoading();
            fail(view, "已阻止离开当前房间的跳转");
        }
    }

    @Override public void onPageFinished(WebView view, String url) {
        if (!failed && view == owner.web && room.document(url)) owner.pageReady(view);
    }

    @Override public void onReceivedSslError(WebView view, SslErrorHandler handler, SslError problem) {
        handler.cancel();
        fail(view, "HTTPS 验证失败。请核对主机证书与房间地址。");
    }

    @Override public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
        if (request.isForMainFrame()) fail(view, "无法加载房间，请检查主机和局域网连接。");
    }

    @Override public void onReceivedHttpError(WebView view, WebResourceRequest request, WebResourceResponse response) {
        if (request.isForMainFrame()) fail(view, "主机暂时无法打开房间。请检查主机是否已完成网页构建。");
    }

    @Override public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
        fail(view, "房间页面已被系统关闭，请重新连接。");
        return true;
    }

    private void fail(WebView view, String message) {
        if (failed || owner.web != view) return;
        failed = true;
        owner.pageFailed(view, message);
    }
}
