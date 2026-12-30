using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

namespace Nearcast {
    sealed class Route {
        static readonly string[] Roles = { "stereo", "mono", "left", "right", "rear-left", "rear-right" };
        public string key { get; }
        public string name { get; }
        public string role { get; }
        public int volume { get; }
        public int delay { get; }
        internal int Offset => (delay + (role == "rear-left" || role == "rear-right" ? 15 : 0)) * 48;
        internal Route(string key, string name, string role, int volume, int delay) {
            if (string.IsNullOrWhiteSpace(key) || key.Length > 512 || !Roles.Contains(role) ||
                volume < 0 || volume > 100 || delay < -1000 || delay > 1000) throw new ArgumentException("无效的输出设置。");
            this.key = key;
            this.name = string.IsNullOrWhiteSpace(name) || name.Length > 240 ? "音频设备" : name;
            this.role = role;
            this.volume = volume;
            this.delay = delay;
        }
        internal void Copy(short[] source, int input, short[] result, int output, int frames) {
            if (role == "stereo" && volume == 100) {
                Array.Copy(source, input, result, output, frames * 2);
                return;
            }
            for (int i = 0; i < frames; i++) {
                int left = source[input++], right = source[input++];
                switch (role) {
                    case "mono": left = right = (left + right) / 2; break;
                    case "left": right = left; break;
                    case "right": left = right; break;
                    case "rear-left": left = right = (left - right) * 35 / 100; break;
                    case "rear-right": left = right = (right - left) * 35 / 100; break;
                }
                result[output++] = (short)(left * volume / 100);
                result[output++] = (short)(right * volume / 100);
            }
        }
    }

    sealed class AudioSettings {
        public bool enabled { get; }
        public Route[] routes { get; }
        internal bool Cinema { get; private set; }
        internal int Lead => 200 + Math.Max(0, -routes.Min(r => r.delay));
        internal int Tail => Math.Max(0, routes.Max(r => r.Offset) / 48);
        internal AudioSettings(bool enabled, params Route[] routes) {
            if (routes.Length < 1 || routes.Length > 8 || routes.Select(r => r.key).Distinct().Count() != routes.Length ||
                (routes.Length > 1 && routes.Any(r => r.key == "default"))) throw new ArgumentException("请选择 1–8 台不同的音箱。系统默认只能单独使用。");
            this.enabled = enabled;
            this.routes = routes;
        }
        internal static AudioSettings Default => new AudioSettings(true, new Route("default", "系统默认", "stereo", 100, 0));
        // A cinema side may already carry identical L/R samples. Difference
        // channels would cancel those samples entirely on a rear-only setup.
        internal AudioSettings ForCinema() => new AudioSettings(enabled, routes.Select(r =>
            r.role == "rear-left" || r.role == "rear-right"
                ? new Route(r.key, r.name, r.role.Substring(5), r.volume, r.delay)
                : r).ToArray()) { Cinema = true };
        internal static AudioSettings Parse(Dictionary<string, object> data, List<Endpoint> allowed = null) {
            if (data == null || !data.TryGetValue("routes", out var values) || !(values is object[] list) || list.Length > 8 ||
                !data.TryGetValue("enabled", out var enabled) || !(enabled is bool)) throw new ArgumentException("无效的音箱组。");
            var routes = new List<Route>();
            foreach (var item in list) {
                if (!(item is Dictionary<string, object> entry)) throw new ArgumentException("无效的音箱设置。");
                var key = entry.Text("key");
                var name = entry.Text("name");
                if (allowed != null && key != "default") {
                    var device = allowed.FirstOrDefault(d => d.key == key);
                    if (device == null) throw new ArgumentException("音箱已断开。请刷新设备后重新选择。");
                    name = device.name;
                }
                routes.Add(new Route(key, name, entry.Text("role"), entry.Int("volume"), entry.Int("delay", 1001)));
            }
            return new AudioSettings((bool)enabled, routes.ToArray());
        }
        internal static AudioSettings Load(string path) {
            try {
                if (File.Exists(path) && new FileInfo(path).Length <= 32768) return Parse(Messages.Read(File.ReadAllText(path)));
            } catch (Exception ex) when (ex is ArgumentException || ex is IOException || ex is UnauthorizedAccessException) { }
            return Default;
        }
        internal void Save(string path) {
            var temp = path + "." + Guid.NewGuid().ToString("N");
            try {
                File.WriteAllText(temp, Messages.Json(this), new UTF8Encoding(false));
                if (File.Exists(path)) File.Replace(temp, path, null);
                else File.Move(temp, path);
            } finally { if (File.Exists(temp)) File.Delete(temp); }
        }
    }

    static class Clock {
        [DllImport("kernel32.dll")] static extern void GetSystemTimePreciseAsFileTime(out long value);
        static long Ticks { get { GetSystemTimePreciseAsFileTime(out long raw); return raw - 116444736000000000L; } }
        internal static long Milliseconds => Ticks / 10000;
        internal static long Frame => Ticks * 3 / 625;
    }

    sealed class FrameCursor {
        long next;
        internal long Advance(long estimated, int count, bool underrun) {
            long delta = estimated - next;
            if (underrun || Math.Abs(delta) > 48 * 32) next = estimated;
            else if (Math.Abs(delta) > 48 * 6) next += Math.Sign(delta);
            var frame = next;
            next += count;
            return frame;
        }
    }

    sealed class Timeline {
        internal const int Frames = 1920, Bytes = Frames * 4;
        readonly bool cinema;
        internal Timeline(bool cinema = false) { this.cinema = cinema; }

        sealed class Block {
            internal readonly long at;
            internal readonly short[] samples;
            internal long End => at + samples.Length / 2;

            internal Block(long start, byte[] pcm, int span) {
                at = start;
                samples = new short[span * 2];
                if (span == Frames) {
                    Buffer.BlockCopy(pcm, 0, samples, 0, Bytes);
                    return;
                }
                // Resample once before publication. Every endpoint (including
                // delayed ones) reads the same immutable stereo samples.
                int divisor = span - 1;
                for (int i = 0; i < span; i++) {
                    int position = i * (Frames - 1);
                    int offset = position / divisor * 4, part = position % divisor;
                    samples[2 * i] = Interpolate(pcm, offset, part, divisor);
                    samples[2 * i + 1] = Interpolate(pcm, offset + 2, part, divisor);
                }
            }
            static short Interpolate(byte[] pcm, int offset, int part, int divisor) {
                int a = BitConverter.ToInt16(pcm, offset);
                if (part == 0) return (short)a;
                return (short)(a + (BitConverter.ToInt16(pcm, offset + 4) - a) * part / divisor);
            }
        }
        readonly List<Block> queue = new List<Block>(80);
        readonly Dictionary<Route, OutputGain> levels = new Dictionary<Route, OutputGain>();
        internal volatile float RoomGain = 1;
        int sequence = -1;
        long following;
        internal int Count { get { lock (queue) return queue.Count; } }

        // Discard only unrendered PCM. A continuing WebView sender retains
        // its sequence and sample clock, as do all the open WASAPI endpoints.
        internal void Flush(bool resetClock = false) {
            lock (queue) {
                queue.Clear();
                // A cinema seek starts a new presentation timeline. In
                // particular, never snap its first block to the old clock.
                if (resetClock) sequence = -1;
            }
        }

        // Each endpoint consumes a different number of frames per callback.
        // Ramp on its own output clock, after channel routing, including PCM
        // already queued before the user moved the room volume slider.
        sealed class OutputGain {
            const int Ramp = 960; // 20 ms at 48 kHz
            float value, target;
            int remaining;
            internal OutputGain(float initial) { value = target = initial; }
            internal void Apply(float gain, short[] output, int frames) {
                if (gain != target) { target = gain; remaining = Ramp; }
                if (remaining == 0 && target == 1) return;
                if (remaining == 0 && target == 0) { Array.Clear(output, 0, frames * 2); return; }
                for (int i = 0; i < frames * 2; i += 2) {
                    if (remaining > 0) {
                        value += (target - value) / remaining;
                        remaining--;
                    }
                    output[i] = (short)Math.Round(output[i] * value);
                    output[i + 1] = (short)Math.Round(output[i + 1] * value);
                }
            }
        }

        // Times on the wire are local Unix milliseconds. Keep contiguous samples
        // contiguous despite normal JS scheduling jitter. A discontinuity starts
        // a fresh segment. An endpoint reads independently on its hardware clock.
        internal bool Add(int seq, long at, byte[] bytes, long now, int cinemaTail = 0) {
            // Rebuilding a delayed route after calibration can require packets whose
            // nominal PTS has passed, but which this endpoint has not yet emitted.
            int age = Math.Max(320, Math.Min(1015, cinemaTail) + 160);
            if (bytes == null || bytes.Length != Bytes || seq < 0 || at < now - age || at > now + 1750) return false;
            lock (queue) {
                if (seq <= sequence) return false;
                long start = at * 48;
                int span = Frames;
                if (sequence >= 0) {
                    long error = start - following;
                    bool consecutive = seq == sequence + 1;
                    // Small clock drift can accumulate past the old 26 ms
                    // snap window and erase the entire movie pre-roll. Track
                    // phase by varying the packet length by at most 0.83%.
                    // A seek flushes the timeline. A missing packet keeps its gap.
                    if (cinema && consecutive && error >= -48 * 65 && error <= 48 * 26) {
                        start = following;
                        span += Math.Sign(error) * Math.Min(16, (int)((Math.Abs(error) + 24) / 48));
                    } else if (!cinema && consecutive && Math.Abs(error) <= 48 * 26) start = following;
                    else if (error < 0) queue.Clear();
                }
                var block = new Block(start, bytes, span);
                while (queue.Count > 0 && (queue.Count >= 80 || queue[0].End < (now - 1250) * 48))
                    queue.RemoveAt(0);
                sequence = seq;
                following = block.End;
                queue.Add(block);
                return true;
            }
        }
        internal void Fill(Route route, long frame, short[] output, int frames) {
            long start = frame - route.Offset, end = start + frames;
            Array.Clear(output, 0, frames * 2);
            lock (queue) {
                foreach (var block in queue) {
                    if (block.at >= end) break;
                    if (block.End <= start) continue;
                    long a = Math.Max(block.at, start), b = Math.Min(block.End, end);
                    route.Copy(block.samples, (int)(a - block.at) * 2, output, (int)(a - start) * 2, (int)(b - a));
                }
                float gain = RoomGain;
                if (!levels.TryGetValue(route, out var level)) levels[route] = level = new OutputGain(gain);
                level.Apply(gain, output, frames);
            }
        }

        // Explicit user-requested left/right calibration clicks only. Each
        // is a short, quiet, windowed sinusoid so mono and difference routes
        // are both audible. Self-tests never open hardware.
        internal void Calibration(long now, int lead) {
            for (int n = 0; n < 15; n++) {
                var samples = new short[Frames * 2];
                for (int i = 0; i < Frames; i++) {
                    int sample = n * Frames + i;
                    int channel = sample >= 14400 ? 1 : 0;
                    double time = (sample - channel * 14400) / 48000.0;
                    if (time > 0.095) continue;
                    double envelope = Math.Min(1.0, time * 180) * Math.Exp(-35 * time);
                    samples[i * 2 + channel] = (short)(4400 * envelope * Math.Sin(2 * Math.PI * (channel == 0 ? 550 : 825) * time));
                }
                var bytes = new byte[Bytes];
                Buffer.BlockCopy(samples, 0, bytes, 0, Bytes);
                Add(n, now + lead + 40 * n, bytes, now);
            }
        }
    }

    sealed class AudioBus : IDisposable {
        internal readonly Timeline Timeline;
        readonly ManualResetEvent stopping = new ManualResetEvent(false);
        readonly Thread thread;
        readonly AudioSettings settings;
        readonly Func<Route, IOutput> factory;
        readonly Action<AudioBus, bool> report;
        readonly Action<AudioBus, int> partial;
        internal AudioBus(AudioSettings settings, Func<Route, IOutput> factory, Action<AudioBus, bool> report, Action<AudioBus, int> partial = null) {
            this.settings = settings;
            Timeline = new Timeline(settings.Cinema);
            this.factory = factory;
            this.report = report;
            this.partial = partial;
            thread = new Thread(Render) { Name = "Nearcast PCM", IsBackground = true, Priority = ThreadPriority.AboveNormal };
            thread.SetApartmentState(ApartmentState.STA);
        }
        internal void Start() => thread.Start();
        void Render() {
            var outputs = new List<IOutput>();
            try {
                foreach (var route in settings.routes) {
                    if (stopping.WaitOne(0)) return;
                    try { outputs.Add(factory(route)); }
                    catch (Exception error) when (settings.routes.Length > 1 &&
                        (error is COMException || error is InvalidOperationException || error is UnauthorizedAccessException)) {
                        // Other endpoints in the group can still play.
                    }
                }
                if (stopping.WaitOne(0)) return;
                if (outputs.Count == 0) { report(this, false); return; }
                report(this, true);
                if (outputs.Count < settings.routes.Length) partial?.Invoke(this, outputs.Count);
                var signals = new WaitHandle[] { stopping }.Concat(outputs.Select(d => d.Ready)).ToArray();
                var probe = System.Diagnostics.Stopwatch.StartNew();
                while (true) {
                    int changed = WaitHandle.WaitAny(signals, 250);
                    if (changed == 0 || stopping.WaitOne(0)) break;
                    bool probeAll = probe.ElapsedMilliseconds >= 250 || changed == WaitHandle.WaitTimeout;
                    if (probeAll) probe.Restart();
                    // Service every ready endpoint. A single disconnected
                    // Bluetooth speaker must not mute the others.
                    for (int i = outputs.Count - 1; i >= 0; i--) {
                        if (!probeAll && changed - 1 != i && !outputs[i].Ready.WaitOne(0)) continue;
                        try { outputs[i].Write(Timeline); }
                        catch (Exception error) when (error is COMException || error is InvalidOperationException || error is UnauthorizedAccessException) {
                            outputs[i].Dispose();
                            outputs.RemoveAt(i);
                        }
                    }
                    if (outputs.Count == 0) { report(this, false); return; }
                    if (signals.Length != outputs.Count + 1) {
                        signals = new WaitHandle[] { stopping }.Concat(outputs.Select(d => d.Ready)).ToArray();
                        partial?.Invoke(this, outputs.Count);
                    }
                }
            } catch (Exception) {
                if (!stopping.WaitOne(0)) report(this, false);
            } finally { foreach (var output in outputs) output.Dispose(); }
        }
        public void Dispose() {
            stopping.Set();
            if (thread.Join(150)) stopping.Dispose();
        }
    }
}
