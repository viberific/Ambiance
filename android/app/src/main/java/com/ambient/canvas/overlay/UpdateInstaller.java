package com.ambient.canvas.overlay;

import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.Signature;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import android.util.Log;

import androidx.core.content.FileProvider;

import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.security.MessageDigest;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Locale;
import java.util.Set;

import javax.net.ssl.HttpsURLConnection;

import org.json.JSONObject;

/**
 * AND-11: over-the-air updates from GitHub Releases.
 *
 * Android will not let a WebView install a package, so the download, the
 * checksum and the handoff to the system installer all have to happen here.
 * The web layer decides *whether* to update (src/lib/updates.ts, which is pure
 * and unit-tested); this class does it.
 *
 * Three things are deliberately re-checked here even though the web layer
 * already checked them — the host, the scheme and the size. A JavascriptInterface
 * is a public entry point into the app, and everything crossing it is an
 * argument from the WebView, not a promise. The one thing that genuinely cannot
 * be verified before the bytes arrive is the checksum, which is why a download
 * whose digest does not match what the release published is deleted rather than
 * installed.
 *
 * Progress is polled from JS via getStatusJson() rather than pushed. A
 * JavascriptInterface can only be called FROM the WebView, so pushing would mean
 * evaluateJavascript() off a worker thread for a value that changes a few times
 * a second at most.
 */
final class UpdateInstaller {

    private static final String TAG = "AmbientUpdate";

    /**
     * Mirrors ALLOWED_HOSTS in src/lib/updates.ts. Keep the two in step.
     *
     * H1: GitHub now answers a release download with a redirect to
     * release-assets.githubusercontent.com. That host was missing, so every
     * download stopped at "Untrusted redirect target". objects.githubusercontent
     * .com is kept for releases still served from the older host.
     */
    private static final Set<String> ALLOWED_HOSTS = new HashSet<>(Arrays.asList(
        "github.com",
        "api.github.com",
        "objects.githubusercontent.com",
        "release-assets.githubusercontent.com"
    ));

    /** Mirrors MAX_APK_BYTES in src/lib/updates.ts. */
    private static final long MAX_APK_BYTES = 200L * 1024L * 1024L;

    private static final int CONNECT_TIMEOUT_MS = 20_000;
    private static final int READ_TIMEOUT_MS = 60_000;
    private static final int MAX_REDIRECTS = 5;
    private static final String UPDATE_DIR = "updates";
    private static final String UPDATE_FILE_PREFIX = "ambient-canvas-update-";

    private static UpdateInstaller instance;

    /**
     * L47: one installer per process. MainActivity can be recreated while a
     * download runs; a second instance would start a second worker writing
     * the same file, and would report "idle" for a download still running.
     */
    static synchronized UpdateInstaller get(Context context) {
        if (instance == null) instance = new UpdateInstaller(context);
        return instance;
    }

    private final Context context;

    /** Guards every field below; touched from both the WebView and worker threads. */
    private final Object lock = new Object();

    private String state = "idle";
    private int progress = 0;
    private String error = "";
    private String versionName = "";
    private File downloaded;
    private Thread worker;
    /**
     * L9: every download gets a number. Cancel bumps it, and a worker only
     * reports while its number is still current, so a cancelled worker that
     * is still winding down can neither block a new download nor overwrite
     * the new one's state with a late error.
     */
    private int generation = 0;

    private UpdateInstaller(Context context) {
        this.context = context.getApplicationContext();
        /*
         * M23: a fresh process means any earlier download was either installed
         * (the app restarted into the new version) or abandoned. Either way the
         * file is dead weight — up to 200 MB that also pushed Auto Backup over
         * its limit — so it goes now.
         */
        deleteAllDownloads();
    }

    /* ------------------------------------------------------------- status */

    String getStatusJson() {
        synchronized (lock) {
            try {
                return new JSONObject()
                    .put("state", state)
                    .put("progress", progress)
                    .put("error", error)
                    .put("versionName", versionName)
                    .toString();
            } catch (Exception e) {
                return "{\"state\":\"error\",\"progress\":0,\"error\":\"Status unavailable.\",\"versionName\":\"\"}";
            }
        }
    }

    /** Updates the status only if `forGeneration` is still the current download. */
    private boolean setState(int forGeneration, String nextState, int nextProgress, String nextError) {
        synchronized (lock) {
            if (forGeneration != generation) return false;
            state = nextState;
            progress = nextProgress;
            error = nextError;
            return true;
        }
    }

    private boolean isCurrent(int forGeneration) {
        synchronized (lock) {
            return forGeneration == generation;
        }
    }

    /* ----------------------------------------------------------- download */

    void start(final String url, final String expectedSha256, final String version) {
        synchronized (lock) {
            // L9: only a LIVE download blocks a new one. A cancelled worker
            // that has not exited yet belongs to an old generation.
            if (worker != null && worker.isAlive()
                && ("downloading".equals(state) || "verifying".equals(state))) {
                return;
            }

            generation++;
            final int mine = generation;

            if (!isTrustedUrl(url)) {
                state = "error";
                progress = 0;
                error = "That update came from an unexpected address and was not downloaded.";
                return;
            }

            /*
             * L43: the checksum used to be optional — with none, the APK was
             * installed "on signature trust alone". Combined with H2 (the
             * manifest never loading) that meant no checksum was ever checked.
             * It is now required.
             */
            if (expectedSha256 == null || !expectedSha256.matches("[0-9a-fA-F]{64}")) {
                state = "error";
                progress = 0;
                error = "This update has no checksum, so it was not downloaded.";
                return;
            }

            state = "downloading";
            progress = -1;
            error = "";
            versionName = version == null ? "" : version;
            deleteQuietly(downloaded);
            downloaded = null;

            worker = new Thread(new Runnable() {
                @Override
                public void run() {
                    download(mine, url, expectedSha256);
                }
            }, "ambient-update-" + mine);
            worker.start();
        }
    }

    void cancel() {
        synchronized (lock) {
            generation++;
            if (worker != null) worker.interrupt();
            deleteQuietly(downloaded);
            downloaded = null;
            state = "idle";
            progress = 0;
            error = "";
        }
    }

    /**
     * H5: called when the app comes back to the front. If the user backed out
     * of Android's installer, the status was stuck on "installing" with every
     * button disabled. The verified file is still there, so offer it again.
     */
    void onHostResumed() {
        synchronized (lock) {
            if (!"installing".equals(state)) return;
            if (downloaded != null && downloaded.exists()) {
                state = "ready";
                progress = 100;
                error = "";
            } else {
                state = "idle";
                progress = 0;
                error = "";
            }
        }
    }

    private void download(int mine, String url, String expectedSha256) {
        HttpURLConnection connection = null;
        File target = null;

        try {
            connection = openFollowingRedirects(url);

            int status = connection.getResponseCode();
            if (status != HttpURLConnection.HTTP_OK) {
                setState(mine, "error", 0, "The update server replied with an error (" + status + ").");
                return;
            }

            long expectedLength = connection.getContentLengthLong();
            if (expectedLength > MAX_APK_BYTES) {
                setState(mine, "error", 0, "That update is unexpectedly large and was not downloaded.");
                return;
            }

            File directory = new File(context.getFilesDir(), UPDATE_DIR);
            if (!directory.exists() && !directory.mkdirs()) {
                setState(mine, "error", 0, "Could not create a place to save the update.");
                return;
            }
            // L47: each download writes its own file, so two can never mix.
            target = new File(directory, UPDATE_FILE_PREFIX + mine + ".apk");

            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            long written = 0;
            int lastReported = -2;

            InputStream input = connection.getInputStream();
            OutputStream output = new FileOutputStream(target);
            try {
                byte[] buffer = new byte[64 * 1024];
                int read;
                while ((read = input.read(buffer)) != -1) {
                    if (!isCurrent(mine) || Thread.currentThread().isInterrupted()) {
                        deleteQuietly(target);
                        return;
                    }

                    written += read;
                    // A server that lies about Content-Length must not be able
                    // to fill the TV's storage.
                    if (written > MAX_APK_BYTES) {
                        deleteQuietly(target);
                        setState(mine, "error", 0, "That update is unexpectedly large and was not downloaded.");
                        return;
                    }

                    output.write(buffer, 0, read);
                    digest.update(buffer, 0, read);

                    if (expectedLength > 0) {
                        int percent = (int) ((written * 100L) / expectedLength);
                        if (percent != lastReported) {
                            lastReported = percent;
                            setState(mine, "downloading", Math.min(percent, 99), "");
                        }
                    }
                }
                output.flush();
            } finally {
                closeQuietly(input);
                closeQuietly(output);
            }

            if (!isCurrent(mine)) {
                deleteQuietly(target);
                return;
            }

            setState(mine, "verifying", 100, "");

            /*
             * The checksum is the only thing that ties these bytes to the build
             * the release actually published. A mismatch is a deleted file, not
             * a warning.
             */
            String actual = toHex(digest.digest());
            if (!actual.equalsIgnoreCase(expectedSha256)) {
                deleteQuietly(target);
                setState(mine, "error", 0, "The download did not arrive intact and was discarded.");
                return;
            }

            /*
             * L43: the checksum proves the bytes match the release; it does not
             * prove the release is this app. Refuse an APK for another package,
             * or one signed by a different key — Android would refuse it at the
             * last step anyway, after the user had already been asked.
             */
            String identityProblem = checkPackageIdentity(target);
            if (identityProblem != null) {
                deleteQuietly(target);
                setState(mine, "error", 0, identityProblem);
                return;
            }

            synchronized (lock) {
                if (mine != generation) {
                    deleteQuietly(target);
                    return;
                }
                downloaded = target;
                state = "ready";
                progress = 100;
                error = "";
            }
        } catch (Exception e) {
            Log.w(TAG, "Update download failed", e);
            deleteQuietly(target);
            setState(mine, "error", 0, "The download failed. Check the TV's internet connection.");
        } finally {
            if (connection != null) connection.disconnect();
        }
    }

    /** Null when the APK is this app, signed by this app's key; otherwise the reason. */
    @SuppressWarnings("deprecation")
    private String checkPackageIdentity(File apk) {
        PackageManager pm = context.getPackageManager();
        int flags = Build.VERSION.SDK_INT >= Build.VERSION_CODES.P
            ? PackageManager.GET_SIGNING_CERTIFICATES
            : PackageManager.GET_SIGNATURES;

        PackageInfo archive = pm.getPackageArchiveInfo(apk.getAbsolutePath(), flags);
        if (archive == null) return "The download is not a valid app and was discarded.";
        if (!context.getPackageName().equals(archive.packageName)) {
            return "That update is for a different app and was discarded.";
        }

        try {
            PackageInfo self = pm.getPackageInfo(context.getPackageName(), flags);
            Set<String> ours = signerSet(self);
            Set<String> theirs = signerSet(archive);
            if (theirs.isEmpty() && flags != PackageManager.GET_SIGNATURES) {
                // Some Android 9-12 builds leave signingInfo empty for an
                // archive; the older flag still reads its certificates.
                PackageInfo legacy = pm.getPackageArchiveInfo(
                    apk.getAbsolutePath(), PackageManager.GET_SIGNATURES);
                if (legacy != null) theirs = signerSet(legacy);
            }
            if (ours.isEmpty() || theirs.isEmpty()) {
                return "The update's signature could not be checked, so it was discarded.";
            }
            for (String signer : ours) {
                if (theirs.contains(signer)) return null;
            }
            return "That update was signed by someone else and was discarded.";
        } catch (Exception e) {
            Log.w(TAG, "Could not compare signatures", e);
            return "The update's signature could not be checked, so it was discarded.";
        }
    }

    /** Hex of every signing certificate a package presents, including rotation history. */
    @SuppressWarnings("deprecation")
    private static Set<String> signerSet(PackageInfo info) {
        Set<String> out = new HashSet<>();
        Signature[] signatures = null;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P && info.signingInfo != null) {
            signatures = info.signingInfo.hasMultipleSigners()
                ? info.signingInfo.getApkContentsSigners()
                : info.signingInfo.getSigningCertificateHistory();
        }
        if (signatures == null) signatures = info.signatures;
        if (signatures == null) return out;
        for (Signature signature : signatures) {
            if (signature != null) out.add(signature.toCharsString());
        }
        return out;
    }

    /**
     * GitHub serves release assets as a redirect to a signed object-store URL.
     * HttpURLConnection does not follow a redirect across protocols or hosts on
     * its own, so it is done here — re-checking the destination at every hop,
     * because an open redirect would otherwise walk straight past the host
     * allowlist.
     */
    private HttpURLConnection openFollowingRedirects(String url) throws Exception {
        String current = url;

        for (int hop = 0; hop <= MAX_REDIRECTS; hop++) {
            if (!isTrustedUrl(current)) {
                throw new IllegalArgumentException("Untrusted redirect target");
            }

            HttpsURLConnection connection = (HttpsURLConnection) new URL(current).openConnection();
            connection.setInstanceFollowRedirects(false);
            connection.setConnectTimeout(CONNECT_TIMEOUT_MS);
            connection.setReadTimeout(READ_TIMEOUT_MS);
            connection.setRequestProperty("Accept", "application/octet-stream");

            int status = connection.getResponseCode();
            boolean redirect = status == HttpURLConnection.HTTP_MOVED_PERM
                || status == HttpURLConnection.HTTP_MOVED_TEMP
                || status == HttpURLConnection.HTTP_SEE_OTHER
                || status == 307
                || status == 308;

            if (!redirect) return connection;

            String location = connection.getHeaderField("Location");
            connection.disconnect();
            if (location == null) throw new IllegalStateException("Redirect with no Location");
            current = new URL(new URL(current), location).toString();
        }

        throw new IllegalStateException("Too many redirects");
    }

    /* ------------------------------------------------------------ install */

    /**
     * Hands the verified APK to the system package installer. The user still
     * confirms in Android's own UI — this cannot install anything silently.
     */
    void install() {
        File apk;
        synchronized (lock) {
            apk = downloaded;
        }
        int mine;
        synchronized (lock) {
            mine = generation;
        }
        if (apk == null || !apk.exists()) {
            setState(mine, "error", 0, "There is no downloaded update to install.");
            return;
        }

        try {
            Uri uri = FileProvider.getUriForFile(
                context, context.getPackageName() + ".fileprovider", apk);

            Intent intent = new Intent(Intent.ACTION_VIEW);
            intent.setDataAndType(uri, "application/vnd.android.package-archive");
            intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            context.startActivity(intent);

            setState(mine, "installing", 100, "");
        } catch (Exception e) {
            Log.w(TAG, "Could not launch the package installer", e);
            setState(mine, "error", 0, "Android would not open the installer for this update.");
        }
    }

    /**
     * Android 8+ requires an explicit per-app grant before anything may install
     * a package. Without it the installer closes instantly with no message,
     * which on a TV is indistinguishable from a crash.
     */
    boolean canInstallPackages() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return true;
        try {
            return context.getPackageManager().canRequestPackageInstalls();
        } catch (Exception e) {
            return false;
        }
    }

    void openInstallPermissionSettings(Context activityContext) {
        try {
            Intent intent = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                Uri.parse("package:" + context.getPackageName()));
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            activityContext.startActivity(intent);
        } catch (Exception e) {
            Log.w(TAG, "No unknown-sources settings screen on this device", e);
        }
    }

    /* ------------------------------------------------------------ helpers */

    private static boolean isTrustedUrl(String url) {
        if (url == null) return false;
        try {
            URL parsed = new URL(url);
            return "https".equalsIgnoreCase(parsed.getProtocol())
                && ALLOWED_HOSTS.contains(parsed.getHost().toLowerCase(Locale.ROOT));
        } catch (Exception e) {
            return false;
        }
    }

    private static String toHex(byte[] bytes) {
        StringBuilder out = new StringBuilder(bytes.length * 2);
        for (byte b : bytes) {
            out.append(Character.forDigit((b >> 4) & 0xF, 16));
            out.append(Character.forDigit(b & 0xF, 16));
        }
        return out.toString();
    }

    private void deleteAllDownloads() {
        File directory = new File(context.getFilesDir(), UPDATE_DIR);
        File[] files = directory.listFiles();
        if (files == null) return;
        for (File file : files) deleteQuietly(file);
    }

    private static void deleteQuietly(File file) {
        if (file != null && file.exists() && !file.delete()) {
            Log.w(TAG, "Could not delete " + file.getName());
        }
    }

    private static void closeQuietly(java.io.Closeable closeable) {
        try {
            if (closeable != null) closeable.close();
        } catch (Exception ignored) {
            /* nothing useful to do */
        }
    }
}
