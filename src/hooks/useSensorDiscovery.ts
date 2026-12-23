/**
 * @file Owns the discovery scan lifecycle: start, abort, retry.
 */

import { useEffect, useRef, useState } from 'react';

import { detectLocalAddress, discoverSensors } from '../lib/discovery';
import type { ConnectionState, SensorInfo } from '../lib/types';

/**
 * E1: with no sensor the app used to sweep the network every 30 seconds,
 * forever — on a TV that has never had a sensor, that is a 254-host scan twice
 * a minute for the life of the app, and it looks like a port scan to router
 * security. Retries now back off: 30 s, 1, 2, 5 minutes, then every 15
 * minutes. Pressing Rescan, or a sensor answering, starts again from 30 s.
 */
const RETRY_DELAYS_MS = [30_000, 60_000, 120_000, 300_000, 900_000];

export interface UseSensorDiscoveryOptions {
  isScanning: boolean;
  /** Read through a ref by the caller so this hook never depends on the map. */
  knownSensors: () => SensorInfo[];
  hasSelection: boolean;
  connection: ConnectionState;
  /** This TV's id (firmware 7 says whether a sensor is paired to it). */
  tvId: string;
  onFound: (sensor: SensorInfo) => void;
  onSettled: (found: boolean) => void;
  onRetry: () => void;
}

/**
 * WEB-04: the original discovery effect listed `[isScanning, sensors,
 * selectedSensorId]` as dependencies and then called `saveSensors()` from
 * inside its own success path — so finding a sensor mutated `sensors`, which
 * re-fired the effect, which scanned again. The 250ms telemetry poll wrote to
 * the same state and re-fired it too. The result was continuous, overlapping
 * 2,032-request LAN sweeps for the entire life of the session.
 *
 * The fix has two parts: the caller passes `knownSensors` as a getter backed by
 * a ref (so the map is never a dependency), and every scan runs under an
 * AbortController so a rescan or unmount cancels in-flight probes rather than
 * letting them land on stale state.
 */
export function useSensorDiscovery(options: UseSensorDiscoveryOptions): void {
  const { isScanning, knownSensors, hasSelection, connection, tvId, onFound, onSettled, onRetry } =
    options;

  // Callbacks are held in refs so identity changes cannot restart a live scan.
  const onFoundRef = useRef(onFound);
  onFoundRef.current = onFound;
  const onSettledRef = useRef(onSettled);
  onSettledRef.current = onSettled;
  const knownRef = useRef(knownSensors);
  knownRef.current = knownSensors;
  /** Passes since a sensor last answered; drives the backoff and the subnet rotation. */
  const failedPasses = useRef(0);
  const passCount = useRef(0);

  useEffect(() => {
    if (!isScanning) return;

    const controller = new AbortController();

    const run = async () => {
      const localAddress = (await detectLocalAddress()) ?? undefined;
      if (controller.signal.aborted) return;

      const found = await discoverSensors({
        known: knownRef.current(),
        signal: controller.signal,
        localAddress,
        tvId,
        pass: passCount.current,
        onFound: (sensor) => onFoundRef.current(sensor),
      });

      if (controller.signal.aborted) return;
      passCount.current += 1;
      failedPasses.current = found ? 0 : failedPasses.current + 1;
      onSettledRef.current(found);
    };

    void run();

    return () => controller.abort();
  }, [isScanning, tvId]);

  // A connected sensor resets the backoff, so a later loss retries quickly.
  useEffect(() => {
    if (connection === 'connected') failedPasses.current = 0;
  }, [connection]);

  // Retry while nothing is connected, backing off (E1). E9: not while another
  // app is in front; coming back retries straight away.
  const [visible, setVisible] = useState(
    () => typeof document === 'undefined' || document.visibilityState !== 'hidden',
  );
  useEffect(() => {
    const onVisibility = () => setVisible(document.visibilityState !== 'hidden');
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);

  useEffect(() => {
    if (isScanning || !visible) return;
    if (hasSelection && connection === 'connected') return;

    const index = Math.max(0, Math.min(failedPasses.current - 1, RETRY_DELAYS_MS.length - 1));
    const timer = setTimeout(onRetry, RETRY_DELAYS_MS[index] ?? 30_000);
    return () => clearTimeout(timer);
  }, [isScanning, visible, hasSelection, connection, onRetry]);
}
