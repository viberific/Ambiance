/**
 * @file Bridge to Android. No-ops safely in a plain browser.
 */
/**
 * Thin wrapper over the AmbientNative JavascriptInterface added in
 * MainActivity. Every method degrades to a no-op in a plain browser so the app
 * runs identically during development.
 */

import { portableArtworkUrl, resolveArtworkUrl } from './artwork';

interface AmbientNativeBridge {
  saveDreamState(json: string): void;
  setKeepAwake(enabled: boolean): void;
  /** L14: Keystore-encrypted storage. */
  putSecret?(name: string, value: string): boolean;
  getSecret?(name: string): string;
  /** Opens the system screensaver picker. False when no such screen exists. */
  openScreensaverSettings?(): boolean;
  /** JSON-encoded ScreensaverStatus. */
  getScreensaverStatus?(): string;
  /** Selects this app's screensaver directly. False without the adb grant. */
  assignScreensaver?(): boolean;
  /** L48: whether assignScreensaver() saved the TV's own choice to restore. */
  canRestoreScreensaver?(): boolean;
  /** L48: puts back the screensaver the TV had before assignScreensaver(). */
  restoreScreensaver?(): boolean;

  /* --- over-the-air updates (see lib/updates.ts and UpdateInstaller.java) --- */
  getVersionName?(): string;
  getVersionCode?(): number;
  /** Begins a background download. Progress is read back via getUpdateStatus. */
  startUpdateDownload?(url: string, sha256: string, versionName: string): void;
  /** JSON-encoded UpdateStatus. Polled while a download is running. */
  getUpdateStatus?(): string;
  /** Hands the verified APK to the system package installer. */
  installDownloadedUpdate?(): void;
  cancelUpdateDownload?(): void;
  /** API 26+: whether this app currently holds the install-packages right. */
  canInstallPackages?(): boolean;
  /** Opens the system screen where that right is granted. */
  openInstallPermissionSettings?(): void;
}

declare global {
  interface Window {
    AmbientNative?: AmbientNativeBridge;
    /**
     * Injected by AmbientDreamService.injectDreamState once the page has
     * loaded (onPageFinished), and again whenever the saved state changes, so
     * the dream view may boot before it arrives and must listen for it (L60).
     */
    __AMBIENT_DREAM_STATE__?: unknown;
    __AMBIENT_DREAM_STATE_AT__?: number;
  }
}

/** The snapshot the screensaver renders from. */
export interface DreamState {
  luminance: number;
  warmth: number;
  grainIntensity: number;
  showClock: boolean;
  showWeather: boolean;
  overlayFont: string;
  temperatureUnit: string;
  weatherTemp: number | null;
  weatherCode: number;
  weatherLocation: string;
  artworkUrl: string | null;
  artworkTitle: string | null;
  /**
   * L7: true when the app itself had the screen blacked out (Black Mode in a
   * dark room, or the sleep timer). The screensaver then stays black too.
   */
  blackout: boolean;
}

function bridge(): AmbientNativeBridge | null {
  if (typeof window === 'undefined') return null;
  return window.AmbientNative ?? null;
}

/**
 * AND-06: the dream WebView has no Capacitor bridge, cannot reach the sensor,
 * and runs on a file:// origin so it shares no localStorage with the app. It
 * previously rendered the hardcoded default telemetry forever. The main
 * activity pushes a snapshot here; the dream reads it back on load.
 */
export function publishDreamState(state: DreamState): void {
  const target = bridge();
  if (!target) return;
  try {
    // AND-15: rewrite the picture's address into something the dream's
    // file:// WebView can actually load. See portableArtworkUrl.
    const origin = typeof window === 'undefined' ? '' : window.location.origin;
    const portable: DreamState = {
      ...state,
      artworkUrl: portableArtworkUrl(state.artworkUrl, origin),
    };
    target.saveDreamState(JSON.stringify(portable));
  } catch {
    /* bridge unavailable; nothing to do */
  }
}

/** AND-04: honours the "Keep Screen Awake" setting. */
export function setKeepAwake(enabled: boolean): void {
  try {
    bridge()?.setKeepAwake(enabled);
  } catch {
    /* no-op off-device */
  }
}

/** True when the TV can keep secrets encrypted (see SecretStore.java). */
export function hasSecretStore(): boolean {
  const target = bridge();
  return Boolean(target?.putSecret && target?.getSecret);
}

/** L14: stores a secret encrypted on the TV. False when that is not possible. */
export function putSecret(name: string, value: string): boolean {
  try {
    return bridge()?.putSecret?.(name, value) ?? false;
  } catch {
    return false;
  }
}

/** The stored secret, or '' when there is none. */
export function getSecret(name: string): string {
  try {
    return bridge()?.getSecret?.(name) ?? '';
  } catch {
    return '';
  }
}

/** True when running inside AmbientDreamService rather than the main activity. */
export function isDreamMode(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return new URLSearchParams(window.location.search).get('dream') === '1';
  } catch {
    return false;
  }
}

/* -------------------------------------------------------------- screensaver */

/**
 * AND-16: a DreamService does nothing until the user selects it in the system
 * screensaver settings, and that screen is buried and differently named on
 * every TV brand. The app now offers to open it directly — but only where such
 * a screen can exist, so a browser never shows a button that cannot work.
 */
export function canOpenScreensaverSettings(): boolean {
  return Boolean(bridge()?.openScreensaverSettings);
}

/** True when a settings screen actually opened. */
export function openScreensaverSettings(): boolean {
  try {
    return bridge()?.openScreensaverSettings?.() ?? false;
  } catch {
    return false;
  }
}

/** Whether the screensaver is on, and whether this app can switch it on itself. */
export interface ScreensaverStatus {
  /** This app's screensaver is the one the TV is set to run. */
  selected: boolean;
  /** The system setting could be read at all. False means "cannot tell". */
  known: boolean;
  /** The app can select itself without the system picker (see AND-17). */
  canAssign: boolean;
  /** Runtime package name. Debug builds carry a `.debug` suffix. */
  packageName: string;
}

export const UNKNOWN_SCREENSAVER_STATUS: ScreensaverStatus = {
  selected: false,
  known: false,
  canAssign: false,
  packageName: '',
};

export function readScreensaverStatus(): ScreensaverStatus {
  const target = bridge();
  if (!target?.getScreensaverStatus) return UNKNOWN_SCREENSAVER_STATUS;

  try {
    const parsed = JSON.parse(target.getScreensaverStatus()) as Partial<ScreensaverStatus>;
    return {
      selected: parsed.selected === true,
      known: parsed.known === true,
      canAssign: parsed.canAssign === true,
      packageName: typeof parsed.packageName === 'string' ? parsed.packageName : '',
    };
  } catch {
    return UNKNOWN_SCREENSAVER_STATUS;
  }
}

/**
 * AND-17: selects this app's screensaver directly, for TVs whose settings UI
 * refuses to list third-party screensavers. Returns false unless the device
 * owner has granted the app that right; the UI falls back to the picker.
 */
export function assignScreensaver(): boolean {
  try {
    return bridge()?.assignScreensaver?.() ?? false;
  } catch {
    return false;
  }
}

/** L48: true when the app changed the TV's screensaver and can put it back. */
export function canRestoreScreensaver(): boolean {
  try {
    return bridge()?.canRestoreScreensaver?.() ?? false;
  } catch {
    return false;
  }
}

/** L48: undoes assignScreensaver(). True when the old choice was restored. */
export function restoreScreensaver(): boolean {
  try {
    return bridge()?.restoreScreensaver?.() ?? false;
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------ updates */

/**
 * Progress of a native APK download, as reported by UpdateInstaller.
 *
 * This is polled rather than pushed. A JavascriptInterface can only be called
 * FROM the WebView, so pushing would mean evaluateJavascript() from a worker
 * thread, and the states here change a few times a second at most.
 */
export type UpdateDownloadState =
  'idle' | 'downloading' | 'verifying' | 'ready' | 'installing' | 'error';

export interface UpdateStatus {
  state: UpdateDownloadState;
  /** 0-100. -1 when the server sent no Content-Length. */
  progress: number;
  /** Plain-English failure text, already suitable for the screen. */
  error: string;
  versionName: string;
}

const UPDATE_STATES: readonly UpdateDownloadState[] = [
  'idle',
  'downloading',
  'verifying',
  'ready',
  'installing',
  'error',
];

export const IDLE_UPDATE_STATUS: UpdateStatus = {
  state: 'idle',
  progress: 0,
  error: '',
  versionName: '',
};

/** True when this build can actually install an update (i.e. runs on Android). */
export function canSelfUpdate(): boolean {
  const target = bridge();
  return Boolean(target?.startUpdateDownload && target?.getUpdateStatus);
}

/**
 * The running app's own version. Zeros off-device, which callers treat as
 * "updating is not available here" rather than "you are on version 0".
 */
export function installedVersion(): { versionCode: number; versionName: string } {
  const target = bridge();
  try {
    return {
      versionCode: target?.getVersionCode?.() ?? 0,
      versionName: target?.getVersionName?.() ?? '',
    };
  } catch {
    return { versionCode: 0, versionName: '' };
  }
}

export function startUpdateDownload(url: string, sha256: string, versionName: string): void {
  try {
    bridge()?.startUpdateDownload?.(url, sha256, versionName);
  } catch {
    /* no bridge; the UI never offers this off-device */
  }
}

export function readUpdateStatus(): UpdateStatus {
  const target = bridge();
  if (!target?.getUpdateStatus) return IDLE_UPDATE_STATUS;

  try {
    const parsed = JSON.parse(target.getUpdateStatus()) as Partial<UpdateStatus>;
    // L22: the native side is a separate program; never trust its shape.
    const state = UPDATE_STATES.includes(parsed.state as UpdateDownloadState)
      ? (parsed.state as UpdateDownloadState)
      : 'idle';
    return {
      state,
      progress: typeof parsed.progress === 'number' ? parsed.progress : 0,
      error: typeof parsed.error === 'string' ? parsed.error : '',
      versionName: typeof parsed.versionName === 'string' ? parsed.versionName : '',
    };
  } catch {
    return IDLE_UPDATE_STATUS;
  }
}

export function installDownloadedUpdate(): void {
  try {
    bridge()?.installDownloadedUpdate?.();
  } catch {
    /* no bridge */
  }
}

export function cancelUpdateDownload(): void {
  try {
    bridge()?.cancelUpdateDownload?.();
  } catch {
    /* no bridge */
  }
}

/**
 * Android 8+ requires an explicit per-app grant before anything can install a
 * package. Without it the installer closes instantly with no explanation, which
 * on a TV looks exactly like a crash.
 */
export function canInstallPackages(): boolean {
  try {
    return bridge()?.canInstallPackages?.() ?? false;
  } catch {
    return false;
  }
}

export function openInstallPermissionSettings(): void {
  try {
    bridge()?.openInstallPermissionSettings?.();
  } catch {
    /* no bridge */
  }
}

const num = (value: unknown, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) ? value : fallback;
const str = (value: unknown, fallback: string): string =>
  typeof value === 'string' ? value : fallback;
const strOrNull = (value: unknown): string | null => (typeof value === 'string' ? value : null);

/**
 * L22: the snapshot was cast straight to DreamState. One written by an older
 * version of the app has missing fields, which rendered as "undefined" or NaN.
 * Every field is now checked and given a safe default.
 */
export function coerceDreamState(raw: unknown): DreamState | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  return {
    luminance: Math.min(100, Math.max(0, num(value.luminance, 100))),
    warmth: Math.min(500, Math.max(-500, num(value.warmth, 0))),
    grainIntensity: Math.min(100, Math.max(0, num(value.grainIntensity, 0))),
    showClock: value.showClock !== false,
    showWeather: value.showWeather === true,
    overlayFont: str(value.overlayFont, 'serif'),
    temperatureUnit: value.temperatureUnit === 'f' ? 'f' : 'c',
    weatherTemp:
      typeof value.weatherTemp === 'number' && Number.isFinite(value.weatherTemp)
        ? value.weatherTemp
        : null,
    weatherCode: num(value.weatherCode, 0),
    weatherLocation: str(value.weatherLocation, ''),
    artworkUrl: strOrNull(value.artworkUrl),
    artworkTitle: strOrNull(value.artworkTitle),
    blackout: value.blackout === true,
  };
}

export function readInjectedDreamState(): DreamState | null {
  if (typeof window === 'undefined') return null;
  const state = coerceDreamState(window.__AMBIENT_DREAM_STATE__);
  if (!state) return null;

  // AND-15: the app published a document-relative path; resolve it against the
  // screensaver's own document.
  const base = typeof document === 'undefined' ? '' : document.baseURI;
  return { ...state, artworkUrl: resolveArtworkUrl(state.artworkUrl, base) };
}

/** Age of the injected snapshot, used to avoid presenting stale data as live. */
export function dreamStateAgeMs(): number | null {
  const at = typeof window === 'undefined' ? undefined : window.__AMBIENT_DREAM_STATE_AT__;
  if (typeof at !== 'number' || at <= 0) return null;
  return Math.max(0, Date.now() - at);
}
