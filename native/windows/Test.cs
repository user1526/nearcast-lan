using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace Nearcast {
    // A test-only sink. There is deliberately no path from --self-test to
    // audio device enumeration, WASAPI activation or the Windows settings UI.
    static class TestDevices {
        internal static readonly HashSet<string> Heard = new HashSet<string>();
        internal static readonly Dictionary<string, long> FirstSample = new Dictionary<string, long>();
        internal static int OpenCount;
        internal static int Downloads;
        internal static List<Endpoint> List() => new List<Endpoint> {
            new Endpoint("fake-1", "桌面音箱 · 左", true), new Endpoint("fake-2", "桌面音箱 · 右", false),
            new Endpoint("fake-3", "蓝牙音箱 · 后左", false), new Endpoint("fake-4", "蓝牙音箱 · 后右", false)
        };
        internal static IOutput Open(Route route) {
            if (!Program.Test || route.key == "absent") throw new InvalidOperationException();
            return new FakeOutput(route);
        }
        // An unmanaged staging buffer exercises the production WASAPI writer
        // without activating a Windows audio endpoint or a physical peripheral.
        internal sealed class MemoryClient : IAudioClient, IAudioRenderClient, IDisposable {
            readonly IntPtr storage = Marshal.AllocHGlobal(Timeline.Bytes);
            internal bool initialized, running, stopped, reset, primed;
            internal uint padding, written;
            internal short First => Marshal.ReadInt16(storage);
            internal short Second => Marshal.ReadInt16(storage, 2);
            public void Initialize(int shareMode, uint flags, long duration, long period, ref WaveFormat format, IntPtr session) {
                initialized = shareMode == 0 && (flags & 0x00040000) != 0 && (flags & 0x80000000) != 0 &&
                    period == 0 && format.tag == 1 && format.rate == 48000 && format.channels == 2 &&
                    format.extra == 0 && format.bits == 16 && format.align == 4 && format.bytesPerSecond == 192000;
            }
            public void GetBufferSize(out uint frames) { frames = 2600; }
            public void GetCurrentPadding(out uint frames) { frames = padding; }
            public void GetStreamLatency(out long latency) { latency = 0; }
            public void GetDevicePeriod(out long normal, out long minimum) { normal = minimum = 100000; }
            public void IsFormatSupported(int mode, IntPtr format, IntPtr closest) => throw new NotSupportedException();
            public void GetMixFormat(out IntPtr format) => throw new NotSupportedException();
            public void Start() { running = true; }
            public void Stop() { running = false; stopped = true; }
            public void Reset() { reset = true; }
            public void SetEventHandle(IntPtr handle) { if (handle == IntPtr.Zero) throw new ArgumentException(); }
            public void GetService(ref Guid id, out object service) {
                if (id != typeof(IAudioRenderClient).GUID) throw new ArgumentException();
                service = this;
            }
            public void GetBuffer(uint frames, out IntPtr data) {
                if (frames > Timeline.Frames) throw new ArgumentException();
                data = storage;
            }
            public void ReleaseBuffer(uint frames, uint flags) {
                if (flags == 2) primed = frames == Timeline.Frames;
                else written = frames;
            }
            public void Dispose() => Marshal.FreeHGlobal(storage);
        }
        sealed class FakeOutput : IOutput {
            readonly Route route;
            readonly AutoResetEvent ready = new AutoResetEvent(false);
            readonly Timer tick;
            readonly short[] buffer = new short[960];
            public WaitHandle Ready => ready;
            internal FakeOutput(Route route) {
                this.route = route;
                Interlocked.Increment(ref OpenCount);
                tick = new Timer(_ => {
                    try { ready.Set(); } catch (ObjectDisposedException) { }
                }, null, 1, 9);
            }
            public void Write(Timeline timeline) {
                var at = Clock.Frame;
                timeline.Fill(route, at, buffer, 480);
                int sample = Array.FindIndex(buffer, value => value != 0);
                if (sample >= 0) lock (Heard) {
                    if (Heard.Add(route.key)) FirstSample[route.key] = at + sample / 2;
                }
            }
            public void Dispose() {
                tick.Dispose();
                ready.Dispose();
                Interlocked.Decrement(ref OpenCount);
            }
        }
    }

    sealed partial class MainWindow {
        static void Verify(bool condition, string check) {
            Program.Log((condition ? "ok " : "FAILED ") + check);
            if (!condition) throw new InvalidOperationException("Self-test failed");
        }
        static async Task Until(Func<bool> condition, string check, int timeout = 4500) {
            var watch = Stopwatch.StartNew();
            while (!condition() && watch.ElapsedMilliseconds < timeout) await Task.Delay(30);
            Verify(condition(), check);
        }
        static async Task Dom(WebView2 view, string expression, string check) {
            var watch = Stopwatch.StartNew();
            bool ok;
            do {
                ok = await view.ExecuteScriptAsync("!!(" + expression + ")") == "true";
                if (!ok) await Task.Delay(50);
            } while (!ok && watch.ElapsedMilliseconds < 8500);
            Verify(ok, check);
        }
        static async Task ImageAsync(WebView2 view, string name) {
            await Task.Delay(220);
            using var file = File.Create(Path.Combine(Program.Home, name + ".png"));
            await view.CoreWebView2.CapturePreviewAsync(CoreWebView2CapturePreviewImageFormat.Png, file);
        }
        static int FreePort() {
            while (true) {
                var probe = new TcpListener(IPAddress.Loopback, 0);
                probe.Start();
                int number = ((IPEndPoint)probe.LocalEndpoint).Port;
                probe.Stop();
                if (RoomAddress.ValidHostPort(number)) return number;
            }
        }

        static void PolicyChecks() {
            var address = RoomAddress.Guest("https://192.168.1.8:4777");
            Verify(address != null && address.Page.Query == "?join=1" &&
                RoomAddress.Guest("10.0.1.2:4888#screen")?.Page.Port == 4888 &&
                RoomAddress.Guest("http://172.31.255.14:4777")?.Plain == true &&
                RoomAddress.Guest("169.254.22.3")?.Page.Port == 4777, "private IPv4 guest addresses");
            foreach (var invalid in new[] {
                "https://8.8.8.8:4777", "http://localhost:4777/", "127.0.0.1", "http://192.168.1.2@10.0.0.3",
                "https://10.0.0.1:4777/path", "http://0xc0.168.1.1", "172.32.0.8", "172.15.255.255",
                "10.0.0.2:6667", "http://10.1.2.3\\@user", "http://[::1]", "file:///C:/", "10.01.1.2",
                "https://10.0.0.1:99999", "https://10.0.0.1/?x=1", "http://192.168.1.1:4777/?join=1&redirect=x"
            }) if (RoomAddress.Guest(invalid) != null) throw new InvalidOperationException("bad guest address accepted");
            Verify(!address.PageAllowed("https://192.168.1.8:4777/api/info") &&
                !address.RequestAllowed("https://192.168.1.9:4777/api/info") &&
                !address.RequestAllowed("http://192.168.1.8:4777/app.js") &&
                !address.RequestAllowed("wss://192.168.1.8:4777/other") &&
                !address.RequestAllowed("file:///C:/") && !address.Download("blob:https://192.168.1.9:4777/abc") &&
                !address.PageAllowed(address.Origin + "/") && address.RequestAllowed("wss://192.168.1.8:4777/ws") && address.RequestAllowed(address.Origin + "/api/info") &&
                address.PageAllowed(address.Origin + "/?join=1#audio"), "rejected public, malformed, scheme, origin and navigation changes");
            Verify(RoomAddress.FromConsole("  邻享 Nearcast  ·  主机控制台  http://127.0.0.1:53344")?.Page.Port == 53344 &&
                RoomAddress.FromConsole("  同网设备加入  http://127.0.0.1:4777") == null &&
                RoomAddress.FromConsole("  邻享 Nearcast  ·  主机控制台  http://10.0.0.2:4777") == null, "only owned loopback console accepted");
            Verify((RoomAddress.Guest("192.168.1.8#cinema") != null) == Program.Cinema &&
                address.PageAllowed(address.Origin + "/?join=1#cinema") == Program.Cinema &&
                !address.PageAllowed(address.Origin + "/?join=1#cinema/other"), "edition-specific cinema fragment");
            Verify(Messages.Read("{") == null && Messages.Read("{\"__type\":\"fake\"}") == null &&
                Messages.Read(new string('X', 40000)) == null, "bounded message decoder");
        }
        static byte[] Samples(short left = 20000, short right = -10000) {
            var input = new short[Timeline.Frames * 2];
            for (int i = 0; i < input.Length; i += 2) { input[i] = left; input[i + 1] = right; }
            var bytes = new byte[Timeline.Bytes];
            Buffer.BlockCopy(input, 0, bytes, 0, bytes.Length);
            return bytes;
        }
        static void MovieClockChecks() {
            const long epoch = 1750000000000L;
            var settings = new AudioSettings(true, new Route("a", "early", "stereo", 100, -1000),
                new Route("b", "normal", "stereo", 100, 0), new Route("c", "late", "stereo", 100, 1000)).ForCinema();
            var movie = new Timeline(settings.Cinema);
            var stereo = settings.routes[1];
            byte[] a = Samples(), b = Samples(-10000, 20000);
            var buffer = new short[(Timeline.Frames + 17) * 2];
            var ramp = new byte[Timeline.Bytes];
            for (int i = 0; i < Timeline.Frames; i++) {
                buffer[2 * i] = (short)(100 + 16 * i);
                buffer[2 * i + 1] = (short)(-200 - 12 * i);
            }
            Buffer.BlockCopy(buffer, 0, ramp, 0, ramp.Length);
            foreach (int sign in new[] { -1, 1 }) {
                movie.Flush(true);
                // Five minutes at +/-100 ppm, with packet PTS rounded to ms.
                // Alternating stereo values identify each boundary independently
                // of which endpoint is reading from the shared queue.
                int worst = 0;
                for (int i = 0; i < 7500; i++) {
                    long due = epoch + 1450 + 40 * i + sign * ((i + 125) / 250);
                    if (!movie.Add(i, due, i % 2 == 0 ? a : b, due - 1450) || movie.Count > 80)
                        throw new InvalidOperationException("Movie queue at packet " + i);
                    foreach (var route in settings.routes) {
                        int n = i - 36 - route.delay / 40;
                        if (n < 1) continue;
                        long expected = (epoch + 1450 + 40 * n + route.delay) * 48 + sign * ((48 * n + 125) / 250);
                        movie.Fill(route, expected - 96, buffer, 192);
                        int edge = -1;
                        int left = n % 2 == 0 ? 20000 : -10000, right = n % 2 == 0 ? -10000 : 20000;
                        for (int j = 0; j < 192; j++) {
                            int l = buffer[2 * j], r = buffer[2 * j + 1];
                            if (l == left && r == right) {
                                if (edge < 0) edge = j;
                            } else if (edge >= 0 || l != right || r != left)
                                throw new InvalidOperationException("Movie gap or stereo discontinuity at packet " + n);
                        }
                        worst = Math.Max(worst, Math.Abs(edge - 96));
                    }
                }
                Verify(worst <= 48, "movie " + (sign * 100) + " ppm over 300 s, max edge error " + worst +
                    " frames on -1000/0/+1000 ms routes");

                // A larger clock step reaches the rate limit. Check every
                // interpolated stereo pair and the first frame of the next block.
                movie.Flush(true);
                int span = Timeline.Frames + sign * 16;
                Verify(movie.Add(0, epoch, a, epoch) && movie.Add(1, epoch + 40 + sign * 20, ramp, epoch) &&
                    movie.Add(2, epoch + 80 + sign * 20, b, epoch), "movie clock step");
                movie.Fill(stereo, (epoch + 40) * 48, buffer, span + 1);
                for (int j = 0; j < span; j++) {
                    int position = j * (Timeline.Frames - 1);
                    if (buffer[2 * j] != 100 + 16 * position / (span - 1) ||
                        buffer[2 * j + 1] != -200 - 12 * position / (span - 1))
                        throw new InvalidOperationException("Movie stereo interpolation at frame " + j);
                }
                Verify(buffer[2 * span] == -10000 && buffer[2 * span + 1] == 20000,
                    "movie stereo ramp across a " + span + "-frame packet");

                movie.Flush(true);
                long firstAt = epoch + sign;
                Verify(movie.Add(0, firstAt, a, epoch) && movie.Add(2, firstAt + 80, b, epoch),
                    "movie calibration followed by a missing packet");
                movie.Fill(stereo, firstAt * 48 - 1, buffer, 2);
                Verify(buffer[0] == 0 && buffer[2] == 20000, "movie seek preserves " + sign + " ms adjustment");
                movie.Fill(stereo, (firstAt + 40) * 48, buffer, Timeline.Frames);
                Verify(buffer.Take(Timeline.Frames * 2).All(s => s == 0), "movie gap remains silent");
                movie.Fill(stereo, (firstAt + 80) * 48, buffer, 1);
                Verify(buffer[0] == -10000 && buffer[1] == 20000, "movie resumes at the original PTS");
            }
        }
        static void MixerChecks() {
            var timeline = new Timeline();
            long now = Clock.Milliseconds, at = now + 200;
            var source = Samples();
            Verify(timeline.Add(0, at, source, now) && timeline.Add(1, at + 44, source, now) &&
                !timeline.Add(1, at + 40, source, now) && !timeline.Add(2, now - 321, source, now) &&
                !timeline.Add(3, now + 2000, source, now) && !timeline.Add(4, at, new byte[2], now), "timestamp, reorder and frame-size checks");
            void CheckRole(string role, int delay, int left, int right) {
                var route = new Route("a", "test", role, 80, delay);
                var output = new short[8];
                long first = (at + delay + (role.StartsWith("rear") ? 15L : 0L)) * 48;
                timeline.Fill(route, first - 1, output, 4);
                Verify(output[0] == 0 && output[1] == 0 && output[2] == left && output[3] == right, role + " gain and start frame");
                timeline.Fill(route, first + Timeline.Frames - 2, output, 4);
                Verify(output[6] == left && output[7] == right, role + " contiguous boundary");
            }
            CheckRole("stereo", 1000, 16000, -8000);
            CheckRole("mono", -1000, 4000, 4000);
            CheckRole("left", 50, 16000, 16000);
            CheckRole("right", -50, -8000, -8000);
            CheckRole("rear-left", 0, 8400, 8400);
            CheckRole("rear-right", 0, -8400, -8400);
            timeline.Flush();
            var stereo = new Route("a", "test", "stereo", 100, 0);
            var edge = new short[] { 1, 1, 1, 1 };
            timeline.Fill(stereo, at * 48, edge, 2);
            Verify(timeline.Count == 0 && edge.All(s => s == 0) && !timeline.Add(1, at + 40, source, now),
                "flush silences queued PCM and still rejects a repeated sequence");
            Verify(timeline.Add(2, at + 88, source, now), "next PCM accepted without reopening the bus");
            timeline.Fill(stereo, (at + 80) * 48 - 1, edge, 2);
            Verify(edge[0] == 0 && edge[1] == 0 && edge[2] == 20000 && edge[3] == -10000,
                "flush keeps the next sample boundary through sender jitter");
            for (int i = 3; i < 500; i++) timeline.Add(i, at + i * 40, source, now + i * 40);
            Verify(timeline.Count <= 40, "bounded queue after simulated 20 seconds");
            var cursor = new FrameCursor();
            Verify(cursor.Advance(5000, 480, false) == 5000 && cursor.Advance(5482, 480, false) == 5480 &&
                cursor.Advance(9400, 480, false) == 9400, "clock jitter and underrun recovery");
            var max = new AudioSettings(true, new Route("a", "test", "left", 42, -1000));
            Verify(max.Lead == 1200 && AudioSettings.Default.Lead == 200, "pre-roll limits");
            if (Program.Cinema) {
                MovieClockChecks();
                var stereoPair = new AudioSettings(true,
                    new Route("a", "L", "rear-left", 80, 0), new Route("b", "R", "rear-right", 80, 0)).ForCinema();
                var movie = new Timeline(stereoPair.Cinema);
                var left = stereoPair.routes[0];
                var right = stereoPair.routes[1];
                Verify(left.role == "left" && right.role == "right" && left.volume == 80, "cinema rear routes preserve dual mono");
                var buffer = new short[Timeline.Frames * 2];
                long first = now + 1500;
                Verify(movie.Add(5, first, source, now), "cinema accepts PCM 1500 ms ahead");
                movie.Fill(left, first * 48, buffer, 1);
                movie.Fill(right, first * 48, buffer, 1);
                movie.RoomGain = 0.5f;
                movie.Fill(left, first * 48 + 1, buffer, 480);
                Verify(buffer[0] > 15900 && Math.Abs(buffer[958] - 12000) <= 1, "queued PCM ramps on the left output clock");
                movie.Fill(right, first * 48 + 1, buffer, 960);
                Verify(buffer[0] < -7900 && buffer[1918] == -4000, "right endpoint ramps independently and only once");
                movie.Fill(left, first * 48 + 481, buffer, 500);
                Verify(buffer[998] == 8000 && buffer[999] == 8000, "room and route gains multiply exactly once");
                movie.Flush(true);
                Verify(movie.Add(0, first + 57, source, now), "cinema seek resets sequence");
                movie.Fill(left, (first + 57) * 48 - 1, buffer, 2);
                Verify(buffer[0] == 0 && buffer[2] == 8000, "cinema seek uses the new timestamp and retains gain");
                movie.Flush(true);
                Verify(!movie.Add(0, now - 1000, source, now) && movie.Add(0, now - 1000, source, now, 1000),
                    "only delayed cinema outputs may refill their unplayed past PTS");
                movie.Fill(new Route("d", "delayed", "stereo", 100, 1000), now * 48, buffer, 1);
                Verify(buffer[0] == 10000 && buffer[1] == -5000, "positive delay survives calibration requeue");
            }
            try {
                new AudioSettings(true, new Route("a", "test", "left", 100, 0), new Route("a", "test", "right", 100, 0));
                Verify(false, "duplicate device rejected");
            } catch (ArgumentException) { Verify(true, "duplicate device rejected"); }
        }

        static void WasapiChecks() {
            Verify(Marshal.SizeOf(typeof(WaveFormat)) == 18 && Marshal.SizeOf(typeof(PropVariant)) == 24 &&
                Marshal.SizeOf(typeof(PropertyKey)) == 20 && IntPtr.Size == 8, "x64 audio ABI structure sizes");
            var route = new Route("test", "simulator", "stereo", 80, 0);
            using var client = new TestDevices.MemoryClient();
            using (var output = new WasapiOutput(route, client)) {
                Verify(client.initialized && client.running && client.primed, "shared render format and silent priming");
                var queue = new Timeline();
                var now = Clock.Milliseconds;
                var bytes = Samples();
                for (int seq = 0; seq < 10; seq++) queue.Add(seq, now + seq * 40, bytes, now);
                client.padding = 720;
                output.Write(queue);
                Verify(client.written == 1200 && client.First == 16000 && client.Second == -8000, "padding-aware WASAPI sample copy to memory");
                client.padding = 1920;
                client.written = 0;
                output.Write(queue);
                Verify(client.written == 0, "hardware buffer bound respected");
            }
            Verify(client.stopped && client.reset && !client.running, "WASAPI stop and reset");
        }

        async Task AppOutputChecks() {
            long time = 0;
            var replies = new List<Dictionary<string, object>>();
            void Send(string json) => replies.Add(Messages.Read(json));
            using var audio = new AudioBridge(AudioSettings.Default, TestDevices.Open, Dispatch, Send,
                Program.Log, () => { }, _ => { });
            var apps = audio.Apps = new AppAudioBridge(this, "local", action => action(), Send, _ => { });
            audio.Receive(Messages.Json(new { v = 1, type = "hello" }));
            foreach (string name in new[] { "live", "playlist" })
                audio.Receive(Messages.Json(new { v = 1, type = "open", id = name, rate = 48000, channels = 2 }));
            await Until(() => audio.Active == 2, "mock live and playlist buses opened for process-return checks");
            string pcm = Convert.ToBase64String(new byte[Timeline.Bytes]);
            void Submit(string id, int seq) => audio.Receive(Messages.Json(new {
                v = 1, type = "pcm", id, seq, at = Clock.Milliseconds + 200, pcm
            }));
            AppRun Start() {
                string id = Guid.NewGuid().ToString("D");
                var worker = apps.Simulate(id, () => time);
                worker.Frame(Samples());
                if (replies.Last().Text("pcm") != pcm) throw new InvalidOperationException();
                audio.Receive(Messages.Json(new { v = 1, type = "appAck", id, seq = 1 }));
                audio.Receive(Messages.Json(new { v = 1, type = "appMonitor", id, active = true }));
                return worker;
            }
            Submit("live", 1);
            var run = Start();
            Submit("playlist", 1);
            Submit("live", 1); // duplicate, must not satisfy the live-output requirement
            Verify(!run.Monitoring && audio.Accepted == 2 && audio.Dropped == 1,
                "active sink, prior PCM, playlist and dropped live packets cannot authorize attenuation");
            Submit("live", 2);
            Verify(run.Monitoring, "fresh accepted live Timeline packet authorizes monitoring");
            time = 2499;
            Submit("playlist", 2);
            Submit("live", 2);
            run.CheckOutput();
            time++;
            Submit("live", 3);
            bool expired = false;
            try { run.CheckOutput(); } catch (AppAudioFailure) { expired = true; }
            Verify(expired, "late live packet cannot revive a 2500 ms output outage");
            audio.Receive(Messages.Json(new { v = 1, type = "close", id = "live" }));
            Verify(run.Cancelled && replies.Last().Text("type") == "appEnded", "closing the live bus stops synchronous source");
            bool locked = false;
            try { Start(); } catch (InvalidOperationException) { locked = true; }
            Verify(locked, "cancelled worker blocks a new picker until its guard and level are released");
            apps.Finish(run, "");
            run = Start();
            await audio.ConfigureAsync(new AudioSettings(false, AudioSettings.Default.routes));
            Verify(run.Cancelled && replies.Count(r => r.Text("type") == "appEnded") == 2,
                "changing output stops takeover and reports exactly one end per source");
            apps.Finish(run, "");
            run = Start();
            time += 3000;
            run.CheckOutput();
            Verify(run.Monitoring && !run.NativeRequested, "disabled group allows Web Audio return without native packets");
            audio.Receive(Messages.Json(new { v = 1, type = "appClose", id = run.Id }));
            apps.Finish(run, "");
            Verify(run.Cancelled && replies.Count(r => r.Text("type") == "appEnded") == 2,
                "explicit stop drops late worker completion without another appEnded");
        }

        async Task AudioChecks() {
            var replies = new List<string>();
            using var local = new AudioBridge(settings, TestDevices.Open, Dispatch, replies.Add, Program.Log, () => { }, _ => { });
            local.Receive("{\"v\":1,\"type\":\"hello\"}");
            Verify(replies.Count == 1 && !replies[0].Contains("fake") && Messages.Read(replies[0]).Int("outputs") == 4,
                "handshake exposes output count without device IDs");
            Verify(Messages.Read(replies[0]).Int("leadMs") == 1200 && Messages.Read(replies[0]).Int("tailMs") == 1015,
                "WebView2 gets pre-roll and tail for independent -1s/+1s front/rear routes");
            var ready = Messages.Read(replies[0]);
            Verify(ready.Flag("cinema") == Program.Cinema && ready.Flag("cinemaPcm") == Program.Cinema &&
                ready.Flag("roomGain") == Program.Cinema, "edition-specific movie and room volume capabilities");
            if (Program.Cinema) {
                local.Receive(Messages.Json(new { v = 1, type = "roomGain", seq = 5, gain = 0.5 }));
                local.Receive(Messages.Json(new { v = 1, type = "roomGain", seq = 6, gain = "1" }));
                local.Receive(Messages.Json(new { v = 1, type = "roomGain", seq = 7, gain = 1.1 }));
                local.Receive(Messages.Json(new { v = 1, type = "roomGain", seq = 0, gain = 1 }));
                Verify(replies.Count == 2 && Messages.Read(replies[1]).Text("type") == "roomGainAck" &&
                    Messages.Read(replies[1]).Int("seq") == 5, "only valid room volume acknowledged, before any output opens");
            }
            var ids = new[] { "playlist", "live", "screen" };
            foreach (var bus in ids)
                local.Receive(Messages.Json(new { v = 1, type = "open", id = bus, rate = 48000, channels = 2 }));
            await Until(() => local.Active == 3 && TestDevices.OpenCount == 12, "3 buses x 4 independent outputs");
            long at = Clock.Milliseconds + settings.Lead;
            string pcm = Convert.ToBase64String(Samples());
            void Submit(string id, int seq) =>
                local.Receive(Messages.Json(new { v = 1, type = "pcm", id, seq, at = at + 40 * seq, pcm }));
            foreach (var id in ids)
                for (int seq = 0; seq < 4; seq++) Submit(id, seq);
            Verify(local.Accepted == 12 && local.Dropped == 0, "all valid packets accepted");
            int beforeFlush = replies.Count;
            foreach (var id in ids) {
                local.Receive(Messages.Json(new { v = 1, type = "flush", id }));
                Verify(local.Active == 3 && TestDevices.OpenCount == 12 && replies.Count == beforeFlush &&
                    ids.All(key => local.Queued(key) == (id == key ? 0 : 4)),
                    "flush affects only queued " + id + " PCM without reopening any output");
                Submit(id, 3);
                for (int seq = 4; seq < 8; seq++) Submit(id, seq);
            }
            Verify(local.Accepted == 24 && local.Dropped == 3 && ids.All(id => local.Queued(id) == 4),
                "all three buses resume at the next sequence and reject stale samples");
            if (Program.Cinema) {
                local.Receive(Messages.Json(new { v = 1, type = "open", id = "cinema", rate = 48000, channels = 2 }));
                await Until(() => local.Active == 4 && TestDevices.OpenCount == 16, "separate cinema output group");
                Submit("cinema", 0);
                local.Receive(Messages.Json(new { v = 1, type = "flush", id = "cinema" }));
                Submit("cinema", 0);
                Verify(local.Accepted == 26 && local.Queued("cinema") == 1 && ids.All(id => local.Queued(id) == 4),
                    "cinema seek reschedules independently of live, playlist and screen");
                local.Receive(Messages.Json(new { v = 1, type = "roomGain", seq = 8, gain = 1 }));
                Verify(Messages.Read(replies.Last()).Int("seq") == 8 && TestDevices.OpenCount == 16,
                    "room gain acknowledged without reopening any endpoint");
                local.Receive(Messages.Json(new { v = 1, type = "close", id = "cinema" }));
            }
            await Until(() => { lock (TestDevices.Heard) return TestDevices.Heard.Count == 4; }, "four simulated devices rendered nonzero samples");
            local.Receive("{\"v\":1,\"type\":\"close\",\"id\":\"live\"}");
            Verify(local.Active == 2 && TestDevices.OpenCount == 8, "independent bus stop");
            await local.ConfigureAsync(new AudioSettings(true, new Route("absent", "offline", "left", 60, 0)));
            Verify(local.Active == 0 && TestDevices.OpenCount == 0, "group change flushes all pending samples");
            local.Receive("{\"v\":1,\"type\":\"open\",\"id\":\"playlist\",\"rate\":48000,\"channels\":2}");
            await Until(() => Messages.Read(replies.Last()).Text("type") == "error", "offline device triggers web fallback");
            await local.ConfigureAsync(new AudioSettings(true,
                new Route("absent", "offline", "left", 60, 0), new Route("fake-2", "right", "rear-right", 70, 1000)));
            Verify(Messages.Read(replies.Last()).Int("tailMs") == 1015, "trailing audio budget includes rear offset");
            local.Receive("{\"v\":1,\"type\":\"open\",\"id\":\"live\",\"rate\":48000,\"channels\":2}");
            await Until(() => local.Active == 1 && Messages.Read(replies.Last()).Text("type") == "notice", "one unavailable endpoint leaves healthy output active");
        }

        async Task SaveHostPreferencesAsync(int chosen) {
            var core = room.CoreWebView2;
            bool delivered = false;
            void Barrier(object sender, CoreWebView2WebMessageReceivedEventArgs e) {
                if (e.TryGetWebMessageAsString() == "prefs-test-done") delivered = true;
            }
            core.WebMessageReceived += Barrier;
            try {
                await room.ExecuteScriptAsync(@"(()=>{
                    const emit=(key,value)=>window.chrome.webview.postMessage(JSON.stringify({v:1,type:'preference',key,value}));
                    emit('name','客厅'); emit('volume','0.38'); emit('speaker.volume','84'); emit('speaker.role','rearLeft');
                    emit('native.playlistDelay.center','1000'); emit('native.playlistDelay','-150');
                    emit('native.liveDelay.center','5000'); emit('native.liveDelay','4650');
                    emit('native.screen.send',JSON.stringify({buffer:3000,video:-50,audio:250}));
                    emit('native.screen.watch',JSON.stringify({buffer:5000,video:50,audio:-350}));
                    emit('native.cinema.sync','-155,5000'); emit('native.cinema.sync','0,5001');
                    emit('native.cinema.role','left'); emit('native.cinema.role','rearLeft');
                    emit('native.live.fast','1'); emit('native.live.fast','true');
                    emit('native.room.limit','42'); emit('native.room.limit','101');
                    emit('native.liveDelay','5001'); emit('speaker.volume','255');
                    emit('native.screen.send',JSON.stringify({buffer:3000,video:50,audio:100,token:'forbidden'}));
                    emit('native.screen.token','forbidden'); emit('guestName','forbidden'); emit('auth','forbidden');
                    window.chrome.webview.postMessage('prefs-test-done');
                })()");
                await Until(() => delivered, "host preferences received through the WebView2 message channel");
            } finally { core.WebMessageReceived -= Barrier; }
            // Emulate a fresh browser origin. No preference exists in storage
            // until restored by a new host and bridge on the next launch.
            await room.ExecuteScriptAsync("for(const key of Object.keys(localStorage))" +
                "if(/^nearcast\\.(native\\.|speaker\\.|name$|volume$)/.test(key))localStorage.removeItem(key)");
            using var otherMode = new HostPreferences("http", chosen);
            using var otherPort = new HostPreferences("local", chosen == 4777 ? 4778 : 4777);
            foreach (var separate in new[] { otherMode, otherPort }) {
                await room.ExecuteScriptAsync(separate.RestoreScript(address));
                await Dom(room, "!localStorage.getItem('nearcast.native.liveDelay')&&!localStorage.getItem('nearcast.speaker.role')",
                    "different host mode or port cannot restore this console's preferences");
            }
        }

        async Task CheckHostPreferencesAsync() {
            if (Program.Cinema)
                await Dom(room, @"localStorage.getItem('nearcast.native.cinema.sync')==='-155,5000' &&
                    localStorage.getItem('nearcast.native.cinema.role')==='left' &&
                    localStorage.getItem('nearcast.native.live.fast')==='1' &&
                    localStorage.getItem('nearcast.native.room.limit')==='42'",
                    "fresh host restores only validated cinema, low-latency and room volume choices");
            await Dom(room, @"(()=>{
                const get=k=>localStorage.getItem('nearcast.'+k);
                const send=JSON.parse(get('native.screen.send')),watch=JSON.parse(get('native.screen.watch'));
                return get('native.playlistDelay.center')==='1000' && get('native.playlistDelay')==='-150' &&
                    get('native.liveDelay.center')==='5000' && get('native.liveDelay')==='4650' &&
                    send?.buffer===3000 && send.video===-50 && send.audio===250 &&
                    watch?.buffer===5000 && watch.video===50 && watch.audio===-350 &&
                    get('volume')==='0.38' && get('speaker.role')==='rearLeft' && get('speaker.volume')==='84' &&
                    !get('native.screen.token') && get('auth')!=='forbidden' && get('guestName')!=='forbidden'
            })()", "fresh host restores playlist/live/screen sender and viewer separately, rejects invalid fields and credentials");
        }

        Func<WebView2, Task> beforeRoomReady;
        async Task<bool> RejectsRepeatedRecoveryAsync() {
            try { await RecoverBrowserAsync(dashboard); }
            catch (InvalidOperationException error) when (error.Message.Contains("反复退出")) { return true; }
            return false;
        }
        async Task TestAsync() {
            var initialDashboard = dashboard;
            PolicyChecks();
            MixerChecks();
            WasapiChecks();
            if (Program.AppAudio) {
                AppAudioChecks.Run(Verify);
                await AppOutputChecks();
            }
            if (Program.Preview) {
                await GatewayChecks();
                // Exercise the same sequence even when the shared browser did
                // not exit on its own during the isolated HTTPS checks.
                if (lastRecovery == null) await RecoverBrowserAsync(initialDashboard);
                await Until(() => initialized && !recovering && !closing && !disconnecting,
                    "dashboard ready after HTTPS gateway checks");
                Verify(initialDashboard.IsDisposed && dashboard != initialDashboard &&
                    host == null && room == null && !busy && !connected,
                    "idle recovery replaces the dashboard without opening a room");
            }
            await Dom(dashboard, "document.querySelector('#modeHint span').textContent.length > 0", "dashboard scripts and connection hints");
            await Dom(dashboard, "document.querySelector('#hosting p').textContent.includes(" +
                Messages.Json(Program.Preview ? "房间地址、证书校验码和配对码" : "二维码和配对码") + ")",
                "host invitation instructions match the packaged edition");
            await ImageAsync(dashboard, "home");
            await dashboard.ExecuteScriptAsync("document.querySelector('#tabJoin').click()");
            await Dom(dashboard, "!document.getElementById('joining').hidden", "switch to receiver flow");
            await dashboard.ExecuteScriptAsync("document.querySelector('#settingsButton').click()");
            await Dom(dashboard, "document.querySelectorAll('.device').length===5", "desktop-only settings channel");
            await dashboard.ExecuteScriptAsync("for(const i of [1,2,3,4])document.getElementById('pick'+i).click();" +
                "document.querySelector('[data-preset=surround]').click();");
            var stepped = await dashboard.ExecuteScriptAsync(@"(()=>{
                const rows=Array.from(document.querySelectorAll('.device.selected .adjust'),el=>[...el.querySelectorAll('button')]);
                for(const buttons of rows) {
                    if(buttons.map(b=>b.textContent).join()!=='-1s,-50,0,+50,+1s')return false;
                    buttons[0].click(); if(!buttons[1].disabled || buttons[2].textContent!=='-1000')return false;
                    buttons[2].click(); buttons[4].click();
                    if(!buttons[3].disabled || buttons[2].textContent!=='+1000')return false;
                    buttons[2].click();
                }
                [0,1,3,4].forEach((index,i)=>rows[i][index].click());
                return rows.map(buttons=>buttons[2].textContent).join()==='-1000,-50,+50,+1000'
            })()");
            Verify(stepped == "true", "four independent output controls: ±1 s, ±50 ms, reset and bounds");
            await dashboard.ExecuteScriptAsync("document.querySelector('#save').click()");
            await Until(() => settings.routes.Length == 4, "four-output preset applied");
            await Dom(dashboard, "document.getElementById('saveState').classList.contains('on')", "configuration acknowledged");
            var restored = AudioSettings.Load(settingsPath);
            Verify(restored.routes.Last().role == "rear-right" &&
                restored.routes.Select(r => r.delay).SequenceEqual(new[] {-1000, -50, 50, 1000}),
                "per-device physical delays persist independently");
            await ImageAsync(dashboard, "outputs");
            await dashboard.ExecuteScriptAsync("document.querySelector('#backButton').click()");
            await Dom(dashboard, "!document.getElementById('home').hidden", "return to launcher");
            await AudioChecks();
            await ConflictCheck();

            var priorRecovery = lastRecovery;
            int chosen = FreePort();
            var opening = EnterAsync("local", chosen, null);
            var firstStop = DisconnectAsync();
            await DisconnectAsync();
            Verify(firstStop.IsCompleted && host == null && room == null && !busy && !disconnecting,
                "immediate cancel releases staging and simultaneous stop waits");
            await firstStop;
            await opening;
            NodeRoom cancelledHost = null;
            beforeRoomReady = async view => {
                beforeRoomReady = null;
                cancelledHost = host;
                await DisconnectAsync();
            };
            await EnterAsync("local", chosen, null);
            Verify(cancelledHost?.ExitCode == 0 && host == null && room == null && !busy && !connected,
                "cancel during WebView2 initialization stops the verified host");
            Verify(lastRecovery == priorRecovery && initialized && !recovering && !closing && !disconnecting,
                "cancelling startup leaves the dashboard ready without triggering recovery");
            // Give each simulated outage its own 30 s window in this self-test.
            lastRecovery = null;
            var earlyOpening = EnterAsync("local", chosen, null);
            var firstOwner = host;
            var firstStart = hostStart;
            var firstDashboard = dashboard;
            Verify(firstOwner != null && !firstStart.IsCompleted && address == null, "host is starting without an address");
            await RecoverBrowserAsync(dashboard);
            await earlyOpening;
            Verify(connected && dashboard != firstDashboard && firstDashboard.IsDisposed &&
                host == firstOwner && hostStart == firstStart &&
                firstOwner.ExitCode == -1 && address?.Page.Port == chosen, "rebuild before address preserves pending host startup");
            Verify(!recovering && await RejectsRepeatedRecoveryAsync() && connected && host == firstOwner,
                "a second exit immediately after recovery hits the cooldown without replacing the host");
            if (Program.Preview) await SaveHostPreferencesAsync(chosen);
            await DisconnectAsync();
            Verify(hostStart == null && firstOwner.ExitCode == 0, "early recovery cleans up pending host and startup task");
            // Separate simulated outage on a new room, without waiting 30 s.
            lastRecovery = null;
            var original = dashboard;
            NodeRoom retained = null;
            bool preventedRecursion = false;
            beforeRoomReady = async view => {
                beforeRoomReady = async replacement => {
                    beforeRoomReady = null;
                    if (replacement == view || dashboard == original || !recovering) return;
                    preventedRecursion = await RejectsRepeatedRecoveryAsync();
                };
                retained = host;
                await RecoverBrowserAsync(view);
                Verify(host == retained && retained?.ExitCode == -1 && dashboard != original && original.IsDisposed &&
                    room != view && view.IsDisposed && initialized, "browser rebuild during room load retains owned host");
                var fresh = dashboard;
                await RecoverBrowserAsync(original);
                await RecoverBrowserAsync(view);
                Verify(fresh == dashboard && connected && !recovering, "retired views cannot tear down the new session");
            };
            await EnterAsync("local", chosen, null);
            Verify(preventedRecursion, "second failure on the replacement dashboard is surfaced without recursion");
            Verify(retained != null && host == retained && port == chosen, "host and port preserved across view replacement");
            Verify(connected && host != null && room != null && !room.IsDisposed && room.CoreWebView2 != null,
                "immediate reopen on the same port commits the room before DOM access");
            await Dom(room, "document.querySelector('.invite-btn') && document.body.innerText.includes('音频同播')", "real WebView2 host, API and room socket");
            if (Program.Preview) await CheckHostPreferencesAsync();
            await CheckDownloadsAsync();
            using (var receiver = Embedded.FileStream("dist/receiver-processor.js")) {
                if (receiver != null) await Until(() => bridge.Online, "packaged room initiated native handshake");
            }
            await room.ExecuteScriptAsync(@"window.chrome.webview.addEventListener('message',function report({data}){
                if(data.type!=='ready')return;
                window.testLead=data.leadMs;window.testTail=data.tailMs;
                window.chrome.webview.removeEventListener('message',report);
            });window.chrome.webview.postMessage(JSON.stringify({v:1,type:'hello'}))");
            await Until(() => bridge.Online, "WebView2 native handshake");
            await Dom(room, "window.testLead===1200 && window.testTail===1015", "WebView2 receives output compensation bounds");
            await room.ExecuteScriptAsync("window.chrome.webview.postMessage(JSON.stringify({v:1,type:'open',id:'playlist',rate:48000,channels:2}))");
            await Until(() => bridge.Active == 1, "WebView2 bridge active");
            await room.ExecuteScriptAsync("window.chrome.webview.postMessage(JSON.stringify({v:1,type:'pcm',id:'playlist',seq:0,at:Date.now()+window.testLead,pcm:btoa(String.fromCharCode(...new Uint8Array(7680)))}))");
            await Until(() => bridge.Accepted == 1, "WebView2 delivered PCM16");
            using (var receiver = Embedded.FileStream("dist/receiver-processor.js")) {
                if (receiver != null) await WorkletCheckAsync();
            }
            await room.ExecuteScriptAsync("window.chrome.webview.postMessage(JSON.stringify({v:1,type:'close',id:'playlist'}))");
            await Until(() => bridge.Active == 0, "WebView2 stopped stream");
            await room.ExecuteScriptAsync("window.chrome.webview.postMessage(JSON.stringify({v:1,type:'settings'}))");
            await Dom(dashboard, "!document.querySelector('#outputs').hidden", "room settings shortcut");
            ShowRoom();
            await Dom(dashboard, "document.body.classList.contains('compact')", "compact shell layout");
            OpenGuest();
            var visitor = (WebView2)guest.Controls[0];
            await Until(() => visitor.CoreWebView2 != null, "guest WebView2 ready");
            await Dom(visitor, "document.querySelector('input.pin')", "guest sees pairing form without local admin");
            await GuestCheckAsync(visitor);
            guest.Close();

            var owned = host;
            await DisconnectAsync();
            Verify(owned.ExitCode == 0 && TestDevices.OpenCount == 0, "clean host shutdown and sink disposal");
            var check = new TcpListener(IPAddress.Loopback, chosen);
            check.Start();
            check.Stop();
            Verify(true, "owned loopback port released");
            Program.Log("PASS");
            Program.ExitCode = 0;
            allowClose = true;
            Close();
        }

        static async Task ConflictCheck() {
            int number = FreePort();
            var listener = new TcpListener(IPAddress.Loopback, number) { ExclusiveAddressUse = true };
            listener.Start();
            var conflict = new NodeRoom(Program.Home, number);
            try {
                bool rejected = false;
                try { await conflict.StartAsync(number, "local"); }
                catch (InvalidOperationException ex) { rejected = ex.Message.Contains("占用"); }
                Verify(rejected && listener.Server.IsBound, "port conflict reported without disturbing existing listener");
            } finally {
                await conflict.StopAsync();
                listener.Stop();
            }
        }

        async Task CheckDownloadsAsync() {
            foreach (var path in new[] { "/nearcast-android.apk", "/nearcast-tv.apk" }) {
                using var embedded = Embedded.FileStream("dist" + path);
                if (embedded == null) continue;
                var check = (HttpWebRequest)WebRequest.Create(address.Origin + path);
                check.Method = "HEAD";
                check.Proxy = null;
                check.AllowAutoRedirect = false;
                using var reply = await check.GetResponseAsync();
                Verify(reply.ContentLength == embedded.Length && reply.ContentType.Contains("android.package"), path + " served from owned host");
            }
            await room.ExecuteScriptAsync(@"(() => {
                const a = document.createElement('a');
                a.href = URL.createObjectURL(new Blob(['test'], {type:'text/plain'}));
                a.download = 'nearcast-selftest.txt';
                document.body.append(a);
                a.click();
                a.remove();
            })()");
            await Until(() => TestDevices.Downloads == 1, "same-origin blob reached download confirmation without saving a file");
        }

        async Task WorkletCheckAsync() {
            lock (TestDevices.Heard) TestDevices.Heard.Clear();
            // This graph has no device-backed destination. The actual packaged
            // worklet must convert 44.1 kHz PCM into four stereo 48 kHz packets.
            await room.ExecuteScriptAsync(@"void (async () => {
                const offline = new OfflineAudioContext(2, 128 * 58, 44100);
                await offline.audioWorklet.addModule('/receiver-processor.js');
                const tap = new AudioWorkletNode(offline, 'nearcast-receiver', {
                    numberOfInputs:1,numberOfOutputs:1,outputChannelCount:[1],channelCount:2,channelCountMode:'explicit'
                });
                const source = offline.createBufferSource();
                source.buffer = offline.createBuffer(2, offline.length, offline.sampleRate);
                source.buffer.getChannelData(0).fill(.34);
                source.buffer.getChannelData(1).fill(-.17);
                let seq = 1;
                const start = Date.now() + window.testLead;
                tap.port.onmessage = ({data}) => {
                    tap.port.postMessage(1);
                    window.chrome.webview.postMessage(JSON.stringify({v:1,type:'pcm',id:'playlist',seq,
                        at:start + 40 * seq++,pcm:btoa(String.fromCharCode(...new Uint8Array(data.bytes)))}));
                };
                source.connect(tap).connect(offline.destination);
                source.start();
                await offline.startRendering();
            })()");
            await Until(() => bridge.Accepted == 5, "packaged OfflineAudioContext 44100 to 48000 Hz worklet packets");
            await Until(() => { lock (TestDevices.Heard) return TestDevices.Heard.Count == 4; }, "WebView2 offline graph reached all four simulated outputs");
            lock (TestDevices.Heard) {
                var corrected = settings.routes.Select(route => TestDevices.FirstSample[route.key] - route.Offset).ToArray();
                Verify(corrected.Max() - corrected.Min() < 160 * 48, "WebView2 output onsets track physical route delays and rear offsets");
            }
        }

        async Task GuestCheckAsync(WebView2 visitor) {
            // The ephemeral code stays in the isolated loopback browser process.
            await visitor.ExecuteScriptAsync(@"void (async () => {
                const res = await fetch('/api/info', {headers:{'X-Nearcast':'1'}});
                const code = (await res.json()).code;
                const pin = document.querySelector('input.pin');
                Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(pin, code);
                pin.dispatchEvent(new Event('input', {bubbles:true}));
                setTimeout(() => pin.form.requestSubmit(), 30);
            })()");
            await Dom(visitor, "document.querySelector('textarea') && document.querySelector('.guest-details') && !document.querySelector('.pair-code')", "paired guest uses packaged client and room socket");
            await visitor.ExecuteScriptAsync(@"(() => {
                const box = document.querySelector('textarea');
                Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(box, 'nearcast-isolated-message');
                box.dispatchEvent(new Event('input', {bubbles:true}));
                setTimeout(() => document.querySelector('.send-btn').click(), 30);
            })()");
            await Dom(room, "document.body.innerText.includes('nearcast-isolated-message')", "guest-to-host sharing delivered");
            await room.ExecuteScriptAsync("location.hash='audio'");
            await Dom(room, "location.hash==='#audio' && document.body.innerText.includes('播放列表')", "audio page navigation");
            Verify(bridge.Online, "same-document navigation preserves bridge");
        }
    }
}
