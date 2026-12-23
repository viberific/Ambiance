/**
 * @file Owns the telemetry polling loop for the selected sensor.
 */

import { useEffect, useRef } from 'react';

import { readSensor } from '../lib/sensor';
import { sensorFromStatus, telemetryFrom } from '../lib/sensor-utils';
import { EMPTY_TELEMETRY } from '../lib/sensor-store';
import type { SensorInfo, Telemetry } from '../lib/types';

/**
 * WEB-14: the old interval was 250ms — four HTTP round trips per second to an
 * ESP32 whose sensor integration time is 50ms and whose single-threaded web
 * server also serves the admin UI. One second is well inside what the UI needs
 * and leaves the device able to breathe.
 */
const TELEMETRY_INTERVAL_MS = 1000;
const TELEMETRY_TIMEOUT_MS = 900;
/**
 * E9: while another app (or the screensaver) is in front, the reading is
 * still wanted — the screensaver follows the room's light (M9) — but once
 * every half minute is plenty.
 */
const HIDDEN_INTERVAL_MS = 30_000;
/**
 * E14: once the sensor is declared lost, each poll could spend about five
 * seconds walking its three addresses. Polling then backs off to these.
 */
const LOST_INTERVALS_MS = [5_000, 15_000, 30_000];

/**
 * WEB-47: one missed reading used to mean "sensor lost". An ESP32 on Wi-Fi
 * drops the odd request as a matter of course, and each drop flashed the "No
 * sensor connected" badge, woke a sleeping screen and restarted the sleep
 * countdown — so in a home with patchy Wi-Fi the TV might never sleep at all.
 * The sensor is only declared lost after this many misses in a row.
 */
const MISSES_BEFORE_LOST = 4;

export interface UseSensorTelemetryOptions {
  selectedSensorId: string;
  /** This TV's id, sent so firmware 7 can say whether it is paired to this TV. */
  tvId: string;
  /** Getter backed by a ref, so the sensor map is never an effect dependency. */
  getSensor: (id: string) => SensorInfo | undefined;
  onTelemetry: (telemetry: Telemetry) => void;
  onSensorSeen: (sensor: SensorInfo) => void;
  onConnectionChange: (connected: boolean) => void;
  /** Runs after a successful read, to flush anything queued while offline. */
  onReachable: (sensor: SensorInfo) => void;
}

export function useSensorTelemetry(options: UseSensorTelemetryOptions): void {
  const {
    selectedSensorId,
    tvId,
    getSensor,
    onTelemetry,
    onSensorSeen,
    onConnectionChange,
    onReachable,
  } = options;

  const callbacks = useRef({
    getSensor,
    onTelemetry,
    onSensorSeen,
    onConnectionChange,
    onReachable,
  });
  callbacks.current = {
    getSensor,
    onTelemetry,
    onSensorSeen,
    onConnectionChange,
    onReachable,
  };

  const misses = useRef(0);
  /*
   * The address that last answered. Each sensor has up to three (its .local
   * name, the bare name, its IP) and they were tried in the same order every
   * second. On the many Android TVs that cannot resolve .local names, every
   * single reading waited out two failed lookups before reaching the IP.
   */
  const lastGoodTarget = useRef<string | undefined>(undefined);

  useEffect(() => {
    if (!selectedSensorId) {
      onTelemetry(EMPTY_TELEMETRY);
      return;
    }

    let stopped = false;
    /** Prevents overlapping polls when the device is slow to answer. Per run, so
     *  a poll left over from a previous run can never stall this one. */
    let busy = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    misses.current = 0;
    lastGoodTarget.current = undefined;

    const nextDelay = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        return HIDDEN_INTERVAL_MS;
      }
      const lostFor = misses.current - MISSES_BEFORE_LOST;
      if (lostFor < 0) return TELEMETRY_INTERVAL_MS;
      return LOST_INTERVALS_MS[Math.min(lostFor, LOST_INTERVALS_MS.length - 1)] ?? 30_000;
    };

    const schedule = () => {
      if (stopped) return;
      timer = setTimeout(() => {
        timer = null;
        void poll();
      }, nextDelay());
    };

    const poll = async () => {
      if (busy || stopped) return;

      const sensor = callbacks.current.getSensor(selectedSensorId);
      if (!sensor) {
        schedule();
        return;
      }

      busy = true;
      try {
        const result = await readSensor(sensor, TELEMETRY_TIMEOUT_MS, lastGoodTarget.current, tvId);
        if (stopped) return;

        if (!result) {
          misses.current += 1;
          if (misses.current >= MISSES_BEFORE_LOST) {
            lastGoodTarget.current = undefined;
            callbacks.current.onConnectionChange(false);
          }
          return;
        }
        misses.current = 0;
        lastGoodTarget.current = result.target;

        callbacks.current.onTelemetry(telemetryFrom(result.status));
        callbacks.current.onConnectionChange(true);
        callbacks.current.onSensorSeen(sensorFromStatus(result.status, result.target, tvId));
        callbacks.current.onReachable(sensor);
      } finally {
        busy = false;
        schedule();
      }
    };

    // Coming back to the front reads straight away instead of waiting out a
    // slow background interval.
    const onVisibility = () => {
      if (document.visibilityState !== 'visible' || stopped || busy) return;
      if (timer !== null) clearTimeout(timer);
      timer = null;
      void poll();
    };
    document.addEventListener('visibilitychange', onVisibility);

    void poll();

    return () => {
      stopped = true;
      if (timer !== null) clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
    // Deliberately depends only on the selected id (and this TV's fixed id).
    // See WEB-04 in useSensorDiscovery.ts for why the sensor map must never
    // appear here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedSensorId, tvId]);
}
