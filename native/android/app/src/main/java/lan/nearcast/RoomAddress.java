package lan.nearcast;

import java.net.URI;
import java.util.Locale;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** Literal local IPv4 only. No credentials, redirects, paths, aliases or DNS. */
final class RoomAddress {
    private static final Pattern LOCAL = Pattern.compile(
        "(https?)://([0-9]{1,3}\\.[0-9]{1,3}\\.[0-9]{1,3}\\.[0-9]{1,3})(?::([0-9]{1,5}))?/?",
        Pattern.CASE_INSENSITIVE);

    static String normalize(String value) {
        String input = value == null ? "" : value.trim();
        // A bare address typed by the user uses the default encrypted room.
        // The Invite parser requires a complete URL and never changes schemes.
        boolean shorthand = !input.contains("://");
        if (shorthand) input = "https://" + input;
        Matcher match = LOCAL.matcher(input);
        if (!match.matches()) throw invalid();
        String scheme = match.group(1).toLowerCase(Locale.ROOT);
        String host = match.group(2);
        String[] parts = host.split("\\.");
        int[] octets = new int[4];
        for (int i = 0; i < 4; i++) {
            if (parts[i].length() > 1 && parts[i].startsWith("0")) throw invalid();
            octets[i] = Integer.parseInt(parts[i]);
            if (octets[i] > 255) throw invalid();
        }
        int a = octets[0], b = octets[1];
        if (!(a == 10 || (a == 172 && b >= 16 && b <= 31) || (a == 192 && b == 168) ||
              (a == 169 && b == 254))) throw invalid();
        int standard = scheme.equals("https") ? 443 : 80;
        String requested = match.group(3);
        if (requested != null && requested.startsWith("0")) throw invalid();
        int port = requested == null ? (shorthand ? 4777 : standard) : Integer.parseInt(requested);
        if (port < 1 || port > 65535) throw invalid();
        String address = scheme + "://" + host + (port == standard ? "" : ":" + port);
        if (!host.equals(URI.create(address).getHost())) throw invalid();
        return address;
    }

    /** The browser may prefill the receiver. It cannot initiate a connection or supply credentials. */
    static String roomLink(String url) {
        if (url == null || url.length() > 256) throw invalid();
        try {
            URI uri = new URI(url);
            String query = uri.getRawQuery();
            if (!"nearcast".equals(uri.getScheme()) || !"room".equals(uri.getRawAuthority()) ||
                !"".equals(uri.getRawPath()) || uri.getRawFragment() != null ||
                query == null || !query.startsWith("address=") || query.indexOf('&') >= 0) throw invalid();
            String address = java.net.URLDecoder.decode(query.substring(8), "UTF-8");
            if (!address.equals(address.trim()) || !address.matches("https?://.+")) throw invalid();
            return normalize(stripJoin(address));
        } catch (java.net.URISyntaxException | java.io.UnsupportedEncodingException | IllegalArgumentException error) {
            throw invalid();
        }
    }

    private static String stripJoin(String address) {
        String suffix = "/?join=1";
        return address.endsWith(suffix) ? address.substring(0, address.length() - suffix.length()) : address;
    }

    static String typedRoom(String value) {
        String input = value == null ? "" : value.trim();
        if (input.startsWith("nearcast://room")) return roomLink(input);
        if (input.startsWith("nearcast:")) return new Invite(input).address;
        return normalize(stripJoin(input));
    }

    /** Accept only a private origin and an optional capture mode. Never import a PIN or grant. */
    static final class Invite {
        final String address;
        final boolean audio;
        Invite(String url) {
            String origin = null;
            String mode = null;
            try {
                URI uri = new URI(url);
                if (!"nearcast".equals(uri.getScheme()) || !"join".equals(uri.getRawAuthority()) ||
                    !"".equals(uri.getRawPath()) || uri.getRawFragment() != null ||
                    uri.getRawQuery() == null) throw invalid();
                for (String part : uri.getRawQuery().split("&", -1)) {
                    int split = part.indexOf('=');
                    if (split <= 0) throw invalid();
                    String name = part.substring(0, split);
                    String value = java.net.URLDecoder.decode(part.substring(split+1), "UTF-8");
                    if (name.equals("address") && origin == null) origin = value;
                    else if (name.equals("mode") && mode == null) mode = value;
                    else throw invalid();
                }
            } catch (java.net.URISyntaxException | java.io.UnsupportedEncodingException e) {
                throw invalid();
            }
            if (origin == null || !origin.matches("https?://.+") ||
                (mode != null && !"audio".equals(mode) && !"screen".equals(mode))) throw invalid();
            address = normalize(origin);
            audio = "audio".equals(mode);
        }
    }

    static String label(String label, String fallback) {
        String clean = label == null ? "" : label.replaceAll("[\\p{Cc}\\u202a-\\u202e\\u2066-\\u2069]", "").trim();
        if (clean.isEmpty()) return fallback;
        if (clean.length() <= 24) return clean;
        return clean.substring(0, Character.isHighSurrogate(clean.charAt(23)) ? 23 : 24).trim();
    }

    private static IllegalArgumentException invalid() {
        return new IllegalArgumentException("请填写主机邀请页的完整局域网 IPv4 地址和端口");
    }

    private RoomAddress() {}
}
