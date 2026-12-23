package com.ambient.canvas.overlay;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import android.util.Log;

import java.nio.charset.StandardCharsets;
import java.security.KeyStore;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/**
 * L14: the sensor's admin password used to sit in the WebView's localStorage
 * as plain text, readable by anything that could read the app's data or its
 * backups. It is now encrypted with a key held by the Android Keystore, which
 * never leaves the device's secure hardware (where the TV has it) and is not
 * part of any backup — so a restored backup simply asks for the password again.
 */
final class SecretStore {

    private static final String TAG = "AmbientSecrets";
    private static final String KEYSTORE = "AndroidKeyStore";
    private static final String KEY_ALIAS = "ambient_canvas_secrets";
    private static final String PREFS = "ambient_secrets";
    private static final int IV_BYTES = 12;
    private static final int TAG_BITS = 128;

    private final SharedPreferences prefs;

    SecretStore(Context context) {
        this.prefs = context.getApplicationContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    private static SecretKey key() throws Exception {
        KeyStore store = KeyStore.getInstance(KEYSTORE);
        store.load(null);
        KeyStore.Entry entry = store.getEntry(KEY_ALIAS, null);
        if (entry instanceof KeyStore.SecretKeyEntry) {
            return ((KeyStore.SecretKeyEntry) entry).getSecretKey();
        }
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE);
        generator.init(new KeyGenParameterSpec.Builder(
                KEY_ALIAS, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .build());
        return generator.generateKey();
    }

    /** Stores `value` under `name`; an empty or null value removes it. */
    boolean put(String name, String value) {
        if (name == null || name.isEmpty()) return false;
        if (value == null || value.isEmpty()) {
            return prefs.edit().remove(name).commit();
        }
        try {
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.ENCRYPT_MODE, key());
            byte[] iv = cipher.getIV();
            byte[] sealed = cipher.doFinal(value.getBytes(StandardCharsets.UTF_8));
            byte[] out = new byte[iv.length + sealed.length];
            System.arraycopy(iv, 0, out, 0, iv.length);
            System.arraycopy(sealed, 0, out, iv.length, sealed.length);
            return prefs.edit().putString(name, Base64.encodeToString(out, Base64.NO_WRAP)).commit();
        } catch (Exception e) {
            Log.w(TAG, "Could not store a secret", e);
            return false;
        }
    }

    /** The stored value, or "" when there is none or it cannot be read. */
    String get(String name) {
        String stored = name == null ? null : prefs.getString(name, null);
        if (stored == null) return "";
        try {
            byte[] raw = Base64.decode(stored, Base64.NO_WRAP);
            if (raw.length <= IV_BYTES) return "";
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.DECRYPT_MODE, key(), new GCMParameterSpec(TAG_BITS, raw, 0, IV_BYTES));
            byte[] plain = cipher.doFinal(raw, IV_BYTES, raw.length - IV_BYTES);
            return new String(plain, StandardCharsets.UTF_8);
        } catch (Exception e) {
            // A key lost with a restore or a reset: forget the unreadable value.
            Log.w(TAG, "Could not read a stored secret", e);
            prefs.edit().remove(name).apply();
            return "";
        }
    }
}
