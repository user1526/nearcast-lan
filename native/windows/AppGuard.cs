using System;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Threading;

namespace Nearcast {
    sealed class AppAudioFailure : Exception {
        internal AppAudioFailure(string message) : base(message) { }
    }

    // Exact binary scaling of a shared-mode session's linear master level.
    // Never change its mute bit, the endpoint, per-channel ratios or defaults.
    sealed class AppLevel {
        internal const float Factor = 16777216f; // 2^24, about 144.49 dB
        readonly ISimpleAudioVolume volume;
        internal readonly float Original;
        internal float Quiet => Original / Factor;
        bool lowered;
        internal AppLevel(ISimpleAudioVolume volume) {
            this.volume = volume;
            volume.GetMasterVolume(out Original);
            if (!(Original >= 0.0001f && Original <= 1))
                throw new AppAudioFailure("原应用的音量太低或已被接管。请先确认 Windows 音量合成器。");
            Check();
        }
        internal void Check() {
            volume.GetMasterVolume(out float value);
            volume.GetMute(out bool muted);
            if (muted || value != (lowered ? Quiet : Original))
                throw new AppAudioFailure("来源应用被静音或音量已改变。本次共享结束，保留你的调整。");
        }
        internal bool Lower(Func<bool> cancelled = null) {
            if (lowered) throw new InvalidOperationException();
            Check();
            if (cancelled?.Invoke() == true) return false;
            lowered = true;
            volume.SetMasterVolume(Quiet, IntPtr.Zero);
            if (cancelled?.Invoke() == true) return false;
            Check();
            return true;
        }
        internal void Restore(bool backup = false) {
            if (!lowered && !backup) return;
            volume.GetMasterVolume(out float current);
            if (current == Quiet) {
                volume.SetMasterVolume(Original, IntPtr.Zero);
                volume.GetMasterVolume(out current);
                if (current == Quiet) throw new AppAudioFailure(AppGuard.Recovery);
            }
            lowered = false;
        }
    }

    // A second instance, reached only via inherited anonymous pipes, holds its
    // own COM reference and reads the actual pre-change level itself. It never
    // lowers a session. The only allowed write is reversing the exact change.
    sealed class AppGuard : IDisposable {
        internal const string Command = "--app-audio-guard";
        internal const string Recovery = "无法确认原音量已恢复。请在 Windows 音量合成器中检查来源应用。";
        readonly Process child;
        readonly Stopwatch pulse = Stopwatch.StartNew();
        internal AppGuard(AppChoice choice, AppLevel level) {
            if (Program.Test) throw new InvalidOperationException();
            child = Process.Start(new ProcessStartInfo {
                FileName = typeof(Program).Assembly.Location,
                WorkingDirectory = AppDomain.CurrentDomain.BaseDirectory,
                Arguments = Command, UseShellExecute = false, CreateNoWindow = true,
                RedirectStandardInput = true, RedirectStandardOutput = true
            });
            try {
                child.StandardInput.WriteLine(Messages.Json(new { pid = choice.Pid, birth = choice.Birth,
                    instance = Convert.ToBase64String(Encoding.UTF8.GetBytes(choice.Instance)),
                    level = BitConverter.ToInt32(BitConverter.GetBytes(level.Original), 0) }));
                var ready = child.StandardOutput.ReadLineAsync();
                if (!ready.Wait(4000) || ready.Result != "ready") throw new AppAudioFailure("原声恢复保护未就绪，未调整音量。");
                Check();
            } catch { Dispose(); throw; }
        }
        internal void Check() {
            if (child.HasExited) throw new AppAudioFailure("音源发生变化或原声恢复保护已中断。请重新选择音源。");
            if (pulse.ElapsedMilliseconds < 400) return;
            child.StandardInput.WriteLine("ok");
            pulse.Restart();
        }
        public void Dispose() {
            // Closing stdin also works on abrupt process termination. A hung
            // capture worker cannot keep a session quiet without heartbeats.
            try { child.StandardInput.Close(); }
            catch (IOException) { }
            try { child.WaitForExit(500); }
            finally { child.Dispose(); }
        }
        internal static int Run() {
            try {
                if (Program.Test || !Console.IsInputRedirected || !Console.IsOutputRedirected) return 1;
                using var parent = Process.GetProcessById(ProcessTree.Snapshot().Parent);
                if (!string.Equals(parent.MainModule.FileName, typeof(Program).Assembly.Location, StringComparison.OrdinalIgnoreCase))
                    return 1;
                var input = new StreamReader(Console.OpenStandardInput(), Encoding.ASCII);
                var first = input.ReadLineAsync();
                if (!first.Wait(4000)) return 1;
                var request = Messages.Read(first.Result);
                if (request == null || request.Int("pid") <= 0) return 1;
                var choice = new AppChoice(request.Int("pid"), request.Long("birth"),
                    Encoding.UTF8.GetString(Convert.FromBase64String(request.Text("instance"))));
                // Prevent simultaneous takeovers from two local room windows.
                using var owner = new Mutex(true, @"Local\Nearcast.AppAudio." + choice.Pid + "." + choice.Birth, out bool acquired);
                if (!acquired) return 1;
                using var session = AppSession.Open(choice);
                var level = new AppLevel(session.Volume);
                if (BitConverter.ToInt32(BitConverter.GetBytes(level.Original), 0) != request.Int("level")) return 1;
                try {
                    Console.WriteLine("ready");
                    Console.Out.Flush();
                    while (!parent.HasExited) {
                        var line = input.ReadLineAsync();
                        if (!line.Wait(3000) || line.Result != "ok") break;
                        session.CheckTree();
                    }
                } finally { level.Restore(backup: true); }
                return 0;
            } catch (Exception) { return 1; }
        }
    }
}
