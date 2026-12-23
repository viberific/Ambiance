/**
 * @file Over-the-air update logic: version comparison and GitHub release parsing. Pure. No React, no native.
 */
/**
 * Over-the-air updates from GitHub Releases.
 *
 * This file is deliberately pure — no React, no Capacitor, no fetch. It takes
 * the JSON GitHub hands back and turns it into a decision. That is what makes
 * the interesting part (is this build actually newer, and is it safe to
 * install) testable without a TV, a release, or a network.
 *
 * The transport lives in hooks/useAppUpdate.ts and the install itself is native
 * (UpdateInstaller.java), because Android will not let a WebView install an APK.
 *
 * SHAPE OF A RELEASE
 * ------------------
 * .github/workflows/release.yml publishes two assets per release:
 *
 *   ambient-canvas-<version>.apk   the signed APK
 *   update.json                    { versionCode, versionName, apkName, sha256, sizeBytes, commit }
 *
 * and writes the same manifest into the release notes as a hidden comment:
 *
 *   <!-- ambient-update {"versionCode":…,"versionName":…,"apkName":…,"sha256":…} -->
 *
 * H2: the TV reads the copy in the notes. update.json is a second download that
 * GitHub serves without a CORS header, so a WebView fetch of it always failed,
 * the checksum was never known and versionCode was always 0. The notes arrive
 * in the same API reply as the release itself, which does carry CORS headers.
 *
 * The manifest is what makes this trustworthy: versionCode is the only value
 * Android compares when deciding whether an install is an upgrade, and sha256
 * lets the device refuse a download that arrived corrupted or altered. GitHub
 * also publishes its own SHA-256 of every asset (`digest`), which is used when
 * the notes carry none. A release with no checksum from either source is not
 * offered at all (L43).
 */

/** Everything needed to describe, and then perform, one update. */
export interface AvailableUpdate {
  /** Android versionCode. Monotonic; the authoritative comparison. */
  versionCode: number;
  /** Human-readable version, e.g. "1.4.0". */
  versionName: string;
  /** Absolute HTTPS URL of the APK asset. */
  apkUrl: string;
  /** Lowercase hex SHA-256 of the APK. Always known; see buildUpdate (L43). */
  sha256: string;
  sizeBytes: number;
  /** Release notes, already trimmed for display. */
  notes: string;
  publishedAt: string;
}

/** What the app knows about itself. Supplied by the native bridge. */
export interface InstalledVersion {
  versionCode: number;
  versionName: string;
}

/**
 * Only these hosts may be contacted for an update, or serve an APK. Mirrors
 * ALLOWED_HOSTS in UpdateInstaller.java and network_security_config.xml.
 *
 * H1: GitHub now redirects release downloads to release-assets.githubusercontent
 * .com. Without it on the list every download failed at the first redirect.
 */
const ALLOWED_HOSTS = new Set([
  'api.github.com',
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
]);

/** Refuse anything larger than this outright rather than filling the TV's disk. */
export const MAX_APK_BYTES = 200 * 1024 * 1024;

/**
 * True when `url` is an https URL on a GitHub host we are willing to download
 * an installable binary from.
 *
 * The URLs come out of an API response, so they are attacker-influenced in
 * principle. An APK is the most dangerous thing this app can be persuaded to
 * fetch, so the destination is checked against a list rather than trusted.
 */
export function isTrustedUpdateUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  return parsed.protocol === 'https:' && ALLOWED_HOSTS.has(parsed.hostname);
}

/**
 * L43: true when `url` is a release download from `repo` itself. Any GitHub
 * repository used to be accepted, so a release that pointed at someone else's
 * APK would have been downloaded. The native side also checks the package
 * name and signing key before handing the file to Android.
 */
export function isRepoReleaseUrl(url: string, repo: string): boolean {
  if (!isTrustedUpdateUrl(url)) return false;
  const parsed = new URL(url);
  if (parsed.hostname !== 'github.com') return false;
  const prefix = `/${repo.toLowerCase()}/releases/download/`;
  return parsed.pathname.toLowerCase().startsWith(prefix);
}

/** A well-formed lowercase or uppercase hex SHA-256 digest. */
export function isSha256(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/i.test(value);
}

/**
 * Splits a version name into numeric parts, ignoring a leading "v" and any
 * trailing pre-release suffix. "v1.10.2-debug" -> [1, 10, 2].
 */
export function versionParts(version: string): number[] {
  const core = version.trim().replace(/^v/i, '').split(/[-+]/)[0] ?? '';
  return core
    .split('.')
    .map((part) => Number.parseInt(part, 10))
    .map((n) => (Number.isFinite(n) ? n : 0));
}

/**
 * Compares two version names numerically, segment by segment.
 * Returns >0 when `a` is newer, <0 when `b` is newer, 0 when equal.
 *
 * Written out rather than using a string compare because "1.10.0" sorts BEFORE
 * "1.9.0" lexically, which would silently stop offering updates the moment a
 * minor version reached double digits.
 */
export function compareVersionNames(a: string, b: string): number {
  const left = versionParts(a);
  const right = versionParts(b);
  const length = Math.max(left.length, right.length);

  for (let i = 0; i < length; i += 1) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/**
 * Whether `candidate` should be offered over what is installed.
 *
 * versionCode decides when both sides have a real one, because that is the
 * value Android's package manager itself compares — an install that is not an
 * increment fails on the device no matter what the version name says. The name
 * is the fallback for a release published without update.json.
 */
export function isUpgrade(installed: InstalledVersion, candidate: AvailableUpdate): boolean {
  if (candidate.versionCode > 0 && installed.versionCode > 0) {
    return candidate.versionCode > installed.versionCode;
  }
  return compareVersionNames(candidate.versionName, installed.versionName) > 0;
}

/* -------------------------------------------------------------- API parsing */

interface ReleaseAsset {
  name: string;
  browser_download_url: string;
  size: number;
  /** GitHub's own checksum, "sha256:<hex>", when it has computed one. */
  digest: string | null;
}

interface GithubRelease {
  tag_name: string;
  name: string | null;
  body: string | null;
  draft: boolean;
  prerelease: boolean;
  published_at: string;
  assets: ReleaseAsset[];
}

function asAssets(value: unknown): ReleaseAsset[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    if (!entry || typeof entry !== 'object') return [];
    const asset = entry as Record<string, unknown>;
    if (typeof asset.name !== 'string') return [];
    if (typeof asset.browser_download_url !== 'string') return [];
    return [
      {
        name: asset.name,
        browser_download_url: asset.browser_download_url,
        size: typeof asset.size === 'number' ? asset.size : 0,
        digest: typeof asset.digest === 'string' ? asset.digest : null,
      },
    ];
  });
}

/** Narrows the /releases/latest payload, discarding anything unusable. */
export function parseRelease(raw: unknown): GithubRelease | null {
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as Record<string, unknown>;
  if (typeof value.tag_name !== 'string' || value.tag_name === '') return null;
  if (value.draft === true) return null;

  return {
    tag_name: value.tag_name,
    name: typeof value.name === 'string' ? value.name : null,
    body: typeof value.body === 'string' ? value.body : null,
    draft: false,
    prerelease: value.prerelease === true,
    published_at: typeof value.published_at === 'string' ? value.published_at : '',
    assets: asAssets(value.assets),
  };
}

/**
 * The manifest the release workflow hides in the notes (see the file header),
 * or null when the notes carry none or it does not parse.
 */
export function manifestFromNotes(body: string | null): Record<string, unknown> | null {
  if (!body) return null;
  const match = /<!--\s*ambient-update\s+(\{[\s\S]*?\})\s*-->/.exec(body);
  if (!match?.[1]) return null;
  try {
    const parsed = JSON.parse(match[1]) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** The hex digest from GitHub's "sha256:<hex>" asset digest, or null. */
export function digestSha256(digest: string | null): string | null {
  if (!digest) return null;
  const [algorithm, value] = digest.split(':');
  return algorithm?.toLowerCase() === 'sha256' && isSha256(value) ? value.toLowerCase() : null;
}

/**
 * Whether a failed update-check fetch means "no release published yet" rather
 * than a genuine outage. GitHub answers GET /releases/latest with 404 when a
 * repository has never published a release — the app is not behind, there is
 * simply nothing newer to offer.
 */
export function isMissingRelease(errorMessage: string): boolean {
  return errorMessage === 'HTTP 404';
}

/**
 * L21: what to say when an update check fails. GitHub's rate limit (403 or
 * 429) and a server fault used to read as "Could not reach the update server",
 * which sends people to check a network that is working fine.
 */
export function describeCheckFailure(errorMessage: string, errorName = ''): string {
  if (errorName === 'AbortError') return 'The update server did not respond.';
  if (errorMessage === 'HTTP 403' || errorMessage === 'HTTP 429') {
    return 'GitHub is limiting update checks for now. Try again in an hour.';
  }
  if (/^HTTP 5\d\d$/.test(errorMessage)) {
    return 'The update server is having trouble. Try again later.';
  }
  if (/^HTTP \d+$/.test(errorMessage)) {
    return 'The update server refused the check.';
  }
  return 'Could not reach the update server. Check the TV’s internet connection.';
}

/** The single .apk asset in a release, or null if it has none (or several). */
export function apkAsset(release: GithubRelease): ReleaseAsset | null {
  const apks = release.assets.filter((asset) => asset.name.toLowerCase().endsWith('.apk'));
  return apks.length === 1 ? (apks[0] ?? null) : null;
}

/** Release notes trimmed to something a 3-metre-away reader will actually read. */
export function trimNotes(body: string | null, maxLength = 600): string {
  if (!body) return '';
  const cleaned = body
    .replace(/\r\n/g, '\n')
    .replace(/<!--[\s\S]*?-->/g, '')
    .trim();
  if (cleaned.length <= maxLength) return cleaned;
  return `${cleaned.slice(0, maxLength).trimEnd()}…`;
}

/**
 * Builds an AvailableUpdate from a release. `manifest` overrides the copy hidden
 * in the release notes; `repo` (owner/name) restricts the APK to that
 * repository's own downloads. Returns null when the release does not describe
 * something installable — including when no checksum is known (L43).
 */
export function buildUpdate(
  release: GithubRelease,
  manifest: unknown = null,
  repo: string | null = null,
): AvailableUpdate | null {
  const apk = apkAsset(release);
  if (!apk || !isTrustedUpdateUrl(apk.browser_download_url)) return null;
  if (repo && !isRepoReleaseUrl(apk.browser_download_url, repo)) return null;
  if (apk.size > MAX_APK_BYTES) return null;

  const meta: Record<string, unknown> =
    manifest && typeof manifest === 'object' && !Array.isArray(manifest)
      ? (manifest as Record<string, unknown>)
      : (manifestFromNotes(release.body) ?? {});

  const versionCode =
    typeof meta.versionCode === 'number' && Number.isFinite(meta.versionCode)
      ? Math.trunc(meta.versionCode)
      : 0;
  const versionName =
    typeof meta.versionName === 'string' && meta.versionName !== ''
      ? meta.versionName
      : release.tag_name.replace(/^v/i, '');

  if (versionName === '') return null;

  /*
   * A manifest that names a different APK than the release actually carries is
   * a mismatch, not a detail — the two were built at different times. Refuse it
   * rather than installing a binary the checksum was not computed from.
   */
  if (typeof meta.apkName === 'string' && meta.apkName !== '' && meta.apkName !== apk.name) {
    return null;
  }

  const fromManifest = isSha256(meta.sha256) ? meta.sha256.toLowerCase() : null;
  const fromGithub = digestSha256(apk.digest);
  // Both known and different: the notes describe another build. Refuse.
  if (fromManifest && fromGithub && fromManifest !== fromGithub) return null;
  const sha256 = fromManifest ?? fromGithub;
  if (!sha256) return null;

  return {
    versionCode: versionCode > 0 ? versionCode : 0,
    versionName,
    apkUrl: apk.browser_download_url,
    sha256,
    sizeBytes: apk.size,
    notes: trimNotes(release.body),
    publishedAt: release.published_at,
  };
}

/** Formats a byte count for the update prompt. */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  const mb = bytes / (1024 * 1024);
  return mb >= 10 ? `${Math.round(mb)} MB` : `${mb.toFixed(1)} MB`;
}
