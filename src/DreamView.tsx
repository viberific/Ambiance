/**
 * @file Screensaver view. Renders a cached snapshot, does NO networking.
 */
import { useEffect, useState } from 'react';

import { ArtworkCanvas } from './components/ArtworkCanvas';
import { Overlays } from './components/Overlays';
import { BUNDLED_ARTWORK } from './lib/artwork';
import { dreamStateAgeMs, readInjectedDreamState, type DreamState } from './lib/native';
import type { Artwork, OverlayFont, TemperatureUnit } from './lib/types';

/**
 * AND-06: read-only rendering surface for AmbientDreamService.
 *
 * The dream WebView has no Capacitor bridge, so it cannot reach the sensor, and
 * it runs on its own origin so it shares no localStorage with the main app.
 * Previously it loaded the full App, which meant it started a discovery sweep
 * and a telemetry poll that could never succeed, then rendered the hardcoded
 * default telemetry forever while burning CPU on failing requests.
 *
 * This variant does no networking at all. It renders the snapshot the main
 * activity persisted, falling back to bundled artwork so the screensaver always
 * shows something.
 */

const FALLBACK: DreamState = {
  luminance: 35,
  warmth: 300,
  grainIntensity: 45,
  showClock: true,
  showWeather: false,
  overlayFont: 'serif',
  temperatureUnit: 'c',
  weatherTemp: null,
  weatherCode: 0,
  weatherLocation: '',
  artworkUrl: null,
  artworkTitle: null,
  blackout: false,
};

/** Snapshots older than this are too stale to present as current conditions. */
const STALE_AFTER_MS = 6 * 60 * 60 * 1000;

export function DreamView() {
  const [state, setState] = useState<DreamState>(() => readInjectedDreamState() ?? FALLBACK);
  const [rotationIndex, setRotationIndex] = useState(0);

  /*
   * The service injects state via evaluateJavascript after onPageFinished, and
   * again whenever the app publishes a new snapshot (M9).
   *
   * L6: the listener attaches after the first render, so an injection that
   * landed in between was missed and fallback art showed all night. The
   * snapshot is read once more as soon as the listener is in place.
   */
  useEffect(() => {
    const onInjected = () => {
      const injected = readInjectedDreamState();
      if (injected) setState(injected);
    };
    window.addEventListener('ambient-dream-state', onInjected);
    onInjected();
    return () => window.removeEventListener('ambient-dream-state', onInjected);
  }, []);

  /*
   * AND-15/M8: a picture that cannot load (a remote image with the WAN link
   * down) must never put an error on a screensaver. ArtworkCanvas runs with
   * its errors silenced and reports the failure here, and bundled art takes
   * over. E28: this used to load every picture twice, once in a separate probe.
   */
  const snapshotArtUrl = state.artworkUrl;
  const [brokenUrl, setBrokenUrl] = useState<string | null>(null);
  const snapshotArtBroken = brokenUrl !== null && brokenUrl === snapshotArtUrl;
  const usingFallback = !snapshotArtUrl || snapshotArtBroken;

  // Gentle rotation through bundled art so a long dream is not one static
  // frame. E28: only when bundled art is actually what is showing.
  useEffect(() => {
    if (!usingFallback) return;
    const timer = setInterval(
      () => setRotationIndex((current) => (current + 1) % BUNDLED_ARTWORK.length),
      10 * 60_000,
    );
    return () => clearInterval(timer);
  }, [usingFallback]);

  const age = dreamStateAgeMs();
  const stale = age !== null && age > STALE_AFTER_MS;

  const artwork: Artwork | null =
    snapshotArtUrl && !snapshotArtBroken
      ? {
          id: 'dream-current',
          title: state.artworkTitle ?? 'Ambient Canvas',
          artist: '',
          url: snapshotArtUrl,
        }
      : (BUNDLED_ARTWORK[rotationIndex % BUNDLED_ARTWORK.length] ?? null);

  /*
   * L7: when the app had the screen blacked out (Black Mode in a dark room,
   * or the sleep timer), the screensaver used to light it back up at 45%.
   * It now stays black too.
   */
  if (state.blackout) {
    return <div className="h-screen w-full bg-black" aria-hidden="true" />;
  }

  return (
    <div className="relative h-screen w-full overflow-hidden bg-black">
      <ArtworkCanvas
        artwork={artwork}
        // Screensavers should sit darker than the interactive app.
        luminance={Math.min(state.luminance, 45)}
        warmth={state.warmth}
        grainIntensity={state.grainIntensity}
        showErrors={false}
        onLoadError={setBrokenUrl}
      />

      <Overlays
        showClock={state.showClock}
        showWeather={state.showWeather && !stale}
        font={state.overlayFont as OverlayFont}
        unit={state.temperatureUnit as TemperatureUnit}
        weatherTemp={stale ? null : state.weatherTemp}
        weatherCode={state.weatherCode}
        weatherLabel={stale ? '' : state.weatherLocation}
        connection="connected"
        isScreenBlack={false}
        isOledDimmed={false}
        overlayOpacity={0.6}
        compact
      />
    </div>
  );
}
