using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Text;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace Nearcast {
    static class Program {
        internal static string Version => typeof(Program).Assembly.GetName().Version.ToString(3);
        internal static readonly bool AppAudio = Version == "0.7.0";
        internal static readonly bool Cinema = Version == "0.6.0" || AppAudio;
        internal static bool Preview => Version == "0.5.0" || Cinema;
        internal static bool Test { get; private set; }
        internal static string Home { get; private set; }
        internal static int ExitCode = 1;
        static string trace;
        static readonly object gate = new object();

        [STAThread]
        static int Main(string[] args) {
            if (AppAudio && args.Length == 1 && args[0] == AppGuard.Command) return AppGuard.Run();
            Test = args.Length == 1 && args[0] == "--self-test";
            Home = Test ? Path.Combine(Environment.CurrentDirectory, "Nearcast-test-" + Guid.NewGuid().ToString("N"))
                : Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Nearcast");
            if (!Test && Preview) Home = Path.Combine(Home, "Preview-0.5");
            try {
                Directory.CreateDirectory(Home);
                if (Test || (args.Length == 1 && args[0] == "--diagnostics")) {
                    trace = Path.Combine(Home, Test ? "report.txt" : "diagnostics.log");
                    File.WriteAllText(trace, "Nearcast Windows " + Version + " x64\r\n", new UTF8Encoding(false));
                }
                Environment.CurrentDirectory = AppDomain.CurrentDomain.BaseDirectory;
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                Application.SetUnhandledExceptionMode(UnhandledExceptionMode.CatchException);
                Application.ThreadException += (s, e) => Failure(e.Exception);
                using var window = new MainWindow();
                Application.Run(window);
                return Test ? ExitCode : 0;
            } catch (Exception ex) { Failure(ex); return 1; }
        }

        internal static void Log(string message) {
            if (trace == null) return;
            lock (gate) {
                try { File.AppendAllText(trace, DateTime.Now.ToString("HH:mm:ss.fff") + " " + message + "\r\n", Encoding.UTF8); }
                catch (IOException) { }
                catch (UnauthorizedAccessException) { }
            }
        }
        internal static void Failure(Exception error) {
            Log("failure " + error.GetType().Name + " HRESULT=" + error.HResult.ToString("X") + (Test ? " " + error.StackTrace : ""));
            if (!Test) MessageBox.Show("邻享无法完成操作。请完整解压运行包，检查 .NET Framework 4.8、Microsoft Edge WebView2 Runtime 和本机目录权限。\n\n" +
                error.GetType().Name + " 0x" + error.HResult.ToString("X"), "邻享 Nearcast", MessageBoxButtons.OK, MessageBoxIcon.Error);
        }
    }

    sealed partial class MainWindow : Form {
        WebView2 dashboard;
        bool recovering, confirming;
        Stopwatch lastRecovery;
        readonly string settingsPath = Path.Combine(Program.Home, "outputs.json");
        readonly Func<Route, IOutput> factory;
        AudioSettings settings;
        List<Endpoint> devices = new List<Endpoint>();
        CoreWebView2Environment environment;
        WebView2 room;
        NodeRoom host;
        GuestGateway gateway;
        Task<RoomAddress> hostStart;
        AudioBridge bridge;
        RoomAddress address;
        AudioBus calibration;
        Form guest;
        bool initialized, compact, connected, busy, closing, allowClose;
        TaskCompletionSource<bool> shutdown;
        bool disconnecting => shutdown != null;
        int epoch;
        string mode;
        int port;
        string caption;

        internal MainWindow() {
            Text = "邻享 Nearcast";
            Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
            BackColor = Color.FromArgb(246, 248, 247);
            StartPosition = FormStartPosition.CenterScreen;
            AutoScaleMode = AutoScaleMode.None;
            var screen = Screen.FromPoint(Cursor.Position).WorkingArea;
            MinimumSize = new Size(Math.Min(screen.Width, ScaleValue(650)), Math.Min(screen.Height, ScaleValue(510)));
            Size = new Size(Math.Min(screen.Width, ScaleValue(1240)), Math.Min(screen.Height, ScaleValue(850)));
            settings = AudioSettings.Load(settingsPath);
            factory = Program.Test ? TestDevices.Open : (Func<Route, IOutput>)(route => new WasapiOutput(route));
            dashboard = Browser.Create(true);
            dashboard.Bounds = ClientRectangle;
            Controls.Add(dashboard);
            Resize += (s, e) => LayoutBrowser();
            DpiChanged += (s, e) => Dispatch(LayoutBrowser);
            Shown += Start;
            FormClosing += ClosingWindow;
            if (Program.Test) {
                ShowInTaskbar = false;
                StartPosition = FormStartPosition.Manual;
                Location = new Point(-20000, -20000);
                Size = new Size(ScaleValue(1240), ScaleValue(850));
            }
        }
        int ScaleValue(int value) => (int)Math.Ceiling(value * DeviceDpi / 96.0);
        void LayoutBrowser() {
            if (WindowState == FormWindowState.Minimized || dashboard.IsDisposed) return;
            int bar = ScaleValue(54);
            if (room != null) room.Bounds = new Rectangle(0, bar, ClientSize.Width, Math.Max(0, ClientSize.Height - bar));
            dashboard.Bounds = compact ? new Rectangle(0, 0, ClientSize.Width, bar) : ClientRectangle;
            dashboard.BringToFront();
        }
        void Dispatch(Action action) {
            if (IsDisposed || !IsHandleCreated) return;
            try { BeginInvoke(new Action(() => { if (!IsDisposed) action(); })); }
            catch (InvalidOperationException) { }
        }
        async void Start(object sender, EventArgs e) {
            try {
                Program.Log("WebView2 " + CoreWebView2Environment.GetAvailableBrowserVersionString());
                await LoadDashboardAsync(dashboard);
                if (closing) return;
                Home();
                if (Program.Test) await TestAsync();
            } catch (Exception error) { await ShutdownAfterFailureAsync(error); }
        }
        async Task ShutdownAfterFailureAsync(Exception error) {
            if (closing) return;
            closing = true;
            initialized = false;
            Program.Failure(error);
            await DisconnectAsync();
        }
        async Task LoadDashboardAsync(WebView2 view) {
            environment = await CoreWebView2Environment.CreateAsync(null, Path.Combine(Program.Home, "WebView"));
            if (closing || view != dashboard) return;
            await view.EnsureCoreWebView2Async(environment);
            if (closing || view != dashboard) return;
            var core = view.CoreWebView2;
            Browser.Restrict(view, null, Notice, _ => QueueRecovery(view));
            core.WebMessageReceived += (s, args) => {
                if (!initialized || view != dashboard || closing || recovering) return;
                string value;
                try {
                    if (args.Source != "about:blank" || core.Source != "about:blank") return;
                    value = args.TryGetWebMessageAsString();
                } catch (ArgumentException) { return; }
                catch (Exception error) when (Browser.IsUnavailable(error)) { QueueRecovery(view); return; }
                var request = Messages.Read(value);
                if (request != null) Dispatch(() => {
                    if (initialized && view == dashboard && !recovering) Command(request);
                });
            };
            await Browser.LoadAsync(view);
            if (closing || view != dashboard) return;
            initialized = true;
            Program.Log("dashboard ready");
        }
        void QueueRecovery(WebView2 source) {
            // All views sharing a browser may report the same exit. Defer disposal
            // until after the WebView2 callback and ignore events from retired views.
            Dispatch(async () => await TryRecoverBrowserAsync(source));
        }
        async Task TryRecoverBrowserAsync(WebView2 source) {
            try { await RecoverBrowserAsync(source); }
            catch (Exception error) { await ShutdownAfterFailureAsync(error); }
        }
        async Task RecoverBrowserAsync(WebView2 source) {
            if (closing || !initialized || source == null || (source != dashboard && source != room)) return;
            // Old controls were filtered above. A second exit of the replacement
            // browser while reconnecting the room must not leave a dead window.
            if (recovering || (lastRecovery != null && lastRecovery.ElapsedMilliseconds < 30000))
                throw new InvalidOperationException("Windows 网页组件反复退出，请检查系统资源后重新打开邻享。");
            lastRecovery = Stopwatch.StartNew();
            recovering = true;
            initialized = false;
            ++epoch;
            try {
                // Only the console of an existing, owned process may be restored.
                // Guests must explicitly rejoin, and screen capture is never restarted.
                var keep = !disconnecting && host?.ExitCode == -1 && hostStart != null;
                Program.Log("browser recovery keepHost=" + keep);
                if (keep) ReleaseViews();
                else await DisconnectAsync();
                if (closing) return;
                var old = dashboard;
                dashboard = Browser.Create(true);
                Cleanup("dashboard detach", () => Controls.Remove(old));
                Cleanup("dashboard dispose", old.Dispose);
                Controls.Add(dashboard);
                LayoutBrowser();
                await LoadDashboardAsync(dashboard);
                if (closing) return;
                if (keep) {
                    await EnterAsync(mode, port, null);
                    if (connected) Notice("已重新载入本机房间。如需同播或共享屏幕，请重新开启。");
                } else Home("已恢复 Windows 界面。请重新打开或加入房间。");
            } finally { recovering = false; }
        }
        void Post(object message) {
            if (!initialized || dashboard.IsDisposed) return;
            try { dashboard.CoreWebView2?.PostWebMessageAsJson(Messages.Json(message)); }
            catch (Exception error) when (Browser.IsUnavailable(error)) { Program.Log("dashboard unavailable"); }
        }
        void Notice(string text) {
            if (string.IsNullOrWhiteSpace(text)) return;
            Post(new { type = "notice", text });
        }
        void Home(string error = "") {
            if (closing || !initialized) return;
            busy = compact = connected = false;
            caption = "";
            Text = "邻享 Nearcast";
            LayoutBrowser();
            Post(new { type = "home", error });
            Status();
            dashboard.Focus();
        }
        void Status() {
            Post(new {
                type = "status", connected, caption, hosting = host != null, mode,
                enabled = settings.enabled, outputs = settings.routes.Length,
                bridge = bridge?.Online ?? false, active = bridge?.Active ?? 0, testing = calibration != null
            });
        }
        void ShowRoom() {
            if (!connected || room == null) return;
            compact = true;
            LayoutBrowser();
            Post(new { type = "room" });
            Status();
            room.Focus();
        }
        void ShowSettings() {
            if (busy || closing || disconnecting) return;
            compact = false;
            LayoutBrowser();
            Post(new { type = "settings", settings });
            Status();
            dashboard.Focus();
            RefreshDevices();
        }
        void RefreshDevices() {
            bool failed = false;
            try { devices = Program.Test ? TestDevices.List() : Devices.Enumerate(); }
            catch (Exception ex) {
                Program.Log("device list failed " + ex.GetType().Name);
                devices.Clear();
                failed = true;
            }
            Post(new { type = "devices", devices, failed });
        }
        async void Command(Dictionary<string, object> data) {
            if (closing || disconnecting || recovering || confirming || !initialized) return;
            try {
                string task = data.Text("task");
                if (task == "cancel" && busy) {
                    Program.Log("cancel requested");
                    await DisconnectAsync();
                    Home();
                    return;
                }
                if (busy) return;
                switch (task) {
                    case "host":
                        if (connected || Program.Test) return;
                        var selected = data.Text("mode");
                        var chosen = data.Int("port");
                        if (!RoomAddress.ValidHostPort(chosen)) { Home("请选择 1024–65535 之间可用的浏览器端口。"); return; }
                        if (selected != "local" && selected != "http" && selected != "https") return;
                        string explanation = selected == "local" ? "此房间仅允许本机访问。" :
                            selected == "https" ? "将允许同一局域网的设备配对。首次使用会在本机生成证书，不会安装到系统信任库。" :
                            "此房间使用明文 HTTP。同一网络中的人可能查看或篡改配对码、文件和媒体。请仅在可信网络使用。";
                        if (Confirm("在端口 " + chosen + " 开房？", explanation + "\n\n关闭房间后会清空临时共享内容。")) await EnterAsync(selected, chosen, null);
                        break;
                    case "join":
                        if (connected || Program.Test) return;
                        var target = RoomAddress.Guest(data.Text("address"));
                        if (target == null) { Home("请输入主机显示的私网 IPv4 地址和端口，例如 https://192.168.1.8:4777。"); return; }
                        if (target.Plain && !Confirm("使用明文 HTTP 加入？", "同网设备可能查看或篡改房间内容。请确认这是可信的私网主机。\n\n" + target.Origin)) return;
                        await EnterAsync("guest", target.Page.Port, target);
                        break;
                    case "forget":
                        if (connected || Program.Test || !Program.Preview) return;
                        var remove = RoomAddress.Guest(data.Text("address"));
                        if (remove == null || remove.Plain) { Notice("请先输入要清除记录的完整局域网 HTTPS 地址。"); return; }
                        if (Confirm("清除此地址的证书、本机授权和访客偏好？",
                            remove.Origin + "\n\n下次连接需要重新核对证书和配对。仅删除此电脑的记录，如要撤销服务器上的授权，请先在房间内取消记住。")) {
                            Notice(new HostTrust(remove.Origin).Clear() ? "已清除该地址的本机信任和设备授权。" : "本机没有该地址的记录。");
                        }
                        break;
                    case "leave":
                        if (connected && ConfirmStop()) { await DisconnectAsync(); Home(); }
                        break;
                    case "settings": ShowSettings(); break;
                    case "refresh": RefreshDevices(); break;
                    case "back":
                        StopCalibration();
                        if (connected) ShowRoom(); else Home();
                        break;
                    case "save":
                        var next = AudioSettings.Parse(data, data.Flag("enabled") ? devices : null);
                        next.Save(settingsPath);
                        StopCalibration();
                        settings = next;
                        if (bridge != null) await bridge.ConfigureAsync(next);
                        Status();
                        Post(new { type = "saved", settings });
                        break;
                    case "test":
                        if (calibration != null) StopCalibration();
                        else StartCalibration(AudioSettings.Parse(data, devices));
                        break;
                    case "pause": case "play": bridge?.Action(task); break;
                    case "bluetooth": case "sound":
                        if (!Program.Test) OpenSystemSettings(task);
                        break;
                }
            } catch (ArgumentException error) { Notice(error.Message); }
            catch (Exception error) {
                Program.Log("dashboard command failed " + error.GetType().Name);
                Notice("操作未完成，请检查音箱连接、Windows 设置或目录权限。");
            }
        }
        void OpenSystemSettings(string task) {
            string url = task == "bluetooth" ? "ms-settings:bluetooth" : "ms-settings:sound";
            using var process = Process.Start(new ProcessStartInfo(url) { UseShellExecute = true });
        }
        bool Confirm(string title, string text) => Confirm(title, text, MessageBoxIcon.Question);
        bool Confirm(string title, string text, MessageBoxIcon icon) {
            if (closing || confirming) return false;
            confirming = true;
            var current = dashboard;
            int attempt = epoch;
            try {
                var result = MessageBox.Show(this, text, title, MessageBoxButtons.YesNo,
                    icon, MessageBoxDefaultButton.Button2);
                return result == DialogResult.Yes && !closing && current == dashboard && epoch == attempt;
            } finally { confirming = false; }
        }
        bool ConfirmStop() => Program.Test || (host != null
            ? Confirm("关闭本机房间？", "其他设备会断开，尚未保存的临时文件和共享内容将被清空。")
            : Confirm("断开此电脑？", "本机的播放、投屏和传输会停止。其他设备可继续留在房间。"));

        async Task EnterAsync(string kind, int chosen, RoomAddress target) {
            int attempt = ++epoch;
            Program.Log("session start " + kind + " attempt=" + attempt);
            busy = true;
            mode = kind;
            port = chosen;
            StopCalibration();
            Post(new { type = "busy", text = kind == "guest" ? "正在验证房间地址…" : kind == "https" ? "正在准备 HTTPS 房间，首次生成证书需要几秒钟…" : "正在启动本机房间…" });
            try {
                if (kind != "guest") {
                    if (host == null) {
                        var owned = new NodeRoom(Program.Home, chosen);
                        host = owned;
                        owned.Exited += () => Dispatch(async () => {
                            if (host != owned || !connected || disconnecting) return;
                            await DisconnectAsync();
                            Home("本机房间意外停止，请检查端口和系统资源后重试。");
                        });
                        hostStart = owned.StartAsync(chosen, kind);
                    }
                    // A browser failure can precede the local address being printed.
                    // The replacement view awaits the same process and startup task.
                    target = await hostStart;
                    if (attempt != epoch) return;
                    Program.Log("local console ready");
                }
                if (attempt != epoch) return;
                var originalOrigin = target.Origin;
                if (Program.Preview && kind == "guest" && !target.Plain) {
                    var channel = gateway = new GuestGateway(target.Page);
                    channel.Failed += message => Dispatch(async () => {
                        if (gateway != channel || attempt != epoch || disconnecting || closing) return;
                        await DisconnectAsync();
                        Home(message);
                    });
                    await channel.StartAsync((title, body) => Confirm(title, body, MessageBoxIcon.Warning));
                    if (attempt != epoch) return;
                    target = channel.Room;
                } else await target.CheckAsync();
                if (attempt != epoch) return;
                address = target;
                Program.Log("session verified");
                var view = Browser.Create(false);
                room = view;
                Controls.Add(room);
                LayoutBrowser();
                var creating = view.EnsureCoreWebView2Async(environment);
                if (Program.Test && beforeRoomReady != null) await beforeRoomReady(view);
                await creating;
                if (attempt != epoch) return;
                Program.Log("session WebView2 ready");
                var core = view.CoreWebView2;
                gateway?.Attach(core);
                Browser.Restrict(view, target, Notice, _ => QueueRecovery(view),
                    () => Dispatch(() => { if (view == room && attempt == epoch) OpenGuest(); }));
                void SendAudio(string json) {
                    if (view != room || attempt != epoch) return;
                    try { if (target.PageAllowed(core.Source)) core.PostWebMessageAsJson(json); }
                    catch (Exception error) when (Browser.IsUnavailable(error)) { QueueRecovery(view); }
                }
                var audio = new AudioBridge(settings, factory, Dispatch, SendAudio, Program.Log,
                    () => Dispatch(() => { if (compact && room == view) ShowSettings(); }), Notice);
                audio.UpstreamOrigin = gateway?.Upstream;
                if (Program.AppAudio && !Program.Test && Environment.OSVersion.Version.Build >= 20348)
                    audio.Apps = new AppAudioBridge(this, originalOrigin, Dispatch, SendAudio, Notice);
                bridge = audio;
                audio.Changed += Status;
                core.WebMessageReceived += (s, args) => {
                    if (view != room || attempt != epoch) return;
                    try {
                        if (target.PageAllowed(args.Source) && target.PageAllowed(core.Source))
                            audio.Receive(args.TryGetWebMessageAsString());
                    } catch (ArgumentException) { }
                    catch (Exception error) when (Browser.IsUnavailable(error)) { QueueRecovery(view); }
                };
                core.NavigationStarting += (s, args) => {
                    if (view == room && attempt == epoch && !args.Cancel && target.PageAllowed(args.Uri)) audio.Reset();
                };
                string preload = null;
                if (Program.Preview && (target.Local || gateway != null)) {
                    audio.Preferences = gateway?.OpenPreferences() ?? new HostPreferences(kind, chosen);
                    preload = await core.AddScriptToExecuteOnDocumentCreatedAsync(audio.Preferences.RestoreScript(target));
                    if (attempt != epoch) return;
                }
                await Browser.LoadAsync(view, target);
                if (attempt != epoch) return;
                // Further reloads already have current localStorage. Do not
                // reapply the original values after user edits in this view.
                if (preload != null) core.RemoveScriptToExecuteOnDocumentCreated(preload);
                if (host != null && host.ExitCode != -1) throw new InvalidOperationException("房间未能持续运行，请重试。");
                caption = kind == "guest" ? "接收端  ·  " + originalOrigin : kind == "local" ? "本机体验  ·  " + port : "本机房间  ·  " + kind.ToUpperInvariant() + "  " + port;
                Text = "邻享 Nearcast    " + caption;
                busy = false;
                connected = true;
                ShowRoom();
                Program.Log("session ready " + kind);
            } catch (Exception error) {
                if (attempt != epoch) {
                    Program.Log("session cancelled " + error.GetType().Name);
                    return;
                }
                if (room != null && Browser.IsUnavailable(error) && (host == null || host.ExitCode == -1)) {
                    if (recovering) throw;
                    await TryRecoverBrowserAsync(room);
                    return;
                }
                Program.Log("start failed " + error.GetType().Name + " HRESULT=" + error.HResult.ToString("X"));
                await DisconnectAsync();
                Home(Explain(error));
                if (Program.Test) throw;
            }
        }

        static string Explain(Exception error) {
            if (error is WebException web) {
                if (web.Status == WebExceptionStatus.TrustFailure || web.Status == WebExceptionStatus.SecureChannelFailure)
                    return "无法验证主机的 HTTPS 证书。请与主机核对证书指纹、地址和系统时间，确认 Windows 已信任该证书。";
                return "未能连接邻享房间。请核对主机地址、端口、协议、同一 Wi-Fi 和 Windows 防火墙。";
            }
            if (error is InvalidDataException || error is TimeoutException || error is FileNotFoundException || error is InvalidOperationException)
                return error.Message;
            if (error is IOException) return "这个端口可能正被另一个邻享房间使用。请换用其他端口，并检查本机目录权限。";
            return "操作未完成。请检查运行包、端口和 WebView2 Runtime。";
        }
        async void OpenGuest() {
            if (guest != null) { guest.Activate(); return; }
            if (address?.Local != true || !connected) return;
            var target = address.LocalGuest();
            var page = Browser.Create(false);
            var window = new Form { Text = "邻享 · 本机访客预览", StartPosition = FormStartPosition.CenterParent,
                Icon = Icon, Size = new Size(ScaleValue(920), ScaleValue(740)) };
            if (Program.Test) {
                window.ShowInTaskbar = false;
                window.StartPosition = FormStartPosition.Manual;
                window.Location = Location;
            }
            guest = window;
            page.Dock = DockStyle.Fill;
            window.Controls.Add(page);
            window.FormClosed += (s, e) => { if (guest == window) guest = null; };
            window.Show(this);
            try {
                await page.EnsureCoreWebView2Async(environment);
                if (guest != window) return;
                Browser.Restrict(page, target, Notice, Notice);
                page.CoreWebView2.Settings.IsWebMessageEnabled = false;
                await Browser.LoadAsync(page, target);
            } catch (Exception) {
                if (guest == window) { window.Close(); Notice("无法打开本机访客预览。"); }
            }
        }

        void StartCalibration(AudioSettings setup) {
            calibration = new AudioBus(setup, factory, (bus, ok) => Dispatch(async () => {
                if (bus != calibration) return;
                if (!ok) { StopCalibration(); Notice("试听失败，请检查设备是否仍连接，或刷新音箱列表。"); return; }
                bus.Timeline.Calibration(Clock.Milliseconds, setup.Lead);
                await Task.Delay(setup.Lead + setup.Tail + 710);
                if (calibration == bus) StopCalibration();
            }), (bus, count) => Dispatch(() => {
                if (bus == calibration) Notice("试听仅覆盖 " + count + " 台已连接的音箱，请检查其他设备。");
            }));
            calibration.Start();
            Status();
        }
        void StopCalibration() {
            if (calibration == null) return;
            var current = calibration;
            calibration = null;
            current.Dispose();
            Status();
        }
        Task DisconnectAsync() {
            // The dashboard, a failing room and the closing window may request
            // the same teardown. They must all wait for the owned host to exit.
            if (disconnecting) return shutdown.Task;
            var done = shutdown = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
            _ = CompleteDisconnectAsync(done);
            return done.Task;
        }
        async Task CompleteDisconnectAsync(TaskCompletionSource<bool> done) {
            try {
                await ReleaseRoomAsync();
                done.TrySetResult(true);
            } catch (Exception error) { done.TrySetException(error); }
            finally {
                shutdown = null;
                if (closing && !allowClose) { allowClose = true; Dispatch(Close); }
            }
        }
        static void Cleanup(string name, Action action) {
            try { action(); }
            catch (Exception error) { Program.Log(name + " failed " + error.GetType().Name); }
        }
        void ReleaseViews() {
            connected = compact = busy = false;
            var preview = guest;
            var audio = bridge;
            var old = room;
            guest = null;
            bridge = null;
            room = null;
            address = null;
            Cleanup("calibration", StopCalibration);
            if (preview != null) Cleanup("preview", preview.Close);
            if (audio != null) {
                audio.Changed -= Status;
                Cleanup("audio", audio.Dispose);
            }
            if (old != null) {
                Cleanup("room detach", () => Controls.Remove(old));
                Cleanup("room dispose", old.Dispose);
            }
            Cleanup("layout", LayoutBrowser);
        }
        async Task ReleaseRoomAsync() {
            Program.Log("session disconnect attempt=" + epoch + " busy=" + busy);
            ++epoch;
            var owned = host;
            var tunnel = gateway;
            gateway = null;
            host = null;
            hostStart = null;
            try {
                if (tunnel != null) {
                    // Flush while this process still holds the origin lease.
                    if (bridge?.Preferences != null) {
                        Cleanup("guest preferences", bridge.Preferences.Dispose);
                        bridge.Preferences = null;
                    }
                    try { await tunnel.StopAsync(); }
                    catch (Exception error) { Program.Log("guest stop failed " + error.GetType().Name); }
                }
                ReleaseViews();
                if (owned != null) Post(new { type = "busy", text = "正在关闭本机房间并清理临时共享内容…" });
            } finally {
                if (owned != null) {
                    try {
                        await owned.StopAsync();
                        Program.Log("owned host exited code=" + owned.ExitCode);
                    } catch (Exception error) { Program.Log("stop failed " + error.GetType().Name); }
                }
            }
        }
        async void ClosingWindow(object sender, FormClosingEventArgs e) {
            if (allowClose) return;
            Program.Log("window closing " + e.CloseReason);
            e.Cancel = true;
            if (closing) return;
            if ((host != null || connected) && e.CloseReason == CloseReason.UserClosing && !ConfirmStop()) return;
            closing = true;
            if (!disconnecting) await DisconnectAsync();
        }
    }
}
