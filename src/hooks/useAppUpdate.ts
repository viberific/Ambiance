/**
 * @file Owns the update check, the download poll and the install handoff.
 */

import { useCallback, useEffect, useRef, useState } from 'react';

import { useConstant } from './useConstant';

import {
  IDLE_UPDATE_STATUS,
  cancelUpdateDownload,
  canInstallPackages,
  canSelfUpdate,
  installDownloadedUpdate,
  installedVersion,
  openInstallPermissionSettings,
  readUpdateStatus,
  startUpdateDownload,
  type UpdateStatus,
} from '../lib/native';
import {
  buildUpdate,
  describeCheckFailure,
  isMissingRelease,
  isUpgrade,
  parseRelease,
  type AvailableUpdate,
} from '../lib/updates';
import { load, save } from '../lib/storage';

/**
 * The repository releases are published from. Public information, not a secret
 * — this is the same slug that appears in the URL bar of the project page — so
 * it is safe in the bundle.
 *
 * H3: the default was blofstedt/Ambiance, the project's old address, and no
 * release build ever set VITE_UPDATE_REPO, so TVs asked an address that no
 * longer exists, got a 404 and reported "This is the latest version" forever.
 * release.yml now sets VITE_UPDATE_REPO to the repository that published the
 * build, and the default is the project's current home.
 */
const REPO = import.meta.env.VITE_UPDATE_REPO || 'viberific/Ambiance';

const LATEST_RELEASE_URL = `https://api.github.com/repos/${REPO}/releases/latest`;

/** Once a day. GitHub allows 60 unauthenticated calls an hour per address. */
const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** Wait for the TV's network to actually come up before the first check. */
const FIRST_CHECK_DELAY_MS = 45_000;
const LAST_CHECK_KEY = 'lastUpdateCheck';
const POLL_STATUS_MS = 500;
const REQUEST_TIMEOUT_MS = 15_000;

export type CheckState = 'idle' | 'checking' | 'current' | 'available' | 'error';

export interface UseAppUpdateResult {
  /** False in a browser: nothing here can install an APK. */
  supported: boolean;
  installedVersionName: string;
  checkState: CheckState;
  /** Set only when checkState is 'available'. */
  update: AvailableUpdate | null;
  /** Progress of the native download, once one has been started. */
  status: UpdateStatus;
  /** True when Android has not yet been told this app may install packages. */
  needsInstallPermission: boolean;
  lastCheckedAt: number | null;
  errorMessage: string;

  check: () => void;
  download: () => void;
  install: () => void;
  cancel: () => void;
  grantInstallPermission: () => void;
}

async function fetchJson(url: string): Promise<unknown> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    /*
     * Plain fetch, not lib/http.ts. That module exists to route SENSOR traffic
     * through the native layer to escape CORS on a plaintext LAN address; these
     * are ordinary https calls to a public API and belong on the standard path.
     */
    const response = await fetch(url, {
      headers: { Accept: 'application/vnd.github+json' },
      signal: controller.signal,
      cache: 'no-store',
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return (await response.json()) as unknown;
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Checks GitHub Releases for a newer build, downloads it natively and hands it
 * to the system installer.
 *
 * Everything risky lives elsewhere on purpose: the decision of whether a build
 * is newer and whether its URL may be trusted is in lib/updates.ts (pure,
 * tested), and the download, checksum and install are in UpdateInstaller.java
 * (Android will not let a WebView install a package). This hook is only the
 * wiring between them.
 */
export function useAppUpdate(): UseAppUpdateResult {
  const supported = canSelfUpdate();
  // useConstant, not useRef(installedVersion()) — the latter crosses the JS
  // bridge on every render to build a value it then throws away.
  const installed = useConstant(installedVersion);

  const [checkState, setCheckState] = useState<CheckState>('idle');
  const [update, setUpdate] = useState<AvailableUpdate | null>(null);
  const [status, setStatus] = useState<UpdateStatus>(IDLE_UPDATE_STATUS);
  const [errorMessage, setErrorMessage] = useState('');
  const [needsInstallPermission, setNeedsInstallPermission] = useState(false);
  const [lastCheckedAt, setLastCheckedAt] = useState<number | null>(() =>
    load<number | null>(LAST_CHECK_KEY, null),
  );

  const inFlight = useRef(false);

  const check = useCallback(() => {
    if (!supported || inFlight.current) return;
    inFlight.current = true;
    setCheckState('checking');
    setErrorMessage('');
    /*
     * H5: a failed download left the status on 'error', which hides the
     * Download button, and nothing ever cleared it — the pane was a dead end
     * until the app restarted. A new check starts from a clean slate unless a
     * download is genuinely running or waiting to install.
     */
    setStatus((previous) => (previous.state === 'error' ? IDLE_UPDATE_STATUS : previous));

    void (async () => {
      try {
        const release = parseRelease(await fetchJson(LATEST_RELEASE_URL));
        const now = Date.now();
        setLastCheckedAt(now);
        save(LAST_CHECK_KEY, now);

        /*
         * H2: update.json used to be fetched here. GitHub serves it without a
         * CORS header, so that fetch always failed and the checksum was never
         * known. The release workflow now hides the same manifest in the
         * release notes, which arrive with the release itself.
         *
         * L21: a release that parses to nothing (a draft, or one with no tag)
         * means there is nothing newer to offer, not that the server failed.
         */
        const candidate = release ? buildUpdate(release, null, REPO) : null;

        if (candidate && isUpgrade(installed, candidate)) {
          setUpdate(candidate);
          setCheckState('available');
        } else {
          setUpdate(null);
          setCheckState('current');
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : '';
        if (isMissingRelease(message)) {
          /*
           * No release has been published yet — GitHub answers 404. The app is
           * on the newest build there is; that is "up to date", not an outage.
           */
          const now = Date.now();
          setLastCheckedAt(now);
          save(LAST_CHECK_KEY, now);
          setUpdate(null);
          setCheckState('current');
        } else {
          setUpdate(null);
          setCheckState('error');
          setErrorMessage(describeCheckFailure(message, error instanceof Error ? error.name : ''));
        }
      } finally {
        inFlight.current = false;
      }
    })();
  }, [supported, installed]);

  /*
   * First check well after boot, then daily. A TV is switched on and left alone.
   *
   * E30: the first check used to run 45 seconds after every launch, ignoring
   * the saved time of the last one. It now waits until a day has passed since
   * that check (and never less than the 45 seconds the network needs).
   */
  useEffect(() => {
    if (!supported) return;

    const last = load<number | null>(LAST_CHECK_KEY, null);
    const dueIn =
      typeof last === 'number' && Number.isFinite(last) && last <= Date.now()
        ? last + CHECK_INTERVAL_MS - Date.now()
        : 0;
    const first = setTimeout(check, Math.max(FIRST_CHECK_DELAY_MS, dueIn));
    const repeat = setInterval(check, CHECK_INTERVAL_MS);
    return () => {
      clearTimeout(first);
      clearInterval(repeat);
    };
  }, [supported, check]);

  /*
   * Poll the native download only while one is actually running. An always-on
   * interval would cross the JS bridge twice a second for the life of the app.
   */
  const polling = status.state === 'downloading' || status.state === 'verifying';

  useEffect(() => {
    if (!supported || !polling) return;
    const timer = setInterval(() => setStatus(readUpdateStatus()), POLL_STATUS_MS);
    return () => clearInterval(timer);
  }, [supported, polling]);

  const startDownload = useCallback((target: AvailableUpdate) => {
    setNeedsInstallPermission(false);
    startUpdateDownload(target.apkUrl, target.sha256, target.versionName);
    // Read back rather than assume: the native side refuses some downloads
    // outright (an untrusted address, no checksum) and says why.
    const native = readUpdateStatus();
    setStatus(
      native.state === 'idle'
        ? { state: 'downloading', progress: 0, error: '', versionName: target.versionName }
        : native,
    );
  }, []);

  const download = useCallback(() => {
    if (!update) return;

    if (!canInstallPackages()) {
      // Without this grant the installer closes instantly and looks like a crash.
      setNeedsInstallPermission(true);
      return;
    }
    startDownload(update);
  }, [update, startDownload]);

  /*
   * H4: after the user grants the install permission in Android's settings
   * and comes back, needsInstallPermission stayed true, so the screen kept
   * offering "Open permission screen" in place of Download until the app
   * restarted. Coming back to the app now re-checks the grant, carries on with
   * the download the user asked for, and (H5) picks up whatever the native
   * side did meanwhile — including backing out of Android's installer.
   */
  const updateRef = useRef(update);
  updateRef.current = update;
  const needsPermissionRef = useRef(needsInstallPermission);
  needsPermissionRef.current = needsInstallPermission;

  useEffect(() => {
    if (!supported) return;
    const onReturn = () => {
      if (document.visibilityState !== 'visible') return;
      setStatus((previous) => (previous.state === 'idle' ? previous : readUpdateStatus()));
      if (needsPermissionRef.current && canInstallPackages()) {
        const pending = updateRef.current;
        if (pending) startDownload(pending);
        else setNeedsInstallPermission(false);
      }
    };
    document.addEventListener('visibilitychange', onReturn);
    window.addEventListener('focus', onReturn);
    return () => {
      document.removeEventListener('visibilitychange', onReturn);
      window.removeEventListener('focus', onReturn);
    };
  }, [supported, startDownload]);

  const install = useCallback(() => {
    installDownloadedUpdate();
    // H5: the native side reports its own failure ("Android would not open the
    // installer…") synchronously; it used to be hidden behind 'installing'.
    setStatus(readUpdateStatus());
  }, []);

  const cancel = useCallback(() => {
    cancelUpdateDownload();
    setStatus(IDLE_UPDATE_STATUS);
  }, []);

  const grantInstallPermission = useCallback(() => {
    openInstallPermissionSettings();
  }, []);

  return {
    supported,
    installedVersionName: installed.versionName,
    checkState,
    update,
    status,
    needsInstallPermission,
    lastCheckedAt,
    errorMessage,
    check,
    download,
    install,
    cancel,
    grantInstallPermission,
  };
}
