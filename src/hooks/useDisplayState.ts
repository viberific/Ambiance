/**
 * @file Owns brightness/warmth, sleep blanking and OLED dimming.
 */
import { useCallback, useEffect, useRef, useState } from 'react';

import { useConstant } from './useConstant';
import { MotionWindow } from '../lib/motion';
import {
  Ema,
  LUX_BUCKET_SIZE,
  TEMP_BUCKET_SIZE,
  bucketKey,
  bucketWithHysteresis,
  clampLuminance,
  clampWarmth,
  innateProfile,
  sanitiseProfiles,
} from '../lib/profile';
import { load, save } from '../lib/storage';
import type { RoomProfile, Telemetry } from '../lib/types';
import type { Settings } from '../lib/settings';

/**
 * M2: a remote press in a dark room lifts Black Mode for this long, so the
 * person holding the remote can actually see the screen.
 */
const REMOTE_WAKE_MS = 3 * 60_000;

export interface UseDisplayStateOptions {
  telemetry: Telemetry;
  settings: Settings;
  /** Auto-profile application and sleep are suspended while the settings menu is open. */
  settingsOpen: boolean;
  connected: boolean;
  /** Changes whenever the selected sensor changes, so smoothing starts afresh (M3). */
  sensorId: string | null;
  /** Bumps whenever someone uses the remote (from useTvInput). */
  activityTick: number;
  /**
   * Called with every reading, changed or not (from useSensorNetwork). The
   * motion window needs every sample, but the telemetry object only changes
   * when the reading does (E5).
   */
  subscribeSamples: (listener: (telemetry: Telemetry) => void) => () => void;
}

export interface UseDisplayStateResult {
  luminance: number;
  warmth: number;
  setLuminance: (value: number) => void;
  setWarmth: (value: number) => void;
  commitProfile: () => void;
  isScreenBlack: boolean;
  isOledDimmed: boolean;
  profileKey: string;
  hasLearnedProfile: boolean;
}

interface Smoothed {
  lux: number;
  temp: number;
  key: string;
}

const UNSMOOTHED: Smoothed = { lux: 0, temp: 0, key: bucketKey(0, 0) };

export function useDisplayState(options: UseDisplayStateOptions): UseDisplayStateResult {
  const { telemetry, settings, settingsOpen, connected, sensorId, activityTick, subscribeSamples } =
    options;

  // L13: learned profiles are checked on load; a bad entry used to become NaN
  // brightness, an invalid filter and a full-brightness screen.
  const [profiles, setProfiles] = useState<Record<string, RoomProfile>>(() =>
    sanitiseProfiles(load<unknown>('profiles', {})),
  );
  /*
   * WEB-50: with no sensor, brightness and warmth are set by hand and are
   * remembered separately from the learned per-light-level profiles.
   */
  const [manual, setManual] = useState<RoomProfile>(() => {
    const stored = load<Partial<RoomProfile>>('manualDisplay', {});
    return {
      luminance: clampLuminance(
        typeof stored.luminance === 'number' && Number.isFinite(stored.luminance)
          ? stored.luminance
          : 60,
      ),
      warmth: clampWarmth(
        typeof stored.warmth === 'number' && Number.isFinite(stored.warmth) ? stored.warmth : 200,
      ),
    };
  });
  const [luminance, setLuminanceState] = useState(manual.luminance);
  const [warmth, setWarmthState] = useState(manual.warmth);
  const [isScreenBlack, setIsScreenBlack] = useState(false);
  const [isOledDimmed, setIsOledDimmed] = useState(false);

  /* ------------------------------------------------------ smoothed telemetry */

  /**
   * WEB-12: raw lux jitters, so bucketing is done on an average with
   * hysteresis.
   *
   * M3: the firmware sends temp 0 for "too dark to measure", and that 0 used
   * to be averaged in, sliding a 3000 K room down to a few hundred K and
   * walking the picture through half a dozen stale profiles every time the
   * lights went off. An unknown reading now leaves the average alone. The
   * averages also start afresh on reconnect and when the sensor changes, so a
   * new room never inherits the last one's light.
   *
   * L28: the bucket refs used to be updated inside useMemo during render,
   * which StrictMode runs twice. They are now updated here, in an effect.
   */
  const luxEma = useConstant(() => new Ema(0.12));
  const tempEma = useConstant(() => new Ema(0.12));
  const luxBucketRef = useRef<number | null>(null);
  const tempBucketRef = useRef<number | null>(null);
  const [smoothed, setSmoothed] = useState<Smoothed>(UNSMOOTHED);
  const lightKnown = connected && telemetry.lightKnown !== false;

  useEffect(() => {
    luxEma.reset();
    tempEma.reset();
    luxBucketRef.current = null;
    tempBucketRef.current = null;
    setSmoothed(UNSMOOTHED);
  }, [connected, sensorId, luxEma, tempEma]);

  useEffect(() => {
    if (!lightKnown) return;
    const lux = luxEma.push(telemetry.lux);
    const temp = telemetry.temp > 0 ? tempEma.push(telemetry.temp) : tempEma.current;
    const luxBucket = bucketWithHysteresis(lux, LUX_BUCKET_SIZE, luxBucketRef.current);
    const tempBucket = bucketWithHysteresis(temp, TEMP_BUCKET_SIZE, tempBucketRef.current);
    luxBucketRef.current = luxBucket;
    tempBucketRef.current = tempBucket;
    const key = bucketKey(luxBucket, tempBucket);
    setSmoothed((previous) =>
      previous.lux === lux && previous.temp === temp && previous.key === key
        ? previous
        : { lux, temp, key },
    );
  }, [telemetry.lux, telemetry.temp, lightKnown, luxEma, tempEma]);

  const profileKey = smoothed.key;

  /* ------------------------------------------------------------ auto profile */

  useEffect(() => {
    // WEB-12 (3rd guard): never move the sliders while the user is looking at
    // them.
    if (settingsOpen) return;

    /*
     * L11: losing the sensor used to leave the last automatic look on screen,
     * and the next commit then saved that as the manual look. Without a sensor
     * (or with its colour sensor missing, M28) the hand-set look is restored.
     */
    if (!lightKnown) {
      setLuminanceState(manual.luminance);
      setWarmthState(manual.warmth);
      return;
    }

    const learned = profiles[profileKey];
    if (learned) {
      setLuminanceState(clampLuminance(learned.luminance));
      setWarmthState(clampWarmth(learned.warmth));
      return;
    }
    const innate = innateProfile(smoothed.lux, smoothed.temp);
    setLuminanceState(innate.luminance);
    setWarmthState(innate.warmth);
  }, [profileKey, profiles, settingsOpen, lightKnown, manual, smoothed.lux, smoothed.temp]);

  const setLuminance = useCallback((value: number) => setLuminanceState(clampLuminance(value)), []);
  const setWarmth = useCallback((value: number) => setWarmthState(clampWarmth(value)), []);

  /** Persists the current slider values as the profile for this light bucket. */
  const commitProfile = useCallback(() => {
    // With no sensor reading there is no light level to learn against, so the
    // values are the hand-set look.
    if (!lightKnown) {
      const next = { luminance, warmth };
      setManual(next);
      save('manualDisplay', next);
      return;
    }
    // L15: the write used to happen inside the state updater, which
    // StrictMode runs twice. It is computed once, outside.
    const next = { ...profiles, [profileKey]: { luminance, warmth } };
    setProfiles(next);
    save('profiles', next);
  }, [lightKnown, profiles, profileKey, luminance, warmth]);

  /* ------------------------------------------------------------ motion/sleep */

  const motionWindow = useConstant(() => new MotionWindow(settings.motionSensitivity));
  /** True once the room has been still for a whole motion window. */
  const [stillReady, setStillReady] = useState(false);
  /** True once the room has had motion for a whole motion window. */
  const [sustainedMotion, setSustainedMotion] = useState(false);
  /** Why the screen is black, if it is. */
  const blackReason = useRef<'none' | 'dark' | 'sleep'>('none');
  /** M2: Black Mode stays lifted until this time after a remote press. */
  const remoteWakeUntil = useRef(0);
  /** Bumped when the remote-wake hold ends, so Black Mode is checked again. */
  const [holdEnded, setHoldEnded] = useState(0);

  useEffect(() => {
    motionWindow.resize(settings.motionSensitivity);
  }, [settings.motionSensitivity, motionWindow]);

  const goBlack = useCallback((reason: 'dark' | 'sleep') => {
    blackReason.current = reason;
    setIsScreenBlack(true);
  }, []);

  const wake = useCallback(() => {
    blackReason.current = 'none';
    setIsScreenBlack(false);
  }, []);

  /*
   * Every reading is a sample, including one identical to the last: in a dark,
   * still room the readings never change, and the window must still fill for
   * the screen to sleep. The window's verdicts are state, so the display only
   * re-renders when one of them flips.
   */
  useEffect(() => {
    if (!connected) {
      motionWindow.clear();
      setStillReady(false);
      setSustainedMotion(false);
      return;
    }
    return subscribeSamples((sample) => {
      motionWindow.push(sample.motion);
      /*
       * M1: only *sustained* motion used to cancel a pending sleep, so after
       * one still spell the screen went black a couple of minutes later even
       * with people moving about. Any motion in the window now means "not
       * still", which cancels the pending sleep (see the countdown below).
       */
      setStillReady(motionWindow.isSustainedStill);
      setSustainedMotion(motionWindow.isSustainedMotion);
    });
  }, [connected, subscribeSamples, motionWindow]);

  useEffect(() => {
    if (!connected) {
      // No sensor: don't blank the screen on the strength of fabricated motion.
      wake();
      return;
    }

    // Black Mode: below the lux threshold the panel stays black regardless of
    // motion. Once black, the light must clear the threshold by a margin to
    // wake it, so a reading at the threshold cannot flicker the screen.
    const darkActive =
      lightKnown &&
      settings.blackModeEnabled &&
      !settingsOpen &&
      Date.now() >= remoteWakeUntil.current;
    if (darkActive) {
      const wakeAbove =
        settings.blackModeThreshold + Math.max(2, settings.blackModeThreshold * 0.2);
      const isDark =
        telemetry.lux <= (blackReason.current === 'dark' ? wakeAbove : settings.blackModeThreshold);
      if (isDark) {
        if (blackReason.current !== 'dark') goBlack('dark');
        return;
      }
    }

    // The lights came back on (or Black Mode was switched off): darkness was
    // the only reason the screen was black, so lift it.
    if (blackReason.current === 'dark') {
      wake();
      return;
    }

    if (blackReason.current === 'sleep' && sustainedMotion) wake();
  }, [
    holdEnded,
    telemetry.lux,
    sustainedMotion,
    connected,
    lightKnown,
    settingsOpen,
    settings.blackModeEnabled,
    settings.blackModeThreshold,
    motionWindow,
    goBlack,
    wake,
  ]);

  /*
   * M2: the remote used to do nothing to a sleeping screen, so someone out of
   * the sensor's view was left with a black screen they could not wake. A
   * press now wakes it (and holds Black Mode off for a few minutes), and
   * restarts the sleep countdown below.
   */
  const firstActivity = useRef(true);
  useEffect(() => {
    if (firstActivity.current) {
      firstActivity.current = false;
      return;
    }
    if (blackReason.current === 'dark') remoteWakeUntil.current = Date.now() + REMOTE_WAKE_MS;
    if (blackReason.current !== 'none') wake();
  }, [activityTick, wake]);

  useEffect(() => {
    if (activityTick === 0) return;
    const timer = setTimeout(() => setHoldEnded((tick) => tick + 1), REMOTE_WAKE_MS + 100);
    return () => clearTimeout(timer);
  }, [activityTick]);

  /*
   * The sleep countdown. L10: the timeout is rebuilt whenever its length
   * changes, so a new sleep setting applies to a countdown already running.
   * M2: it does not run while the settings menu is open, and a remote press
   * starts it again from zero.
   */
  const shouldArm = connected && stillReady && !isScreenBlack && !settingsOpen;
  const sleepMs = Math.max(1, settings.powerSafeMinutes) * 60_000;
  useEffect(() => {
    if (!shouldArm) return;
    const timer = setTimeout(() => goBlack('sleep'), sleepMs);
    return () => clearTimeout(timer);
  }, [shouldArm, sleepMs, activityTick, goBlack]);

  /* ---------------------------------------------------------------- OLED dim */

  /**
   * WEB-30: someone working the remote is present by definition, so remote
   * activity resets the dim timer as well as motion does. E26: the activity
   * signal comes from useTvInput, which already listens to the remote; this
   * hook used to add a second set of listeners for the same events.
   */
  useEffect(() => {
    // Any re-run of this effect is a presence signal or a settings change, so
    // undim first and then re-arm from zero.
    setIsOledDimmed(false);
    if (settingsOpen || (connected && telemetry.motion)) return;

    const timer = setTimeout(
      () => setIsOledDimmed(true),
      Math.max(1, settings.oledSaverMinutes) * 60_000,
    );
    return () => clearTimeout(timer);
  }, [telemetry.motion, settings.oledSaverMinutes, settingsOpen, connected, activityTick]);

  return {
    luminance,
    warmth,
    setLuminance,
    setWarmth,
    commitProfile,
    isScreenBlack,
    isOledDimmed,
    profileKey,
    hasLearnedProfile: profileKey in profiles,
  };
}
