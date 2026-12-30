package lan.nearcast;

import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashSet;
import java.util.List;
import java.util.Objects;
import java.util.UUID;
import java.util.function.Predicate;

final class LiveTrack {
    static final LocalPlayback local = new LocalPlayback();

    /** One room page and one capture session can coexist in this process. Claim the sender's
     * sources before subscribing, and remove only the matching page/session when it closes. */
    static final class LocalPlayback {
        private Object viewer, sender;
        private String viewing, sharing;
        private List<String> listening = Collections.emptyList();
        private LiveTrack[] tracks;
        private Runnable changed;
        private String session, origin, member;
        private LiveTrack[] published;
        private Runnable receiverChanged;
        private Predicate<String> openReceiver;
        private final HashSet<String> matched = new HashSet<>();

        // Observe the existing room page even while sender playback is off.
        // No session key, room address or new playback grant crosses the bridge.
        synchronized void watch(String key, String address, LiveTrack[] sources, Runnable notify) {
            matched.clear();
            session = key;
            origin = address;
            published = sources;
            receiverChanged = notify;
            if (changed != null) changed.run();
        }

        synchronized void unwatch(String key) {
            if (!key.equals(session)) return;
            session = origin = null;
            published = null;
            matched.clear();
            receiverChanged = null;
            if (changed != null) changed.run();
        }

        synchronized boolean watching(String key) { return key.equals(session); }

        synchronized String receiverTrack(String key) {
            if (key.equals(session) && published != null)
                for (LiveTrack track : published)
                    if (track.approved && !track.removed && listening.contains(track.id)) return track.id;
            return null;
        }

        synchronized String receiverMember(String key) {
            return receiverTrack(key) == null ? null : member;
        }

        boolean open(String key) {
            final String id;
            final Predicate<String> open;
            synchronized (this) {
                id = receiverTrack(key);
                open = openReceiver;
            }
            return id != null && open != null && open.test(id);
        }

        private void notifyReceiverChange() {
            if (receiverChanged != null) receiverChanged.run();
        }

        synchronized void attach(Object owner, String origin, Runnable notify) {
            attach(owner, origin, notify, null);
        }

        synchronized void attach(Object owner, String origin, Runnable notify, Predicate<String> open) {
            if (viewer != owner || !origin.equals(viewing)) {
                matched.clear();
                listening = Collections.emptyList();
                member = null;
                notifyReceiverChange();
            }
            viewer = owner;
            viewing = origin;
            changed = notify;
            openReceiver = open;
        }

        synchronized void detach(Object owner) {
            if (owner != viewer) return;
            viewer = null;
            viewing = null;
            changed = null;
            openReceiver = null;
            member = null;
            matched.clear();
            listening = Collections.emptyList();
            notifyReceiverChange();
        }

        synchronized void receiving(Object owner, String[] ids) {
            receiving(owner, ids, null);
        }

        synchronized void receiving(Object owner, String[] ids, String id) {
            if (viewer != owner) return;
            if (Objects.equals(member, id) && listening.equals(Arrays.asList(ids))) return;
            listening = Arrays.asList(ids.clone());
            member = id;
            notifyReceiverChange();
        }

        synchronized boolean claim(Object owner, String origin, LiveTrack[] sources) {
            if (sender != null && sender != owner) return false;
            for (LiveTrack track : sources)
                if (track.approved && !track.removed && listening.contains(track.id)) return false;
            sender = owner;
            sharing = origin;
            tracks = sources;
            refresh(owner);
            return true;
        }

        synchronized void refresh(Object owner) {
            if ((sender == owner || owner.equals(session)) && changed != null) changed.run();
        }

        synchronized void release(Object owner) {
            if (sender != owner) return;
            sender = null;
            sharing = null;
            tracks = null;
            if (changed != null) changed.run();
        }

        synchronized List<String> monitored(Object owner) {
            return visible(owner, tracks, sharing);
        }

        synchronized List<String> shared(Object owner) {
            return visible(owner, published, origin);
        }

        private List<String> visible(Object owner, LiveTrack[] sources, String address) {
            if (owner != viewer || sources == null) return Collections.emptyList();
            List<String> ids = new ArrayList<>();
            // A different room may only see IDs it already supplied (e.g. an alternate LAN address).
            for (LiveTrack track : sources) {
                if (!track.approved || track.removed) continue;
                // Keep the control visible after a duplicate subscription has been cancelled.
                if (listening.contains(track.id)) matched.add(track.id);
                if (address.equals(viewing) || matched.contains(track.id)) ids.add(track.id);
            }
            return ids;
        }
    }

    static final int RATE = 48000;
    static final int SAMPLES = RATE * 40 / 1000;
    static final int BYTES = SAMPLES * 2 * 2;
    final String id = UUID.randomUUID().toString();
    final int uid; // -1 = explicitly selected eligible system mix
    final String label;
    volatile boolean approved;
    volatile boolean removed;
    private int sequence;

    LiveTrack(int uid, String label) {
        this.uid = uid;
        this.label = RoomAddress.label(label, "应用声音");
    }

    byte[] encode(byte[] data) {
        if (data.length != BYTES) throw new IllegalArgumentException("帧长度错误");
        // Big endian envelope, unchanged little endian stereo AudioRecord payload.
        return ByteBuffer.allocate(52 + BYTES).putInt(0x4e434c31)
                .put(id.getBytes(StandardCharsets.US_ASCII)).putInt(sequence++)
                .putDouble(0).put(data).array();
    }
}
