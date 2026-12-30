package lan.nearcast;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.Base64;
import java.util.Iterator;
import org.json.JSONException;
import org.json.JSONObject;

/** Small allowlist shared by the initial APK page and its native MessagePort.
 * Session tickets, credential fields, unknown names and arbitrary objects are never mirrored. */
final class RoomPreferences {
    private final DeviceCookie.Store storage;
    private final JSONObject values = new JSONObject();
    private boolean queued;

    RoomPreferences(DeviceCookie.Store storage) throws IOException {
        this.storage = storage;
        String saved = storage.read();
        if (saved == null || saved.length() > 2048) return;
        try {
            JSONObject input = new JSONObject(saved);
            Iterator<String> names = input.keys();
            while (names.hasNext()) {
                String name = names.next();
                String value = checked(name, input.opt(name));
                if (value != null) values.put(name, value);
            }
        } catch (JSONException malformed) {
            // An invalid setting should never prevent joining a room.
        }
    }

    private static String checked(String name, Object raw) {
        if (!(raw instanceof String)) return null;
        String value = (String)raw;
        if (value.length() > 128) return null;
        switch (name) {
            case "name": case "guestName":
                return value.length() <= 24 && !value.trim().isEmpty() &&
                    !value.matches("(?s).*[\\p{Cc}\\u202a-\\u202e\\u2066-\\u2069].*") ? value : null;
            case "skipDevice": return "1".equals(value) ? value : null;
            case "volume": return value.matches("0(?:\\.[0-9]{1,18})?|1") ? value : null;
            case "speaker.volume": case "guestSpeaker.volume": case "native.room.limit":
                return value.matches("0|[1-9][0-9]?|100") ? value : null;
            case "native.cinema.role":
                return value.matches("stereo|left|right") ? value : null;
            case "native.live.fast":
                return value.matches("[01]") ? value : null;
            case "native.cinema.sync":
                if (!value.matches("-?[0-9]{1,4},-?[0-9]{1,4}")) return null;
                String[] parts = value.split(",");
                return Math.abs(Integer.parseInt(parts[0])) <= 5000 &&
                    Math.abs(Integer.parseInt(parts[1])) <= 5000 ? value : null;
            case "speaker.role": case "guestSpeaker.role":
                return value.matches("stereo|left|right|mono|rearLeft|rearRight") ? value : null;
            case "native.liveDelay.center": case "native.playlistDelay.center":
                return value.matches("[135]000") ? value : null;
            case "native.liveDelay": case "native.playlistDelay":
                if (!value.matches("-?[0-9]{1,4}")) return null;
                return offset(Integer.parseInt(value), 5000) ? value : null;
            case "native.screen.send": case "native.screen.watch":
                try {
                    JSONObject timing = new JSONObject(value);
                    if (timing.length() != 3 || !(timing.opt("buffer") instanceof Integer) ||
                        !(timing.opt("audio") instanceof Integer) || !(timing.opt("video") instanceof Integer)) return null;
                    int center = timing.getInt("buffer");
                    if (center != 1000 && center != 3000 && center != 5000) return null;
                    if (!offset(timing.getInt("audio"), center) || !offset(timing.getInt("video"), center)) return null;
                    return timing.toString();
                } catch (JSONException malformed) { return null; }
            default: return null;
        }
    }

    private static boolean offset(int value, int bound) {
        return value >= -bound && value <= bound && value % 50 == 0;
    }

    // Written on the UI thread, read by WebView's asset loader. Queue at most one outstanding flush.
    synchronized boolean change(JSONObject packet) throws JSONException {
        if (!(packet.opt("key") instanceof String) || !packet.has("value")) return false;
        String key = packet.getString("key");
        if (packet.isNull("value")) {
            if (values.remove(key) == null) return false;
        } else {
            String value = checked(key, packet.opt("value"));
            if (value == null || value.equals(values.opt(key))) return false;
            values.put(key, value);
        }
        if (queued) return false;
        queued = true;
        return true;
    }

    void flush() throws IOException {
        String snapshot;
        synchronized (this) {
            snapshot = values.length() == 0 ? null : values.toString();
            queued = false;
        }
        storage.write(snapshot);
    }

    /** Run before the signed app module initializes. A fresh loopback origin must not inherit old data.
     * Only Base64 bytes are interpolated into code, never a user-supplied string or raw JSON. */
    synchronized byte[] bootstrap() {
        String encoded = Base64.getEncoder().encodeToString(values.toString().getBytes(StandardCharsets.UTF_8));
        String script = "(()=>{try{const s=localStorage;s.clear();const v=JSON.parse(new TextDecoder().decode(" +
            "Uint8Array.from(atob('" + encoded + "'),c=>c.charCodeAt(0))));" +
            "for(const k of Object.keys(v))s.setItem('nearcast.'+k,v[k])}catch{}})();\n";
        return script.getBytes(StandardCharsets.US_ASCII);
    }
}
