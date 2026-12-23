/**
 * @file Settings > Sensors: discovery, pairing, passwords, telemetry. VISUAL.
 */

import { useCallback, useRef, useState } from 'react';
import { KeyRound, Loader2, Plus, RefreshCw } from 'lucide-react';

import { SettingTooltip } from './TvSlider';
import { SensorListItem } from './sensor/SensorListItem';
import { TelemetryReadout } from './sensor/TelemetryReadout';
import { BUTTON, FIELD, GLASS_WELL, cx } from './ui/styles';
import { describeOutcome } from '../lib/sensor';
import {
  DEFAULT_ADMIN_USER,
  MIN_ADMIN_PASSWORD_LENGTH,
  SETUP_PORTAL_SSID,
  displayName,
  normaliseSensorName,
} from '../lib/sensor-utils';
import type { DialogRequest } from './Dialog';
import type { ConnectionState, SensorCallOutcome, SensorInfo, Telemetry } from '../lib/types';

export interface SensorPanelProps {
  sensors: Record<string, SensorInfo>;
  selectedSensorId: string;
  /** This TV's own pairing id, to tell "paired to us" from "paired elsewhere". */
  tvId: string;
  telemetry: Telemetry;
  connection: ConnectionState;
  isScanning: boolean;
  pendingRenames: Record<string, string>;
  hasCredentials: boolean;

  onRescan: () => void;
  onSelect: (id: string) => void;
  onForget: (id: string) => void;
  onRename: (id: string, name: string) => Promise<SensorCallOutcome>;
  onPair: (id: string) => Promise<SensorCallOutcome>;
  onUnpair: (id: string) => Promise<SensorCallOutcome>;
  onAddManual: (address: string) => Promise<{ outcome: SensorCallOutcome; sensorId: string }>;
  onSetCredentials: (user: string, password: string) => void;
  onChangePassword: (id: string, password: string) => Promise<SensorCallOutcome>;
  showDialog: (request: DialogRequest) => void;
}

export function SensorPanel(props: SensorPanelProps) {
  const {
    sensors,
    selectedSensorId,
    tvId,
    telemetry,
    connection,
    isScanning,
    pendingRenames,
    hasCredentials,
    onRescan,
    onSelect,
    onForget,
    onRename,
    onPair,
    onUnpair,
    onAddManual,
    onSetCredentials,
    onChangePassword,
    showDialog,
  } = props;

  const [manualAddress, setManualAddress] = useState('');
  const [renameDrafts, setRenameDrafts] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  /** L37: read synchronously, so a second press in the same instant is ignored. */
  const busyRef = useRef(false);
  /**
   * H12: the action that was waiting for a password. After the password is
   * saved (or changed) it runs again, instead of the user having to find the
   * button that failed and press it a second time.
   */
  const retryAfterPassword = useRef<(() => void) | null>(null);
  const sensorsRef = useRef(sensors);
  sensorsRef.current = sensors;

  /**
   * WEB-02: every write endpoint needs HTTP Basic auth, and the old client sent
   * none — renames queued forever and pairing reported "unreachable". This is
   * where credentials are captured.
   */
  const promptForCredentials = useCallback(() => {
    showDialog({
      title: 'Sensor admin password',
      message:
        'Enter the admin password for your ambient sensor. The factory default is "changeme", ' +
        'and the sensor will refuse to pair until you replace it.',
      input: {
        type: 'password',
        placeholder: 'Admin password',
        submitLabel: 'Save password',
        onSubmit: (value) => {
          const password = value.trim();
          if (!password) return;
          onSetCredentials(DEFAULT_ADMIN_USER, password);
          const retry = retryAfterPassword.current;
          retryAfterPassword.current = null;
          // After this render, so the retry sends the password just saved.
          if (retry) setTimeout(retry, 0);
        },
      },
    });
  }, [showDialog, onSetCredentials]);

  /**
   * WEB-03: the firmware returns 428 for sensitive writes while the factory
   * password stands. The old UI showed a flat "could not pair", which is
   * actively misleading — the sensor was working and asking to be secured.
   */
  const promptForNewPassword = useCallback(
    (sensorId: string) => {
      showDialog({
        title: 'Set a new sensor password',
        message:
          'This sensor still has its factory password, so it will not accept pairing. ' +
          `Choose a new password of at least ${MIN_ADMIN_PASSWORD_LENGTH} characters.`,
        input: {
          type: 'password',
          placeholder: `New password (min ${MIN_ADMIN_PASSWORD_LENGTH} characters)`,
          submitLabel: 'Update password',
          onSubmit: (value) => {
            const password = value.trim();
            const problem = passwordProblem(password);
            if (problem) {
              /*
               * L37: a password that was too short used to end the flow, and
               * the sensor stayed unsecured until the user found the button
               * again. The reason is shown, then the prompt comes straight
               * back.
               */
              showDialog({ title: 'Choose another password', message: problem });
              promptForNewPasswordRef.current(sensorId);
              return;
            }
            void run(async () => {
              const outcome = await onChangePassword(sensorId, password);
              if (outcome === 'ok') {
                showDialog({ title: 'Sensor password', message: 'The new password is set.' });
                // H12: carry on with what needed the new password (pairing).
                const retry = retryAfterPassword.current;
                retryAfterPassword.current = null;
                if (retry) setTimeout(retry, 0);
                return;
              }
              showDialog({
                title: 'Sensor password',
                message:
                  outcome === 'unreachable'
                    ? 'The sensor did not answer. It may still have taken the new password, so try the new one first.'
                    : describeOutcome(outcome),
              });
            });
          },
        },
      });
    },
    // run is defined below and stable; read through a ref to avoid ordering issues.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [showDialog, onChangePassword],
  );
  const promptForNewPasswordRef = useRef(promptForNewPassword);
  promptForNewPasswordRef.current = promptForNewPassword;

  /** Routes a failed call to the action that actually resolves it. */
  const handleOutcome = useCallback(
    (sensorId: string, title: string, outcome: SensorCallOutcome, retry?: () => void) => {
      if (outcome === 'unauthorized' || outcome === 'needs_password') {
        retryAfterPassword.current = retry ?? null;
        if (outcome === 'unauthorized') {
          showDialog({ title, message: describeOutcome(outcome) });
        }
        promptForCredentials();
        return;
      }
      if (outcome === 'password_change_required') {
        retryAfterPassword.current = retry ?? null;
        promptForNewPassword(sensorId);
        return;
      }
      if (outcome !== 'ok') {
        showDialog({ title, message: describeOutcome(outcome) });
      }
    },
    [promptForCredentials, promptForNewPassword, showDialog],
  );

  /**
   * Wraps an async action with the busy flag so buttons cannot double-fire.
   * L37: a press while busy (Enter in a field, a second Save) is ignored.
   */
  const run = useCallback(async (action: () => Promise<void>) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try {
      await action();
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }, []);

  const pairSensorById = useCallback(
    (sensorId: string): Promise<void> =>
      run(async () => {
        const outcome = await onPair(sensorId);
        handleOutcome(sensorId, 'Pairing', outcome, () => void pairSensorById(sensorId));
      }),
    [run, onPair, handleOutcome],
  );

  const unpairSensorById = useCallback(
    (sensorId: string) =>
      run(async () => {
        const outcome = await onUnpair(sensorId);
        handleOutcome(sensorId, 'Unpair', outcome, () => void unpairSensorById(sensorId));
      }),
    [run, onUnpair, handleOutcome],
  );

  const renameSensorById = useCallback(
    (sensorId: string) =>
      run(async () => {
        const draft = renameDrafts[sensorId];
        const sensor = sensorsRef.current[sensorId];
        const current = sensor ? displayName(sensor.name, sensor.firmwareVersion) : '';
        /*
         * L37: pressing Save with the name untouched (or emptied) used to do
         * nothing at all, which reads as a broken button.
         */
        if (draft === undefined || !draft.trim() || normaliseSensorName(draft) === sensor?.name) {
          showDialog({
            title: 'Rename',
            message: `Type a new name first. This sensor is already called ${current || 'that'}.`,
          });
          return;
        }
        const outcome = await onRename(sensorId, draft);
        if (outcome === 'unreachable') {
          showDialog({
            title: 'Rename queued',
            message: 'The sensor is offline. The new name will be applied next time it responds.',
          });
          return;
        }
        handleOutcome(sensorId, 'Rename', outcome, () => void renameSensorById(sensorId));
      }),
    [run, renameDrafts, onRename, showDialog, handleOutcome],
  );

  const addManual = useCallback(
    () =>
      run(async () => {
        const address = manualAddress.trim();
        if (!address) return;
        const { outcome, sensorId } = await onAddManual(address);
        if (outcome === 'ok') {
          setManualAddress('');
          showDialog({ title: 'Sensor paired', message: 'The sensor is now paired to this TV.' });
          return;
        }
        /*
         * WEB-44: this passed an empty id, so the "set a new password" prompt
         * that follows a factory-fresh sensor had nothing to send the password
         * to and always ended in "could not reach the sensor" — on the exact
         * path a brand-new sensor takes.
         */
        if (sensorId) setManualAddress('');
        /*
         * L37: a sensor added by address that turned out to be paired to
         * another TV only got a dead-end message; it now gets the same offer
         * to switch it here as choosing it from the list does.
         */
        if (outcome === 'already_paired_elsewhere' && sensorId) {
          showDialog({
            title: 'Sensor paired elsewhere',
            message: 'This sensor is currently paired to another TV. Switch it to this one?',
            actions: [
              { label: 'Cancel' },
              {
                label: 'Switch',
                variant: 'primary',
                onSelect: () => void pairSensorById(sensorId),
              },
            ],
          });
          return;
        }
        handleOutcome(sensorId, 'Add sensor', outcome, () => void pairSensorById(sensorId));
      }),
    [run, manualAddress, onAddManual, showDialog, handleOutcome, pairSensorById],
  );

  const selectSensor = useCallback(
    (id: string) => {
      if (busyRef.current) return;
      const sensor = sensorsRef.current[id];
      if (!sensor) return;

      // WEB-45: a sensor already paired to THIS TV is not "paired elsewhere".
      if (sensor.pairedTvId && sensor.pairedTvId !== tvId) {
        showDialog({
          title: 'Sensor paired elsewhere',
          message: 'This sensor is currently paired to another TV. Switch it to this one?',
          actions: [
            { label: 'Cancel' },
            { label: 'Switch', variant: 'primary', onSelect: () => void pairSensorById(id) },
          ],
        });
        return;
      }

      /*
       * H12: this used to return straight away for the sensor already
       * selected, so an active sensor that had never paired could not be
       * paired again by pressing it.
       */
      if (id === selectedSensorId && sensor.pairedTvId === tvId) return;
      if (id !== selectedSensorId) onSelect(id);
      void pairSensorById(id);
    },
    [selectedSensorId, tvId, showDialog, pairSensorById, onSelect],
  );

  const confirmForget = useCallback(
    (id: string) => {
      // L37: Forget used to be allowed while another action on the sensor ran.
      if (busyRef.current) return;
      const sensor = sensorsRef.current[id];
      if (!sensor) return;
      showDialog({
        title: 'Forget sensor',
        message: `Remove ${displayName(sensor.name, sensor.firmwareVersion)} from this TV? The sensor itself is not changed.`,
        actions: [
          { label: 'Cancel' },
          { label: 'Forget', variant: 'danger', onSelect: () => onForget(id) },
        ],
      });
    },
    [showDialog, onForget],
  );

  const onRenameDraftChange = useCallback(
    (id: string, value: string) => setRenameDrafts((previous) => ({ ...previous, [id]: value })),
    [],
  );
  const onRenameRow = useCallback((id: string) => void renameSensorById(id), [renameSensorById]);
  const onUnpairRow = useCallback((id: string) => void unpairSensorById(id), [unpairSensorById]);

  const entries = Object.entries(sensors);

  return (
    <section className="flex h-full min-h-0 flex-col gap-5">
      <div className="flex shrink-0 items-center justify-between border-b border-white/10 pb-2">
        <h3 className="flex items-center gap-2 text-tv-xs font-bold tracking-[0.3em] text-canvas-gold uppercase">
          Sensors &amp; Telemetry
          <SettingTooltip text="Find ambient sensors, choose the active one, and view live readings." />
        </h3>

        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={promptForCredentials}
            className={cx(BUTTON, 'flex items-center gap-2 py-2')}
            title="Set the sensor admin password used for pairing and renaming."
          >
            <KeyRound className="h-4 w-4" aria-hidden="true" />
            {hasCredentials ? 'Password set' : 'Set password'}
          </button>

          <button
            type="button"
            onClick={() => {
              if (!isScanning) onRescan();
            }}
            aria-disabled={isScanning}
            className={cx(BUTTON, 'flex items-center gap-2 py-2 aria-disabled:opacity-50')}
          >
            {isScanning ? (
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            ) : (
              <RefreshCw className="h-4 w-4" aria-hidden="true" />
            )}
            {isScanning ? 'Scanning…' : 'Rescan'}
          </button>
        </div>
      </div>

      <div className="grid min-h-0 flex-1 grid-cols-[1.4fr_1fr] gap-8">
        <div className={cx(GLASS_WELL, 'flex min-h-0 flex-col p-3')}>
          {/*
           * WEB-25: this was `max-h-[30vh]`, an arbitrary fraction of the
           * screen that one of the old (broken) media queries then clamped to
           * 18vh — about one row on a 720p TV. Now it takes exactly the room
           * the pane has left, which is a definite number because the panel has
           * a fixed height.
           *
           * This is the one genuinely unbounded thing in the menu: there could
           * be one discovered sensor or fifteen. It keeps its own scroll box so
           * the panel itself never scrolls. tabIndex makes it reachable with a
           * remote when the list is empty and has no focusable children of its
           * own — without it a D-pad cannot scroll this at all.
           */}
          <div
            // Padding leaves room for focus rings inside the scroll clip.
            className="tv-scroll min-h-0 flex-1 rounded-xl p-2"
            tabIndex={0}
            role="region"
            aria-label="Discovered sensors"
          >
            {entries.length === 0 ? (
              <div className="flex h-full flex-col items-center justify-center gap-3 text-center">
                <p className="text-tv-sm font-bold text-canvas-gold uppercase">No sensors found</p>
                <p className="max-w-md text-tv-xs leading-relaxed text-white/65">
                  Power on your ambient sensor, then connect a phone to the
                  <span className="text-canvas-sage"> “{SETUP_PORTAL_SSID}” </span>
                  Wi-Fi network to put it on your home network. Or enter its address below.
                </p>
              </div>
            ) : (
              entries.map(([id, sensor]) => (
                <SensorListItem
                  key={id}
                  id={id}
                  sensor={sensor}
                  isActive={id === selectedSensorId}
                  isPairedHere={sensor.pairedTvId === tvId}
                  isBusy={busy}
                  renameDraft={renameDrafts[id] ?? displayName(sensor.name, sensor.firmwareVersion)}
                  hasPendingRename={Boolean(pendingRenames[id])}
                  onRenameDraftChange={onRenameDraftChange}
                  onSelect={selectSensor}
                  onRename={onRenameRow}
                  onUnpair={onUnpairRow}
                  onForget={confirmForget}
                  onSecure={promptForNewPassword}
                />
              ))
            )}
          </div>

          {/* Pinned below the scroller so it is always reachable. */}
          <div className="mt-3 flex shrink-0 items-center gap-3 px-2 pb-2">
            <input
              type="text"
              value={manualAddress}
              placeholder="Manual address, e.g. 192.168.1.50"
              aria-label="Add sensor by address"
              onChange={(event) => setManualAddress(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  void addManual();
                }
              }}
              className={FIELD}
            />
            <button
              type="button"
              aria-disabled={busy || !manualAddress.trim()}
              onClick={() => void addManual()}
              className={cx(BUTTON, 'flex shrink-0 items-center gap-2 aria-disabled:opacity-40')}
            >
              <Plus className="h-4 w-4" aria-hidden="true" />
              Add
            </button>
          </div>
        </div>

        <TelemetryReadout telemetry={telemetry} connection={connection} />
      </div>
    </section>
  );
}

/**
 * The sensor's own password rules (firmware 7): at least the minimum and at
 * most 128 bytes of UTF-8, with no control characters. Null when acceptable.
 */
function passwordProblem(password: string): string | null {
  const bytes = new TextEncoder().encode(password).length;
  if (bytes < MIN_ADMIN_PASSWORD_LENGTH) {
    return `The sensor needs at least ${MIN_ADMIN_PASSWORD_LENGTH} characters.`;
  }
  if (bytes > 128) return 'That password is longer than the sensor accepts. Use a shorter one.';
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(password)) {
    return 'The password can only use letters, numbers, spaces and symbols.';
  }
  return null;
}
