// Standalone only. No room, WebView or network. The only render streams are
// private GUIDs with NOPERSIST. The signal test uses its own PID only. Guard
// tests use an extra, always silent, instance of this exact diagnostic binary.
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

namespace Nearcast {
    sealed class ProbeOutput : IDisposable {
        readonly IAudioClient client;
        readonly IAudioRenderClient renderer;
        readonly uint capacity;
        readonly short[] samples;
        internal readonly ISimpleAudioVolume Volume;
        internal readonly string Instance;
        internal const float Original = 0.375f;
        int frame;
        internal ProbeOutput() {
            var devices = (IMMDeviceEnumerator)new MMDeviceEnumerator();
            IMMDevice device = null;
            IntPtr sessionId = Marshal.AllocCoTaskMem(16);
            try {
                devices.GetDefaultAudioEndpoint(0, 1, out device);
                Guid id = typeof(IAudioClient).GUID;
                device.Activate(ref id, 23, IntPtr.Zero, out object audio);
                client = (IAudioClient)audio;
                var format = new WaveFormat { tag = 1, channels = 2, rate = 48000, bytesPerSecond = 192000, align = 4, bits = 16 };
                Marshal.StructureToPtr(Guid.NewGuid(), sessionId, false);
                const uint AutoConvert = 0x80000000, NoPersist = 0x80000;
                client.Initialize(0, AutoConvert | NoPersist, 600000, 0, ref format, sessionId);
                id = typeof(ISimpleAudioVolume).GUID;
                client.GetService(ref id, out object control);
                Volume = (ISimpleAudioVolume)control;
                Volume.SetMasterVolume(Original, IntPtr.Zero);
                id = new Guid("F4B1A599-7266-4319-A8CA-E70ACB11E8CD");
                client.GetService(ref id, out object info);
                try {
                    var identity = (IAudioSessionControl2)info;
                    identity.GetSessionInstanceIdentifier(out Instance);
                    using var me = Process.GetCurrentProcess();
                    if (identity.GetProcessId(out int pid) != 0 || pid != me.Id) throw new InvalidOperationException();
                } finally { Devices.Release(info); }
                client.GetBufferSize(out capacity);
                samples = new short[capacity * 2];
                id = typeof(IAudioRenderClient).GUID;
                client.GetService(ref id, out object sink);
                renderer = (IAudioRenderClient)sink;
                renderer.GetBuffer(capacity, out _);
                renderer.ReleaseBuffer(capacity, 2); // always prime with silence
                client.Start();
            } finally {
                Devices.Release(device);
                Devices.Release(devices);
                Marshal.FreeCoTaskMem(sessionId);
            }
        }
        internal float Level { get { Volume.GetMasterVolume(out float result); return result; } }
        internal void Feed(bool signal, bool muted) {
            client.GetCurrentPadding(out uint padding);
            if (padding >= capacity) return;
            uint count = capacity - padding;
            if (signal) {
                Volume.GetMute(out bool mute);
                if (mute != muted || (!mute && Level != Original / AppLevel.Factor))
                    throw new InvalidOperationException("Test session exceeded its permitted level.");
                for (int i = 0; i < count; i++, frame++) {
                    samples[2*i] = (short)(24576 * Math.Sin(2 * Math.PI * 1000 * frame / 48000));
                    samples[2*i+1] = (short)(12288 * Math.Sin(2 * Math.PI * 500 * frame / 48000));
                }
            }
            renderer.GetBuffer(count, out IntPtr output);
            if (signal) Marshal.Copy(samples, 0, output, (int)count * 2);
            renderer.ReleaseBuffer(count, signal ? 0u : 2u);
        }
        internal void Drain() { client.Stop(); client.Reset(); }
        public void Dispose() {
            Drain();
            Devices.Release(Volume);
            Devices.Release(renderer);
            Devices.Release(client);
        }
    }

    static class Program {
        internal static bool Test => false;
        internal static bool Cinema => false;
        internal static void Log(string message) => Console.Error.WriteLine(message);
        static void Require(bool ok, string message) {
            if (!ok) throw new InvalidOperationException(message);
        }
        [STAThread]
        static int Main(string[] args) {
            try {
                if (args.Length == 1 && args[0] == AppGuard.Command) return AppGuard.Run();
                if (args.Length == 1 && args[0] == "--silent") return SilentSession();
                if (args.Length == 1 && args[0] == "--helper") return Helper();
                if (args.Length != 0) return 1;
                Exception error = null;
                var worker = new Thread(() => {
                    try {
                        Capture(true);
                        Capture(false);
                        foreach (string mode in new[] { "stop", "exit", "timeout", "manual", "second", "steady", "inactive" }) Exercise(mode);
                    } catch (Exception ex) { error = ex; }
                });
                worker.SetApartmentState(ApartmentState.MTA);
                worker.Start();
                worker.Join();
                if (error != null) throw error;
                Console.WriteLine("PASS synthetic per-process capture + independent volume restoration");
                return 0;
            } catch (Exception error) {
                Console.Error.WriteLine(error);
                return 1;
            }
        }
        static void Capture(bool mute) {
            using var self = Process.GetCurrentProcess();
            using var output = new ProbeOutput();
            using var capture = new AppLoopback(self.Id);
            var level = new AppLevel(output.Volume);
            if (mute) output.Volume.SetMute(true, IntPtr.Zero);
            else level.Lower();
            Thread.Sleep(300);
            int peakL = 0, peakR = 0, total = 0, resumed = 0, silence = 0;
            double rawPeak = 0;
            var duration = Stopwatch.StartNew();
            var pcm = new AppPcm(bytes => {
                long elapsed = duration.ElapsedMilliseconds;
                int left = 0, right = 0;
                for (int i = 0; i < bytes.Length; i += 4) {
                    left = Math.Max(left, Math.Abs((int)BitConverter.ToInt16(bytes, i)));
                    right = Math.Max(right, Math.Abs((int)BitConverter.ToInt16(bytes, i + 2)));
                }
                if (elapsed >= 700 && elapsed <= 1050) {
                    peakL = Math.Max(peakL, left);
                    peakR = Math.Max(peakR, right);
                }
                if (elapsed >= 1400 && elapsed <= 1800 && left + right == 0) silence++;
                if (elapsed >= 2250 && left >= 8750) resumed++;
            });
            // Simulate the pre-attenuation check in memory. Never submit a
            // full-level test tone to an unattenuated device.
            var before = new float[1920 * 2 * 3];
            for (int i = 0; i < before.Length; i++) before[i] = 0.28f;
            pcm.Push(before, before.Length, false);
            pcm.TakeOver(level.Original);
            while (duration.ElapsedMilliseconds < 2640) {
                long now = duration.ElapsedMilliseconds;
                output.Feed(now < 1100 || now >= 1950, mute);
                capture.Pump((packet, n, gap) => {
                    total += n / 2;
                    for (int i = 0; i < n; i++) rawPeak = Math.Max(rawPeak, Math.Abs(packet[i]));
                    if (!mute) pcm.Push(packet, n, gap);
                }, 8);
            }
            output.Drain(); // clear all submitted data before any restoration
            level.Restore();
            Console.WriteLine("mute={0} frames={1} peak={2:E5} pcm=({3},{4}) silence={5} resume={6} restored={7}",
                mute, total, rawPeak, peakL, peakR, silence, resumed, output.Level);
            Require(total > 96000 && output.Level == ProbeOutput.Original, "Capture timing or original session gain");
            if (!mute) Require(pcm.Verified && Math.Abs(peakL - 9216) < 250 && Math.Abs(peakR - 4608) < 150 &&
                silence >= 5 && resumed >= 4, "Unexpected restored stereo signal or interruption");
        }
        static int SilentSession() {
            using var output = new ProbeOutput();
            using var me = Process.GetCurrentProcess();
            Console.WriteLine(Messages.Json(new { pid = me.Id, birth = me.StartTime.ToUniversalTime().Ticks,
                instance = Convert.ToBase64String(Encoding.UTF8.GetBytes(output.Instance)) }));
            ProbeOutput second = null;
            try {
                string command;
                while ((command = Console.ReadLine()) != null) {
                    if (command == "manual") output.Volume.SetMasterVolume(0.125f, IntPtr.Zero);
                    if (command == "second" && second == null) second = new ProbeOutput();
                    if (command == "inactive") output.Drain();
                    Console.WriteLine(BitConverter.ToInt32(BitConverter.GetBytes(output.Level), 0));
                }
            } finally { second?.Dispose(); }
            return 0;
        }
        static int Helper() {
            var request = Messages.Read(Console.ReadLine());
            int pid = request.Int("pid");
            using var target = Process.GetProcessById(pid);
            Require(target.MainModule.FileName == typeof(Program).Assembly.Location, "Wrong test binary");
            var choice = new AppChoice(pid, request.Long("birth"), Encoding.UTF8.GetString(Convert.FromBase64String(request.Text("instance"))));
            using var session = AppSession.Open(choice);
            var level = new AppLevel(session.Volume);
            using var guard = new AppGuard(choice, level);
            try {
                guard.Check();
                level.Lower();
                Console.WriteLine("quiet");
                string action = Console.ReadLine();
                if (action == "exit") Environment.Exit(59); // intentional loss of the pipe owner
                if (action == "steady") {
                    var watch = Stopwatch.StartNew();
                    while (watch.ElapsedMilliseconds < 3500) {
                        session.Check();
                        guard.Check();
                        level.Check();
                        Thread.Sleep(60);
                    }
                }
                if (action == "second" || action == "inactive") {
                    var watch = Stopwatch.StartNew();
                    try {
                        while (watch.ElapsedMilliseconds < (action == "inactive" ? 11000 : 2200)) {
                            guard.Check();
                            session.Check();
                            Thread.Sleep(60);
                        }
                        throw new InvalidOperationException("Session change was not detected while heartbeats continued.");
                    } catch (AppAudioFailure) { /* The guard or the source worker detected the change. */ }
                }
            } finally { level.Restore(); }
            return 0;
        }
        static Process Child(string role) => Process.Start(new ProcessStartInfo {
            FileName = typeof(Program).Assembly.Location, Arguments = role,
            UseShellExecute = false, CreateNoWindow = true, RedirectStandardInput = true, RedirectStandardOutput = true
        });
        static string Read(Process child) {
            var line = child.StandardOutput.ReadLineAsync();
            Require(line.Wait(6500) && line.Result != null, "No response from synthetic " + child.StartInfo.Arguments);
            return line.Result;
        }
        static void Exercise(string mode) {
            using var source = Child("--silent");
            using var helper = Child("--helper");
            try {
                float ReadLevel(string command = "level") {
                    source.StandardInput.WriteLine(command);
                    return BitConverter.ToSingle(BitConverter.GetBytes(int.Parse(Read(source))), 0);
                }
                helper.StandardInput.WriteLine(Read(source));
                Require(Read(helper) == "quiet" && ReadLevel() == ProbeOutput.Original / AppLevel.Factor, "Mismatch at takeover");
                if (mode == "manual" || mode == "second" || mode == "inactive") ReadLevel(mode);
                if (mode != "timeout") helper.StandardInput.WriteLine(mode);
                float expected = mode == "manual" ? 0.125f : ProbeOutput.Original;
                var timer = Stopwatch.StartNew();
                while (timer.ElapsedMilliseconds < (mode == "inactive" ? 11000 : 6000) && ReadLevel() != expected) Thread.Sleep(80);
                Require(ReadLevel() == expected, "Volume did not recover after " + mode);
                if (mode == "timeout") helper.StandardInput.WriteLine("stop");
                if (mode == "second") Require(timer.ElapsedMilliseconds < 2200, "Session conflict recovery too late.");
                if (mode == "inactive") Require(timer.ElapsedMilliseconds >= 8000, "A short pause ended the session.");
                if (mode == "steady") Require(timer.ElapsedMilliseconds >= 3500, "Heartbeat lifetime too short.");
                Require(helper.WaitForExit(5000) && helper.ExitCode == (mode == "exit" ? 59 : 0), "Helper shutdown failure");
                Require(ReadLevel() == expected, "Delayed overwrite after " + mode);
                Console.WriteLine("guard={0} session={1} elapsed={2}ms", mode, expected, timer.ElapsedMilliseconds);
            } finally {
                helper.StandardInput.Close();
                source.StandardInput.Close();
                source.WaitForExit(3000);
            }
        }
    }
}
