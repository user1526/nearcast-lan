using System;
using System.Collections.Generic;
using System.Linq;
using System.Runtime.InteropServices;

namespace Nearcast {
    // All tests in the shipped --self-test are pure memory simulations.
    // The separate process-loopback probe lives under tests/ and is not linked.
    static class AppAudioChecks {
        sealed class Volume : ISimpleAudioVolume {
            internal float Value = 0.375f;
            internal bool Muted;
            internal int Changes;
            internal Action<float> Changed;
            public void GetMasterVolume(out float level) { level = Value; }
            public void SetMasterVolume(float level, IntPtr context) { Value = level; Changes++; Changed?.Invoke(level); }
            public void GetMute(out bool mute) { mute = Muted; }
            public void SetMute(bool mute, IntPtr context) { throw new InvalidOperationException(); }
        }
        sealed class Input : IAudioClient, IAudioCaptureClient, IDisposable {
            readonly IntPtr memory = Marshal.AllocHGlobal(960 * 4);
            internal bool Started, Released, Stopped, Initialized;
            internal int Count;
            public void Initialize(int mode, uint flags, long duration, long period, ref WaveFormat format, IntPtr session) {
                Initialized = mode == 0 && flags == 0x80060000 && format.tag == 3 && format.channels == 2 &&
                    format.bits == 32 && format.align == 8 && format.rate == 48000;
            }
            public void GetBufferSize(out uint frames) { frames = 480; }
            public void GetStreamLatency(out long latency) => throw new NotSupportedException();
            public void GetCurrentPadding(out uint frames) => throw new NotSupportedException();
            public void IsFormatSupported(int mode, IntPtr format, IntPtr closest) => throw new NotSupportedException();
            public void GetMixFormat(out IntPtr format) => throw new NotSupportedException();
            public void GetDevicePeriod(out long normal, out long minimum) => throw new NotSupportedException();
            public void Start() { Started = true; }
            public void Stop() { Stopped = true; }
            public void Reset() => throw new NotSupportedException();
            public void SetEventHandle(IntPtr handle) { if (handle == IntPtr.Zero) throw new ArgumentException(); }
            public void GetService(ref Guid id, out object service) {
                if (id != typeof(IAudioCaptureClient).GUID) throw new ArgumentException();
                service = this;
            }
            public void GetNextPacketSize(out uint frames) { frames = Count < 2 ? 480u : 0; }
            public void GetBuffer(out IntPtr data, out uint frames, out uint flags, IntPtr position, IntPtr timestamp) {
                Released = false;
                frames = 480;
                flags = Count == 0 ? 1u : 2u;
                data = Count == 0 ? memory : IntPtr.Zero;
                if (Count == 0) Marshal.Copy(Enumerable.Repeat(0.25f, 960).ToArray(), 0, memory, 960);
            }
            public void ReleaseBuffer(uint frames) { Released = frames == 480; Count++; }
            public void Dispose() { Marshal.FreeHGlobal(memory); }
        }
        static bool Rejects(Action operation) {
            try { operation(); return false; }
            catch (AppAudioFailure) { return true; }
        }
        internal static void Run(Action<bool, string> verify) {
            if (!Program.Test) throw new InvalidOperationException();
            using var source = new Input();
            int samples = 0;
            using (var capture = new AppLoopback(0, source)) capture.Pump((packet, count, gap) => {
                if (!source.Released || gap != (samples == 0) || packet.Any(p => p != (gap ? 0.25f : 0f)))
                    throw new InvalidOperationException();
                samples += count;
            }, 0);
            verify(source.Initialized && source.Started && source.Stopped && source.Count == 2 && samples == 1920,
                "process loopback uses float stereo, releases before copy-out, handles gap and silent null packet");
            var tree = new ProcessTree(10, new Dictionary<int, int> {
                [10] = 9, [9] = 8, [8] = 0, [11] = 10, [12] = 11, [20] = 8, [21] = 20
            });
            verify(!tree.Allowed(0) && !tree.Allowed(8) && !tree.Allowed(10) && !tree.Allowed(12) &&
                !tree.Allowed(100) && tree.Allowed(20) && tree.Includes(20, 21), "exclude own process tree, ancestors and unknown PIDs");
            var quiet = new Volume { Muted = true };
            verify(Rejects(() => new AppLevel(quiet)) && Rejects(() => new AppLevel(new Volume { Value = 0 })) &&
                quiet.Changes == 0, "muted or zero-volume sessions remain untouched");
            var queue = new List<Dictionary<string, object>>();
            var run = new AppRun(Guid.NewGuid().ToString("D"), true, message => queue.Add(Messages.Read(Messages.Json(message))));
            run.Monitor(true);
            for (int i = 0; i < 15; i++) run.Frame(new byte[Timeline.Bytes]);
            run.Ack(4);
            run.Frame(new byte[Timeline.Bytes]);
            verify(queue.Count == 5 && queue[0].Text("type") == "appOpened" && queue[1].Int("seq") == 1 &&
                queue[4].Int("seq") == 4 && !run.Monitoring, "bounded capture queue, reject premature monitoring and skipped acknowledgement");
            run.Ack(1);
            run.Frame(new byte[Timeline.Bytes]);
            run.Cancel();
            run.Frame(new byte[Timeline.Bytes]);
            verify(queue.Count == 6 && queue[5].Int("seq") == 5, "one valid acknowledgement releases one slot, cancellation blocks stale PCM");
            var activity = new SessionActivity();
            activity.Observe(false, 0);
            activity.Observe(true, 7999);
            activity.Observe(false, 8000);
            activity.Observe(false, 15999);
            verify(Rejects(() => activity.Observe(false, 16000)) && Rejects(() => new SessionActivity().Observe(false, 0, true)),
                "inactive or missing sessions have a bounded grace period and cannot start a takeover");
            var cancelled = new Volume();
            verify(!new AppLevel(cancelled).Lower(() => true) && cancelled.Changes == 0,
                "cancellation at the final pre-write check changes no level");
            CheckGaps(verify);
            foreach (string mode in new[] { "plain", "normal", "before", "silent", "initial", "signal", "overload",
                "manual", "mute", "disconnect", "ack", "guard", "identity", "nan", "gap", "cancelLower",
                "noOutput", "lostOutput", "lateOutput", "inactive" }) Simulate(mode, verify);
        }

        static void CheckGaps(Action<bool, string> verify) {
            int blocks = 0;
            const float music = 0.01f, restored = music / AppLevel.Factor, spike = 5.72e-8f;
            AppPcm pcm = null;
            void Feed(float value, bool gap = false) {
                var block = Enumerable.Repeat(value, Timeline.Frames * 2).ToArray();
                pcm.Push(block, block.Length, gap);
            }
            void Begin() {
                pcm = new AppPcm(_ => blocks++);
                Feed(music, true);
                Feed(music);
                Feed(music, true);
                Feed(music);
                if (pcm.Opened) throw new InvalidOperationException();
                Feed(music);
                pcm.TakeOver(1);
                for (int i = 0; i < 8; i++) Feed(0);
            }
            for (int position = 0; position < 3; position++) {
                Begin();
                verify(Rejects(() => {
                    for (int i = 0; i < 3; i++) Feed(i == position ? spike : restored);
                }) && !pcm.Verified, "validate peak across all three blocks, spike at " + position);
            }
            Begin();
            Feed(spike);
            Feed(restored);
            Feed(restored, true);
            Feed(restored);
            verify(!pcm.Verified, "discontinuity discards the previous check and requires three fresh blocks");
            for (int i = 0; i < 6; i++) Feed(restored);
            int before = blocks;
            verify(pcm.Verified && Rejects(() => Feed(spike, true)) && blocks == before,
                "post-fade discontinuity with a 5.72e-8 spike cannot reach PCM output");
        }

        static void Simulate(string mode, Action<bool, string> verify) {
            var volume = new Volume();
            var level = new AppLevel(volume);
            bool sync = mode != "plain", opened = false, verified = false, protectedNow = false;
            bool native = mode == "noOutput" || mode == "lostOutput" || mode == "lateOutput";
            bool notified = false, failedBeforeRestore = false, firstOutput = false;
            var activity = new SessionActivity();
            int seq = 0, packets = 0, quietAt = 0, audible = 0;
            long now = 0;
            bool lowered() => volume.Value == level.Quiet;
            AppRun run = null;
            run = new AppRun(Guid.NewGuid().ToString("D"), sync, message => {
                var packet = Messages.Read(Messages.Json(message));
                switch (packet.Text("type")) {
                    case "appOpened":
                        if (opened || packet.Flag("sync") != sync || lowered()) throw new InvalidOperationException();
                        opened = true;
                        break;
                    case "appPcm":
                        if (!opened || packet.Int("seq") != ++seq) throw new InvalidOperationException();
                        var bytes = Convert.FromBase64String(packet.Text("pcm"));
                        if (bytes.Length != Timeline.Bytes) throw new InvalidOperationException();
                        if (sync && !verified && bytes.Any(b => b != 0)) throw new InvalidOperationException();
                        if (!sync && bytes.All(b => b == 0)) throw new InvalidOperationException();
                        if (lowered()) {
                            int peak = 0;
                            for (int i = 0; i < bytes.Length; i += 2)
                                peak = Math.Max(peak, Math.Abs((int)BitConverter.ToInt16(bytes, i)));
                            if (!protectedNow || peak > level.Original * 32767) throw new InvalidOperationException();
                            if (peak > 0) audible++;
                        }
                        if (mode != "ack" || !lowered()) run.Ack(seq);
                        if (seq == 2 && mode != "before") run.Monitor(true, native);
                        break;
                    case "appSynced":
                        if (!opened || verified || !lowered()) throw new InvalidOperationException();
                        verified = true;
                        break;
                    default: throw new InvalidOperationException();
                }
            }, error => {
                notified = !string.IsNullOrEmpty(error);
                failedBeforeRestore = lowered();
            }, () => now);
            if (mode == "cancelLower") volume.Changed = value => { if (value == level.Quiet) run.Cancel(); };
            bool rejected = Rejects(() => run.Drive(sync ? level : null, () => {
                if (mode == "identity" && lowered()) throw new AppAudioFailure("identity");
                if (mode == "inactive") activity.Observe(!verified, now);
            }, () => { }, () => {
                protectedNow = true;
                if (mode == "guard" && run.Monitoring) throw new AppAudioFailure("guard");
            }, consume => {
                if (++packets > 560) throw new InvalidOperationException();
                now += 40;
                if (lowered()) quietAt++;
                if (native) {
                    if (lowered() && !firstOutput) throw new InvalidOperationException();
                    if (mode == "noOutput") run.Monitor(true, true);
                    if ((mode == "lateOutput" && now >= 1400) || (mode == "lostOutput" && !verified && seq >= 2)) {
                        firstOutput = true;
                        run.OutputAccepted();
                    }
                }
                if (mode == "disconnect" && lowered()) return;
                if (mode == "manual" && lowered()) volume.Value = 0.125f;
                if (mode == "mute" && lowered()) volume.Muted = true;
                float sample = 0.25f;
                if (lowered()) {
                    if (mode == "nan") sample = float.NaN;
                    else if (mode == "silent" || (mode == "inactive" && verified) ||
                        (mode == "normal" && quietAt > 20 && quietAt < 120)) sample = 0;
                    else if (mode == "signal") sample = 0.25f; // stale full-scale samples throughout the transition
                    else if (mode == "overload" && verified) sample = 0.125f;
                    else sample /= AppLevel.Factor;
                }
                if (mode == "initial") sample = 0;
                var block = Enumerable.Repeat(sample, Timeline.Frames * 2).ToArray();
                consume(block, 1000, (mode == "gap" && verified) || packets == 1);
                consume(block, block.Length - 1000, false);
                if (mode == "plain" && packets > 8) run.Cancel();
                if (mode == "normal" && quietAt > 128) run.Monitor(false);
                if (mode == "lateOutput" && quietAt > 80) run.Cancel();
            }, () => now));
            bool success = mode == "plain" || mode == "normal" || mode == "cancelLower" || mode == "lateOutput";
            bool untouched = mode == "plain" || mode == "before" || mode == "initial" || mode == "guard" || mode == "noOutput";
            verify(rejected != success && opened == (mode != "initial") &&
                rejected == notified && (success || untouched || mode == "manual" || failedBeforeRestore) &&
                verified == (mode == "normal" || mode == "overload" || mode == "gap" || mode == "inactive" ||
                    mode == "lostOutput" || mode == "lateOutput") &&
                (mode != "cancelLower" || quietAt == 0) &&
                (mode != "noOutput" || now < 2800) && (mode != "lostOutput" || now < 3500) &&
                (mode != "normal" || audible >= 12) && (verified || audible == 0) &&
                volume.Changes == (untouched ? 0 : mode == "manual" ? 1 : 2) &&
                volume.Value == (mode == "manual" ? 0.125f : 0.375f) && volume.Muted == (mode == "mute"),
                "app audio handshake, validated PCM and session recovery " + mode);
        }
    }
}
