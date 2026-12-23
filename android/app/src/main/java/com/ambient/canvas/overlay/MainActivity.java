package com.ambient.canvas.overlay;

import android.Manifest;
import android.content.ActivityNotFoundException;
import android.content.ComponentName;
import android.content.ContentResolver;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Bundle;
import android.provider.Settings;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;

import androidx.core.content.ContextCompat;

import com.getcapacitor.BridgeActivity;

import org.json.JSONObject;

public class MainActivity extends BridgeActivity {

    /** AND-06: shared with AmbientDreamService so the screensaver can render
     *  real state instead of hardcoded defaults. */
    static final String DREAM_PREFS = "ambient_dream_state";
    static final String DREAM_STATE_KEY = "state_json";
    static final String DREAM_STATE_UPDATED_AT = "updated_at";

    /** AND-11: over-the-air updates. See UpdateInstaller. */
    private UpdateInstaller updateInstaller;

    /** L14: the sensor password, encrypted with a Keystore key. */
    private SecretStore secretStore;

    @Override
    public void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        // L47: one installer per process. A recreated activity (configuration
        // change, or the launcher re-entering a singleTask activity) must not
        // start a second download that writes the same file.
        updateInstaller = UpdateInstaller.get(this);
        secretStore = new SecretStore(this);

        if (getBridge() != null && getBridge().getWebView() != null) {
            // AND-06: expose a minimal, local-assets-only JS interface. The web
            // layer pushes a state snapshot here; AmbientDreamService reads it
            // back. This is necessary because the dream WebView has no Capacitor
            // bridge and runs on a file:// origin, so it shares no localStorage
            // with the main app.
            getBridge().getWebView().addJavascriptInterface(new AmbientNativeBridge(), "AmbientNative");

            /*
             * H6: this used to replace Capacitor's own WebChromeClient with a
             * bare one just to answer location prompts. That threw away the
             * file chooser (the Local Albums folder picker could never open),
             * permission requests, console logging and full-screen views.
             * Capacitor's BridgeWebChromeClient already asks Android for the
             * location permission itself, so nothing replaces it now. This
             * also removes L27 (location granted to any origin, and a second
             * prompt stranding the first).
             */
        }

        // AND-04: an ambient art display that lets the panel sleep is useless.
        // Default on; the web layer can turn it off via AmbientNative.setKeepAwake.
        applyKeepAwake(true);
    }

    @Override
    public void onResume() {
        super.onResume();
        // H5: backing out of Android's installer returns here; offer the
        // verified download again instead of a stuck "Follow the prompt".
        if (updateInstaller != null) updateInstaller.onHostResumed();
    }

    private void applyKeepAwake(final boolean enabled) {
        runOnUiThread(new Runnable() {
            @Override
            public void run() {
                if (enabled) {
                    getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                } else {
                    getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                }
            }
        });
    }

    /*
     * AND-16: a DreamService is inert until the user picks it in the system
     * screensaver settings, and nothing in the app pointed them there. On a TV
     * that screen is buried several levels deep and is named differently on
     * almost every brand, so "go and find it" is not a usable instruction.
     *
     * Android TV vendors do not all ship the standard dream picker, hence the
     * cascade: the exact screensaver screen if it exists, then display
     * settings, then the settings root. resolveActivity() is deliberately not
     * used — API 30 package visibility can hide the target from us even when
     * launching it would have worked.
     */
    private boolean launchSettingsScreen(String action) {
        try {
            Intent intent = new Intent(action);
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(intent);
            return true;
        } catch (ActivityNotFoundException | SecurityException e) {
            return false;
        }
    }

    /* ------------------------------------------- AND-17: screensaver override */

    /*
     * These four keys are the system's own screensaver configuration. They are
     * plain Settings.Secure entries; the constants exist in the framework but
     * are @hide, so the literal strings are used. They have been stable since
     * Android 4.2 and are what DreamManagerService itself reads.
     */
    private static final String SCREENSAVER_COMPONENTS = "screensaver_components";
    private static final String SCREENSAVER_ENABLED = "screensaver_enabled";
    private static final String SCREENSAVER_ON_SLEEP = "screensaver_activate_on_sleep";

    private static final String SCREENSAVER_BACKUP_PREFS = "ambient_screensaver_backup";
    private static final String BACKUP_SAVED = "saved";
    private static final String BACKUP_COMPONENTS = "components";
    private static final String BACKUP_ENABLED = "enabled";
    private static final String BACKUP_ON_SLEEP = "on_sleep";

    /** -1 means the key was never set; leave it unset rather than invent a value. */
    private static void restoreInt(ContentResolver cr, String key, int value) {
        if (value >= 0) Settings.Secure.putInt(cr, key, value);
    }

    private ComponentName dreamComponent() {
        return new ComponentName(this, AmbientDreamService.class);
    }

    private boolean holdsWriteSecureSettings() {
        return ContextCompat.checkSelfPermission(this, Manifest.permission.WRITE_SECURE_SETTINGS)
            == PackageManager.PERMISSION_GRANTED;
    }

    /** True when this app's dream is the device's currently selected screensaver. */
    private boolean isSelectedScreensaver() {
        ContentResolver cr = getContentResolver();
        if (Settings.Secure.getInt(cr, SCREENSAVER_ENABLED, 1) == 0) return false;

        String components = Settings.Secure.getString(cr, SCREENSAVER_COMPONENTS);
        if (components == null || components.isEmpty()) return false;

        ComponentName ours = dreamComponent();
        // The value is a colon-separated list, and entries may be stored in
        // either the long or the short ("pkg/.Class") flattened form.
        for (String entry : components.split(":")) {
            ComponentName parsed = ComponentName.unflattenFromString(entry.trim());
            if (parsed != null && parsed.equals(ours)) return true;
        }
        return false;
    }

    /** The running build's own version, for the update check to compare against. */
    private PackageInfo selfPackageInfo() {
        try {
            return getPackageManager().getPackageInfo(getPackageName(), 0);
        } catch (PackageManager.NameNotFoundException e) {
            return null;
        }
    }

    /** Minimal native surface. Only reachable from bundled local assets. */
    private class AmbientNativeBridge {

        @JavascriptInterface
        public void saveDreamState(String json) {
            if (json == null || json.length() > 64_000) return;
            SharedPreferences prefs = getSharedPreferences(DREAM_PREFS, MODE_PRIVATE);
            // E7: the web layer only publishes when the picture changes, plus
            // an hourly heartbeat, so every call here is a real write.
            prefs.edit()
                .putString(DREAM_STATE_KEY, json)
                .putLong(DREAM_STATE_UPDATED_AT, System.currentTimeMillis())
                .apply();
        }

        @JavascriptInterface
        public void setKeepAwake(boolean enabled) {
            applyKeepAwake(enabled);
        }

        /** L14: encrypted storage for the sensor's admin password. */
        @JavascriptInterface
        public boolean putSecret(String name, String value) {
            if (value != null && value.length() > 4096) return false;
            return secretStore.put(name, value);
        }

        @JavascriptInterface
        public String getSecret(String name) {
            return secretStore.get(name);
        }

        /** AND-16: takes the user straight to the system screensaver picker. */
        @JavascriptInterface
        public boolean openScreensaverSettings() {
            return launchSettingsScreen(Settings.ACTION_DREAM_SETTINGS)
                || launchSettingsScreen(Settings.ACTION_DISPLAY_SETTINGS)
                || launchSettingsScreen(Settings.ACTION_SETTINGS);
        }

        /**
         * AND-17: whether the screensaver is actually active, and whether this
         * build is able to switch it on without the system picker.
         *
         * `packageName` is read at runtime rather than hardcoded because debug
         * builds carry an `.debug` applicationIdSuffix — an adb command printed
         * with the wrong package name silently grants nothing.
         */
        @JavascriptInterface
        public String getScreensaverStatus() {
            boolean selected = false;
            boolean known = true;
            try {
                selected = isSelectedScreensaver();
            } catch (Exception e) {
                // Some OEM builds restrict reads of individual Secure keys.
                known = false;
            }
            try {
                return new JSONObject()
                    .put("selected", selected)
                    .put("known", known)
                    .put("canAssign", holdsWriteSecureSettings())
                    .put("packageName", getPackageName())
                    .toString();
            } catch (Exception e) {
                return "{}";
            }
        }

        /**
         * AND-17: sets this app's dream as the screensaver directly, bypassing
         * the system picker.
         *
         * Several Google TV models only ever offer Google's own ambient screen
         * and never list third-party dreams — but that restriction lives in the
         * Settings UI, not in DreamManagerService, which still reads these
         * Secure keys. Writing them requires WRITE_SECURE_SETTINGS, which no
         * app can be granted normally; it carries the `development` protection
         * flag, so the owner of the device can grant it over adb. Until they do,
         * this returns false and the UI keeps pointing at the picker instead.
         */
        @JavascriptInterface
        public boolean assignScreensaver() {
            if (!holdsWriteSecureSettings()) return false;
            try {
                ContentResolver cr = getContentResolver();
                /*
                 * L48: this used to overwrite the screensaver list and force
                 * activate-on-sleep and activate-on-dock, with no way back.
                 * Now the previous values are remembered (once, so assigning
                 * twice cannot overwrite the real original), only what is
                 * needed for the screensaver to run is changed, and
                 * restoreScreensaver() puts everything back.
                 */
                SharedPreferences prefs = getSharedPreferences(SCREENSAVER_BACKUP_PREFS, MODE_PRIVATE);
                if (!prefs.getBoolean(BACKUP_SAVED, false)) {
                    prefs.edit()
                        .putString(BACKUP_COMPONENTS, Settings.Secure.getString(cr, SCREENSAVER_COMPONENTS))
                        .putInt(BACKUP_ENABLED, Settings.Secure.getInt(cr, SCREENSAVER_ENABLED, -1))
                        .putInt(BACKUP_ON_SLEEP, Settings.Secure.getInt(cr, SCREENSAVER_ON_SLEEP, -1))
                        .putBoolean(BACKUP_SAVED, true)
                        .apply();
                }
                Settings.Secure.putString(
                    cr, SCREENSAVER_COMPONENTS, dreamComponent().flattenToString());
                Settings.Secure.putInt(cr, SCREENSAVER_ENABLED, 1);
                // Without activate-on-sleep the screensaver never starts on a
                // TV, so this one is still switched on. Dock is left alone.
                Settings.Secure.putInt(cr, SCREENSAVER_ON_SLEEP, 1);
                return isSelectedScreensaver();
            } catch (Exception e) {
                return false;
            }
        }

        /** L48: whether assignScreensaver() saved something to put back. */
        @JavascriptInterface
        public boolean canRestoreScreensaver() {
            return holdsWriteSecureSettings()
                && getSharedPreferences(SCREENSAVER_BACKUP_PREFS, MODE_PRIVATE).getBoolean(BACKUP_SAVED, false);
        }

        /** L48: undoes assignScreensaver(), restoring the TV's own choice. */
        @JavascriptInterface
        public boolean restoreScreensaver() {
            if (!holdsWriteSecureSettings()) return false;
            SharedPreferences prefs = getSharedPreferences(SCREENSAVER_BACKUP_PREFS, MODE_PRIVATE);
            if (!prefs.getBoolean(BACKUP_SAVED, false)) return false;
            try {
                ContentResolver cr = getContentResolver();
                Settings.Secure.putString(cr, SCREENSAVER_COMPONENTS, prefs.getString(BACKUP_COMPONENTS, ""));
                restoreInt(cr, SCREENSAVER_ENABLED, prefs.getInt(BACKUP_ENABLED, -1));
                restoreInt(cr, SCREENSAVER_ON_SLEEP, prefs.getInt(BACKUP_ON_SLEEP, -1));
                prefs.edit().clear().apply();
                return true;
            } catch (Exception e) {
                return false;
            }
        }

        /* ------------------------------------------------- AND-11: updates */

        @JavascriptInterface
        public String getVersionName() {
            PackageInfo info = selfPackageInfo();
            return info == null || info.versionName == null ? "" : info.versionName;
        }

        @JavascriptInterface
        public long getVersionCode() {
            PackageInfo info = selfPackageInfo();
            if (info == null) return 0;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                return info.getLongVersionCode();
            }
            return info.versionCode;
        }

        @JavascriptInterface
        public void startUpdateDownload(String url, String sha256, String versionName) {
            updateInstaller.start(url, sha256, versionName);
        }

        @JavascriptInterface
        public String getUpdateStatus() {
            return updateInstaller.getStatusJson();
        }

        @JavascriptInterface
        public void installDownloadedUpdate() {
            updateInstaller.install();
        }

        @JavascriptInterface
        public void cancelUpdateDownload() {
            updateInstaller.cancel();
        }

        @JavascriptInterface
        public boolean canInstallPackages() {
            return updateInstaller.canInstallPackages();
        }

        @JavascriptInterface
        public void openInstallPermissionSettings() {
            updateInstaller.openInstallPermissionSettings(MainActivity.this);
        }
    }
}
