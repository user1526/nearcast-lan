using System;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Web.WebView2.Core;

namespace Nearcast {
    // One child per guest connection. Only the embedded Node module is
    // evaluated. The remote address, certificate and credentials travel over
    // the private stdin/stdout pipes, never argv, the environment or logs.
    sealed class GuestGateway {
        readonly TaskCompletionSource<bool> loaded = NewSignal(), ready = NewSignal();
        static TaskCompletionSource<bool> NewSignal() =>
            new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        readonly CancellationTokenSource cancellation = new CancellationTokenSource();
        readonly Process child = new Process();
        readonly HostTrust trust;
        readonly Uri remote;
        Task wait;
        FileStream lease;
        volatile bool stopping;
        string auth;
        CoreWebView2CookieManager manager;
        CoreWebView2Cookie cookie;
        internal event Action<string> Failed;
        internal RoomAddress Room { get; private set; }
        internal string Upstream => trust.Origin;
        internal HostPreferences OpenPreferences() => new HostPreferences(trust);
        internal GuestGateway(Uri address) {
            remote = address;
            trust = new HostTrust(address.GetLeftPart(UriPartial.Authority));
        }
        const string Changed = "此地址的 HTTPS 证书已变化，连接已阻止。请先联系房主核实更换原因。确认无误后清除此地址的信任，重新核对新证书并配对。";
        internal static string Warning(HostCertificate cert, string origin) =>
            "Windows 不信任此主机的证书。连接前请当面或通过另一条可靠渠道，核对房主「邀请设备」中显示的主机证书指纹。\n\n" +
            origin + "\n\n核对简码（前 12 位）  " + cert.ShortCode + "\n完整叶证书 SHA-256\n" + cert.Display +
            "\n\n无法核对或有任一位不同，请选「否」。误信可能泄露配对码、文件和音视频。\n" +
            "选择「是」仅在邻享内对此地址和端口保存信任。Windows 的证书设置保持不变。";
        internal async Task StartAsync(Func<string, string, bool> confirm) {
            var token = cancellation.Token;
            lease = trust.Lease();
            trust.Load();
            var cert = await HostCertificate.ProbeAsync(remote, token);
            token.ThrowIfCancellationRequested();
            if (trust.Pin != null && trust.Pin != cert.Fingerprint) throw new InvalidDataException(Changed);
            if (trust.Pin == null && !cert.SystemTrusted &&
                !confirm("高风险 · 已和主机核对证书并信任此地址？", Warning(cert, Upstream)))
                throw new InvalidDataException("已取消连接，没有保存此主机的证书。");
            token.ThrowIfCancellationRequested();
            var binary = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "node.exe");
            if (!File.Exists(binary)) throw new FileNotFoundException("缺少运行组件，请完整解压邻享运行包。");
            var executable =
                "const r=require('node:readline').createInterface({input:process.stdin,crlfDelay:Infinity});" +
                "r.once('line',src=>import('data:text/javascript;base64,'+src).then(m=>m.run(r," +
                (Program.Test ? "true" : "false") + ")).catch(()=>process.exit(1)))";
            var start = new ProcessStartInfo {
                FileName = binary, UseShellExecute = false, WorkingDirectory = AppDomain.CurrentDomain.BaseDirectory,
                CreateNoWindow = true, RedirectStandardInput = true, RedirectStandardOutput = true,
                RedirectStandardError = true, StandardOutputEncoding = Encoding.UTF8, StandardErrorEncoding = Encoding.UTF8,
                Arguments = "-e \"" + executable + "\""
            };
            foreach (string key in start.EnvironmentVariables.Keys.Cast<string>().ToArray()) {
                if (key.StartsWith("NODE_", StringComparison.OrdinalIgnoreCase) ||
                    key.StartsWith("NEARCAST_", StringComparison.OrdinalIgnoreCase) ||
                    key.StartsWith("OPENSSL_", StringComparison.OrdinalIgnoreCase)) start.EnvironmentVariables.Remove(key);
            }
            start.EnvironmentVariables["PATH"] = Environment.SystemDirectory;
            child.StartInfo = start;
            child.OutputDataReceived += (_, line) => {
                if (line.Data == null) return;
                try { Receive(line.Data); }
                catch (Exception) { Fail("保存主机授权失败。请检查本机应用数据目录权限。"); }
            };
            child.ErrorDataReceived += (_, line) => { /* Credentials and stack traces are never logged. */ };
            child.Start();
            wait = Task.Run(() => {
                child.WaitForExit();
                if (!stopping) Fail("HTTPS 连接中断。请检查主机证书和局域网后重新连接。");
            });
            child.BeginOutputReadLine();
            child.BeginErrorReadLine();
            var source = Convert.ToBase64String(Encoding.UTF8.GetBytes(Embedded.Text("gateway.mjs")));
            await child.StandardInput.WriteLineAsync(source);
            await WaitFor(loaded.Task, token);
            var config = Messages.Json(new { origin = Upstream, cert = cert.Encoded, value = trust.Value, until = trust.Until, page = trust.PageOrigin });
            await child.StandardInput.WriteLineAsync(config);
            await WaitFor(ready.Task, token);
            token.ThrowIfCancellationRequested();
            if (trust.Pin == null || trust.PageOrigin != Room.Origin)
                trust.Save(cert.Fingerprint, trust.Value, trust.Until, Room.Origin);
        }
        static async Task WaitFor(Task pending, CancellationToken token) {
            var timeout = Task.Delay(12500, token);
            if (await Task.WhenAny(pending, timeout) != pending) {
                token.ThrowIfCancellationRequested();
                throw new TimeoutException("验证 HTTPS 房间超时。请核对目标地址和主机状态。");
            }
            await pending;
        }
        void Fail(string message) {
            if (stopping) return;
            if (Program.Test) Program.Log("test gateway " + message);
            var error = new InvalidDataException(message);
            if (!loaded.Task.IsCompleted) loaded.TrySetException(error);
            else if (!ready.Task.IsCompleted) ready.TrySetException(error);
            else Failed?.Invoke(message);
        }
        void Receive(string data) {
            var record = Messages.Read(data);
            if (record == null) throw new InvalidDataException();
            switch (record.Text("type")) {
                case "loaded": loaded.TrySetResult(true); break;
                case "ready":
                    auth = record.Text("auth");
                    if (!Regex.IsMatch(auth ?? "", @"\A[0-9a-f]{64}\z")) throw new InvalidDataException();
                    Room = RoomAddress.Proxied(record.Text("origin"), remote.Fragment);
                    ready.TrySetResult(true);
                    break;
                case "cookie":
                    if (trust.Pin == null) throw new InvalidDataException();
                    trust.Save(trust.Pin, record.Text("value"), record.Long("until"));
                    break;
                case "identity": Fail(Changed); break;
                default: Fail("无法核验远端 HTTPS 房间。请核对端口、主机版本与证书。"); break;
            }
        }
        internal void Attach(CoreWebView2 view) {
            manager = view.CookieManager;
            cookie = manager.CreateCookie("nc-session", auth, Room.Page.Host, "/");
            cookie.IsHttpOnly = true;
            cookie.SameSite = CoreWebView2CookieSameSiteKind.Strict;
            manager.AddOrUpdateCookie(cookie);
        }
        internal async Task StopAsync() {
            if (stopping) return;
            stopping = true;
            cancellation.Cancel();
            try { if (cookie != null) manager.DeleteCookie(cookie); }
            catch (Exception error) when (Browser.IsUnavailable(error)) { }
            finally {
                try {
                    if (wait != null) {
                        try { child.StandardInput.Close(); } catch (IOException) { }
                        if (await Task.WhenAny(wait, Task.Delay(2500)) != wait && !child.HasExited) {
                            try { child.Kill(); } catch (InvalidOperationException) { }
                        }
                        await wait;
                    }
                } finally { child.Dispose(); cancellation.Dispose(); lease?.Dispose(); }
            }
        }
    }
}
