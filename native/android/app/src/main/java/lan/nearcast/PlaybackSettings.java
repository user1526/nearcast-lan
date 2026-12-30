package lan.nearcast;

import android.content.Context;
import android.content.SharedPreferences;
import android.media.AudioDeviceInfo;
import android.media.AudioManager;
import android.os.Build;
import java.nio.charset.StandardCharsets;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.UUID;

final class PlaybackSettings {
    final boolean enabled;
    final PcmMixer.Output[] outputs;
    final int[] gains;

    PlaybackSettings(boolean enabled, PcmMixer.Output[] outputs, int[] gains) {
        this.enabled = enabled;
        this.outputs = outputs.clone();
        this.gains = gains.clone();
    }

    static PlaybackSettings load(Context context) {
        SharedPreferences prefs = context.getSharedPreferences("playback", Context.MODE_PRIVATE);
        int[] gains = new int[PcmMixer.IDS.length];
        for (int i = 0; i < gains.length; i++) gains[i] = prefs.getInt(PcmMixer.IDS[i], 100);
        return new PlaybackSettings(prefs.getBoolean("enabled", true), new PcmMixer.Output[]{
            new PcmMixer.Output(0, prefs.getInt("role", 0), prefs.getInt("gain", 100), prefs.getInt("delay", 0))
        }, gains);
    }

    void save(Context context) {
        SharedPreferences stored = context.getSharedPreferences("playback", Context.MODE_PRIVATE);
        SharedPreferences.Editor prefs = stored.edit().putBoolean("enabled", enabled);
        for (int i = 0; i < gains.length; i++) prefs.putInt(PcmMixer.IDS[i], gains[i]);
        // Device port IDs can be reused across boots. Only auto-select the system profile on restart.
        if (outputs.length == 1 && outputs[0].device == 0)
            prefs.putInt("role", outputs[0].role).putInt("gain", outputs[0].gain).putInt("delay", outputs[0].delay);
        else {
            prefs.putInt("gain", PcmMixer.fallbackGain(outputs, stored.getInt("gain", 100)));
            try {
                Map<Integer, AudioDeviceInfo> connected = devices(context.getSystemService(AudioManager.class));
                for (PcmMixer.Output output : outputs) {
                    AudioDeviceInfo info = connected.get(output.device);
                    if (info != null) prefs.putInt(gainKey(info), output.gain);
                }
            } catch (RuntimeException disconnected) { /* Keep the quieter system fallback. */ }
        }
        prefs.apply();
    }

    private static String gainKey(AudioDeviceInfo device) {
        String address = "";
        if (Build.VERSION.SDK_INT >= 28) {
            try { address = device.getAddress(); }
            catch (RuntimeException restricted) { /* Some systems hide the physical address. */ }
        }
        if (address == null || address.isEmpty() || "02:00:00:00:00:00".equals(address))
            address = "name:" + device.getProductName();
        String identity = device.getType() + "|" + address;
        return "output." + UUID.nameUUIDFromBytes(identity.getBytes(StandardCharsets.UTF_8));
    }

    PcmMixer.Output inactiveProfile(Context context, AudioDeviceInfo info) {
        SharedPreferences stored = context.getSharedPreferences("playback", Context.MODE_PRIVATE);
        int gain = PcmMixer.fallbackGain(outputs, stored.getInt(info == null ? "gain" : gainKey(info), 100));
        return info == null
            ? new PcmMixer.Output(0, stored.getInt("role", 0), gain, stored.getInt("delay", 0))
            : new PcmMixer.Output(info.getId(), PcmMixer.STEREO, gain, 0);
    }

    static Map<Integer, AudioDeviceInfo> devices(AudioManager audio) {
        Map<Integer, AudioDeviceInfo> result = new LinkedHashMap<>();
        for (AudioDeviceInfo device : audio.getDevices(AudioManager.GET_DEVICES_OUTPUTS)) {
            if (device.isSink() && typeLabel(device) != null) result.put(device.getId(), device);
        }
        return result;
    }

    static String label(AudioDeviceInfo device) {
        String type = typeLabel(device);
        if (type == null) type = "媒体输出";
        if (device.getType() == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER) return type;
        CharSequence product = device.getProductName();
        String name = product == null ? "" : RoomAddress.label(product.toString(), "");
        return type + (name.isEmpty() ? "" : " · " + name) + "  #" + device.getId();
    }

    private static String typeLabel(AudioDeviceInfo device) {
        switch (device.getType()) {
            case AudioDeviceInfo.TYPE_BLUETOOTH_A2DP: return "蓝牙音频";
            case AudioDeviceInfo.TYPE_BLE_SPEAKER: return "蓝牙 LE 音箱";
            case AudioDeviceInfo.TYPE_BLE_HEADSET: return "蓝牙 LE 耳机";
            case AudioDeviceInfo.TYPE_BLE_BROADCAST: return "蓝牙 LE 广播";
            case AudioDeviceInfo.TYPE_HEARING_AID: return "助听设备";
            case AudioDeviceInfo.TYPE_BUILTIN_SPEAKER: return "内置扬声器";
            case AudioDeviceInfo.TYPE_WIRED_HEADSET:
            case AudioDeviceInfo.TYPE_WIRED_HEADPHONES: return "有线耳机";
            case AudioDeviceInfo.TYPE_USB_HEADSET:
            case AudioDeviceInfo.TYPE_USB_DEVICE:
            case AudioDeviceInfo.TYPE_USB_ACCESSORY: return "USB 音频";
            case AudioDeviceInfo.TYPE_HDMI:
            case AudioDeviceInfo.TYPE_HDMI_ARC:
            case AudioDeviceInfo.TYPE_HDMI_EARC: return "HDMI";
            case AudioDeviceInfo.TYPE_LINE_ANALOG:
            case AudioDeviceInfo.TYPE_LINE_DIGITAL:
            case AudioDeviceInfo.TYPE_AUX_LINE: return "音频输出";
            default: return null;
        }
    }
}
