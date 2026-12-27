package lan.nearcast;

import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.UUID;

final class LiveTrack {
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
