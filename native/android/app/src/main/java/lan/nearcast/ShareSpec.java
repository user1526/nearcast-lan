package lan.nearcast;

import java.util.HashSet;

final class ShareSpec {
    final String address;
    final String code;
    final String name;
    final boolean screen;
    final int[] insets;
    final LiveTrack[] tracks;

    ShareSpec(String address, String code, String name, boolean screen, int[] insets, int[] uids, String[] names) {
        this(address, code, name, screen, insets, uids, names, false);
    }

    ShareSpec(String address, String code, String name, boolean screen, int[] insets, int[] uids, String[] names, boolean allowRestore) {
        this.address = RoomAddress.normalize(address);
        if (code == null || (!code.matches("[0-9]{6}") &&
            !(allowRestore && code.isEmpty() && this.address.startsWith("https://"))))
            throw new IllegalArgumentException("请输入 6 位配对码");
        this.code = code;
        this.name = RoomAddress.label(name, "Android 手机");
        if (insets == null || insets.length != 4) throw new IllegalArgumentException("缺少裁剪设置");
        for (int inset : insets) if (inset < 0 || inset > 40) throw new IllegalArgumentException("裁剪比例错误");
        this.insets = insets.clone();
        this.screen = screen;
        if (uids == null || names == null || uids.length != names.length || uids.length > 3 ||
            (!screen && uids.length == 0)) throw new IllegalArgumentException("请选 1 至 3 个声音来源");
        HashSet<Integer> unique = new HashSet<>();
        tracks = new LiveTrack[uids.length];
        for (int i = 0; i < uids.length; i++) {
            if (!unique.add(uids[i]) || (uids[i] <= 0 && (uids[i] != -1 || uids.length != 1)))
                throw new IllegalArgumentException("请勿混选系统声音或选择相同的 UID");
            tracks[i] = new LiveTrack(uids[i], names[i]);
        }
    }
}
