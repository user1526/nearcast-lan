package lan.nearcast;

import java.util.ArrayDeque;
import java.util.Arrays;

/** Single-writer timeline shared by all physical outputs. Times are the phone's Unix milliseconds. */
final class PcmMixer {
    static final int RATE = 48000, CHANNELS = 2, FRAME_MS = 40, BLOCK_MS = 10;
    static final int FRAMES_MS = RATE / 1000, BLOCK_FRAMES = BLOCK_MS * FRAMES_MS;
    static final int SAMPLES_MS = FRAMES_MS * CHANNELS;
    static final int BLOCK_SAMPLES = BLOCK_MS * SAMPLES_MS, FRAME_BYTES = FRAME_MS * SAMPLES_MS * 2;
    static final int MIN_DELAY = -1000, MAX_DELAY = 5000, MAX_OUTPUTS = 4;
    static final int STEREO = 0, LEFT = 1, RIGHT = 2, MONO = 3, REAR_LEFT = 4, REAR_RIGHT = 5;
    static final String[] IDS = {"playlist", "live", "screen", "cinema"};
    static final String[] LABELS = {"同播列表", "应用声音", "投屏声音", "邻享观影"};
    static final int CINEMA = 3;
    static final int MAX_PRESENTATION_MS = 350;
    static final String[] ROLES = {"立体声", "左声道", "右声道", "单声道", "后左 · 差分", "后右 · 差分"};
    private static final int REAR_DELAY = 15;
    private static final int MAX_FRAMES = (MAX_DELAY + 2000) / FRAME_MS;
    private static final int PACKET_FRAMES = FRAME_MS * FRAMES_MS;
    // At most four extra source frames per 480-frame block when slewing an output clock.
    static final int MAX_SLEW = 4;
    private final int[] sum = new int[BLOCK_SAMPLES + MAX_SLEW * CHANNELS];
    private final int[] movie = new int[sum.length];
    private final Bus[] buses = {new Bus(), new Bus(), new Bus(), new Bus()};

    static int index(String id) {
        for (int n = 0; n < IDS.length; n++) if (IDS[n].equals(id)) return n;
        return -1;
    }

    /** A single envelope for all AudioTracks, independent of the amount of PCM already queued. */
    static final class GainRamp {
        private static final int FADE_MS = 40;
        private long start;
        private float from, to;

        static float checked(Object value, float previous) {
            if (!(value instanceof Number)) return previous;
            double gain = ((Number)value).doubleValue();
            return gain >= 0 && gain <= 1 ? (float)gain : previous;
        }

        float at(long now, float target) {
            long elapsed = now - start;
            float current = elapsed >= FADE_MS ? to :
                from + (to - from) * Math.max(0, elapsed) / FADE_MS;
            if (target != to) {
                start = now;
                from = current;
                to = target;
            }
            return current;
        }
    }

    static final class Output {
        final int device, role, gain, delay;

        Output(int device, int role, int gain, int delay) {
            this.device = device; // zero is the single Android media route
            this.role = role >= 0 && role < ROLES.length ? role : STEREO;
            this.gain = Math.max(0, Math.min(100, gain));
            this.delay = Math.max(MIN_DELAY, Math.min(MAX_DELAY, delay));
        }

        boolean rear() { return role == REAR_LEFT || role == REAR_RIGHT; }
    }

    static int leadMs(Output[] outputs) {
        int advance = 0;
        for (Output output : outputs) advance = Math.max(advance, -output.delay);
        return 200 + advance;
    }

    /** An unselected or disconnected route may safely start quieter. Only the local slider can
     * opt back into a louder level. This includes an intentional zero on any selected output. */
    static int fallbackGain(Output[] outputs, int saved) {
        int gain = Math.max(0, Math.min(100, saved));
        for (Output output : outputs) gain = Math.min(gain, output.gain);
        return gain;
    }

    static int tailMs(Output[] outputs) {
        int last = 0;
        for (Output output : outputs)
            last = Math.max(last, output.delay + (output.rear() ? REAR_DELAY : 0));
        return last;
    }

    static int renderAhead(int lead, Output output) {
        // A packet is sent after its last sample. Leave one more packet for UI and transport jitter.
        // Some Bluetooth HALs report a presentation queue longer than the available PCM lead.
        return Math.max(FRAME_MS, lead + output.delay - 2 * FRAME_MS);
    }

    int presentationLimit(int ordinary) {
        // Cinema alone has 1450 ms of pre-read, including room for a route advanced by 1000 ms.
        // As soon as a real-time input joins, respect its shorter packet delivery window again.
        return cinemaOnly() ? MAX_PRESENTATION_MS : ordinary;
    }

    boolean cinemaOnly() {
        if (!buses[CINEMA].enabled) return false;
        for (int i = 0; i < buses.length; i++)
            if (i != CINEMA && buses[i].enabled) return false;
        return true;
    }

    boolean awaitingCinema(long wall, Output output) {
        Bus movie = buses[CINEMA];
        return cinemaOnly() && (movie.data.isEmpty() ||
            movie.lastFrame + PACKET_FRAMES < (wall - output.delay + MAX_PRESENTATION_MS) * FRAMES_MS);
    }

    /** A nonblocking track may start every pump in the middle of a block. The device estimate
     * refers to the next unwritten sample, while the mixer cursor denotes the block's start. */
    static long blockCursor(long cursor, int offset, long nextSample) {
        long start = nextSample - offset / SAMPLES_MS;
        return cursor == 0 || Math.abs(start - cursor) > 35 ? start : cursor;
    }

    /** A preferred sink is only a request. Never unmute two tracks on the same physical route. */
    static boolean usable(Output[] requested, int[] actual, int n) {
        if (requested.length == 1 && requested[n].device == 0) return true;
        if (actual[n] <= 0 || actual[n] != requested[n].device) return false;
        for (int prev = 0; prev < n; prev++)
            if (actual[prev] == actual[n] && requested[prev].device == actual[prev]) return false;
        return true;
    }

    private static final class Frame {
        final long first;
        final byte[] pcm;
        int frames = PACKET_FRAMES;
        Frame(long first, byte[] pcm) { this.first = first; this.pcm = pcm; }

        private int read(int i) { return (pcm[i * 2] & 0xff) | (pcm[i * 2 + 1] << 8); }

        int sampleAt(int index) {
            if (frames == PACKET_FRAMES) return read(index);
            int position = (index / CHANNELS) * PACKET_FRAMES;
            int source = (position / frames) * CHANNELS + index % CHANNELS;
            int next = source + CHANNELS, part = position % frames;
            int a = read(source);
            if (next * 2 >= pcm.length || part == 0) return a;
            return a + (read(next) - a) * part / frames;
        }
    }

    private static final class Bus {
        final ArrayDeque<Frame> data = new ArrayDeque<>();
        long sequence = -1, lastFrame;
        boolean enabled;
        int gain = 100;
    }

    void setGain(int bus, int gain) { buses[bus].gain = Math.max(0, Math.min(100, gain)); }

    void setEnabled(int bus, boolean enabled) {
        Bus b = buses[bus];
        b.enabled = enabled;
        b.data.clear();
        b.sequence = -1;
    }

    // Retain the sequence watermark and local gain. A cinema seek starts a new media clock,
    // even if the requested shift is within our normal 65 ms jitter tolerance.
    void flush(int bus) {
        buses[bus].data.clear();
        if (bus == CINEMA) buses[bus].lastFrame = Long.MIN_VALUE;
    }

    void discard() {
        for (int i = 0; i < buses.length; i++) setEnabled(i, buses[i].enabled);
    }

    /** Drop stale, duplicate and unreasonably early packets. Snap small arrival jitter to sample continuity. */
    boolean offer(int bus, long sequence, long at, byte[] pcm, long now) {
        return offer(bus, sequence, at, pcm, now, 0);
    }

    boolean offer(int bus, long sequence, long at, byte[] pcm, long now, int tail) {
        int maxAge = bus == CINEMA ? Math.max(400, Math.min(MAX_DELAY, tail) + 200) : 400;
        if (bus < 0 || bus >= buses.length || sequence < 0 || pcm == null || pcm.length != FRAME_BYTES ||
            at < now - maxAge || at > now + 1600) return false;
        Bus b = buses[bus];
        if (!b.enabled || sequence <= b.sequence) return false;
        long first = at * FRAMES_MS;
        if (b.sequence >= 0 && b.lastFrame != Long.MIN_VALUE) {
            long next = b.lastFrame + PACKET_FRAMES;
            long drift = first - next;
            // Never collapse a missing movie packet into its predecessor's time slot.
            // A negative clock correction can still be slewed without discarding the queue.
            if (sequence == b.sequence + 1 && Math.abs(drift) <= 65 * FRAMES_MS &&
                    (bus != CINEMA || drift <= 26 * FRAMES_MS)) {
                int correction = 0;
                if (bus == CINEMA) {
                    // One sample frame per millisecond of error, then finish the
                    // residual gradually so repeated steps do not accumulate.
                    long step = (Math.abs(drift) + FRAMES_MS / 2) / FRAMES_MS;
                    correction = Long.signum(drift) * (int)Math.max(1, Math.min(16, step));
                } else if (sequence % 5 == 0 && Math.abs(drift) > 3 * FRAMES_MS) {
                    correction = Long.signum(drift) * FRAMES_MS;
                }
                if (!b.data.isEmpty()) b.data.getLast().frames = PACKET_FRAMES + correction;
                first = next + correction;
            } else if (first < next) b.data.clear(); // seek, scheduling reset or a change in native lead
        }
        if (b.data.size() == MAX_FRAMES) b.data.removeFirst();
        b.sequence = sequence;
        b.lastFrame = first;
        b.data.addLast(new Frame(first, pcm));
        return true;
    }

    void prune(long now, int maxDelay) {
        long before = (now - Math.max(0, maxDelay) - FRAME_MS - REAR_DELAY - 100) * FRAMES_MS;
        for (Bus b : buses)
            while (!b.data.isEmpty() && b.data.getFirst().first < before) b.data.removeFirst();
    }

    int queued(int bus) { return buses[bus].data.size(); }

    /** Render one point on the timeline. Return the buses that supplied non-silent samples so a
     * later revocation need only purge physical buffers that actually contain that bus. */
    int render(long at, Output output, short[] target) {
        return renderFrames(at * FRAMES_MS, BLOCK_FRAMES, output, target);
    }

    /** Map a continuous span of the source timeline onto one fixed AudioTrack block.
     * The next block starts exactly at atFrame + span, even across a packet boundary. */
    int renderFrames(long atFrame, int span, Output output, short[] target) {
        if (Math.abs(span - BLOCK_FRAMES) > MAX_SLEW) throw new IllegalArgumentException();
        int needed = span + (span < BLOCK_FRAMES ? 1 : 0);
        Arrays.fill(sum, 0);
        Arrays.fill(movie, 0);
        int sources = 0;
        for (int n = 0; n < buses.length; n++) {
            Bus b = buses[n];
            if (!b.enabled || b.gain == 0) continue;
            // Cinema has already mapped the selected channel. Keep the device delay and both local
            // gains, but do not run a second rear difference (or the associated rear delay).
            long start = atFrame - (output.delay + (n != CINEMA && output.rear() ? REAR_DELAY : 0)) * FRAMES_MS;
            int[] mix = n == CINEMA ? movie : sum;
            int signal = 0;
            for (Frame frame : b.data) {
                long relative = frame.first - start;
                if (relative >= needed) break;
                if (relative + frame.frames <= 0) continue;
                int offset = (int)relative * CHANNELS;
                int limit = Math.min(needed * CHANNELS, offset + frame.frames * CHANNELS);
                for (int i = Math.max(0, offset); i < limit; i++) {
                    int sample = frame.sampleAt(i - offset);
                    signal |= sample;
                    mix[i] += sample * b.gain;
                }
            }
            if (signal != 0) sources |= 1 << n;
        }
        for (int i = 0; i < BLOCK_SAMPLES; i += 2) {
            int position = i / CHANNELS * span;
            int source = position / BLOCK_FRAMES * CHANNELS, fraction = position % BLOCK_FRAMES;
            int left = interpolate(sum, source, fraction), right = interpolate(sum, source + 1, fraction);
            switch (output.role) {
                case LEFT: right = left; break;
                case RIGHT: left = right; break;
                case MONO: left = right = (left + right) / 2; break;
                case REAR_LEFT: left = right = (left - right) * 35 / 100; break;
                case REAR_RIGHT: left = right = (right - left) * 35 / 100; break;
                default: break;
            }
            target[i] = sample(left + interpolate(movie, source, fraction), output.gain);
            target[i + 1] = sample(right + interpolate(movie, source + 1, fraction), output.gain);
        }
        return sources;
    }

    private static int interpolate(int[] mix, int index, int fraction) {
        int a = mix[index] / 100;
        if (fraction == 0) return a;
        return a + (mix[index + CHANNELS] / 100 - a) * fraction / BLOCK_FRAMES;
    }

    private static short sample(int value, int gain) {
        return (short)Math.max(Short.MIN_VALUE, Math.min(Short.MAX_VALUE, value * gain / 100));
    }
}
