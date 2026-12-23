# Releasing an update to the TV

Ambient Canvas updates itself. You publish a release on GitHub, and every
television running the app offers the new version under
**Adjust Settings → Software Update**. Nothing needs to be plugged in.

This page is the whole process. Do the one-time setup once, then step 2 is all
you ever repeat.

---

## 1. One-time setup: the signing key

Android will only accept an update that is signed with **the same key** as the
version already installed. If that key changes, the TV refuses the update and
the only way forward is uninstalling the app — which loses every setting and
every paired sensor.

So: create this key once, back it up, and never replace it.

**Step 1.** On your computer, in a terminal, run this. Replace
`choose-a-password` with a password you record somewhere safe.

```bash
keytool -genkeypair -v \
  -keystore ambient-canvas.keystore \
  -alias ambient \
  -keyalg RSA -keysize 4096 -validity 10000 \
  -storepass choose-a-password \
  -keypass choose-a-password \
  -dname "CN=Ambient Canvas, O=Ambient Canvas, C=GB"
```

**Step 2.** Back up `ambient-canvas.keystore` somewhere that is not this
computer and not this repository. A password manager attachment is ideal.
Losing it ends the update channel for every TV already out there.

**Step 3.** Turn it into text so GitHub can store it:

```bash
base64 -w0 ambient-canvas.keystore > keystore.txt
```

**Step 4.** In the repository on github.com, go to
**Settings → Secrets and variables → Actions → New repository secret** and add
these four:

| Name | Value |
| --- | --- |
| `ANDROID_KEYSTORE_BASE64` | the entire contents of `keystore.txt` |
| `ANDROID_KEYSTORE_PASSWORD` | the password you chose |
| `ANDROID_KEY_ALIAS` | `ambient` |
| `ANDROID_KEY_PASSWORD` | the password you chose |

**Step 5.** Delete `keystore.txt` from your computer. Keep the `.keystore` file
in your backup.

The repository is configured to refuse to commit either file, but delete it
anyway.

---

## 2. Publishing a version

Two ways, both fine.

**From the GitHub website:** open the **Actions** tab, choose **Release** in the
left-hand list, press **Run workflow**, type the version number (for example
`1.4.0`) and press the green button. It builds the newest commit of the branch
picked under **Use workflow from** (normally `main`), and the release's tag
`v1.4.0` is created on exactly that commit.

**From a terminal:**

```bash
git tag v1.4.0
git push origin v1.4.0
```

Either way the build takes about ten minutes. When it finishes there is a new
release on the repository's Releases page with two files attached.

The app built by the workflow checks for updates in the repository it was
released from, so a fork that publishes its own releases needs no extra setup.

If you start the same version twice (a tag push and a manual run, say), the
second run waits for the first to finish. A version that has already been
published from one commit can never be republished from a different one: the
run stops with "Tag v1.4.0 already points at …" and changes nothing. Use a new
version number instead.

Televisions check once a day, so most will pick it up within 24 hours. To see it
straight away on a particular TV: **Adjust Settings → Software Update → Check
now**.

### Version numbers

Use plain dotted numbers — `1.4.0`, `2.0.0`. The workflow rejects anything else,
because Android does.

You never set a build number. The workflow works it out as

```
build number = run number × 100 + attempt
```

The run number is GitHub's own counter for this workflow, which goes up by one
for every run and never resets. The attempt is 1 for a fresh run and goes up by
one each time you press **Re-run** on that same run. So run 7 builds 701, a
re-run of it builds 702, and run 8 builds 801. The number only ever goes up,
and a re-run always gets a higher one than the attempt before it, so televisions
that installed the first attempt are offered the rebuild. That is the number the
TV actually compares.

(Before this scheme the build number was just the run number, and a re-run
reused it. The switch is safe either way: any run now gets a number at least 100
times its run number, which is higher than anything an earlier run produced.)

### Re-running a release

Pressing **Re-run** on a release run rebuilds the same commit with a higher
build number, replaces the APK and `update.json` on the existing release, and
rewrites the release notes so the SHA-256 they show is the one of the APK now
attached. It refuses, and changes nothing, if the existing release was built
from a different commit or already offers a higher build number.

### Building a release on your own computer

Release builds are signed with the key from step 1, supplied through the four
`ANDROID_*` environment variables (see the README). Without them, a release
build now **fails** with "Refusing to build an unsigned release", instead of
quietly producing an APK that no TV will accept as an update.

To check that the minified release compiles without having the key (this is
what CI does), say so explicitly:

```bash
cd android
./gradlew assembleRelease -PallowUnsignedRelease=true
```

Setting `CI_UNSIGNED_OK=true` in the environment does the same. The APK this
makes is unsigned and cannot be installed as an update. Never publish one.

---

## 3. What the TV does with it

Worth knowing, because it explains the failure messages.

1. Once a day the app asks GitHub for the newest release.
2. It reads the manifest hidden in that release's notes (an
   `<!-- ambient-update {...} -->` line): the build number, the version name,
   the APK's name and its SHA-256 checksum. GitHub's own SHA-256 digest of the
   asset is checked too, and a release with no checksum at all is refused.
   (`update.json` is still attached for people and scripts, but a TV cannot
   read it: GitHub serves asset downloads without the CORS headers a WebView
   needs.)
3. If the build number is higher than the one running, the update is offered.
   Nothing downloads until someone presses **Download**.
4. The download happens natively, straight from GitHub over HTTPS. Every
   redirect is re-checked against a list of GitHub hosts, so an APK can never be
   fetched from anywhere else.
5. The downloaded file is hashed and compared to that checksum, and its package
   name and signing certificate must match the installed app.
   A mismatch deletes the file and reports that the download did not arrive
   intact — it is never installed.
6. Android's own installer then asks the user to confirm. The app cannot install
   anything silently, by design.

The first time, Android will also ask for permission to install apps from
Ambient Canvas. The settings screen explains this and offers a button that goes
straight to the right place.

---

## 4. When something goes wrong

**"An unsigned APK cannot be installed as an update"** — the four secrets in
step 1 are missing or misspelled. Check them in repository settings.

**The build fails at "Confirm the APK is actually signed"** — the keystore
password or alias is wrong. The alias is whatever you passed to `-alias`.

**A TV says "This is the latest version" after a release** — either its build
number is already at or above the new one (for example, an APK built by hand
with a made-up build number was installed on it), or it is checking a different
repository. An APK from the Release workflow checks the repository it was
released from; one built locally checks `VITE_UPDATE_REPO` from your `.env`,
or the upstream project if that is not set.

**The run stops with "Tag v1.4.0 already points at …"** — that version was
already published from a different commit. A version never changes what it
contains, so publish a new version number. If the earlier one really was a
mistake, delete its release and tag on GitHub first.

**The run stops with "Release v1.4.0 holds an APK built from …" or "Replacing
it would lower versionCode"** — the same protection, for a release whose files
came from another commit or a later run. Nothing was changed. Use a new version
number.

**A local release build fails with "Refusing to build an unsigned release"** —
the signing variables are not set. Set them (step 1 and the README), or add
`-PallowUnsignedRelease=true` if you only wanted to check that it compiles.

**A TV never offers anything** — it only checks once a day and 45 seconds after
starting up. Use **Check now**. If that says it cannot reach the update server,
the TV has no internet.

**A TV says the update did not arrive intact** — the download was corrupted or
interrupted. Press **Download** again. It is refusing to install a file that
does not match what you published, which is the behaviour you want.

---

## 5. Things that are deliberately not automatic

- **The app never installs without being asked.** It offers; a person confirms.
  An appliance that silently restarts itself into new software is not something
  to inflict on a living room.
- **Debug APKs are not part of this.** They install as a separate app
  (`...overlay.debug`) and are never offered updates. Use the **Sideload debug APK
  (manual)** workflow in the Actions tab for those.
- **Downgrades are impossible.** Android rejects an install with a lower build
  number. To pull a bad release, publish a new one with the fix.
