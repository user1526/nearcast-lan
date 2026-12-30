using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading.Tasks;

namespace Nearcast {
    // Only the room view speaks this protocol. It cannot enumerate devices,
    // configure Windows routes, start servers or launch system applications.
    sealed class AudioBridge : IDisposable {
        readonly Dictionary<string, AudioBus> buses = new Dictionary<string, AudioBus>();
        readonly HashSet<string> active = new HashSet<string>();
        readonly Dictionary<string, int> consecutiveDrops = new Dictionary<string, int>();
        readonly Func<Route, IOutput> factory;
        readonly Action<Action> onUI;
        readonly Action<string> send;
        readonly Action<string> log;
        readonly Action openSettings;
        readonly Action<string> notice;
        AudioSettings settings;
        float roomGain = 1;
        bool disposed;
        int generation;
        bool reconfiguring;
        internal bool Online { get; private set; }
        internal int Accepted { get; private set; }
        internal int Dropped { get; private set; }
        internal int Active => active.Count;
        internal int Queued(string id) => buses.TryGetValue(id, out var bus) ? bus.Timeline.Count : 0;
        internal event Action Changed;
        internal string UpstreamOrigin { get; set; }
        internal HostPreferences Preferences { get; set; }
        internal AppAudioBridge Apps { get; set; }

        internal AudioBridge(AudioSettings settings, Func<Route, IOutput> factory, Action<Action> onUI, Action<string> send,
            Action<string> log, Action openSettings, Action<string> notice) {
            this.settings = settings;
            this.factory = factory;
            this.onUI = onUI;
            this.send = send;
            this.log = log;
            this.openSettings = openSettings;
            this.notice = notice;
        }
        internal void Receive(string json) {
            if (disposed || json == null || json.Length > 12000) return;
            var packet = Messages.Read(json);
            if (packet == null || packet.Int("v") != 1) return;
            string type = packet.Text("type");
            if (type == "preference") { Preferences?.Update(packet); return; }
            if (type == "hello") {
                if (!Online) { Online = true; log("bridge hello v1"); Changed?.Invoke(); }
                Ready();
                return;
            }
            if (!Online) return;
            if (Apps != null && type != null && type.StartsWith("app", StringComparison.Ordinal)) {
                Apps.Receive(packet, settings.enabled, reconfiguring);
                return;
            }
            if (Program.Cinema && type == "roomGain") {
                // JavaScriptSerializer can deliver 0 and 1 as Int32, slider
                // values as Decimal and scientific notation as Double.
                if (!packet.TryGetValue("gain", out var raw) ||
                    !(raw is int || raw is decimal || raw is double)) return;
                var gain = Convert.ToDouble(raw);
                var seq = packet.Int("seq");
                if (seq <= 0 || !(gain >= 0 && gain <= 1)) return;
                roomGain = (float)gain;
                foreach (var bus in buses.Values) bus.Timeline.RoomGain = roomGain;
                send(Messages.Json(new { v = 1, type = "roomGainAck", seq }));
                return;
            }
            if (type == "settings") { openSettings(); return; }
            var id = packet.Text("id");
            if (id != "playlist" && id != "live" && id != "screen" && !(Program.Cinema && id == "cinema")) return;
            if (type == "close") { Close(id); return; }
            if (type == "flush") {
                if (buses.TryGetValue(id, out var current)) current.Timeline.Flush(id == "cinema");
                return;
            }
            if (type == "open") {
                if (packet.Int("rate") != 48000 || packet.Int("channels") != 2 || !settings.enabled || reconfiguring) {
                    Fail(id, "Windows 音箱组未启用或格式不支持");
                    return;
                }
                Close(id);
                var bus = new AudioBus(id == "cinema" ? settings.ForCinema() : settings, factory, (source, ok) => onUI(() => {
                    if (disposed || !buses.TryGetValue(id, out var current) || current != source) return;
                    if (!ok) {
                        Fail(id, "无法使用所选音箱，请检查连接并刷新音箱组");
                        return;
                    }
                    active.Add(id);
                    send(Messages.Json(new { v = 1, type = "active", id }));
                    log("bridge active " + id + " outputs=" + settings.routes.Length);
                    Changed?.Invoke();
                }), (source, count) => onUI(() => {
                    if (disposed || !buses.TryGetValue(id, out var current) || current != source) return;
                    string message = "部分音箱不可用，仍有 " + count + " 路输出。请刷新音箱组后重新应用。";
                    send(Messages.Json(new { v = 1, type = "notice", message }));
                    notice(message);
                    log("bridge partial " + id + " outputs=" + count);
                }));
                bus.Timeline.RoomGain = roomGain;
                buses[id] = bus;
                consecutiveDrops[id] = 0;
                log("bridge open " + id);
                bus.Start();
                return;
            }
            if (type != "pcm" || !active.Contains(id) || !buses.TryGetValue(id, out var destination)) return;
            var value = packet.Text("pcm");
            byte[] bytes = null;
            if (value?.Length == Timeline.Bytes / 3 * 4) {
                try { bytes = Convert.FromBase64String(value); } catch (FormatException) { }
            }
            if (destination.Timeline.Add(packet.Int("seq"), packet.Long("at"), bytes, Clock.Milliseconds, id == "cinema" ? settings.Tail : 0)) {
                if (id == "live") Apps?.OutputAccepted();
                if (Accepted == 0) log("bridge pcm 48000/2/16");
                Accepted++;
                consecutiveDrops[id] = 0;
            } else {
                Dropped++;
                if (++consecutiveDrops[id] >= 24) Fail(id, "声音数据持续过期或格式不符");
            }
        }
        void Fail(string id, string message) {
            if (id == "live") Apps?.OutputUnavailable();
            Close(id);
            send(Messages.Json(new { v = 1, type = "error", id, message }));
            log("bridge error " + id);
            notice(message + "。本路已静音，请重新选择输出。");
        }
        void Close(string id) {
            if (!buses.TryGetValue(id, out var bus)) return;
            if (id == "live") Apps?.OutputUnavailable();
            buses.Remove(id);
            active.Remove(id);
            consecutiveDrops.Remove(id);
            bus.Dispose();
            log("bridge close " + id);
            Changed?.Invoke();
        }
        void Ready() {
            if (disposed || !Online) return;
            var enabled = settings.enabled && !reconfiguring;
            send(Messages.Json(new { v = 1, type = "ready", platform = "windows", enabled, reconfiguring, origin = UpstreamOrigin,
                appAudio = Apps != null,
                roomGain = Program.Cinema, cinema = Program.Cinema, cinemaPcm = Program.Cinema,
                leadMs = settings.Lead, tailMs = settings.Tail, outputs = enabled ? settings.routes.Length : 0 }));
        }
        internal void Action(string command) {
            if (Online && !disposed && (command == "pause" || command == "play"))
                send(Messages.Json(new { v = 1, type = "action", action = command }));
        }
        internal async Task ConfigureAsync(AudioSettings next) {
            int change = ++generation;
            if (settings.enabled || next.enabled) Apps?.OutputUnavailable(true);
            settings = next;
            reconfiguring = true;
            Ready();
            foreach (var key in buses.Keys.ToArray()) Close(key);
            if (Online) await Task.Delay(100);
            if (disposed || generation != change) return;
            reconfiguring = false;
            Ready();
            log("bridge configured enabled=" + settings.enabled + " outputs=" + settings.routes.Length + " lead=" + settings.Lead);
        }
        internal void Reset() {
            generation++;
            Online = false;
            Apps?.Reset();
            roomGain = 1;
            reconfiguring = false;
            foreach (var key in buses.Keys.ToArray()) Close(key);
        }
        public void Dispose() {
            disposed = true;
            Reset();
            Preferences?.Dispose();
            Preferences = null;
        }
    }
}
