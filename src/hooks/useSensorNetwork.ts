/**
 * @file Composes sensor state, discovery, telemetry and actions into one API.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { useConstant } from './useConstant';
import { useSensorDiscovery } from './useSensorDiscovery';
import { useSensorTelemetry } from './useSensorTelemetry';
import { loadCredentials, saveCredentials } from '../lib/credentials';
import {
  changeSensorPassword,
  pairSensor,
  probeTarget,
  renameSensor,
  unpairSensor,
} from '../lib/sensor';
import {
  DEFAULT_ADMIN_USER,
  normaliseSensorName,
  sameTelemetry,
  sensorFromStatus,
} from '../lib/sensor-utils';
import {
  EMPTY_TELEMETRY,
  isSameSensor,
  loadSensorMap,
  mergeSensor,
  stableTvId,
} from '../lib/sensor-store';
import { debouncedSave, load, save } from '../lib/storage';
import type {
  ConnectionState,
  SensorCallOutcome,
  SensorCredentials,
  SensorInfo,
  Telemetry,
} from '../lib/types';

type SampleListener = (telemetry: Telemetry) => void;

export interface UseSensorNetworkResult {
  sensors: Record<string, SensorInfo>;
  selectedSensorId: string;
  selectedSensor: SensorInfo | null;
  /** The latest reading. The same object until something in it changes (E5). */
  telemetry: Telemetry;
  /**
   * Registers a listener called on every successful reading, changed or not,
   * for code that counts samples (the motion window). Returns an unsubscribe.
   */
  subscribeSamples: (listener: SampleListener) => () => void;
  connection: ConnectionState;
  isScanning: boolean;
  tvId: string;
  credentials: SensorCredentials | null;
  pendingRenames: Record<string, string>;

  rescan: () => void;
  selectSensor: (id: string) => void;
  forgetSensor: (id: string) => void;
  addManualSensor: (address: string) => Promise<{ outcome: SensorCallOutcome; sensorId: string }>;
  setCredentials: (credentials: SensorCredentials | null) => void;
  rename: (id: string, name: string) => Promise<SensorCallOutcome>;
  pair: (id: string) => Promise<SensorCallOutcome>;
  unpair: (id: string) => Promise<SensorCallOutcome>;
  changePassword: (id: string, newPassword: string) => Promise<SensorCallOutcome>;
}

function isPairedElsewhere(sensor: SensorInfo, tvId: string): boolean {
  return Boolean(sensor.pairedTvId) && sensor.pairedTvId !== tvId;
}

export function useSensorNetwork(): UseSensorNetworkResult {
  const [sensors, setSensors] = useState<Record<string, SensorInfo>>(loadSensorMap);
  const [selectedSensorId, setSelectedSensorId] = useState<string>(() =>
    load<string>('selectedSensorId', ''),
  );
  const [pendingRenames, setPendingRenames] = useState<Record<string, string>>(() =>
    load<Record<string, string>>('pendingRenames', {}),
  );
  const [telemetry, setTelemetry] = useState<Telemetry>(EMPTY_TELEMETRY);
  const [connection, setConnection] = useState<ConnectionState>('idle');
  const [isScanning, setIsScanning] = useState(true);
  const [credentials, setCredentialsState] = useState<SensorCredentials | null>(loadCredentials);

  const tvId = useMemo(stableTvId, []);

  /*
   * WEB-04: these mirrors exist so no effect ever has to depend on the sensor
   * map. Depending on it caused discovery to retrigger itself endlessly.
   *
   * L15: every change goes through these helpers, which compute the next
   * value from the ref and write it once. The writes used to happen inside
   * state updaters, which StrictMode runs twice.
   */
  const sensorsRef = useRef(sensors);
  const credentialsRef = useRef(credentials);
  credentialsRef.current = credentials;
  const selectedIdRef = useRef(selectedSensorId);
  const pendingRenamesRef = useRef(pendingRenames);
  const renameFlushing = useRef(false);
  /** L3: names being changed right now; a reading must not overwrite them. */
  const renamesInFlight = useRef(new Set<string>());
  /**
   * M12: sensors the user forgot. Discovery kept finding the forgotten sensor
   * again and selecting it, so Forget never stuck. They are now ignored by
   * discovery until added again by hand.
   */
  const forgottenRef = useRef(new Set(load<string[]>('forgottenSensors', [])));

  const persistSensors = useMemo(
    () => debouncedSave<Record<string, SensorInfo>>('sensors', 5000),
    [],
  );

  // WEB-28: release the writer (and its entry in the module flush set) on
  // unmount, after committing anything still pending.
  useEffect(() => persistSensors.dispose, [persistSensors]);

  /* ------------------------------------------------------------------- state */

  const commitSensors = useCallback(
    (next: Record<string, SensorInfo>) => {
      if (next === sensorsRef.current) return;
      sensorsRef.current = next;
      setSensors(next);
      persistSensors(next);
    },
    [persistSensors],
  );

  const commitPendingRenames = useCallback((next: Record<string, string>) => {
    pendingRenamesRef.current = next;
    setPendingRenames(next);
    save('pendingRenames', next);
  }, []);

  const upsertSensor = useCallback(
    (incoming: SensorInfo) => {
      const previous = sensorsRef.current;
      const existing = previous[incoming.id];
      // L3: while a rename is in flight or queued, the name shown is the new
      // one; a reading from the sensor (still carrying the old name) must not
      // put the old name back.
      const pendingName =
        renamesInFlight.current.has(incoming.id) || incoming.id in pendingRenamesRef.current;
      const reading = pendingName && existing ? { ...incoming, name: existing.name } : incoming;
      const merged = mergeSensor(existing, reading);
      // WEB-14: bail out when nothing meaningful changed.
      if (isSameSensor(existing, merged)) return;
      commitSensors({ ...previous, [incoming.id]: merged });
    },
    [commitSensors],
  );

  const selectSensor = useCallback((id: string) => {
    // Updated at once, not on the next render: two sensors found in one batch
    // must not both think nothing is selected (M13).
    selectedIdRef.current = id;
    setSelectedSensorId(id);
    save('selectedSensorId', id);
    if (id && forgottenRef.current.delete(id)) {
      save('forgottenSensors', [...forgottenRef.current]);
    }
  }, []);

  const setCredentials = useCallback((next: SensorCredentials | null) => {
    credentialsRef.current = next;
    setCredentialsState(next);
    saveCredentials(next);
  }, []);

  const forgetSensor = useCallback(
    (id: string) => {
      const next = { ...sensorsRef.current };
      delete next[id];
      commitSensors(next);
      forgottenRef.current.add(id);
      save('forgottenSensors', [...forgottenRef.current]);
      if (id in pendingRenamesRef.current) {
        const renames = { ...pendingRenamesRef.current };
        delete renames[id];
        commitPendingRenames(renames);
      }
      /*
       * M11: forgetting the selected sensor emptied the reading but left the
       * connection 'connected', so a reading of 0 lux was applied: the picture
       * dimmed to a quarter and Black Mode could blank the screen.
       */
      if (selectedIdRef.current === id) {
        selectSensor('');
        setTelemetry(EMPTY_TELEMETRY);
        setConnection('idle');
      }
    },
    [commitSensors, commitPendingRenames, selectSensor],
  );

  const clearPendingRename = useCallback(
    (id: string) => {
      if (!(id in pendingRenamesRef.current)) return;
      const next = { ...pendingRenamesRef.current };
      delete next[id];
      commitPendingRenames(next);
    },
    [commitPendingRenames],
  );

  const rescan = useCallback(() => setIsScanning(true), []);

  /*
   * L5: 'searching' was never set, so "Looking for sensor" could never show.
   * It now shows while a scan runs and nothing is connected.
   */
  const shownConnection: ConnectionState =
    isScanning && connection !== 'connected' ? 'searching' : connection;

  /* --------------------------------------------- queued renames (L3, WEB-49) */

  /**
   * One attempt at a time, and any definite answer ends the queue. L3: this
   * used to run only for the selected sensor's readings, so a rename queued
   * for any other sensor waited forever; discovery finding a sensor now
   * flushes too.
   */
  const flushQueuedRename = useCallback(
    (sensor: SensorInfo) => {
      const queued = pendingRenamesRef.current[sensor.id];
      if (!queued || renameFlushing.current) return;
      renameFlushing.current = true;
      void renameSensor(sensor, queued, credentialsRef.current)
        .then((outcome) => {
          if (outcome !== 'unreachable') clearPendingRename(sensor.id);
        })
        .finally(() => {
          renameFlushing.current = false;
        });
    },
    [clearPendingRename],
  );

  /* --------------------------------------------------------------- lifecycle */

  useSensorDiscovery({
    isScanning,
    knownSensors: useCallback(() => Object.values(sensorsRef.current), []),
    hasSelection: Boolean(selectedSensorId),
    connection,
    tvId,
    onFound: useCallback(
      (sensor: SensorInfo) => {
        if (forgottenRef.current.has(sensor.id)) return;
        upsertSensor(sensor);
        flushQueuedRename(sensor);
        /*
         * M13: any sensor found used to be selected, including one paired to
         * another TV — in a two-TV home this TV could end up following the
         * other room's light. Only a sensor that is free or paired to this TV
         * is picked, and the first one found keeps the selection.
         */
        if (!selectedIdRef.current && !isPairedElsewhere(sensor, tvId)) selectSensor(sensor.id);
      },
      [upsertSensor, flushQueuedRename, selectSensor, tvId],
    ),
    onSettled: useCallback((found: boolean) => {
      /*
       * M14: this used to declare 'connected' whenever any known sensor
       * answered — then the selected sensor's own poll declared 'lost' a
       * second later, on every retry. Each 'lost' cleared the motion history
       * and woke a black screen. Only the selected sensor's poll decides the
       * connection now; with no selection, a failed scan is simply "lost".
       */
      if (!selectedIdRef.current) setConnection(found ? 'idle' : 'lost');
      setIsScanning(false);
    }, []),
    onRetry: rescan,
  });

  const sampleListeners = useConstant(() => new Set<SampleListener>());
  const subscribeSamples = useCallback(
    (listener: SampleListener) => {
      sampleListeners.add(listener);
      return () => {
        sampleListeners.delete(listener);
      };
    },
    [sampleListeners],
  );

  useSensorTelemetry({
    selectedSensorId,
    tvId,
    getSensor: useCallback((id: string) => sensorsRef.current[id], []),
    onTelemetry: useCallback(
      (next: Telemetry) => {
        // E5: a reading identical to the last keeps the same object, so the
        // app does not re-render every second for nothing.
        setTelemetry((previous) => (sameTelemetry(previous, next) ? previous : next));
        for (const listener of sampleListeners) listener(next);
      },
      [sampleListeners],
    ),
    onSensorSeen: upsertSensor,
    onConnectionChange: useCallback(
      (connected: boolean) => setConnection(connected ? 'connected' : 'lost'),
      [],
    ),
    // Flush a rename queued while the sensor was unreachable.
    onReachable: flushQueuedRename,
  });

  // With nothing selected there is nothing to be connected to.
  useEffect(() => {
    if (!selectedSensorId) setConnection((current) => (current === 'connected' ? 'idle' : current));
  }, [selectedSensorId]);

  /* ----------------------------------------------------------------- actions */

  const withSensor = useCallback(
    (id: string, action: (sensor: SensorInfo) => Promise<SensorCallOutcome>) => {
      const sensor = sensorsRef.current[id];
      if (!sensor) return Promise.resolve<SensorCallOutcome>('unreachable');
      return action(sensor);
    },
    [],
  );

  const rename = useCallback(
    async (id: string, rawName: string): Promise<SensorCallOutcome> => {
      const formatted = normaliseSensorName(rawName);
      if (!formatted) return 'bad_request';

      // Optimistic local update so the UI responds immediately.
      const existing = sensorsRef.current[id];
      const previousName = existing?.name;
      if (existing) upsertSensor({ ...existing, name: formatted });

      renamesInFlight.current.add(id);
      let outcome: SensorCallOutcome;
      try {
        outcome = await withSensor(id, (sensor) =>
          renameSensor(sensor, formatted, credentialsRef.current),
        );
      } finally {
        renamesInFlight.current.delete(id);
      }

      if (outcome === 'unreachable') {
        commitPendingRenames({ ...pendingRenamesRef.current, [id]: formatted });
      } else if (outcome === 'ok') {
        clearPendingRename(id);
      } else {
        // L3: a refused name used to stay on screen as if it had been accepted.
        clearPendingRename(id);
        const current = sensorsRef.current[id];
        if (current && previousName !== undefined) {
          upsertSensor({ ...current, name: previousName });
        }
      }

      return outcome;
    },
    [upsertSensor, withSensor, clearPendingRename, commitPendingRenames],
  );

  const pair = useCallback(
    async (id: string): Promise<SensorCallOutcome> => {
      const outcome = await withSensor(id, (sensor) =>
        pairSensor(sensor, tvId, credentialsRef.current),
      );
      if (outcome === 'ok') {
        const existing = sensorsRef.current[id];
        if (existing) upsertSensor({ ...existing, pairedTvId: tvId });
        selectSensor(id);
      }
      return outcome;
    },
    [tvId, upsertSensor, withSensor, selectSensor],
  );

  const unpair = useCallback(
    async (id: string): Promise<SensorCallOutcome> => {
      const outcome = await withSensor(id, (sensor) =>
        unpairSensor(sensor, credentialsRef.current),
      );
      if (outcome === 'ok') {
        const existing = sensorsRef.current[id];
        // M15: an explicit undefined, which mergeSensor now honours.
        if (existing) upsertSensor({ ...existing, pairedTvId: undefined });
      }
      return outcome;
    },
    [upsertSensor, withSensor],
  );

  const changePassword = useCallback(
    async (id: string, newPassword: string): Promise<SensorCallOutcome> => {
      const outcome = await withSensor(id, (sensor) =>
        changeSensorPassword(sensor, newPassword, credentialsRef.current),
      );
      if (outcome === 'ok') {
        setCredentials({
          user: credentialsRef.current?.user ?? DEFAULT_ADMIN_USER,
          password: newPassword,
        });
        const existing = sensorsRef.current[id];
        if (existing) upsertSensor({ ...existing, passwordNeedsChange: false });
      }
      return outcome;
    },
    [setCredentials, upsertSensor, withSensor],
  );

  const addManualSensor = useCallback(
    async (address: string): Promise<{ outcome: SensorCallOutcome; sensorId: string }> => {
      // People type what the sensor's own page shows them: tolerate a pasted
      // "http://" and a trailing path.
      const target = address
        .trim()
        .replace(/^https?:\/\//i, '')
        .replace(/\/.*$/, '');
      if (!target) return { outcome: 'bad_request', sensorId: '' };

      const result = await probeTarget(target, 3000, undefined, tvId);
      if (!result) return { outcome: 'unreachable', sensorId: '' };

      const sensor = sensorFromStatus(result.status, result.target, tvId);
      const sensorId = sensor.id;
      // Adding a sensor by hand is a clear wish to have it, forgotten or not.
      if (forgottenRef.current.delete(sensorId)) {
        save('forgottenSensors', [...forgottenRef.current]);
      }
      upsertSensor(sensor);

      if (isPairedElsewhere(sensor, tvId)) {
        return { outcome: 'already_paired_elsewhere', sensorId };
      }

      const outcome = await pairSensor(sensor, tvId, credentialsRef.current);
      if (outcome === 'ok') {
        upsertSensor({ ...sensor, pairedTvId: tvId });
        selectSensor(sensor.id);
      }
      return { outcome, sensorId };
    },
    [tvId, upsertSensor, selectSensor],
  );

  return {
    sensors,
    selectedSensorId,
    selectedSensor: selectedSensorId ? (sensors[selectedSensorId] ?? null) : null,
    telemetry,
    subscribeSamples,
    connection: shownConnection,
    isScanning,
    tvId,
    credentials,
    pendingRenames,
    rescan,
    selectSensor,
    forgetSensor,
    addManualSensor,
    setCredentials,
    rename,
    pair,
    unpair,
    changePassword,
  };
}
