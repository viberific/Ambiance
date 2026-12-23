/**
 * @file One sensor row: name, address, select, rename, forget. VISUAL.
 */

import { memo } from 'react';
import { Trash2 } from 'lucide-react';

import { BUTTON, FIELD, cx } from '../ui/styles';
import { SENSOR_NAME_MAX, displayName, sensorNameLength } from '../../lib/sensor-utils';
import type { SensorInfo } from '../../lib/types';

export interface SensorListItemProps {
  id: string;
  sensor: SensorInfo;
  isActive: boolean;
  /** Paired to this TV (as opposed to free, or paired to another one). */
  isPairedHere: boolean;
  isBusy: boolean;
  renameDraft: string;
  hasPendingRename: boolean;
  onRenameDraftChange: (id: string, value: string) => void;
  onSelect: (id: string) => void;
  onRename: (id: string) => void;
  onUnpair: (id: string) => void;
  onForget: (id: string) => void;
  onSecure: (id: string) => void;
}

/**
 * E5: memoised, and every handler takes the row's id, so a row only
 * re-renders when its own sensor changes — not once a second with the
 * telemetry readout beside the list.
 *
 * M19: buttons used to become `disabled` while an action ran. A disabled
 * button drops focus, so the remote lost its place mid-action. They stay
 * focusable now and say they are unavailable instead (aria-disabled), and the
 * panel ignores presses while busy.
 */
function SensorListItemImpl(props: SensorListItemProps) {
  const {
    id,
    sensor,
    isActive,
    isPairedHere,
    isBusy,
    renameDraft,
    hasPendingRename,
    onRenameDraftChange,
    onSelect,
    onRename,
    onUnpair,
    onForget,
    onSecure,
  } = props;

  const label = displayName(sensor.name, sensor.firmwareVersion);
  /*
   * H12: the active sensor used to read "Active" even when it had never been
   * paired, and pressing it did nothing, so a failed first pairing could not
   * be retried. Until it is paired here, the button offers to pair.
   */
  const selectLabel = isActive ? (isPairedHere ? 'Active' : 'Pair') : 'Select';

  return (
    <div
      className={cx(
        'mb-3 space-y-2 rounded-2xl border p-3 transition-colors duration-300 last:mb-0',
        isActive ? 'border-canvas-gold/45 bg-canvas-gold/[0.1]' : 'border-white/10 bg-white/[0.04]',
      )}
    >
      <div className="flex items-start justify-between gap-4">
        <div className="flex min-w-0 flex-col">
          <span className="truncate font-mono text-tv-sm text-white">{label}</span>
          <span className="truncate font-mono text-tv-xs text-white/55">
            {sensor.hostname ? `${sensor.hostname}.local` : sensor.ip || 'unknown host'}
            {sensor.firmwareVersion ? (
              <span className="text-white/40"> · fw {sensor.firmwareVersion}</span>
            ) : null}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <button
            type="button"
            aria-disabled={isBusy}
            onClick={() => onSelect(id)}
            className={cx(
              'tv-focusable rounded-full border px-5 py-2 text-tv-xs font-bold tracking-[0.15em] uppercase transition-colors duration-200 aria-disabled:opacity-50',
              isActive
                ? 'border-canvas-gold/60 bg-canvas-gold/20 text-canvas-gold'
                : 'border-white/12 bg-white/[0.07] text-white/75 hover:bg-white/15 focus-visible:bg-white/15',
            )}
          >
            {selectLabel}
          </button>

          {/* M15: Unpair existed in the app but nothing on screen could reach it. */}
          {isPairedHere ? (
            <button
              type="button"
              aria-disabled={isBusy}
              onClick={() => onUnpair(id)}
              className="tv-focusable rounded-full border border-white/12 bg-white/[0.04] px-4 py-2 text-tv-xs font-bold tracking-[0.15em] text-white/60 uppercase transition-colors hover:bg-white/10 focus-visible:bg-white/10 aria-disabled:opacity-50"
            >
              Unpair
            </button>
          ) : null}

          <button
            type="button"
            aria-label={`Forget ${label}`}
            aria-disabled={isBusy}
            onClick={() => onForget(id)}
            className="tv-focusable rounded-full p-2 text-white/50 transition-colors hover:bg-white/10 hover:text-red-200 focus-visible:bg-white/10 focus-visible:text-red-200 aria-disabled:opacity-50"
          >
            <Trash2 className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>
      </div>

      <div className="flex items-center gap-3">
        <input
          type="text"
          value={renameDraft}
          placeholder="Room name"
          aria-label={`Rename ${label}`}
          onChange={(event) => {
            // The limit is counted the way the sensor counts it (characters,
            // not UTF-16 units), so an emoji is one, not two.
            const next = event.target.value;
            if (sensorNameLength(next) <= SENSOR_NAME_MAX) onRenameDraftChange(id, next);
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault();
              onRename(id);
            }
          }}
          className={FIELD}
        />
        <button
          type="button"
          aria-disabled={isBusy}
          onClick={() => onRename(id)}
          className={cx(BUTTON, 'shrink-0 aria-disabled:opacity-50')}
        >
          Save
        </button>
      </div>

      {hasPendingRename ? (
        <p className="text-tv-xs tracking-[0.2em] text-canvas-sage uppercase">
          Rename queued — will sync when the sensor is online
        </p>
      ) : null}

      {/* WEB-03: the firmware refuses pairing with 428 until this is done. */}
      {sensor.passwordNeedsChange ? (
        <button
          type="button"
          onClick={() => onSecure(id)}
          className="tv-focusable w-full truncate rounded-xl border border-amber-300/35 bg-amber-300/[0.12] px-4 py-2 text-left text-tv-xs tracking-[0.15em] text-amber-100 uppercase transition-colors hover:bg-amber-300/20 focus-visible:bg-amber-300/20"
        >
          Factory password still set — press to secure
        </button>
      ) : null}
    </div>
  );
}

export const SensorListItem = memo(SensorListItemImpl);
