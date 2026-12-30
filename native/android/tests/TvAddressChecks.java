package lan.nearcast;

/** JVM coverage of the same remote keypad state used by the TV launcher. */
public final class TvAddressChecks {
    private static void type(TvAddressEntry entry, String text) {
        for (int i = 0; i < text.length(); i++) entry.press(text.substring(i, i + 1));
    }

    private static void expect(TvAddressEntry entry, String address) {
        if (!RoomAddress.normalize(entry.pendingAddress()).equals(address))
            throw new AssertionError("Unexpected address " + entry.pendingAddress());
    }

    private static void invalid(TvAddressEntry entry) {
        try {
            RoomAddress.normalize(entry.pendingAddress());
            throw new AssertionError("Accepted invalid address " + entry.pendingAddress());
        } catch (IllegalArgumentException expected) {
            // RoomActivity and the sender validate the complete address before any connection.
        }
    }

    public static void main(String[] args) {
        TvAddressEntry entry = new TvAddressEntry("https://example.invalid/");
        invalid(entry);
        entry.press(TvAddressEntry.DELETE);
        entry.press(TvAddressEntry.PREFIX);
        type(entry, "1.50");
        expect(entry, "https://192.168.1.50:4777");
        type(entry, ":6000");
        entry.switchProtocol();
        expect(entry, "http://192.168.1.50:6000");
        entry.press(TvAddressEntry.DELETE);
        expect(entry, "http://192.168.1.50:600");
        entry.press(TvAddressEntry.PORT);
        expect(entry, "http://192.168.1.50:4777");
        for (String previous : new String[]{"http://10.0.0.1", "https://172.19.0.2",
                "https://169.254.1.2:4777", "http://192.168.255.255:65535"})
            expect(new TvAddressEntry(previous), previous);
        for (String input : new String[]{"", "8.8.8.8", "127.0.0.1", "192.168.0.9:0",
                "10.0.0.1:65536", "192.168.1.256", "172.32.0.1", "10.0.0.1:"}) {
            entry.press(TvAddressEntry.CLEAR);
            type(entry, input);
            invalid(entry);
        }
        System.out.println("PASS TV address keypad, protocol, port, history and LAN checks");
    }
}
