using System;
using System.Drawing;
using System.IO;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace Nearcast {
    static class Browser {
        internal static bool IsUnavailable(Exception error) =>
            error is InvalidOperationException || error is System.Runtime.InteropServices.COMException;
        internal static WebView2 Create(bool dashboard) => new WebView2 {
            DefaultBackgroundColor = Color.FromArgb(246, 248, 247),
            AllowExternalDrop = !dashboard,
            TabStop = true,
            Name = dashboard ? "Dashboard" : "Room"
        };

        // Room and desktop controls are separate WebViews. Only the embedded
        // dashboard can request Windows settings or a new local room.
        internal static void Restrict(WebView2 view, RoomAddress address, Action<string> notice,
            Action<string> failure, Action invite = null) {
            var core = view.CoreWebView2;
            bool dashboard = address == null;
            var settings = core.Settings;
            settings.AreDefaultContextMenusEnabled = false;
            settings.AreDevToolsEnabled = false;
            settings.AreHostObjectsAllowed = false;
            settings.IsBuiltInErrorPageEnabled = false;
            settings.IsPasswordAutosaveEnabled = false;
            settings.IsGeneralAutofillEnabled = false;
            settings.IsStatusBarEnabled = false;
            settings.IsZoomControlEnabled = !dashboard;
            settings.IsPinchZoomEnabled = !dashboard;
            settings.AreBrowserAcceleratorKeysEnabled = false;
            settings.IsSwipeNavigationEnabled = false;
            settings.IsWebMessageEnabled = true;
            bool first = true;
            core.NavigationStarting += (s, e) => {
                if (dashboard) {
                    // NavigateToString reports data: before commit and
                    // about:blank afterwards. No subsequent navigation is legal.
                    e.Cancel = !first || !(e.Uri == "about:blank" || e.Uri.StartsWith("data:text/html;charset=utf-8", StringComparison.OrdinalIgnoreCase));
                    first = false;
                } else if (!address.PageAllowed(e.Uri)) {
                    e.Cancel = true;
                    if (!address.Download(e.Uri)) notice("仅可在当前房间内操作。已拦截外部地址。");
                }
            };
            core.FrameNavigationStarting += (s, e) => e.Cancel = true;
            core.LaunchingExternalUriScheme += (s, e) => e.Cancel = true;
            core.BasicAuthenticationRequested += (s, e) => e.Cancel = true;
            core.ClientCertificateRequested += (s, e) => { e.Cancel = true; e.Handled = true; };
            core.ServerCertificateErrorDetected += (s, e) => {
                e.Action = CoreWebView2ServerCertificateErrorAction.Cancel;
                notice("无法核验证书。请与主机核对 HTTPS 证书和邀请地址。");
            };
            core.NewWindowRequested += (s, e) => {
                e.Handled = true;
                if (e.IsUserInitiated && invite != null && address.Local &&
                    (e.Uri == address.Origin + "/?join=1" || RoomAddress.Guest(e.Uri) != null)) invite();
                else notice("已阻止打开其他窗口。请使用主机的邀请地址。");
            };
            core.PermissionRequested += (s, e) => {
                e.SavesInProfile = false;
                e.Handled = true;
                e.State = !dashboard && address.SameOrigin(e.Uri) && e.PermissionKind == CoreWebView2PermissionKind.Autoplay
                    ? CoreWebView2PermissionState.Default : CoreWebView2PermissionState.Deny;
            };
            core.ScreenCaptureStarting += (s, e) => {
                // The system chooser remains mandatory on the top-level room page.
                if (dashboard || !address.PageAllowed(core.Source) ||
                    (e.OriginalSourceFrameInfo != null && !address.SameOrigin(e.OriginalSourceFrameInfo.Source))) {
                    e.Cancel = true;
                    e.Handled = true;
                }
            };
            core.DownloadStarting += (s, e) => {
                if (dashboard || !address.Download(e.DownloadOperation.Uri)) { e.Cancel = true; return; }
                if (Program.Test) { e.Cancel = true; TestDevices.Downloads++; return; }
                e.Handled = true;
                var pending = e.GetDeferral();
                void Cancel() {
                    try { e.Cancel = true; }
                    catch (Exception error) when (IsUnavailable(error)) { }
                }
                void Complete() {
                    try { pending.Complete(); }
                    catch (Exception error) when (IsUnavailable(error)) { }
                }
                void Save() {
                    try {
                        if (view.IsDisposed) { Cancel(); return; }
                        using var dialog = new SaveFileDialog {
                            FileName = Path.GetFileName(e.ResultFilePath),
                            Title = "保存邻享文件", OverwritePrompt = true, RestoreDirectory = true
                        };
                        if (dialog.ShowDialog(view.FindForm()) != DialogResult.OK || view.IsDisposed) Cancel();
                        else {
                            e.ResultFilePath = dialog.FileName;
                            var transfer = e.DownloadOperation;
                            transfer.StateChanged += (sender, args) => {
                                if (view.IsDisposed) return;
                                try {
                                    if (transfer.State == CoreWebView2DownloadState.Completed) notice("文件已保存。");
                                    if (transfer.State == CoreWebView2DownloadState.Interrupted) notice("下载已中断，请检查保存位置和房间连接。");
                                } catch (Exception error) when (IsUnavailable(error)) { }
                            };
                        }
                    } catch (Exception) { Cancel(); }
                    finally { Complete(); }
                }
                try { view.BeginInvoke(new Action(Save)); }
                catch (Exception error) when (IsUnavailable(error)) { Cancel(); Complete(); }
            };
            core.AddWebResourceRequestedFilter("*", CoreWebView2WebResourceContext.All, CoreWebView2WebResourceRequestSourceKinds.All);
            core.WebResourceRequested += (s, e) => {
                var value = e.Request.Uri;
                if (dashboard && (value == "about:blank" || value.StartsWith("data:text/html;charset=utf-8", StringComparison.OrdinalIgnoreCase))) return;
                if (dashboard || !address.RequestAllowed(value)) {
                    if (Program.Test) Program.Log("resource blocked " + (dashboard ? "dashboard " : "room ") + e.ResourceContext.ToString());
                    e.Response = core.Environment.CreateWebResourceResponse(null, 403, "Forbidden", "Cache-Control: no-store");
                    return;
                }
                if (!address.Local && address.SameOrigin(value)) {
                    // Render the packaged client even on a remote host. Only the
                    // same-origin API, media files and room WebSocket come from LAN.
                    string path = new Uri(value).AbsolutePath;
                    if (!Embedded.Web.TryGetValue(path, out var type)) return;
                    var file = Embedded.FileStream(path == "/" ? "dist/index.html" : "dist" + path);
                    if (file == null) {
                        e.Response = core.Environment.CreateWebResourceResponse(null, 404, "Not Found", "Cache-Control: no-store");
                        return;
                    }
                    string headers = "Content-Type: " + type + "\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\n" +
                        "Referrer-Policy: no-referrer\r\nX-Frame-Options: DENY\r\n" +
                        "Content-Security-Policy: default-src 'none'; script-src 'self'; worker-src 'self'; style-src 'self' 'unsafe-inline'; " +
                        "connect-src 'self' " + address.SocketOrigin + "; media-src 'self' blob:; img-src 'self' data: blob:; " +
                        "font-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";
                    e.Response = core.Environment.CreateWebResourceResponse(file, 200, "OK", headers);
                }
            };
            core.ProcessFailed += (s, e) => {
                var kind = e.ProcessFailedKind;
                string detail = "";
                try { detail = " reason=" + e.Reason + " exit=" + e.ExitCode; }
                catch (Exception) { /* The runtime may not supply extended failure information. */ }
                Program.Log((dashboard ? "dashboard" : "room") + " process " + kind + detail);
                if (kind == CoreWebView2ProcessFailedKind.BrowserProcessExited ||
                    kind == CoreWebView2ProcessFailedKind.RenderProcessExited)
                    failure("Windows 网页组件已退出。请重新打开邻享。");
            };
        }

        internal static async Task LoadAsync(WebView2 view, RoomAddress address = null) {
            var core = view.CoreWebView2;
            var loaded = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
            EventHandler<CoreWebView2NavigationCompletedEventArgs> completed = (s, e) => {
                if (Program.Test) Program.Log("navigation " + e.WebErrorStatus + " status=" + e.HttpStatusCode + " ok=" + e.IsSuccess);
                if (e.IsSuccess) loaded.TrySetResult(true);
                else loaded.TrySetException(new InvalidDataException("未能加载窗口内容。请检查服务、房间地址与 HTTPS 证书。"));
            };
            core.NavigationCompleted += completed;
            try {
                if (address == null) core.NavigateToString(Embedded.Text("dashboard.html")
                    .Replace("{{VERSION}}", Program.Version)
                    .Replace("{{INVITE_HINT}}", Program.Preview
                        ? "开房后，在「邀请设备」查看房间地址、证书校验码和配对码。"
                        : "开房后，在「邀请设备」查看二维码和配对码。")
                    .Replace("{{TRUST_HINT}}", Program.Preview
                        ? "首次加入自建 HTTPS 房间，请和主机核对证书校验码与完整指纹。无需安装根证书。"
                        : "请粘贴主机的完整私网地址。使用 HTTPS 时，Windows 需要信任主机证书。")
                    .Replace("<!-- FORGET -->", Program.Preview
                        ? "<button type=\"button\" id=\"forgetHost\" class=\"plain\">清除此地址的证书与设备授权</button>" : "")
                    .Replace("<!-- APP_ICON -->", Embedded.Text("dist/mark.svg"))
                    .Replace("/* DASHBOARD_CSS */", Embedded.Text("dashboard.css"))
                    .Replace("/* DASHBOARD_JS */", Embedded.Text("dashboard.mjs")));
                else core.Navigate(address.Page.AbsoluteUri);
                if (await Task.WhenAny(loaded.Task, Task.Delay(12000)) != loaded.Task) throw new TimeoutException("载入房间超时。");
                await loaded.Task;
            } finally { if (!view.IsDisposed) core.NavigationCompleted -= completed; }
        }
    }
}
