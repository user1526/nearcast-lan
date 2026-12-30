package lan.nearcast;

import java.io.IOException;
import java.io.StringReader;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.Locale;
import java.util.Set;
import javax.xml.parsers.ParserConfigurationException;
import javax.xml.parsers.SAXParserFactory;
import okhttp3.HttpUrl;
import org.xml.sax.Attributes;
import org.xml.sax.InputSource;
import org.xml.sax.SAXException;
import org.xml.sax.helpers.DefaultHandler;

/** Pure parsers for the explicitly selected DAV or UPnP server. No network or platform operations. */
final class CinemaDirectory {
    static final class TooLarge extends IOException {}
    static final int LIMIT = 1_500_000, PAGE = 40;
    static final String SERVER = "urn:schemas-upnp-org:device:MediaServer:";
    private static final String CONTENT = "urn:schemas-upnp-org:service:ContentDirectory:";

    static final class Entry {
        final String title;
        final boolean folder;
        final HttpUrl url;
        final String id;

        Entry(String title, boolean folder, HttpUrl url, String id) {
            this.title = title;
            this.folder = folder;
            this.url = url;
            this.id = id;
        }
    }

    static final class Server {
        final String title, service;
        final HttpUrl base, control;

        Server(String title, String service, HttpUrl base, HttpUrl control) {
            this.title = title;
            this.service = service;
            this.base = base;
            this.control = control;
        }
    }

    static final class Page {
        final ArrayList<Entry> items = new ArrayList<>();
        int next = -1;
    }

    static String title(String raw, String fallback) {
        if (raw == null || raw.length() > 4096 || raw.contains("://")) return fallback;
        String clean = raw.replaceAll("[/\\\\\\p{Cc}\\u202a-\\u202e\\u2066-\\u2069]", "").trim();
        if (clean.isEmpty()) return fallback;
        if (clean.length() <= 80) return clean;
        return clean.substring(0, Character.isHighSurrogate(clean.charAt(79)) ? 79 : 80);
    }

    static HttpUrl announcement(String response, String sender) {
        if (response.length() > 8192) return null;
        String[] lines = response.split("\\r?\\n");
        if (lines.length == 0 || !lines[0].matches("HTTP/1\\.[01] 200(?: .*)?")) return null;
        String location = null;
        boolean media = false;
        for (int i = 1; i < lines.length && !lines[i].isEmpty(); i++) {
            int split = lines[i].indexOf(':');
            if (split < 1) continue;
            String key = lines[i].substring(0, split).trim();
            String value = lines[i].substring(split + 1).trim();
            if ("location".equalsIgnoreCase(key)) location = value;
            if ("st".equalsIgnoreCase(key)) media = service(value, SERVER);
        }
        if (!media || location == null) return null;
        try {
            HttpUrl found = CinemaRange.local(location);
            return found.host().equals(sender) ? found : null;
        } catch (IllegalArgumentException invalid) { return null; }
    }

    private static boolean service(String value, String prefix) {
        return value.startsWith(prefix) && value.substring(prefix.length()).matches("[1-9][0-9]?");
    }

    private static HttpUrl resolve(HttpUrl base, String ref, boolean dav) {
        if (ref.isEmpty() || ref.length() > 8192 || ref.contains("\\") || ref.contains("#")) return null;
        HttpUrl found = base.resolve(ref);
        if (found == null || !found.host().equals(base.host()) || !found.username().isEmpty() ||
            !found.password().isEmpty() || (base.isHttps() && !found.isHttps())) return null;
        // DLNA media and control endpoints can use different ports. Only DAV has credentials.
        if (dav && (!base.scheme().equals(found.scheme()) || base.port() != found.port())) return null;
        try { return CinemaRange.local(found.toString()); }
        catch (IllegalArgumentException invalid) { return null; }
    }

    private static boolean video(HttpUrl url, String mime) {
        String path = url.encodedPath().toLowerCase(Locale.ROOT);
        return mime.toLowerCase(Locale.ROOT).startsWith("video/") ||
            path.endsWith(".mp4") || path.endsWith(".m4v") || path.endsWith(".mov") || path.endsWith(".mkv");
    }

    // DLNA.ORG_OP encodes time seek first, byte seek second. Prefer an explicit
    // byte-range resource, then an unspecified one, then a known streaming URL.
    // Within each group prefer the original file over a converted rendition.
    private static int resourceRank(String[] protocol) {
        int seek = 1, original = 1;
        if (protocol.length == 4 && protocol[3].length() <= 4096) {
            for (String part : protocol[3].split(";")) {
                String flag = part.trim().toUpperCase(Locale.ROOT);
                if ("DLNA.ORG_OP=01".equals(flag) || "DLNA.ORG_OP=11".equals(flag)) seek = 2;
                if ("DLNA.ORG_OP=00".equals(flag) || "DLNA.ORG_OP=10".equals(flag)) seek = 0;
                if ("DLNA.ORG_CI=0".equals(flag)) original = 2;
                if ("DLNA.ORG_CI=1".equals(flag)) original = 0;
            }
        }
        return seek * 6 + original * 2 + ("video/mp4".equalsIgnoreCase(protocol[2]) ? 1 : 0);
    }

    static HttpUrl folder(HttpUrl url) {
        String path = url.encodedPath();
        return path.endsWith("/") ? url : url.newBuilder().encodedPath(path + "/").build();
    }

    static Page dav(HttpUrl folder, String body) throws IOException {
        Tag root = xml(body);
        if (!"multistatus".equals(root.tag)) throw new IOException();
        Page page = new Page();
        Set<String> seen = new HashSet<>();
        HttpUrl base = folder(folder);
        for (Tag record : root.children) {
            if (!"response".equals(record.tag)) continue;
            HttpUrl url = resolve(base, record.value("href"), true);
            if (url == null || !url.encodedPath().startsWith(base.encodedPath()) ||
                folder(url).encodedPath().equals(base.encodedPath()) || !seen.add(url.toString())) continue;
            boolean directory = false, available = false;
            String name = "", mime = "";
            for (Tag stat : record.children) {
                if (!"propstat".equals(stat.tag) || !stat.value("status").matches("HTTP/[^ ]+ 2\\d\\d(?: .*)?"))
                    continue;
                Tag prop = stat.first("prop");
                available = true;
                Tag type = prop.first("resourcetype");
                if (type.has("collection")) directory = true;
                if (prop.has("displayname")) name = prop.value("displayname");
                if (prop.has("getcontenttype")) mime = prop.value("getcontenttype");
            }
            if (!available || (!directory && !video(url, mime))) continue;
            if (name.isEmpty()) {
                for (String part : url.pathSegments()) if (!part.isEmpty()) name = part;
            }
            page.items.add(new Entry(title(name, directory ? "文件夹" : "视频"), directory,
                directory ? folder(url) : url, null));
        }
        page.items.sort((a, b) -> a.folder == b.folder ? a.title.compareToIgnoreCase(b.title) : a.folder ? -1 : 1);
        return page;
    }

    static Server describe(HttpUrl location, String body) throws IOException {
        Tag root = xml(body);
        Tag device = root.first("device");
        if (!"root".equals(root.tag) || !service(device.value("deviceType"), SERVER)) throw new IOException();
        HttpUrl base = root.has("URLBase") ? resolve(location, root.value("URLBase"), false) : location;
        if (base == null) throw new IOException();
        for (Tag item : device.first("serviceList").children) {
            String type = item.value("serviceType");
            if (!"service".equals(item.tag) || !service(type, CONTENT)) continue;
            HttpUrl control = resolve(base, item.value("controlURL"), false);
            if (control != null) return new Server(title(device.value("friendlyName"), "DLNA 媒体库"),
                type, base, control);
        }
        throw new IOException();
    }

    static Page browse(Server server, String body, int offset) throws IOException {
        Tag response = xml(body).first("Body").first("BrowseResponse");
        int count = number(response.value("NumberReturned"));
        int total = number(response.value("TotalMatches"));
        Page page = new Page();
        if (count == 0) return page;
        Tag didl = xml(response.value("Result"));
        if (!"DIDL-Lite".equals(didl.tag)) throw new IOException();
        for (Tag item : didl.children) {
            if ("container".equals(item.tag)) {
                if (item.id != null && !item.id.isEmpty() && item.id.length() <= 1024)
                    page.items.add(new Entry(title(item.value("title"), "文件夹"), true, null, item.id));
            } else if ("item".equals(item.tag)) {
                HttpUrl selected = null;
                int best = -1;
                for (Tag res : item.children) {
                    if (!"res".equals(res.tag)) continue;
                    String[] protocol = res.protocol == null ? new String[0] : res.protocol.split(":", 4);
                    if (protocol.length < 3 || !"http-get".equalsIgnoreCase(protocol[0])) continue;
                    HttpUrl url = resolve(server.base, res.text.toString().trim(), false);
                    if (url == null || !video(url, protocol[2])) continue;
                    int rank = resourceRank(protocol);
                    if (rank > best) {
                        selected = url;
                        best = rank;
                    }
                }
                if (selected != null)
                    page.items.add(new Entry(title(item.value("title"), "视频"), false, selected, null));
            }
        }
        if (offset + count < total) page.next = offset + count;
        return page;
    }

    private static int number(String raw) throws IOException {
        if (!raw.matches("[0-9]{1,8}")) throw new IOException();
        return Integer.parseInt(raw);
    }

    private static final class Tag {
        final String tag, id, protocol;
        final ArrayList<Tag> children = new ArrayList<>();
        final StringBuilder text = new StringBuilder();
        Tag(String tag, Attributes attrs) {
            this.tag = tag;
            this.id = attrs == null ? null : attrs.getValue("", "id");
            this.protocol = attrs == null ? null : attrs.getValue("", "protocolInfo");
        }
        Tag first(String name) {
            for (Tag child : children) if (child.tag.equals(name)) return child;
            return EMPTY;
        }
        boolean has(String name) { return first(name) != EMPTY; }
        String value(String name) { return first(name).text.toString().trim(); }
    }
    private static final Tag EMPTY = new Tag("", null);

    private static Tag xml(String body) throws IOException {
        // Both the outer document and the nested DIDL are parsed from already decoded character
        // streams. Block DTDs before the parser runs, including on Android's limited Expat backend.
        if (body.length() > LIMIT) throw new TooLarge();
        if (body.indexOf(0) >= 0 || body.contains("<!DOCTYPE") || body.contains("<!ENTITY"))
            throw new IOException();
        if (body.startsWith("\ufeff")) body = body.substring(1);
        SAXParserFactory factory = SAXParserFactory.newInstance();
        factory.setNamespaceAware(true);
        factory.setValidating(false);
        Tag root = new Tag("", null);
        ArrayDeque<Tag> stack = new ArrayDeque<>();
        stack.push(root);
        try {
            factory.newSAXParser().parse(new InputSource(new StringReader(body)), new DefaultHandler() {
                int count;
                @Override public InputSource resolveEntity(String publicId, String systemId) throws SAXException {
                    throw new SAXException();
                }
                @Override public void startElement(String uri, String local, String q, Attributes attrs) throws SAXException {
                    if (++count > 12000 || attrs.getLength() > 64) throw new SAXException(new TooLarge());
                    if (stack.size() > 24) throw new SAXException();
                    Tag next = new Tag(local, attrs);
                    stack.peek().children.add(next);
                    stack.push(next);
                }
                @Override public void endElement(String uri, String local, String q) { stack.pop(); }
                @Override public void characters(char[] chars, int start, int length) throws SAXException {
                    if (stack.peek().text.length() + length > LIMIT) throw new SAXException(new TooLarge());
                    stack.peek().text.append(chars, start, length);
                }
            });
        } catch (SAXException malformed) {
            if (malformed.getException() instanceof TooLarge) throw (TooLarge)malformed.getException();
            throw new IOException();
        } catch (ParserConfigurationException malformed) { throw new IOException(); }
        if (root.children.size() != 1) throw new IOException();
        return root.children.get(0);
    }

    private CinemaDirectory() {}
}
