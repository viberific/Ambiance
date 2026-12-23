/**
 * @file Publishes a state snapshot for the screensaver to render.
 */

import { useEffect, useRef } from 'react';

import { publishDreamState, type DreamState } from '../lib/native';

/**
 * A snapshot that has not changed is still republished this often, so the
 * screensaver can tell a quiet room from an app that stopped running (it hides
 * weather from snapshots older than six hours).
 */
const HEARTBEAT_MS = 60 * 60_000;
/** Changes are coalesced: a slider drag is one write, not dozens. */
const SETTLE_MS = 2_000;

/**
 * AND-06: the screensaver (AmbientDreamService) runs a WebView with no
 * Capacitor bridge and its own origin, so it shares no localStorage with the
 * app and cannot reach the sensor. The main activity pushes a snapshot through
 * the native bridge; the screensaver reads it on load and (M9) whenever it
 * changes while running.
 *
 * E7: this used to rewrite the snapshot every 30 seconds whether or not
 * anything had changed — about 2,880 writes to the TV's flash a day. It now
 * writes when what the screensaver shows changes, plus an hourly heartbeat.
 * The raw sensor reading is no longer in the snapshot at all (E37: the
 * screensaver never drew it).
 */
export function useDreamPublisher(state: DreamState): void {
  const stateRef = useRef(state);
  stateRef.current = state;

  const fingerprint = JSON.stringify(state);

  useEffect(() => {
    const timer = setTimeout(() => publishDreamState(stateRef.current), SETTLE_MS);
    return () => clearTimeout(timer);
  }, [fingerprint]);

  useEffect(() => {
    const timer = setInterval(() => publishDreamState(stateRef.current), HEARTBEAT_MS);
    return () => clearInterval(timer);
  }, []);
}
