package lan.nearcast;

import java.util.Arrays;
import java.util.Base64;

/** Room input lifetimes use elapsedRealtime, including time asleep. */
final class PlaybackInputs {
    private static final int CINEMA = PcmMixer.CINEMA;
    private static final int LIVE = PcmMixer.index("live");
    private static final int PLAYLIST = PcmMixer.index("playlist");
    private static final long INPUT_IDLE_MS = 60_000;
    // Match the bounded reconnect window in client/live/controller.ts.
    private static final long LIVE_RECOVERY_MS = 120_000;
    private static final long CINEMA_WAIT_MS = 10 * 60_000L;
    private static final long PAUSE_MS = 10 * 60_000L;
    private static final long[] PROBE_MS = { 8_000, 30_000 };
    private final Input[] inputs = new Input[PcmMixer.IDS.length];
    private long pausedUntil;
    private long cinemaWaitUntil;

    // Main-thread membership lasts until close, including across a flush or local pause.
    static final class Input {
        private volatile Feed feed;
        private boolean active;
        private int probes;
        private long probeFrom;

        private Input(int bus, long now) {
            feed = new Feed(this, bus, now);
        }
    }

    // The audio worker receives the feed that was current when PCM was enqueued.
    // A late write into a retired feed cannot extend its replacement's lifetime.
    // No per-packet callback to the main looper or lock around the mixer.
    static final class Feed {
        final int bus;
        private final Input owner;
        private volatile long lastPacket;

        private Feed(Input owner, int bus, long now) {
            this.owner = owner;
            this.bus = bus;
            lastPacket = now;
        }

        private boolean expired(long now) {
            return now - lastPacket > (bus == LIVE ? LIVE_RECOVERY_MS : INPUT_IDLE_MS);
        }

        boolean offer(PcmMixer mixer, long sequence, long at, String data, long wall, int tail, long now) {
            if (owner.feed != this || expired(now)) return false;
            byte[] pcm;
            try { pcm = Base64.getDecoder().decode(data); }
            catch (IllegalArgumentException malformed) { return false; }
            if (!mixer.offer(bus, sequence, at, pcm, wall, tail)) return false;
            // Muted and silent packets still prove that this particular input is alive.
            lastPacket = now;
            return true;
        }
    }

    Input input(int bus) { return inputs[bus]; }
    boolean requested(int bus) { return inputs[bus] != null; }
    String buses() {
        boolean[] requested = new boolean[inputs.length];
        for (int i = 0; i < inputs.length; i++) requested[i] = requested(i);
        return Arrays.toString(requested);
    }
    boolean cinemaWaiting() { return cinemaWaitUntil != 0; }
    long cinemaRemainingMs(long now) { return Math.max(0, cinemaWaitUntil - now); }

    boolean hasRequests() {
        for (Input input : inputs) if (input != null) return true;
        return false;
    }

    boolean onlyCinemaWaiting() {
        if (!cinemaWaiting()) return false;
        for (int i = 0; i < inputs.length; i++) if (i != CINEMA && requested(i)) return false;
        return true;
    }

    void open(int bus, long now) {
        if (!requested(bus)) inputs[bus] = new Input(bus, now);
    }

    boolean activate(int bus, Input opening) {
        if (opening == null || inputs[bus] != opening || opening.active) return false;
        opening.active = true;
        return true;
    }

    boolean active(int bus) { return requested(bus) && inputs[bus].active; }

    // Only the room's running state can start or end this interval. Repeated sync,
    // other inputs, local media controls and stale PCM must never renew it.
    boolean cinemaStandby(boolean waiting, long now) {
        if (!active(CINEMA) || waiting == cinemaWaiting()) return false;
        cinemaWaitUntil = waiting ? now + CINEMA_WAIT_MS : 0;
        Input cinema = inputs[CINEMA];
        cinema.feed = waiting ? null : new Feed(cinema, CINEMA, now);
        return true;
    }

    Feed feed(int bus) {
        return pausedUntil == 0 && requested(bus) ? inputs[bus].feed : null;
    }

    void flush(int bus) {
        Feed previous = feed(bus);
        if (previous != null) inputs[bus].feed = new Feed(inputs[bus], bus, previous.lastPacket);
    }

    // Only a fresh PCM frame resets the probe budget during playback. A retry
    // never extends the existing input deadline. No probes for a paused film.
    boolean probeDue(long now) {
        if (pausedUntil != 0) return false;
        boolean due = false;
        for (int bus = 0; bus < inputs.length; bus++) {
            if ((bus != LIVE && bus != PLAYLIST) || !requested(bus) || expired(bus, false, now)) continue;
            Input input = inputs[bus];
            long last = input.feed.lastPacket;
            if (last != input.probeFrom) {
                input.probes = 0;
                input.probeFrom = last;
            }
            if (input.probes < PROBE_MS.length && now - last >= PROBE_MS[input.probes]) {
                input.probes++;
                due = true;
            }
        }
        return due;
    }

    void pause(long now) {
        if (pausedUntil == 0) pausedUntil = now + PAUSE_MS;
    }

    boolean pauseExpired(long now) { return pausedUntil != 0 && now >= pausedUntil; }
    long pauseRemainingMs(long now) { return Math.max(0, pausedUntil - now); }

    void resume(long now) {
        pausedUntil = 0;
        for (int i = 0; i < inputs.length; i++)
            if (requested(i) && !(i == CINEMA && cinemaWaiting()))
                inputs[i].feed = new Feed(inputs[i], i, now);
    }

    boolean expired(int bus, boolean paused, long now) {
        if (!requested(bus)) return false;
        if (bus == CINEMA && cinemaWaiting()) return now >= cinemaWaitUntil;
        return !paused && inputs[bus].feed.expired(now);
    }

    void close(int bus) {
        if (!requested(bus)) return;
        inputs[bus].feed = null;
        inputs[bus] = null;
        if (bus == CINEMA) cinemaWaitUntil = 0;
    }

    void clear() {
        pausedUntil = 0;
        for (int i = 0; i < inputs.length; i++) close(i);
    }
}
