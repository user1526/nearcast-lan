package lan.nearcast;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Base64;
import org.json.JSONArray;
import org.json.JSONObject;

/** JVM-only tests use the same mixer, route selection and authenticated transfer code as both APKs. */
public final class ClientChecks {
    private static void expect(boolean value, String message) {
        if (!value) throw new AssertionError(message);
    }

    private static byte[] frame(int left, int right) {
        ByteBuffer pcm = ByteBuffer.allocate(PcmMixer.FRAME_BYTES).order(ByteOrder.LITTLE_ENDIAN);
        while (pcm.hasRemaining()) pcm.putShort((short)left).putShort((short)right);
        return pcm.array();
    }

    private static void render(PcmMixer mixer, long at, int channel, int gain, int delay, int left, int right) {
        PcmMixer.Output route = new PcmMixer.Output(0, channel, gain, delay);
        short[] out = new short[PcmMixer.BLOCK_SAMPLES];
        mixer.render(at, route, out);
        for (int i = 0; i < out.length; i += 2)
            expect(out[i] == left && out[i + 1] == right, "unexpected L/R at " + at + ", sample " + i);
    }

    private static void pcm() {
        PcmMixer mixer = new PcmMixer();
        long start = 1750000000000L;
        byte[] a = frame(12000, -4000);
        byte[] b = frame(2000, 8000);
        expect(PcmMixer.FRAME_BYTES == 7680 && PcmMixer.BLOCK_SAMPLES == 960, "PCM format");
        expect(PcmMixer.index("live") == 1 && PcmMixer.index("other") == -1, "bus names");
        expect(!mixer.offer(0, 0, start, a, start), "closed bus");
        mixer.setEnabled(0, true);
        expect(!mixer.offer(0, 0, start, a, start + 1000), "stale PCM");
        expect(!mixer.offer(0, 0, start, a, start - 5000), "unbounded lead");
        expect(!mixer.offer(0, 0, start, new byte[1], start), "length check");
        expect(mixer.offer(0, 0, start, a, start - 165), "first packet");
        expect(!mixer.offer(0, 0, start, a, start - 120), "duplicate");
        expect(mixer.offer(0, 1, start + 44, b, start - 120), "jitter");
        render(mixer, start - 10, PcmMixer.STEREO, 100, 0, 0, 0);
        render(mixer, start, PcmMixer.STEREO, 100, 0, 12000, -4000);
        render(mixer, start + 40, PcmMixer.STEREO, 100, 0, 2000, 8000);
        render(mixer, start + 80, PcmMixer.STEREO, 100, 0, 0, 0);
        render(mixer, start + 5000, PcmMixer.LEFT, 100, 5000, 12000, 12000);
        render(mixer, start - 1000, PcmMixer.RIGHT, 75, -1000, -3000, -3000);
        render(mixer, start + 50, PcmMixer.MONO, 100, 50, 4000, 4000);
        render(mixer, start, PcmMixer.REAR_LEFT, 100, 0, 0, 0);
        render(mixer, start + 15, PcmMixer.REAR_LEFT, 100, 0, 5600, 5600);
        render(mixer, start + 15, PcmMixer.REAR_RIGHT, 100, 0, -5600, -5600);
        short[] partial = new short[PcmMixer.BLOCK_SAMPLES];
        mixer.render(start + 35, new PcmMixer.Output(0, 0, 100, 0), partial);
        expect(partial[478] == 12000 && partial[480] == 2000, "frame boundary");
        mixer.setEnabled(1, true);
        mixer.setEnabled(2, true);
        expect(mixer.offer(1, 1, start, b, start), "second bus");
        mixer.setGain(1, 50);
        render(mixer, start, PcmMixer.STEREO, 100, 0, 13000, 0);
        expect(mixer.offer(2, 1, start, frame(30000, -32768), start), "third bus");
        render(mixer, start, PcmMixer.STEREO, 100, 0, 32767, -32768);
        mixer.setEnabled(1, false);
        mixer.setEnabled(2, false);
        render(mixer, start, PcmMixer.STEREO, 100, 0, 12000, -4000);
        mixer.setEnabled(0, false);
        render(mixer, start, PcmMixer.STEREO, 100, 0, 0, 0);

        mixer.setEnabled(0, true);
        for (int i = 0; i < 10000; i++)
            expect(mixer.offer(0, i, start + i * 40L, a, start + i * 40L - 160), "timeline");
        expect(mixer.queued(0) <= 175, "queue must be bounded");
        mixer.prune(start + 400000, 5000);
        render(mixer, start + 399990, PcmMixer.STEREO, 100, 5000, 12000, -4000);
        mixer.prune(start + 410000, 0);
        expect(mixer.queued(0) == 0, "stale queue");
        mixer.discard();
        for (int direction : new int[]{-1, 1}) {
            for (int i = 0; i < 160; i++) {
                long time = start + i * 40L + direction * (i / 5);
                expect(mixer.offer(0, i, time, a, time - 165), "drift input");
            }
            for (int ms = 5000; ms < 6200; ms += 10)
                render(mixer, start + ms, PcmMixer.STEREO, 100, 5000, 12000, -4000);
            mixer.discard();
            render(mixer, start + 5000, PcmMixer.STEREO, 100, 5000, 0, 0);
        }
        System.out.println("PASS PCM format, continuity, independent buses, gain, delay, roles and queue caps");
    }

    private static void shortWrites() {
        // Every 10 ms the track accepts 8 ms, starting 1 ms into a block. Each pump therefore
        // starts at 1, 9, 7, 5 or 3 ms. Waiting for an aligned write loses 4.8 s in 24 s.
        PcmMixer mixer = new PcmMixer();
        mixer.setEnabled(0, true);
        PcmMixer.Output route = new PcmMixer.Output(0, PcmMixer.STEREO, 100, 0);
        byte[] data = frame(400, -400);
        short[] samples = new short[PcmMixer.BLOCK_SAMPLES];
        long start = 1750000000000L, cursor = 0;
        int offset = PcmMixer.SAMPLES_MS, blocks = 0;
        for (int elapsed = 0; elapsed < 24000; elapsed += 10) {
            long now = start + elapsed;
            if (elapsed % 40 == 0)
                expect(mixer.offer(0, elapsed / 40, now + 200, data, now), "packet during short writes");
            mixer.prune(now, 0);
            long nextSample = now + 80;
            cursor = PcmMixer.blockCursor(cursor, offset, nextSample);
            expect(Math.abs(cursor + offset / PcmMixer.SAMPLES_MS - nextSample) <= 35, "partial write drift");
            offset += 8 * PcmMixer.SAMPLES_MS;
            if (offset < PcmMixer.BLOCK_SAMPLES) continue;
            offset -= PcmMixer.BLOCK_SAMPLES;
            cursor += PcmMixer.BLOCK_MS;
            if (elapsed >= 200) {
                expect(mixer.render(cursor, route, samples) == 1, "cursor fell behind pruned PCM");
                blocks++;
            }
        }
        expect(blocks == 1904, "continuous output after lead-in");
        // Sender monitoring uses elapsed time. Keep jitter smoothing and account for stereo
        // samples already submitted when the presentation clock jumps in either direction.
        int partial = 6 * PcmMixer.SAMPLES_MS + 2;
        expect(PcmMixer.blockCursor(1000, partial, 1041) == 1000, "partial write jitter threshold");
        expect(PcmMixer.blockCursor(1000, partial, 1042) == 1036, "partial write progress");
        expect(PcmMixer.blockCursor(1100, partial, 1006) == 1000, "earlier hardware presentation");
        expect(PcmMixer.blockCursor(0, 0, 5000) == 5000, "initial aligned write");
        System.out.println("PASS continuous short writes, presentation clock recovery and PCM pruning");
    }

    private static void cinema() {
        PcmMixer mixer = new PcmMixer();
        int movie = PcmMixer.index("cinema");
        expect(movie == 3 && PcmMixer.index("screen") == 2 && PcmMixer.index("playlist") == 0, "stable IDs");
        long now = 1750000000000L, at = now + 1450;
        byte[] stereo = frame(12000, -6000);
        mixer.setEnabled(movie, true);
        expect(mixer.presentationLimit(120) == 350, "use film pre-read for long hardware routes");
        expect(mixer.offer(movie, 1, at, stereo, now), "cinema pre-read");
        expect(!mixer.offer(movie, 2, now + 1601, stereo, now), "bounded lead");
        render(mixer, at, PcmMixer.REAR_LEFT, 100, 0, 12000, -6000);
        render(mixer, at - 1, PcmMixer.RIGHT, 50, -1, 6000, -3000);
        render(mixer, at + 1, PcmMixer.MONO, 0, 1, 0, 0);
        mixer.setGain(movie, 50);
        mixer.setEnabled(1, true);
        expect(mixer.presentationLimit(120) == 120, "shorter live output lead takes precedence");
        expect(mixer.offer(1, 1, at - 15, frame(10000, 0), now), "live and movie");
        render(mixer, at, PcmMixer.REAR_LEFT, 100, 0, 9500, 500);
        mixer.setGain(movie, 0);
        render(mixer, at, PcmMixer.REAR_LEFT, 100, 0, 3500, 3500);
        mixer.setEnabled(1, false);
        expect(mixer.presentationLimit(120) == 350, "restore film route lead after live stop");
        mixer.setGain(movie, 50);
        expect(mixer.offer(movie, 2, at + 39, stereo, now), "sub-frame jitter");
        render(mixer, at, PcmMixer.LEFT, 100, 0, 6000, -3000);
        mixer.flush(movie);
        expect(!mixer.offer(movie, 2, at, stereo, now), "reject old movie sequence");
        expect(mixer.offer(movie, 3, at + 130, stereo, now), "seek by 50 ms");
        render(mixer, at + 80, PcmMixer.STEREO, 100, 0, 0, 0);
        render(mixer, at + 130, PcmMixer.STEREO, 100, 0, 6000, -3000);
        mixer.flush(movie);
        expect(!mixer.offer(movie, 4, now - 5000, stereo, now), "do not rewind an undelayed output");
        expect(mixer.offer(movie, 4, now - 5000, stereo, now, 5000), "refill delayed cinema route");
        render(mixer, now, PcmMixer.STEREO, 100, 5000, 6000, -3000);
        expect(!mixer.offer(movie, 5, now - 5300, stereo, now, 5000), "bounded delayed cinema replay");
        cinemaGap();
        System.out.println("PASS cinema lead, single channel mapping, local mix, mute and distinct seek clock");
    }

    private static void cinemaGap() {
        // A slow client can lose a frame without its stereo partner losing one.
        // Older relays and locally skipped frames may carry a contiguous sequence.
        long now = 1750000000000L;
        for (int increment : new int[]{1, 2}) {
            PcmMixer full = new PcmMixer(), partial = new PcmMixer();
            full.setEnabled(PcmMixer.CINEMA, true);
            partial.setEnabled(PcmMixer.CINEMA, true);
            for (int i = 0; i < 32; i++) {
                int level = (i + 1) * 200;
                byte[] data = frame(level, -level);
                expect(full.offer(PcmMixer.CINEMA, i, now + 40L * i, data, now), "complete side");
                if (i != 1) {
                    int seq = i == 0 ? 0 : i - 2 + increment;
                    expect(partial.offer(PcmMixer.CINEMA, seq, now + 40L * i, data, now), "side with a hole");
                }
            }
            for (int ms = 0; ms < 1280; ms += 10) {
                int level = (ms / 40 + 1) * 200;
                render(full, now + ms, PcmMixer.STEREO, 100, 0, level, -level);
                if (ms >= 40 && ms < 80) level = 0;
                render(partial, now + ms, PcmMixer.STEREO, 100, 0, level, -level);
            }
        }
        System.out.println("PASS missing 40 ms movie frame stays silent, both sides resume at the same sample");
    }

    private static void volume() {
        for (Object malformed : new Object[]{null, -0.1, 1.000000001, "0.9", true, Double.NaN, Double.POSITIVE_INFINITY})
            expect(PcmMixer.GainRamp.checked(malformed, 0) == 0, "invalid gain unmuted local playback");
        expect(PcmMixer.GainRamp.checked(0, 1) == 0 && PcmMixer.GainRamp.checked(.35, 1) == .35f,
            "valid mute and attenuation");
        PcmMixer.GainRamp ramp = new PcmMixer.GainRamp();
        expect(ramp.at(0, 0) == 0 && ramp.at(80, 0) == 0, "mute before attaching");
        expect(ramp.at(100, .5f) == 0 && ramp.at(120, .5f) == .25f, "fade in");
        expect(ramp.at(120, 0) == .25f && ramp.at(140, 0) == .125f && ramp.at(160, 0) == 0,
            "smooth rapid retarget and mute");
        expect(ramp.at(200, .4f) == 0 && ramp.at(240, .4f) == .4f, "restore attenuated gain");
        PcmMixer.Output[] selected = { new PcmMixer.Output(7, 0, 26, 0), new PcmMixer.Output(9, 0, 40, 0) };
        expect(PcmMixer.fallbackGain(selected, 100) == 26 && PcmMixer.fallbackGain(selected, 12) == 12,
            "preserve quieter level on fallback");
        expect(PcmMixer.fallbackGain(selected, 0) == 0, "restore saved mute");
        selected[1] = new PcmMixer.Output(9, 0, 0, 0);
        expect(PcmMixer.fallbackGain(selected, 85) == 0, "keep active mute on reconnect");
        System.out.println("PASS bounded smooth output gain, local mute and low-volume route fallback");
    }

    private static void flush() {
        long now = 1750000000000L;
        PcmMixer.Output route = new PcmMixer.Output(0, PcmMixer.STEREO, 100, 0);
        short[] samples = new short[PcmMixer.BLOCK_SAMPLES];
        for (int remove = 0; remove < PcmMixer.IDS.length; remove++) {
            PcmMixer mixer = new PcmMixer();
            for (int bus = 0; bus < PcmMixer.IDS.length; bus++) {
                mixer.setEnabled(bus, true);
                mixer.setGain(bus, 50);
                int value = 200 << bus;
                byte[] data = frame(value, -value);
                expect(mixer.offer(bus, 21, now, data, now), "initial bus");
                expect(mixer.offer(bus, 22, now + 40, data, now), "queued bus");
            }
            expect(mixer.render(now, route, samples) == 15, "four contributing buses");
            mixer.flush(remove);
            mixer.flush(remove);
            int left = 1500 - (100 << remove);
            expect(mixer.render(now, route, samples) == (15 ^ (1 << remove)), "remaining contributors");
            render(mixer, now, PcmMixer.STEREO, 100, 0, left, -left);
            render(mixer, now + 5040, PcmMixer.STEREO, 100, 5000, left, -left);
            for (int bus = 0; bus < PcmMixer.IDS.length; bus++)
                expect(mixer.queued(bus) == (bus == remove ? 0 : 2), "unrelated bus queue changed");
            byte[] after = frame(2400, -2400);
            expect(!mixer.offer(remove, 22, now + 40, after, now), "flush replayed previous sequence");
            expect(mixer.offer(remove, 23, now + 98, after, now), "open after flush");
            render(mixer, now + (remove == PcmMixer.CINEMA ? 98 : 80), PcmMixer.STEREO, 100, 0, 1200, -1200);
            mixer.setEnabled(remove, false);
            mixer.flush(remove);
            expect(!mixer.offer(remove, 24, now + 120, after, now), "flush reopened closed bus");
        }
        System.out.println("PASS one-bus PCM purge, delayed remixes, sequence, clock and gain continuity");
    }

    private static void routes() {
        PcmMixer.Output[] routes = {new PcmMixer.Output(4, 1, 100, -1200), new PcmMixer.Output(6, 2, 100, 0)};
        expect(PcmMixer.leadMs(routes) == 1200, "lead cap");
        expect(PcmMixer.renderAhead(1200, routes[0]) == 120, "bounded early output");
        expect(PcmMixer.tailMs(routes) == 0, "no delayed rendering");
        expect(PcmMixer.tailMs(new PcmMixer.Output[]{new PcmMixer.Output(4, 4, 100, 5200)}) == 5015,
            "delayed rear output");
        int[] actual = {4, 6};
        expect(PcmMixer.usable(routes, actual, 0) && PcmMixer.usable(routes, actual, 1), "dual route");
        actual[0] = 6;
        expect(!PcmMixer.usable(routes, actual, 0) && PcmMixer.usable(routes, actual, 1), "same device");
        actual[1] = -1;
        expect(!PcmMixer.usable(routes, actual, 1), "missing device");
        actual[1] = 9;
        expect(!PcmMixer.usable(routes, actual, 1), "unexpected route");
        System.out.println("PASS distinct, merged, disconnected and unexpectedly rerouted outputs");
    }

    private static void policy() throws Exception {
        String receiver = "nearcast://room?address=https%3A%2F%2F192.168.1.9%3A4777";
        expect(RoomAddress.roomLink(receiver).equals("https://192.168.1.9:4777"), "receiver link");
        expect(RoomAddress.roomLink(receiver + "%2F%3Fjoin%3D1").equals("https://192.168.1.9:4777"),
            "receiver link with join hint");
        expect(RoomAddress.typedRoom("http://10.0.0.1:4777/?join=1").equals("http://10.0.0.1:4777"),
            "pasted invitation");
        for (String rejected : new String[]{receiver + "&code=123456", receiver + "&mode=audio",
            receiver + "&address=x", receiver + "%23hidden", receiver + "#", receiver + "%2Fapi",
            receiver.replace("://room", "://join"), receiver.replace("://room", "://room@other"),
            receiver.replace("192.168.1.9", "8.8.8.8"), "nearcast://room?address=10.0.0.2",
            "nearcast://room?address=file%3A%2F%2F10.0.0.2", receiver + "%20", receiver + "%"}) {
            try { RoomAddress.roomLink(rejected); throw new AssertionError("invalid receiver link"); }
            catch (IllegalArgumentException expected) {}
        }
        try { new RoomAddress.Invite(receiver); throw new AssertionError("receiver link cannot start sender"); }
        catch (IllegalArgumentException expected) {}
        try (RoomHttp room = new RoomHttp("192.168.1.9")) {
            String origin = room.origin;
            JSONObject guest = new JSONObject().put("version", 3).put("local", false).put("tls", true)
                .put("lan", true).put("addresses", new JSONArray()).put("locked", false);
            expect(RoomHttp.compatible(origin, guest), "legacy guest metadata");
            expect(RoomHttp.compatible(origin, guest.put("publicOrigin", origin)), "explicit room origin");
            expect(RoomHttp.compatible(origin, guest.put("musicSync", true)), "music capability");
            for (String key : new String[]{"nativeSync", "musicSync", "permanent", "deviceMemory", "roomId",
                    "leafFingerprint", "certificate", "code", "publicOrigin", "addresses"}) {
                JSONObject unsupported = new JSONObject(guest.toString()).put(key, new JSONObject().put("token", "test"));
                expect(!RoomHttp.compatible(origin, unsupported), "unsafe room metadata");
            }
            expect(!RoomHttp.compatible(origin, guest.put("publicOrigin", "https://192.168.1.8:4777")),
                "unrelated room identity");
            expect(room.document(origin + "/") && room.document(origin + "/index.html"), "room document");
            expect(room.document(origin + "/#audio") && room.document(origin + "/#screen"), "room section");
            expect(room.document(origin + "/#cinema") && !room.document(origin + "/#cinema/other"), "cinema section");
            expect(!room.document(origin + "/#external") && !room.document(origin + "/app.js#screen"),
                "section cannot change the document");
            for (String path : new String[]{"/app.js", "/app.css", "/mark.svg", "/live-processor.js",
                "/receiver-processor.js", "/api/device", "/api/files?name=%E8%AF%95%E9%AA%8C.pdf"}) {
                expect(room.resource(origin + path) && !room.document(origin + path), "asset path " + path);
            }
            for (String invalid : new String[]{"file:///etc/hosts", "content://documents/data",
                "intent:join", "javascript:alert(1)", "https://192.168.1.9:4778/app.js",
                "http://192.168.1.9:4777/app.js", "https://user@192.168.1.9:4777/app.js",
                origin + "@example.org/api/info", origin + "/api/%2e%2e/config", origin + "//example.org",
                origin + "/api/../assets", origin + "/unrelated.html"}) {
                expect(!room.document(invalid) && !room.resource(invalid), "blocked URL " + invalid);
            }
        }
        JSONObject file = new JSONObject().put("id", "50039bfd-0c62-4300-b40b-c24d54ee74a6")
            .put("name", "示例.txt").put("token", "ab_1234567890123456789012345678901234567890")
            .put("size", 14).put("segmented", false);
        new RoomHttp.Download(file);
        for (String bad : new String[]{".", "..", "/file", "d:\\secret", "\u202eexe.txt", "\u0001x\u0002.pdf"}) {
            try {
                new RoomHttp.Download(file.put("name", bad));
                throw new AssertionError("unsafe name accepted");
            } catch (IllegalArgumentException expected) {}
        }
        file.put("name", "sample.wav").put("size", 1073741824L);
        try { new RoomHttp.Download(file); throw new AssertionError("ordinary file limit"); }
        catch (IllegalArgumentException expected) {}
        new RoomHttp.Download(file.put("segmented", true));
        try { new RoomHttp.Download(file.put("size", 1073741825L)); throw new AssertionError("segmented file limit"); }
        catch (IllegalArgumentException expected) {}
        System.out.println("PASS selected-origin documents, room assets and download metadata");
    }

    private static final class Target implements RoomHttp.Destination {
        final MessageDigest digest = MessageDigest.getInstance("SHA-256");
        int percent, opens, writes;
        Target() throws Exception {}
        public void progress(int value) {
            expect(value >= percent && value <= 100, "invalid progress");
            percent = value;
        }
        public OutputStream open() {
            opens++;
            return new OutputStream() {
                @Override public void write(int b) { throw new AssertionError("expected buffered writes"); }
                @Override public void write(byte[] bytes, int offset, int length) {
                    expect(length <= 64 * 1024, "unbounded streaming buffer");
                    digest.update(bytes, offset, length);
                    writes++;
                }
            };
        }
    }

    private static void preferences() throws Exception {
        class Memory implements DeviceCookie.Store {
            String data = "{\"session\":\"ignored\",\"token\":\"ignored\",\"native.playlistDelay\":\"5001\"}";
            public String read() { return data; }
            public void write(String value) { data = value; }
        }
        Memory memory = new Memory();
        RoomPreferences settings = new RoomPreferences(memory);
        String name = "书房');window.x=1;//";
        String screen = "{\"buffer\":3000,\"video\":-200,\"audio\":350}";
        String[][] safe = {
            {"name", name}, {"guestName", "客厅"}, {"volume", "0.73"}, {"skipDevice", "1"},
            {"speaker.role", "rearLeft"}, {"speaker.volume", "61"},
            {"guestSpeaker.role", "right"}, {"guestSpeaker.volume", "0"},
            {"native.liveDelay", "4250"}, {"native.liveDelay.center", "5000"},
            {"native.playlistDelay", "-900"}, {"native.playlistDelay.center", "1000"},
            {"native.cinema.sync", "5000,-397"}, {"native.cinema.role", "left"},
            {"native.live.fast", "1"}, {"native.room.limit", "0"},
            {"native.screen.send", screen}, {"native.screen.watch", screen}
        };
        for (int i = 0; i < safe.length; i++) {
            boolean flush = settings.change(new JSONObject().put("key", safe[i][0]).put("value", safe[i][1]));
            expect(flush == (i == 0), "queue one write, coalesce additional settings");
        }
        settings.flush();
        JSONObject saved = new JSONObject(memory.data);
        expect(saved.length() == safe.length, "only approved fields persisted");
        for (String[] pair : safe) {
            if (pair[0].startsWith("native.screen.")) {
                JSONObject restored = new JSONObject(saved.getString(pair[0]));
                expect(restored.getInt("buffer") == 3000 && restored.getInt("video") == -200 &&
                    restored.getInt("audio") == 350, "screen timing");
            } else expect(pair[1].equals(saved.get(pair[0])), "unexpected stored value");
        }
        String[][] denied = {
            {"session", "ticket"}, {"nearcast.session", "ticket"}, {"code", "123456"},
            {"native.liveDelay", "5050"}, {"native.playlistDelay.center", "2500"},
            {"native.cinema.sync", "0,5001"}, {"native.cinema.sync", "-5001,0"},
            {"native.cinema.sync", "1,2,3"}, {"native.cinema.role", "rearRight"},
            {"native.live.fast", "true"}, {"native.room.limit", "101"},
            {"native.screen.send", "{\"buffer\":3000,\"audio\":0,\"video\":0,\"token\":\"unsafe\"}"},
            {"native.screen.watch", "{\"buffer\":1000,\"audio\":0,\"video\":1100}"},
            {"volume", "2"}, {"skipDevice", "false"}, {"speaker.volume", "120"},
            {"speaker.role", "surround"}, {"name", "bad\ninput"}, {"guestName", "bad\u202einput"}
        };
        for (String[] pair : denied)
            expect(!settings.change(new JSONObject().put("key", pair[0]).put("value", pair[1])), "unsafe field");
        expect(settings.change(new JSONObject().put("key", "skipDevice").put("value", JSONObject.NULL)), "clear");
        settings.flush();
        String bootstrap = new String(new RoomPreferences(memory).bootstrap(), StandardCharsets.US_ASCII);
        expect(!bootstrap.contains("window.x") && !bootstrap.contains("sessionStorage"), "unsafe bootstrap");
        String encoded = bootstrap.substring(bootstrap.indexOf("atob('") + 6, bootstrap.indexOf("'),c=>"));
        JSONObject start = new JSONObject(new String(Base64.getDecoder().decode(encoded), StandardCharsets.UTF_8));
        expect(!start.has("skipDevice") && start.length() == safe.length - 1 &&
            name.equals(start.get("name")), "pre-start restoration and deletion");
        System.out.println("PASS isolated preference allowlist, timing shapes, deletion and safe pre-start restoration");
    }

    private static void transfer(JSONObject test) throws Exception {
        RoomHttp client = new RoomHttp(test.getString("origin"));
        try (RoomHttp room = client) {
            expect(room.probe(), "preflight");
            JSONArray entries = test.getJSONArray("files");
            for (int i = 0; i < entries.length(); i++) {
                JSONObject file = entries.getJSONObject(i);
                Target output = new Target();
                room.download(new RoomHttp.Download(file), output);
                expect(output.percent == 100 && output.opens == 1 && output.writes > 1, "streaming output");
                expect(Base64.getEncoder().encodeToString(output.digest.digest()).equals(file.getString("sha256")),
                    "download integrity");
                Target rejected = new Target();
                try {
                    room.download(new RoomHttp.Download(file.put("size", file.getLong("size") - 1)), rejected);
                    throw new AssertionError("content length mismatch");
                } catch (IOException expected) { expect(rejected.opens == 0, "destination must stay closed"); }
            }
        }
        try {
            client.probe();
            throw new AssertionError("closed room must not start another probe");
        } catch (IOException expected) {
            expect("连接已关闭".equals(expected.getMessage()), "probe must fail before network I/O");
        }
        try (RoomHttp moved = new RoomHttp(test.getString("redirect"))) {
            expect(!moved.probe(), "redirect must not be followed");
        }
        System.out.println("PASS room preflight, authenticated regular and segmented downloads, lengths and redirects");
    }

    public static void main(String[] args) throws Exception {
        pcm();
        cinema();
        volume();
        shortWrites();
        PcmClockChecks.run();
        flush();
        routes();
        policy();
        preferences();
        if (args.length > 0 && "--http".equals(args[0])) {
            String data = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8)).readLine();
            transfer(new JSONObject(data));
        }
    }
}
