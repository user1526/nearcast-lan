package lan.nearcast;

import java.net.URI;

/** The on-screen keypad never accepts a credential, path, hostname or pasted PIN. */
final class TvAddressEntry {
    static final String DELETE = "删除", CLEAR = "清空", PREFIX = "192.168.", PORT = ":4777";
    private String value = "";
    private boolean secure = true;

    TvAddressEntry(String previous) {
        // Preserve 80/443 as well. Omitting the port on this keypad always means 4777.
        if (previous == null || previous.isEmpty()) return;
        try {
            URI saved = URI.create(RoomAddress.normalize(previous));
            secure = "https".equals(saved.getScheme());
            int port = saved.getPort() < 0 ? (secure ? 443 : 80) : saved.getPort();
            value = saved.getHost() + ":" + port;
        } catch (IllegalArgumentException ignored) {
            // A malformed old preference must not prevent the launcher from opening.
        }
    }

    String text() { return value; }
    String protocol() { return secure ? "HTTPS" : "HTTP"; }
    void switchProtocol() { secure = !secure; }

    void press(String key) {
        if (CLEAR.equals(key)) value = "";
        else if (DELETE.equals(key)) value = value.substring(0, Math.max(0, value.length() - 1));
        else if (PREFIX.equals(key)) value = PREFIX;
        else if (PORT.equals(key)) {
            int start = value.indexOf(':');
            if (start >= 0) value = value.substring(0, start);
            if (!value.isEmpty()) value += PORT;
        } else if (value.length() < 21 && key != null && key.length() == 1) {
            char c = key.charAt(0);
            if ((c >= '0' && c <= '9') || ((c == '.' || c == ':') && !value.contains(":")))
                value += key;
        }
    }

    String pendingAddress() {
        if (value.isEmpty()) return "";
        String address = (secure ? "https://" : "http://") + value;
        return value.contains(":") ? address : address + PORT;
    }
}
