using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Windows.Forms;

namespace Nearcast {
    // A TLS host's admin console uses a fresh loopback port every launch.
    // Index by the actual hosting port and mode, never by the temporary URL.
    // A guest gateway can likewise change port after a collision. Its settings
    // are bound to the upstream address and accepted leaf, never the console.
    sealed class HostPreferences : IDisposable {
        readonly List<string> keys = new List<string> {
            "volume",
            "native.playlistDelay", "native.playlistDelay.center", "native.liveDelay", "native.liveDelay.center",
            "native.screen.send", "native.screen.watch"
        };
        readonly Dictionary<string, string> saved = new Dictionary<string, string>();
        readonly Timer timer = new Timer { Interval = 300 };
        readonly string path;
        readonly byte[] entropy;
        readonly string guestOrigin;
        bool changed;

        static string ConsoleScope(string mode, int port) {
            if ((mode != "local" && mode != "http" && mode != "https") || !RoomAddress.ValidHostPort(port))
                throw new ArgumentException("无效的主机偏好范围。");
            return "console-" + mode + "-" + port;
        }
        internal HostPreferences(string mode, int port) : this(ConsoleScope(mode, port), null) { }
        internal HostPreferences(HostTrust trust) : this("guest-" + trust.Origin + "/" + trust.Pin, trust) { }

        HostPreferences(string scope, HostTrust trust) {
            if (Program.Cinema) keys.AddRange(new[] { "native.cinema.sync", "native.cinema.role", "native.live.fast", "native.room.limit" });
            if (trust != null) {
                if (trust.PageOrigin == null || trust.Pin == null) throw new InvalidOperationException();
                guestOrigin = trust.PageOrigin;
                keys.AddRange(new[] { "guestName", "guestSpeaker.volume", "guestSpeaker.role", "skipDevice" });
            } else keys.AddRange(new[] { "name", "speaker.volume", "speaker.role" });
            path = trust?.PreferencePath ?? Path.Combine(Program.Home, scope + ".dat");
            entropy = Encoding.UTF8.GetBytes("Nearcast.UI.v1:" + scope);
            timer.Tick += (s, e) => Flush();
            try {
                if (!File.Exists(path) || new FileInfo(path).Length > 8192 ||
                    (File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0) return;
                var bytes = ProtectedData.Unprotect(File.ReadAllBytes(path), entropy, DataProtectionScope.CurrentUser);
                var data = Messages.Read(Encoding.UTF8.GetString(bytes));
                if (data == null) return;
                foreach (var key in keys)
                    if (Valid(key, data.Text(key))) saved[key] = data.Text(key);
            } catch (Exception e) when (e is IOException || e is UnauthorizedAccessException || e is CryptographicException) {
                Program.Log("host UI preferences unavailable");
            }
        }

        static bool Center(int v) => v == 1000 || v == 3000 || v == 5000;
        static bool Offset(int v, int max) => v >= -max && v <= max && v % 50 == 0;
        static bool Valid(string key, string value) {
            if (value == null || value.Length > 256) return false;
            switch (key) {
                case "native.live.fast": return value == "1" || value == "0";
                case "native.cinema.role": return value == "stereo" || value == "left" || value == "right";
                case "native.cinema.sync":
                    if (!Regex.IsMatch(value, @"\A-?[0-9]{1,4},-?[0-9]{1,4}\z")) return false;
                    foreach (string field in value.Split(','))
                        if (Math.Abs(int.Parse(field, CultureInfo.InvariantCulture)) > 5000) return false;
                    return true;
                case "skipDevice": return value == "1";
                case "name": case "guestName":
                    return value.Length <= 24 && !string.IsNullOrWhiteSpace(value) &&
                        !Regex.IsMatch(value, @"[\p{Cc}\u202a-\u202e\u2066-\u2069]");
                case "volume":
                    return decimal.TryParse(value, NumberStyles.AllowDecimalPoint, CultureInfo.InvariantCulture,
                        out var gain) && gain >= 0 && gain <= 1;
                case "native.room.limit": return Regex.IsMatch(value, @"\A([0-9]{1,2}|100)\z");
                case "speaker.volume": case "guestSpeaker.volume":
                    return int.TryParse(value, NumberStyles.None, CultureInfo.InvariantCulture, out var volume) && volume <= 100;
                case "speaker.role": case "guestSpeaker.role":
                    return Regex.IsMatch(value, @"\A(stereo|left|right|mono|rearLeft|rearRight)\z");
                case "native.playlistDelay.center": case "native.liveDelay.center":
                    return value == "1000" || value == "3000" || value == "5000";
                case "native.playlistDelay": case "native.liveDelay":
                    return int.TryParse(value, NumberStyles.AllowLeadingSign, CultureInfo.InvariantCulture, out var ms) && Offset(ms, 5000);
                case "native.screen.send": case "native.screen.watch":
                    var timing = Messages.Read(value);
                    return timing != null && timing.Count == 3 && Center(timing.Int("buffer")) &&
                        Offset(timing.Int("audio"), timing.Int("buffer")) && Offset(timing.Int("video"), timing.Int("buffer"));
                default: return false;
            }
        }

        internal void Update(Dictionary<string, object> packet) {
            string key = packet.Text("key");
            if (!keys.Contains(key) || !packet.TryGetValue("value", out var raw)) return;
            if (raw == null) {
                if (!saved.Remove(key)) return;
            } else {
                if (!(raw is string value) || !Valid(key, value) || (saved.TryGetValue(key, out var old) && old == value)) return;
                saved[key] = value;
            }
            changed = true;
            // An offline sign-out must take effect even if the process exits
            // before the debounce timer for ordinary UI changes has fired.
            if (key == "skipDevice") Flush();
            else if (!timer.Enabled) timer.Start();
        }

        internal string RestoreScript(RoomAddress target) {
            if (guestOrigin == null ? !target.Local || target.Page.Host != "127.0.0.1" :
                target.Local || target.Origin != guestOrigin || target.Page.Query != "?join=1") throw new ArgumentException();
            // Pass data as base64, never executable text. Restore only in the
            // top-level room before the bundled client reads the settings.
            var payload = Convert.ToBase64String(Encoding.UTF8.GetBytes(Messages.Json(saved)));
            return "(()=>{if(self!==top||location.origin!==" + Messages.Json(target.Origin) +
                "||location.pathname!=='/'||location.search!==" + Messages.Json(target.Page.Query) + ")return;try{" +
                "const values=JSON.parse(new TextDecoder().decode(Uint8Array.from(atob('" + payload + "'),c=>c.charCodeAt(0))));" +
                "for(const k of " + Messages.Json(keys) + "){const id='nearcast.'+k;" +
                "if(Object.prototype.hasOwnProperty.call(values,k))localStorage.setItem(id,values[k]);" +
                // Keep an existing browser-only exit marker during upgrade.
                // Explicit re-pairing removes it in the browser before posting null.
                "else if(k==='skipDevice'&&localStorage.getItem(id)==='1')" +
                "window.chrome.webview.postMessage(JSON.stringify({v:1,type:'preference',key:k,value:'1'}));" +
                "else localStorage.removeItem(id)}" +
                "}catch{}})()";
        }

        void Flush() {
            timer.Stop();
            if (!changed) return;
            var temp = path + "." + Guid.NewGuid().ToString("N");
            try {
                var raw = Encoding.UTF8.GetBytes(Messages.Json(saved));
                var data = ProtectedData.Protect(raw, entropy, DataProtectionScope.CurrentUser);
                try {
                    using (var stream = new FileStream(temp, FileMode.CreateNew, FileAccess.Write, FileShare.None))
                        stream.Write(data, 0, data.Length);
                    if (File.Exists(path)) File.Replace(temp, path, null);
                    else File.Move(temp, path);
                    changed = false;
                } finally { if (File.Exists(temp)) File.Delete(temp); }
            } catch (Exception e) when (e is IOException || e is UnauthorizedAccessException || e is CryptographicException) {
                Program.Log("host UI preferences could not be saved");
            }
        }

        public void Dispose() {
            Flush();
            timer.Dispose();
        }
    }
}
