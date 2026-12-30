using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Net;
using System.Reflection;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

namespace Nearcast {
    static class Messages {
        [ThreadStatic] static JavaScriptSerializer codec;
        static JavaScriptSerializer Codec => codec ??= new JavaScriptSerializer { MaxJsonLength = 32768, RecursionLimit = 8 };
        internal static string Json(object value) => Codec.Serialize(value);
        internal static Dictionary<string, object> Read(string value) {
            if (value == null || value.Length > 32768 || value.IndexOf("__type", StringComparison.OrdinalIgnoreCase) >= 0) return null;
            try { return Codec.DeserializeObject(value) as Dictionary<string, object>; }
            catch (ArgumentException) { return null; }
            catch (InvalidOperationException) { return null; }
        }
        internal static string Text(this Dictionary<string, object> data, string key) =>
            data.TryGetValue(key, out object value) ? value as string : null;
        internal static bool Flag(this Dictionary<string, object> data, string key) =>
            data.TryGetValue(key, out object value) && value is bool enabled && enabled;
        internal static int Int(this Dictionary<string, object> data, string key, int fallback = -1) =>
            data.TryGetValue(key, out object value) && value is int number ? number : fallback;
        internal static long Long(this Dictionary<string, object> data, string key) =>
            data.TryGetValue(key, out object value) && value is long number ? number : data.Int(key);
    }

    sealed class RoomAddress {
        // Match the entire input before Uri can normalize alternate IP encodings,
        // user info, path traversal, fragments or backslashes into valid-looking URLs.
        static readonly Regex Input = new Regex(@"\A(?:(https?)://)?([0-9]{1,3}(?:\.[0-9]{1,3}){3})(?::([0-9]{1,5}))?/?(?:\?join=1)?(?:#(overview|history|screen|audio|bluetooth|settings|cinema))?\z",
            RegexOptions.CultureInvariant | RegexOptions.IgnoreCase);
        static readonly Regex ConsoleLine = new Regex(@"\A\s*邻享 Nearcast\s+·\s+主机控制台\s+(http://127\.0\.0\.1:[0-9]{1,5})\s*\z");
        static readonly int[] Blocked = { 1719,1720,1723,2049,3659,4045,4190,5060,5061,6000,6566,6665,6666,6667,6668,6669,6679,6697,10080 };
        static readonly string[] Fragments = { "", "#overview", "#history", "#screen", "#audio", "#bluetooth", "#settings" };
        static bool AllowedFragment(string hash) => Fragments.Contains(hash) || (Program.Cinema && hash == "#cinema");
        internal readonly Uri Page;
        internal readonly bool Local;
        internal string Origin => Page.GetLeftPart(UriPartial.Authority);
        internal string SocketOrigin => (Page.Scheme == "https" ? "wss://" : "ws://") + Page.Authority;
        internal bool Plain => Page.Scheme == "http";
        RoomAddress(Uri page, bool local) { Page = page; Local = local; }
        internal RoomAddress LocalGuest() {
            if (!Local) throw new InvalidOperationException();
            return new RoomAddress(new Uri(Origin + "/?join=1"), false);
        }
        internal static RoomAddress Proxied(string value, string fragment) {
            if (!Regex.IsMatch(value ?? "", @"\Ahttp://nc-[a-f0-9]{48}\.localhost:[0-9]{4,5}\z") ||
                !Uri.TryCreate(value, UriKind.Absolute, out var uri) || !ValidHostPort(uri.Port) ||
                !AllowedFragment(fragment)) throw new InvalidDataException("本机 HTTPS 连接通道不可用。");
            return new RoomAddress(new Uri(value + "/?join=1" + fragment), false);
        }

        internal static bool ValidHostPort(int port) => port >= 1024 && port <= 65535 && !Blocked.Contains(port);
        internal static RoomAddress FromConsole(string line) {
            var match = ConsoleLine.Match(line ?? "");
            if (!match.Success || !Uri.TryCreate(match.Groups[1].Value, UriKind.Absolute, out Uri page) || !ValidHostPort(page.Port)) return null;
            return new RoomAddress(page, true);
        }
        internal static RoomAddress Guest(string input) {
            var raw = (input ?? "").Trim();
            if (raw.Length > 130) return null;
            var match = Input.Match(raw);
            if (!match.Success) return null;
            var host = match.Groups[2].Value;
            if (!IPAddress.TryParse(host, out IPAddress address) || address.ToString() != host) return null;
            var ip = address.GetAddressBytes();
            bool lan = ip.Length == 4 && (ip[0] == 10 || (ip[0] == 172 && ip[1] >= 16 && ip[1] <= 31)
                || (ip[0] == 192 && ip[1] == 168) || (ip[0] == 169 && ip[1] == 254));
            if (!lan) return null;
            string scheme = match.Groups[1].Success ? match.Groups[1].Value.ToLowerInvariant() : "https";
            int port = match.Groups[3].Success ? int.Parse(match.Groups[3].Value, CultureInfo.InvariantCulture) :
                (!match.Groups[1].Success ? 4777 : scheme == "https" ? 443 : 80);
            if (!ValidHostPort(port) && port != (scheme == "https" ? 443 : 80)) return null;
            var fragment = match.Groups[4].Success ? "#" + match.Groups[4].Value.ToLowerInvariant() : "";
            if (!AllowedFragment(fragment)) return null;
            return new RoomAddress(new Uri(scheme + "://" + host + ":" + port + "/?join=1" + fragment), false);
        }
        internal bool SameOrigin(string value) =>
            Uri.TryCreate(value, UriKind.Absolute, out Uri url) && url.UserInfo == "" &&
            url.Scheme == Page.Scheme && url.Host == Page.Host && url.Port == Page.Port;
        internal bool PageAllowed(string value) {
            if (!SameOrigin(value)) return false;
            var url = new Uri(value);
            return url.AbsolutePath == "/" && url.Query == Page.Query && AllowedFragment(url.Fragment);
        }
        internal bool MediaBlob(string value) => value != null && value.StartsWith("blob:" + Origin + "/", StringComparison.Ordinal);
        internal bool Download(string value) {
            if (MediaBlob(value)) return true;
            if (!SameOrigin(value)) return false;
            var path = new Uri(value).AbsolutePath;
            return path == "/nearcast-android.apk" || path == "/nearcast-tv.apk" ||
                Regex.IsMatch(path, @"\A/api/audio/play/[a-zA-Z0-9_-]{20,128}\z") ||
                (Local && Regex.IsMatch(path, @"\A/nearcast-[a-z0-9]{32}\.cer\z"));
        }
        internal bool RequestAllowed(string value) {
            if (MediaBlob(value) || (value ?? "").StartsWith("data:image/", StringComparison.OrdinalIgnoreCase)) return true;
            if (value == SocketOrigin + "/ws") return true;
            if (!SameOrigin(value)) return false;
            var path = new Uri(value).AbsolutePath;
            return PageAllowed(value) || path.StartsWith("/api/", StringComparison.Ordinal) || Download(value) ||
                Embedded.Web.ContainsKey(path);
        }

        // Reject redirects, wrong hosts, untrusted certificates and other
        // applications on a private IP before attaching the media bridge.
        internal async Task CheckAsync() {
            var request = (HttpWebRequest)WebRequest.Create(Origin + "/api/info");
            request.Proxy = null;
            request.AllowAutoRedirect = false;
            request.KeepAlive = false;
            request.Headers["X-Nearcast"] = "1";
            using var deadline = new System.Threading.CancellationTokenSource(8000);
            using var cancel = deadline.Token.Register(request.Abort);
            using var response = (HttpWebResponse)await request.GetResponseAsync();
            if (response.StatusCode != HttpStatusCode.OK || response.ContentLength > 32768 ||
                !response.ContentType.StartsWith("application/json", StringComparison.OrdinalIgnoreCase))
                throw new InvalidDataException("此地址没有可用的邻享房间。请核对端口。");
            using var reader = new StreamReader(response.GetResponseStream(), Encoding.UTF8);
            var buffer = new char[32769];
            int length = await reader.ReadBlockAsync(buffer, 0, buffer.Length);
            var info = Messages.Read(new string(buffer, 0, length));
            if (info == null || info.Int("version") != 3 || info.Flag("local") != Local ||
                !Guid.TryParse(info.Text("roomId"), out _) || (!Local && (!info.Flag("lan") || info.Flag("tls") == Plain)))
                throw new InvalidDataException("房间版本、地址或加密模式不匹配。请复制主机的完整邀请地址。");
        }
    }

    static class Embedded {
        internal static readonly Dictionary<string, string> Web = new Dictionary<string, string> {
            ["/"] = "text/html; charset=utf-8", ["/index.html"] = "text/html; charset=utf-8",
            ["/app.js"] = "text/javascript; charset=utf-8", ["/app.css"] = "text/css; charset=utf-8",
            ["/mark.svg"] = "image/svg+xml", ["/live-processor.js"] = "text/javascript; charset=utf-8",
            ["/receiver-processor.js"] = "text/javascript; charset=utf-8"
        };
        internal static Stream FileStream(string name) => Assembly.GetExecutingAssembly().GetManifestResourceStream(name);
        internal static string Text(string name) {
            using var reader = new StreamReader(FileStream(name), Encoding.UTF8);
            return reader.ReadToEnd();
        }
        static void SafeDirectory(string directory) {
            if ((Directory.CreateDirectory(directory).Attributes & FileAttributes.ReparsePoint) != 0)
                throw new IOException("请使用本机独立的数据目录。");
        }
        internal static FileStream Stage(string directory) {
            SafeDirectory(directory);
            var lease = new FileStream(Path.Combine(directory, ".running"), FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None);
            try {
                foreach (var part in new[] { "app", "dist", ".local" }) SafeDirectory(Path.Combine(directory, part));
                var files = new List<string> { "app/host.mjs", "app/lifetime.mjs", "dist/nearcast-android.apk", "dist/nearcast-tv.apk" };
                files.AddRange(Web.Keys.Where(item => item != "/").Select(item => "dist" + item));
                foreach (var file in files) {
                    var path = Path.Combine(directory, file);
                    if (File.Exists(path) && (File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0)
                        throw new IOException("无法使用链接文件。");
                    using var content = FileStream(file == "app/lifetime.mjs" ? "lifetime.mjs" : file);
                    if (content == null && (file.EndsWith(".apk", StringComparison.Ordinal) || file == "dist/receiver-processor.js")) {
                        if (File.Exists(path)) File.Delete(path);
                        continue;
                    }
                    using var target = File.Create(path);
                    content.CopyTo(target);
                }
                return lease;
            } catch { lease.Dispose(); throw; }
        }
    }

    sealed class NodeRoom {
        readonly string folder;
        readonly Process child = new Process();
        readonly TaskCompletionSource<RoomAddress> ready = new TaskCompletionSource<RoomAddress>(TaskCreationOptions.RunContinuationsAsynchronously);
        Task<FileStream> staging;
        Task wait;
        volatile bool stopping;
        string error;
        internal int ExitCode { get; private set; } = -1;
        internal event Action Exited;
        internal NodeRoom(string home, int port) {
            folder = Path.Combine(home, "Host", port.ToString(CultureInfo.InvariantCulture));
        }
        internal async Task<RoomAddress> StartAsync(int port, string mode) {
            if (!RoomAddress.ValidHostPort(port) || (mode != "https" && mode != "http" && mode != "local"))
                throw new ArgumentException("请选择 1024–65535 之间可用的浏览器端口。");
            string binary = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "node.exe");
            if (!File.Exists(binary)) throw new FileNotFoundException("缺少随附的 node.exe。请完整解压邻享运行包。");
            staging = Task.Run(() => Embedded.Stage(folder));
            await staging;
            if (stopping) throw new OperationCanceledException();
            string options = mode == "https" ? " --lan --local-https" : (mode == "http" ? " --lan" : "");
            var start = new ProcessStartInfo {
                FileName = binary, WorkingDirectory = folder, UseShellExecute = false, CreateNoWindow = true,
                Arguments = "--import ./app/lifetime.mjs app/host.mjs --port=" + port + options,
                RedirectStandardOutput = true, RedirectStandardError = true, RedirectStandardInput = true,
                StandardOutputEncoding = Encoding.UTF8, StandardErrorEncoding = Encoding.UTF8
            };
            // Avoid inheriting a development configuration or an arbitrary
            // executable search path into the desktop application's own host.
            foreach (string key in start.EnvironmentVariables.Keys.Cast<string>().ToArray()) {
                if (key.StartsWith("NODE_", StringComparison.OrdinalIgnoreCase) ||
                    key.StartsWith("NEARCAST_", StringComparison.OrdinalIgnoreCase) ||
                    key.StartsWith("OPENSSL_", StringComparison.OrdinalIgnoreCase)) start.EnvironmentVariables.Remove(key);
            }
            start.EnvironmentVariables["PATH"] = Environment.SystemDirectory;
            start.EnvironmentVariables["NEARCAST_NO_OPEN"] = "1";
            child.StartInfo = start;
            child.OutputDataReceived += (sender, e) => {
                var address = RoomAddress.FromConsole(e.Data);
                if (address != null && (mode == "https" || address.Page.Port == port)) ready.TrySetResult(address);
            };
            child.ErrorDataReceived += (sender, e) => {
                if (string.IsNullOrEmpty(e.Data)) return;
                if (e.Data.Contains("端口已占用") || e.Data.Contains("EADDRINUSE")) error = "端口已被占用，请更换端口。已有程序仍在运行。";
                else if (e.Data.Contains("证书")) error = "无法生成证书，请检查 Windows PowerShell、.NET Framework 4.8 和本机目录权限。";
                else if (e.Data.Contains("EACCES")) error = "Windows 拒绝使用此端口或目录，请更换端口并检查权限。";
            };
            child.Start();
            wait = Task.Run(() => {
                child.WaitForExit();
                ExitCode = child.ExitCode;
                ready.TrySetException(new InvalidOperationException(error ?? "主机已停止。请检查运行包和端口。"));
                if (!stopping) Exited?.Invoke();
            });
            child.BeginOutputReadLine();
            child.BeginErrorReadLine();
            if (await Task.WhenAny(ready.Task, Task.Delay(50000)) != ready.Task)
                throw new TimeoutException("开房超时。请重试并检查本机的证书生成环境。");
            return await ready.Task;
        }
        internal async Task StopAsync() {
            if (stopping) return;
            stopping = true;
            try {
                if (wait == null) {
                    // A quick cancel may arrive while the worker is still taking
                    // the directory lock. Finish it before offering the port again.
                    if (staging != null && !staging.IsCompleted) await staging;
                    return;
                }
                try { child.StandardInput.Close(); } catch (IOException) { }
                if (await Task.WhenAny(wait, Task.Delay(4500)) != wait && !child.HasExited) {
                    // Only this exact Process instance is ever stopped.
                    try { child.Kill(); } catch (InvalidOperationException) { }
                }
                await wait;
            } finally {
                child.Dispose();
                if (staging?.Status == TaskStatus.RanToCompletion) staging.Result.Dispose();
            }
        }
    }
}
