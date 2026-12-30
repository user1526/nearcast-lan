package lan.nearcast;

import java.util.UUID;
import org.json.JSONArray;
import org.json.JSONObject;

/** Pure JVM regression for receiver counts and same-process handoff. */
final class LiveAudienceChecks {
    private static String id() { return UUID.randomUUID().toString(); }

    private static void check(boolean ok) {
        if (!ok) throw new AssertionError();
    }

    private static JSONObject source(String[] listeners, String... followers) throws Exception {
        return new JSONObject().put("listeners", new JSONArray(listeners))
            .put("followers", new JSONArray(followers));
    }

    public static void main(String[] args) throws Exception {
        String sender = id(), room = id(), standard = id(), fast = id(), custom = id();
        RoomLink.Audience now = new RoomLink.Audience();
        check(now.add(source(new String[]{sender, room, standard, fast}, sender, room, standard, custom), sender));
        check(!now.add(source(new String[]{standard, custom}, standard), sender));
        check(now.total(room) == 3 && now.following(room) == 1);
        RoomLink.Audience changed = new RoomLink.Audience();
        changed.add(source(new String[]{room, standard, fast, custom}, room), sender);
        check(!now.same(changed) && changed.total(room) == 3 && changed.following(room) == 0);
        changed.add(new JSONObject().put("listeners", new JSONArray().put(custom)), sender);
        check(changed.following(room) == -1);

        LiveTrack.LocalPlayback gate = new LiveTrack.LocalPlayback();
        LiveTrack track = new LiveTrack(12345, "app");
        track.approved = true;
        LiveTrack[] tracks = {track};
        Object page = new Object(), other = new Object(), capture = new Object();
        int[] jumps = {0}, updates = {0};
        gate.attach(page, "local", () -> {}, selected -> {
            check(track.id.equals(selected));
            jumps[0]++;
            return true;
        });
        gate.watch(sender, "local", tracks, () -> updates[0]++);
        check(gate.shared(page).contains(track.id) && gate.monitored(page).isEmpty());
        gate.receiving(page, new String[]{track.id}, room);
        check(!gate.claim(capture, "local", tracks) && gate.open(sender));
        check(jumps[0] == 1 && room.equals(gate.receiverMember(sender)));
        check(!gate.open(id()));
        gate.receiving(page, new String[]{}, null);
        check(!gate.open(sender) && gate.claim(capture, "local", tracks));
        check(updates[0] == 2 && gate.monitored(page).contains(track.id));
        gate.attach(other, "different", () -> {});
        gate.detach(page);
        check(gate.shared(other).isEmpty() && gate.monitored(other).isEmpty());
        gate.receiving(other, new String[]{track.id}, room);
        check(gate.monitored(other).contains(track.id) && !gate.open(sender));
        gate.receiving(other, new String[]{}, null);
        check(gate.monitored(other).contains(track.id));
        gate.release(capture);
        gate.unwatch(id());
        check(gate.watching(sender));
        gate.unwatch(sender);
        check(gate.shared(other).isEmpty() && gate.receiverMember(sender) == null);
        System.out.println("ANDROID_LIVE_AUDIENCE_OK");
    }
}
