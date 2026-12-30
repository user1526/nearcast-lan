package lan.nearcast;

import java.util.Base64;

/** Offline JVM checks with a monotonic test clock. Compile with PcmMixer and PlaybackInputs. */
public final class PlaybackInputsChecks {
    private static final int CINEMA = PcmMixer.CINEMA;
    private static final int LIVE = PcmMixer.index("live");
    private static final int SCREEN = PcmMixer.index("screen");
    private static final int PLAYLIST = PcmMixer.index("playlist");
    private static final String SILENCE = Base64.getEncoder().encodeToString(new byte[PcmMixer.FRAME_BYTES]);
    private static final long WALL = 1_777_777_000_000L;
    private static int checks;

    private static void check(boolean valid) {
        if (!valid) throw new AssertionError("playback input check " + (checks + 1));
        checks++;
    }

    private static PcmMixer mixer() {
        PcmMixer mixer = new PcmMixer();
        for (int bus = 0; bus < PcmMixer.IDS.length; bus++) mixer.setEnabled(bus, true);
        return mixer;
    }

    private static boolean offer(PlaybackInputs.Feed feed, PcmMixer mixer, long seq, long now) {
        return feed != null && feed.offer(mixer, seq, WALL + now, SILENCE, WALL + now, 0, now);
    }

    private static PlaybackInputs waiting() {
        PlaybackInputs inputs = new PlaybackInputs();
        inputs.open(CINEMA, 0);
        check(!inputs.cinemaStandby(true, 0)); // No waiting privilege before native active.
        check(inputs.activate(CINEMA, inputs.input(CINEMA)));
        check(inputs.cinemaStandby(true, 0));
        check(inputs.onlyCinemaWaiting() && inputs.cinemaRemainingMs(0) == 600_000);
        return inputs;
    }

    private static void waitDeadline() {
        PlaybackInputs inputs = waiting();
        for (long now = 15_000; now < 600_000; now += 15_000) {
            check(!inputs.cinemaStandby(true, now));
            check(!inputs.expired(CINEMA, false, now));
        }
        check(inputs.feed(CINEMA) == null);
        inputs.resume(599_500); // Local focus gain must not renew a room pause.
        check(inputs.cinemaRemainingMs(599_999) == 1);
        check(inputs.expired(CINEMA, false, 600_000));
        check(inputs.expired(CINEMA, true, 600_000));
        check(inputs.cinemaRemainingMs(800_000) == 0);
    }

    private static void playing() {
        PlaybackInputs inputs = waiting();
        check(inputs.cinemaStandby(false, 590_000));
        check(!inputs.cinemaWaiting() && !inputs.expired(CINEMA, false, 600_000));
        check(!inputs.cinemaStandby(false, 640_000));
        check(!inputs.expired(CINEMA, false, 650_000));
        check(inputs.expired(CINEMA, false, 650_001));
        check(!inputs.expired(CINEMA, true, 800_000));
        inputs.resume(800_000);
        check(!inputs.expired(CINEMA, false, 800_001));
        check(offer(inputs.feed(CINEMA), mixer(), 1, 859_000));
        check(!inputs.expired(CINEMA, false, 900_000));
        check(inputs.cinemaStandby(true, 900_000));
        check(inputs.cinemaRemainingMs(901_000) == 599_000);
    }

    private static void concurrent() {
        PlaybackInputs inputs = waiting();
        for (int bus : new int[] { PLAYLIST, LIVE, SCREEN }) inputs.open(bus, 450_000);
        check(!inputs.onlyCinemaWaiting());
        check(!inputs.expired(PLAYLIST, false, 500_000));
        PcmMixer mixer = mixer();
        check(offer(inputs.feed(SCREEN), mixer, 1, 500_000));
        check(inputs.expired(PLAYLIST, false, 510_001));
        check(!inputs.expired(SCREEN, false, 510_001));
        check(!inputs.expired(LIVE, false, 570_000));
        check(inputs.expired(LIVE, false, 570_001));
        check(!inputs.expired(CINEMA, false, 570_001));
        for (int bus : new int[] { PLAYLIST, LIVE, SCREEN }) {
            // A packet delivered after sleep cannot undo an elapsed input timeout.
            check(!offer(inputs.feed(bus), mixer, 2, 599_999));
            inputs.close(bus);
            inputs.open(bus, 599_999);
            check(offer(inputs.feed(bus), mixer, 2, 599_999));
        }
        check(inputs.expired(CINEMA, false, 600_000));
        inputs.close(CINEMA);
        check(!inputs.cinemaWaiting() && inputs.hasRequests());
        for (int bus : new int[] { PLAYLIST, LIVE, SCREEN })
            check(inputs.requested(bus) && !inputs.expired(bus, false, 600_000));
    }

    private static void cleanup() {
        PlaybackInputs inputs = waiting();
        inputs.open(LIVE, 1);
        inputs.close(LIVE);
        check(inputs.onlyCinemaWaiting());
        inputs.close(CINEMA);
        check(!inputs.hasRequests() && !inputs.cinemaStandby(true, 2));
        inputs.open(CINEMA, 3);
        check(!inputs.cinemaStandby(true, 3));
        check(inputs.activate(CINEMA, inputs.input(CINEMA)));
        check(!inputs.cinemaStandby(false, 59_999));
        check(inputs.expired(CINEMA, false, 75_003)); // Old client or stalled playing film.
        inputs.cinemaStandby(true, 75_004);
        inputs.open(PLAYLIST, 75_005);
        inputs.clear(); // Service shutdown, navigation or route reconfiguration.
        check(!inputs.hasRequests() && !inputs.cinemaWaiting());
        check(inputs.feed(CINEMA) == null && !inputs.cinemaStandby(true, 90_000));
        check(!inputs.expired(CINEMA, false, 900_000));
    }

    private static void transportRecovery() {
        PlaybackInputs inputs = waiting();
        inputs.open(SCREEN, 0);
        check(!inputs.probeDue(30_000)); // Never resume a movie or a screen share.
        inputs.open(LIVE, 30_000);
        inputs.open(PLAYLIST, 30_000);
        check(!inputs.probeDue(37_999));
        check(inputs.probeDue(38_000)); // Both missing buses share one wake attempt.
        check(!inputs.probeDue(38_001));
        check(offer(inputs.feed(PLAYLIST), mixer(), 1, 45_000));
        check(inputs.probeDue(53_000));
        check(inputs.probeDue(60_000));
        check(inputs.probeDue(75_000));
        check(!inputs.probeDue(95_000));
        check(!inputs.expired(PLAYLIST, false, 105_000));
        check(inputs.expired(PLAYLIST, false, 105_001));
        check(!inputs.expired(LIVE, false, 150_000));
        check(inputs.expired(LIVE, false, 150_001));
        check(inputs.cinemaRemainingMs(150_001) == 449_999);
        inputs.close(PLAYLIST);
        inputs.close(LIVE);
        inputs.open(LIVE, 190_000);
        check(!inputs.probeDue(190_000));
        check(inputs.probeDue(198_000));
        check(!inputs.probeDue(310_001)); // A long sleep cannot revive an expired input.
        inputs.clear();
        check(!inputs.probeDue(900_000));
    }

    private static void acceptedOnly() {
        PlaybackInputs inputs = new PlaybackInputs();
        PcmMixer mixer = mixer();
        inputs.open(PLAYLIST, 0);
        inputs.open(LIVE, 0);
        PlaybackInputs.Feed playlist = inputs.feed(PLAYLIST);
        PlaybackInputs.Feed live = inputs.feed(LIVE);
        check(offer(playlist, mixer, 7, 1000));
        check(offer(live, mixer, 7, 1000)); // Independent sequence spaces and probe budgets.
        check(inputs.probeDue(9000));
        String bad = "!" + SILENCE.substring(1);
        for (long now = 10_000; now < 61_000; now += 1000) {
            long wall = WALL + now;
            check(!playlist.offer(mixer, 8, wall, bad, wall, 0, now));
            check(!playlist.offer(mixer, 8, wall, "AAAA", wall, 0, now));
            check(!playlist.offer(mixer, 8, wall - 401, SILENCE, wall, 0, now));
            check(!playlist.offer(mixer, 8, wall + 1601, SILENCE, wall, 0, now));
            check(!offer(playlist, mixer, 7, now));
            check(!offer(playlist, mixer, -1, now));
            check(offer(live, mixer, now, now));
            check(inputs.probeDue(now) == (now == 31_000));
        }
        check(!inputs.expired(PLAYLIST, false, 61_000));
        check(inputs.expired(PLAYLIST, false, 61_001));
        check(!offer(playlist, mixer, 8, 61_001));
        check(inputs.probeDue(68_000)); // Last good live packet was at 60s.
        check(!inputs.expired(LIVE, false, 180_000));
        check(inputs.expired(LIVE, false, 180_001));
        check(!offer(live, mixer, 70_000, 180_001));
        inputs.open(SCREEN, 180_000);
        mixer.setEnabled(SCREEN, false);
        check(!offer(inputs.feed(SCREEN), mixer, 1, 220_000));
        check(inputs.expired(SCREEN, false, 240_001));
    }

    private static void generations() {
        PlaybackInputs inputs = new PlaybackInputs();
        PcmMixer mixer = mixer();
        inputs.open(PLAYLIST, 0);
        PlaybackInputs.Input opening = inputs.input(PLAYLIST);
        PlaybackInputs.Feed first = inputs.feed(PLAYLIST);
        check(offer(first, mixer, 1, 1000));
        check(inputs.probeDue(9000));
        inputs.flush(PLAYLIST);
        mixer.flush(PLAYLIST);
        check(inputs.activate(PLAYLIST, opening)); // A flush does not cancel membership.
        check(!inputs.activate(PLAYLIST, opening));
        check(!offer(first, mixer, 10, 15_000));
        check(!inputs.probeDue(15_001));
        check(inputs.probeDue(31_000));
        PlaybackInputs.Feed replacement = inputs.feed(PLAYLIST);
        check(replacement != first && !offer(replacement, mixer, 1, 35_000));
        check(!inputs.expired(PLAYLIST, false, 61_000));
        check(offer(replacement, mixer, 2, 61_000));
        check(!inputs.probeDue(68_999) && inputs.probeDue(69_000));

        inputs.close(PLAYLIST);
        inputs.open(PLAYLIST, 70_000);
        mixer.setEnabled(PLAYLIST, true);
        check(!inputs.activate(PLAYLIST, opening));
        check(!offer(replacement, mixer, 42, 79_000));
        check(inputs.probeDue(79_000));
        check(offer(inputs.feed(PLAYLIST), mixer, 0, 80_000));
        PlaybackInputs.Feed old = inputs.feed(PLAYLIST);
        inputs.pause(81_000);
        check(inputs.feed(PLAYLIST) == null);
        inputs.resume(90_000);
        check(!offer(old, mixer, 5, 93_000));
        check(inputs.probeDue(98_000));
        opening = inputs.input(PLAYLIST);
        old = inputs.feed(PLAYLIST);
        inputs.clear();
        inputs.open(PLAYLIST, 100_000);
        check(!inputs.activate(PLAYLIST, opening));
        check(!offer(old, mixer, 8, 105_000));
        check(inputs.probeDue(108_000));
        check(inputs.expired(PLAYLIST, false, 160_001));

        inputs.open(CINEMA, 200_000);
        check(inputs.activate(CINEMA, inputs.input(CINEMA)));
        old = inputs.feed(CINEMA);
        check(inputs.cinemaStandby(true, 205_000));
        check(!offer(old, mixer, 9, 210_000));
        inputs.flush(CINEMA);
        check(inputs.feed(CINEMA) == null);
        check(inputs.cinemaStandby(false, 215_000));
        check(!offer(old, mixer, 10, 219_000));
        check(inputs.feed(CINEMA).offer(mixer, 1, WALL - 5000, SILENCE, WALL, 5000, 230_000));
        check(!inputs.expired(CINEMA, false, 290_000));
        check(inputs.expired(CINEMA, false, 290_001));
    }

    private static void longSilence() {
        PlaybackInputs inputs = new PlaybackInputs();
        PcmMixer mixer = mixer();
        inputs.open(LIVE, 0);
        mixer.setGain(LIVE, 0);
        PlaybackInputs.Feed live = inputs.feed(LIVE);
        for (long minute = 1; minute <= 24 * 60; minute++) {
            long now = minute * 60_000;
            long wall = WALL - now; // Local wall-clock corrections do not change input age.
            check(live.offer(mixer, minute, wall, SILENCE, wall, 0, now));
            check(!inputs.expired(LIVE, false, now) && !inputs.probeDue(now));
        }
        check(inputs.expired(LIVE, false, 86_520_001));
    }

    private static void localPause() {
        PlaybackInputs inputs = waiting();
        inputs.open(PLAYLIST, 100);
        inputs.pause(9_000);
        check(!inputs.probeDue(15_000));
        inputs.pause(222_000); // Repeated media keys and new inputs cannot renew the hold.
        inputs.open(LIVE, 310_000);
        check(!inputs.probeDue(328_000));
        check(inputs.expired(CINEMA, true, 600_000));
        check(!inputs.pauseExpired(608_999) && inputs.pauseRemainingMs(608_999) == 1);
        check(inputs.pauseExpired(609_000) && inputs.pauseRemainingMs(609_000) == 0);
        inputs.clear();
        check(!inputs.pauseExpired(1_300_000));
        inputs.open(LIVE, 1_400_000);
        inputs.pause(1_400_000);
        inputs.resume(1_500_000);
        check(!inputs.probeDue(1_507_999) && inputs.probeDue(1_508_000));
        check(!inputs.pauseExpired(2_010_000));
    }

    public static void main(String[] args) {
        waitDeadline();
        playing();
        concurrent();
        cleanup();
        transportRecovery();
        localPause();
        acceptedOnly();
        generations();
        longSilence();
        System.out.println("PASS · playback inputs, " + checks + " checks");
    }
}
