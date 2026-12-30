package lan.nearcast;

/** One authorized PCM16LE source. A local status hint, never a gate on what gets sent. */
final class CaptureSignal {
    private static final int QUIET_PACKETS = 8_000 / 40;
    private static final int THRESHOLD = 8; // Tolerate low-level dither around digital silence.
    private int consecutive;
    private volatile boolean quiet;

    boolean quiet() { return quiet; }

    // Called on the capture thread, notify the UI only on a state transition.
    boolean accept(byte[] pcm) {
        for (int i = 0; i + 1 < pcm.length; i += 2) {
            int sample = (pcm[i] & 255) | (pcm[i + 1] << 8);
            if (sample > THRESHOLD || sample < -THRESHOLD) {
                consecutive = 0;
                if (!quiet) return false;
                quiet = false;
                return true;
            }
        }
        if (quiet || ++consecutive < QUIET_PACKETS) return false;
        quiet = true;
        return true;
    }
}
