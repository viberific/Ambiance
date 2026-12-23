/**
 * @file Composition root: wires hooks to components. Start here for "how it fits together".
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Moon, Settings as SettingsIcon } from 'lucide-react';

import { ArtworkCanvas } from './components/ArtworkCanvas';
import { Dialog } from './components/Dialog';
import { Overlays } from './components/Overlays';
import { SettingsPanel } from './components/SettingsPanel';
import { GLASS_POPOVER, cx } from './components/ui/styles';
import { useAppUpdate } from './hooks/useAppUpdate';
import { useArtRotation } from './hooks/useArtRotation';
import { useDialog } from './hooks/useDialog';
import { useDisplayState } from './hooks/useDisplayState';
import { useDreamPublisher } from './hooks/useDreamPublisher';
import { useSensorNetwork } from './hooks/useSensorNetwork';
import { useSettings } from './hooks/useSettings';
import { useTvInput, closeMenuWithHistory } from './hooks/useTvInput';
import { useWeather } from './hooks/useWeather';
import { setKeepAwake } from './lib/native';
import { DEFAULT_ADMIN_USER } from './lib/sensor-utils';

/** L32: how long a picture that failed to load stays before the next one. */
const SKIP_BROKEN_ART_MS = 8_000;

function usePageVisible(): boolean {
  const [visible, setVisible] = useState(
    () => typeof document === 'undefined' || document.visibilityState !== 'hidden',
  );
  useEffect(() => {
    const onChange = () => setVisible(document.visibilityState !== 'hidden');
    document.addEventListener('visibilitychange', onChange);
    return () => document.removeEventListener('visibilitychange', onChange);
  }, []);
  return visible;
}

export default function App() {
  const { settings, set: setSetting } = useSettings();
  const [showSettings, setShowSettings] = useState(false);

  const dialog = useDialog();
  const network = useSensorNetwork();
  const weather = useWeather(settings.showWeather);
  const update = useAppUpdate();

  const connected = network.connection === 'connected';
  const pageVisible = usePageVisible();

  const closeSettings = useCallback(() => closeMenuWithHistory(setShowSettings), []);
  const openSettings = useCallback(() => setShowSettings(true), []);

  // Rotation is wired through refs so useTvInput can be created first: the
  // display logic needs its activity signal.
  const artNav = useRef({ previous: () => {}, next: () => {} });
  const onPrevious = useCallback(() => artNav.current.previous(), []);
  const onNext = useCallback(() => artNav.current.next(), []);

  const { uiVisible, keepMenuAlive, activityTick } = useTvInput({
    menuOpen: showSettings,
    dialogOpen: dialog.request !== null,
    onCloseMenu: closeSettings,
    onCloseDialog: dialog.close,
    onOpenMenu: openSettings,
    onPrevious,
    onNext,
  });

  const display = useDisplayState({
    telemetry: network.telemetry,
    settings,
    settingsOpen: showSettings,
    connected,
    sensorId: network.selectedSensorId || null,
    activityTick,
    subscribeSamples: network.subscribeSamples,
  });

  const art = useArtRotation({
    source: settings.imageSource,
    rotationMinutes: settings.rotationMinutes,
    isStatic: settings.isStatic,
    // E16 / E9: nothing rotates under the blackout or while another app is in front.
    paused: showSettings || display.isScreenBlack || !pageVisible,
  });
  artNav.current = { previous: art.previous, next: art.next };

  /*
   * E8: power-save sleep painted a black layer while the keep-awake flag
   * stayed set, so the backlight stayed lit all night. While the screen is
   * blacked out the flag is released, so the TV's own power saving can take
   * over; it comes back the moment the picture does.
   */
  useEffect(() => {
    setKeepAwake(settings.keepScreenAwake && !display.isScreenBlack);
  }, [settings.keepScreenAwake, display.isScreenBlack]);

  /*
   * L25: a local album does not survive a restart (a documented gap), but the
   * Local choice did, so Settings claimed Local with nothing loaded while the
   * curated paintings showed. At start-up the choice is put back to Curated.
   */
  const startupSource = useRef(true);
  useEffect(() => {
    if (!startupSource.current) return;
    startupSource.current = false;
    if (settings.imageSource === 'local' && art.localCount === 0) {
      setSetting('imageSource', 'curated');
    }
  }, [settings.imageSource, art.localCount, setSetting]);

  /*
   * L32: a picture that would not load used to stay as an error message for
   * the whole rotation interval. It now moves on after a few seconds; the
   * same picture is simply tried again when its turn comes round.
   */
  const [brokenArt, setBrokenArt] = useState<string | null>(null);
  const currentUrl = art.current?.url ?? null;
  useEffect(() => {
    if (brokenArt === null || brokenArt !== currentUrl || art.list.length <= 1) return;
    const timer = setTimeout(() => artNav.current.next(), SKIP_BROKEN_ART_MS);
    return () => clearTimeout(timer);
  }, [brokenArt, currentUrl, art.list.length]);

  const fileInputRef = useRef<HTMLInputElement>(null);

  /* --------------------------------------------------------- local media I/O */

  const handleLocalFileSelect = useCallback(
    (event: React.ChangeEvent<HTMLInputElement>) => {
      const files = Array.from(event.target.files ?? []);
      const count = art.loadLocalFiles(files);
      // Allow re-selecting the same folder later, including after a miss.
      event.target.value = '';

      if (count === 0) {
        dialog.notify(
          'No images found',
          'That folder did not contain any image files the TV can display.',
        );
        return;
      }

      setSetting('imageSource', 'local');
    },
    [art, dialog, setSetting],
  );

  /* ------------------------------------------------------------------ weather */

  const handleToggleWeather = useCallback(async () => {
    if (settings.showWeather) {
      setSetting('showWeather', false);
      return;
    }

    /*
     * M20: only a real denial stops weather from turning on. A timeout or a
     * TV with no location provider used to be reported as "permission
     * needed", which sent people to a setting that was already on.
     */
    const access = await weather.requestPermission();
    if (access === 'denied') {
      setSetting('showWeather', false);
      dialog.notify(
        'Location needed',
        'Weather needs location permission. Enable location for Ambient Canvas in Android settings, then try again.',
      );
      return;
    }

    setSetting('showWeather', true);
  }, [settings.showWeather, setSetting, weather, dialog]);

  /* ------------------------------------------------------------- screensaver */

  /*
   * Hoisted out of the dependency array below. `art.current?.url` is a member
   * expression, which react-hooks/exhaustive-deps cannot verify, so it insisted
   * on the whole `art` object — and `art` is a fresh object every render, which
   * would republish the screensaver snapshot on every single render instead of
   * only when the picture actually changes.
   */
  const artworkUrl = art.current?.url ?? null;
  const artworkTitle = art.current?.title ?? null;

  useDreamPublisher(
    useMemo(
      () => ({
        luminance: display.luminance,
        warmth: display.warmth,
        grainIntensity: settings.grainIntensity,
        showClock: settings.showClock,
        showWeather: settings.showWeather,
        overlayFont: settings.overlayFont,
        temperatureUnit: settings.temperatureUnit,
        weatherTemp: weather.temperatureC,
        weatherCode: weather.code,
        // L8: the place name only, never a status line such as "Locating…".
        weatherLocation: weather.location,
        artworkUrl,
        artworkTitle,
        // L7: a blacked-out screen stays black in the screensaver too.
        blackout: display.isScreenBlack,
      }),
      [
        display.luminance,
        display.warmth,
        display.isScreenBlack,
        settings.grainIntensity,
        settings.showClock,
        settings.showWeather,
        settings.overlayFont,
        settings.temperatureUnit,
        weather.temperatureC,
        weather.code,
        weather.location,
        artworkUrl,
        artworkTitle,
      ],
    ),
  );

  /* ------------------------------------------------------------------- render */

  /*
   * E5/E27: this memo depended on the whole `network` object, which is new on
   * every render, so it was rebuilt every second and every sensor row
   * re-rendered with it. It now depends on the pieces it actually passes on,
   * which only change when something in them does.
   */
  const {
    sensors,
    selectedSensorId,
    tvId,
    telemetry,
    connection,
    isScanning,
    pendingRenames,
    credentials,
    rescan,
    selectSensor,
    forgetSensor,
    rename,
    pair,
    unpair,
    addManualSensor,
    setCredentials,
    changePassword,
  } = network;
  const onSetCredentials = useCallback(
    (user: string, password: string) =>
      setCredentials({ user: user || DEFAULT_ADMIN_USER, password }),
    [setCredentials],
  );
  const sensorPanel = useMemo(
    () => ({
      sensors,
      selectedSensorId,
      tvId,
      telemetry,
      connection,
      isScanning,
      pendingRenames,
      hasCredentials: credentials !== null,
      onRescan: rescan,
      onSelect: selectSensor,
      onForget: forgetSensor,
      onRename: rename,
      onPair: pair,
      onUnpair: unpair,
      onAddManual: addManualSensor,
      onSetCredentials,
      onChangePassword: changePassword,
      showDialog: dialog.show,
    }),
    [
      sensors,
      selectedSensorId,
      tvId,
      telemetry,
      connection,
      isScanning,
      pendingRenames,
      credentials,
      rescan,
      selectSensor,
      forgetSensor,
      rename,
      pair,
      unpair,
      addManualSensor,
      onSetCredentials,
      changePassword,
      dialog.show,
    ],
  );

  // E27: stable handlers, so the settings panel does not re-render with each tick.
  const onPickLocalFolder = useCallback(() => fileInputRef.current?.click(), []);
  const onToggleWeather = useCallback(() => void handleToggleWeather(), [handleToggleWeather]);

  return (
    <div className="relative flex h-screen w-full flex-col overflow-hidden bg-black font-sans text-canvas-parchment select-none">
      <ArtworkCanvas
        artwork={art.current}
        luminance={display.luminance}
        warmth={display.warmth}
        grainIntensity={settings.grainIntensity}
        instant={showSettings}
        onLoadError={setBrokenArt}
      />

      {/* Power-save blackout */}
      <div
        aria-hidden="true"
        className={`pointer-events-none absolute inset-0 z-40 bg-black transition-opacity duration-[3000ms] ${
          display.isScreenBlack ? 'opacity-100' : 'opacity-0'
        }`}
      />

      {/* Vignette */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 z-10 shadow-[inset_0_0_18.75rem_rgba(0,0,0,0.8)]"
      />

      <Overlays
        showClock={settings.showClock}
        showWeather={settings.showWeather}
        font={settings.overlayFont}
        unit={settings.temperatureUnit}
        weatherTemp={weather.temperatureC}
        weatherCode={weather.code}
        weatherLabel={weather.label}
        connection={network.connection}
        isScreenBlack={display.isScreenBlack}
        isOledDimmed={display.isOledDimmed}
        overlayOpacity={display.luminance / 100}
      />

      <SettingsPanel
        open={showSettings}
        settings={settings}
        setSetting={setSetting}
        luminance={display.luminance}
        warmth={display.warmth}
        onLuminanceChange={display.setLuminance}
        onWarmthChange={display.setWarmth}
        onCommitProfile={display.commitProfile}
        onInteract={keepMenuAlive}
        onClose={closeSettings}
        onPickLocalFolder={onPickLocalFolder}
        localCount={art.localCount}
        onToggleWeather={onToggleWeather}
        sensorPanel={sensorPanel}
        update={update}
      />

      {/*
        Kept outside SettingsPanel so the input survives the panel unmounting
        (WEB-13) while the native folder picker is open.
        `webkitdirectory` is absent from React's typings; the cast is deliberate.
      */}
      <input
        ref={fileInputRef}
        type="file"
        accept="image/*"
        multiple
        onChange={handleLocalFileSelect}
        className="hidden"
        {...({ webkitdirectory: '' } as Record<string, string>)}
      />

      {/*
        L4: this used to sit under the blackout layer (z-40), so "Screen is
        asleep" could never be seen, and while faded out the invisible button
        could still be pressed and kept its place in the D-pad order. It now
        sits above the blackout and leaves the focus order when hidden.
        E18: the blurred pill no longer scales on focus; re-blurring the art
        behind it on every frame of that animation is what cost frames.
      */}
      <div
        className={`absolute bottom-[4.75rem] left-1/2 z-50 flex -translate-x-1/2 flex-col items-center gap-5 transition-[opacity,translate] duration-700 ${
          showSettings || !uiVisible
            ? 'pointer-events-none invisible translate-y-3 opacity-0'
            : 'visible opacity-100'
        }`}
        aria-hidden={showSettings || !uiVisible}
      >
        <button
          type="button"
          data-focus-home
          tabIndex={showSettings || !uiVisible ? -1 : 0}
          onClick={openSettings}
          className={cx(
            GLASS_POPOVER,
            'tv-focusable pointer-events-auto flex items-center gap-4 rounded-full px-12 py-4 text-tv-xs tracking-[0.4em] text-canvas-parchment/85 uppercase transition-[background-color,color] duration-300 hover:text-white focus-visible:text-white',
          )}
        >
          <SettingsIcon className="h-5 w-5 text-canvas-gold" aria-hidden="true" />
          Adjust Settings
        </button>

        {display.isScreenBlack ? (
          <div
            role="status"
            className="flex items-center gap-3 rounded-full border border-white/10 bg-white/[0.06] px-8 py-3 text-tv-xs tracking-[0.3em] text-white/55 uppercase"
          >
            <Moon className="h-4 w-4" aria-hidden="true" />
            Screen is asleep
          </div>
        ) : null}
      </div>

      <Dialog request={dialog.request} onClose={dialog.close} overPanel={showSettings} />
    </div>
  );
}
