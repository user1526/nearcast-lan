package lan.nearcast;

import java.util.Arrays;

/** Synthetic stereo PCM. No room, device, microphone or player required. */
public final class CaptureSignalChecks {
    private static void check(boolean valid) {
        if (!valid) throw new AssertionError("capture signal state");
    }

    public static void main(String[] args) {
        CaptureSignal first = new CaptureSignal();
        CaptureSignal second = new CaptureSignal();
        byte[] pcm = new byte[48_000 * 4 * 40 / 1000];
        pcm[0] = 8;
        pcm[2] = -8;
        pcm[3] = -1;
        byte[] nearZero = pcm.clone();
        for (int i = 0; i < 199; i++) check(!first.accept(pcm));
        check(!first.quiet() && first.accept(pcm) && first.quiet() && !second.quiet());
        for (int i = 0; i < 100; i++) check(!first.accept(pcm));
        check(Arrays.equals(nearZero, pcm));
        pcm[pcm.length - 1] = -128; // Full negative peak at the last right-channel sample.
        check(first.accept(pcm) && !first.quiet());
        check(!first.accept(pcm));
        for (int i = 0; i < 199; i++) check(!first.accept(nearZero));
        pcm[pcm.length - 1] = 0;
        pcm[0] = 9;
        check(!first.accept(pcm));
        for (int i = 0; i < 199; i++) check(!first.accept(nearZero));
        check(first.accept(nearZero) && first.quiet());
        pcm[0] = -9;
        pcm[1] = -1;
        check(first.accept(pcm) && !first.quiet());
        System.out.println("PASS · capture silence, channel edges, recovery and immutable samples");
    }
}
