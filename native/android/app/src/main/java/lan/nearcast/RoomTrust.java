package lan.nearcast;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.KeyStore;
import java.security.MessageDigest;
import java.util.Arrays;
import java.util.Base64;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/** Per-origin authenticated records. The non-exportable wrapping key stays in Android Keystore.
 * Disk and Keystore operations run on the calling room's worker, never the activity thread. */
final class RoomTrust {
    private static final String ALIAS = "nearcast.room.v1";
    private static final Object RECORDS = new Object();
    private final SharedPreferences preferences;
    private final String origin, leafKey, deviceKey, senderKey, settingsKey, migratedKey;

    RoomTrust(Context context, String origin) {
        if (!origin.startsWith("https://") || !RoomAddress.normalize(origin).equals(origin))
            throw new IllegalArgumentException("需要局域网 HTTPS 地址");
        this.origin = origin;
        leafKey = "leaf:" + origin;
        deviceKey = "device:" + origin;
        senderKey = "sender:" + origin;
        settingsKey = "settings:" + origin;
        migratedKey = "migrated:" + origin;
        preferences = context.getSharedPreferences("trusted_rooms", Context.MODE_PRIVATE);
    }

    private static SecretKey key() throws GeneralSecurityException, IOException {
        KeyStore store = KeyStore.getInstance("AndroidKeyStore");
        store.load(null);
        if (store.containsAlias(ALIAS)) return (SecretKey) store.getKey(ALIAS, null);
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        generator.init(new KeyGenParameterSpec.Builder(ALIAS,
            KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256).build());
        return generator.generateKey();
    }

    private static String seal(String binding, byte[] clear) throws IOException {
        try {
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.ENCRYPT_MODE, key());
            cipher.updateAAD(binding.getBytes(StandardCharsets.UTF_8));
            byte[] nonce = cipher.getIV();
            if (nonce.length != 12) throw new IOException("无法保存主机凭据");
            byte[] body = cipher.doFinal(clear);
            byte[] result = Arrays.copyOf(nonce, nonce.length + body.length);
            System.arraycopy(body, 0, result, nonce.length, body.length);
            return Base64.getEncoder().encodeToString(result);
        } catch (GeneralSecurityException | RuntimeException unavailable) {
            throw new IOException("无法保存主机凭据", unavailable);
        }
    }

    private byte[] read(String record, String binding) throws IOException {
        String value = preferences.getString(record, null);
        if (value == null) return null;
        try {
            byte[] envelope = Base64.getDecoder().decode(value);
            if (envelope.length <= 28) throw new IOException("凭据已损坏");
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.DECRYPT_MODE, key(), new GCMParameterSpec(128, envelope, 0, 12));
            cipher.updateAAD(binding.getBytes(StandardCharsets.UTF_8));
            return cipher.doFinal(envelope, 12, envelope.length - 12);
        } catch (GeneralSecurityException | RuntimeException unavailable) {
            throw new IOException("无法读取主机凭据", unavailable);
        }
    }

    private static void commit(SharedPreferences.Editor editor) throws IOException {
        if (!editor.commit()) throw new IOException("无法保存主机设置");
    }

    byte[] certificate() throws IOException {
        synchronized (RECORDS) { return read(leafKey, leafKey); }
    }

    void bind(byte[] certificate, boolean manual) throws IOException {
        synchronized (RECORDS) {
            byte[] existing = read(leafKey, leafKey);
            if (existing != null) {
                if (!MessageDigest.isEqual(existing, certificate)) throw new RoomTls.Challenge(existing, certificate);
                return;
            }
            SharedPreferences.Editor editor = preferences.edit().putString(leafKey, seal(leafKey, certificate))
                .remove(deviceKey).remove(senderKey).remove(settingsKey);
            // Only automatic platform verification can import the previous app's HTTPS-only cookie.
            if (manual) editor.putBoolean(migratedKey, true);
            commit(editor);
        }
    }

    void forget(byte[] expected) throws IOException {
        synchronized (RECORDS) {
            if (!MessageDigest.isEqual(expected, certificate())) throw new IOException("已保存的证书有变化");
            // Never reimport an old device cookie after the user has forgotten the certificate.
            commit(preferences.edit().remove(leafKey).remove(deviceKey).remove(senderKey).remove(settingsKey)
                .putBoolean(migratedKey, true));
        }
    }

    /** Manual pairing by the projection service uses its own authorization. */
    DeviceCookie sender(byte[] leaf) throws IOException {
        return new DeviceCookie(origin, record(senderKey, leaf));
    }

    // A verified 0.5 host can issue a separate sender ticket to a remembered receiver.
    // Do not migrate or rotate the receiver credential from a projection.
    DeviceCookie rememberedRoom(byte[] leaf) throws IOException {
        return new DeviceCookie(origin, record(deviceKey, leaf));
    }

    RoomPreferences settings(byte[] leaf) throws IOException {
        return new RoomPreferences(record(settingsKey, leaf));
    }

    private DeviceCookie.Store record(String key, byte[] leaf) throws IOException {
        if (leaf == null) throw new IOException("需先验证主机证书");
        byte[] expected = leaf.clone();
        String binding = key + ":" + RoomTls.fingerprint(expected);
        return new DeviceCookie.Store() {
            // Keep the comparison and commit atomic across independently obtained wrappers.
            @Override public Object lock() { return RECORDS; }

            private void verify() throws IOException {
                if (!MessageDigest.isEqual(expected, certificate())) throw new IOException("主机证书已移除");
            }
            @Override public String read() throws IOException {
                synchronized (RECORDS) {
                    verify();
                    byte[] record = RoomTrust.this.read(key, binding);
                    return record == null ? null : new String(record, StandardCharsets.UTF_8);
                }
            }

            @Override public void write(String record) throws IOException {
                synchronized (RECORDS) {
                    // An in-flight response from a forgotten host must not recreate an authorization.
                    verify();
                    SharedPreferences.Editor editor = preferences.edit();
                    if (record == null) editor.remove(key);
                    else editor.putString(key, seal(binding, record.getBytes(StandardCharsets.UTF_8)));
                    commit(editor);
                }
            }
        };
    }

    DeviceCookie cookies(byte[] leaf, String legacy) throws IOException {
        synchronized (RECORDS) {
            DeviceCookie cookie = new DeviceCookie(origin, record(deviceKey, leaf));
            if (!preferences.getBoolean(migratedKey, false)) {
                cookie.migrate(legacy);
                commit(preferences.edit().putBoolean(migratedKey, true));
            }
            return cookie;
        }
    }
}
