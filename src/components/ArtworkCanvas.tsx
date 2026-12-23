/**
 * @file The artwork itself: image, colour grade, grain, crossfade. VISUAL.
 */
import { useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';

import grainTexture from '../assets/textures/grain.png';
import paperTexture from '../assets/textures/paper.png';
import { cssUrl } from '../lib/artwork';
import type { Artwork } from '../lib/types';

export interface ArtworkCanvasProps {
  artwork: Artwork | null;
  /** 0-100 */
  luminance: number;
  /** -500..500 */
  warmth: number;
  /** 0-100 */
  grainIntensity: number;
  /**
   * E17: true while the person is adjusting brightness or warmth. Changes then
   * apply at once instead of each D-pad step starting a one-second full-screen
   * filter animation on top of the last one.
   */
  instant?: boolean;
  /**
   * M8: false in the screensaver, which must never show an error. A picture
   * that fails then shows plain dark ink and is reported through onLoadError.
   */
  showErrors?: boolean;
  /** L32: called once when a picture fails to load, so the caller can skip it. */
  onLoadError?: (url: string) => void;
}

/** What is on screen right now: the last URL that finished loading, or failed to. */
interface Shown {
  url: string | null;
  failed: boolean;
}

/**
 * M4: the tint used to keep red at 255 for every setting, so "cool" multiplied
 * a pink-magenta over the art instead of blue. Warm and cool now each have
 * their own hue, and the strength follows how far the slider is from neutral.
 */
function warmthTint(warmth: number): { color: string; opacity: number } {
  const strength = Math.min(1, Math.abs(warmth) / 500);
  const color = warmth >= 0 ? 'rgb(255, 176, 104)' : 'rgb(150, 188, 255)';
  return { color, opacity: strength * 0.25 };
}

export function ArtworkCanvas({
  artwork,
  luminance,
  warmth,
  grainIntensity,
  instant = false,
  showErrors = true,
  onLoadError,
}: ArtworkCanvasProps) {
  const reducedMotion = useReducedMotion();
  const onLoadErrorRef = useRef(onLoadError);
  onLoadErrorRef.current = onLoadError;
  /*
   * The URL is hoisted out of the effect rather than listed as `artwork?.url`
   * in the dependency array. Only the URL matters here, and a member
   * expression in a dependency array is exactly the pattern
   * react-hooks/exhaustive-deps cannot verify.
   */
  const artworkUrl = artwork?.url ?? null;
  const [shown, setShown] = useState<Shown>({ url: null, failed: false });

  /*
   * The next picture is decoded off-screen and only handed to the crossfade
   * once it has loaded. Swapping immediately faded in an empty frame and then
   * popped the photo in partway through — on a slow network, a visible flash
   * of black between every painting.
   *
   * WEB-16: a dead remote image is reported as such instead of showing a
   * black rectangle and letting the user assume the app is broken.
   */
  useEffect(() => {
    if (!artworkUrl) {
      setShown({ url: null, failed: false });
      return;
    }

    let live = true;
    const image = new Image();
    image.decoding = 'async';
    const fail = () => {
      if (!live) return;
      setShown({ url: artworkUrl, failed: true });
      onLoadErrorRef.current?.(artworkUrl);
    };
    /*
     * E19: the picture is decoded before it is handed to the crossfade, so the
     * fade does not start with a decode stall. decode() is missing on very old
     * WebViews; the load event alone is the fallback.
     */
    image.onload = () => {
      const ready = typeof image.decode === 'function' ? image.decode() : Promise.resolve();
      ready.then(
        () => {
          if (live) setShown({ url: artworkUrl, failed: false });
        },
        () => {
          if (live) setShown({ url: artworkUrl, failed: false });
        },
      );
    };
    image.onerror = fail;
    image.src = artworkUrl;

    return () => {
      live = false;
      image.onload = null;
      image.onerror = null;
      // E19: a quick Left/Right used to leave every skipped download running.
      image.src = '';
    };
  }, [artworkUrl]);

  // Before the very first picture has loaded there is nothing to say yet.
  const loadingFirst = shown.url === null && artworkUrl !== null;

  const overlayOpacity = luminance / 100;
  const tint = warmthTint(warmth);
  const grain = Math.min(100, Math.max(0, grainIntensity)) / 100;
  const filterTransition = instant || reducedMotion ? '' : 'duration-1000';

  return (
    <AnimatePresence mode="sync">
      <motion.div
        /*
         * WEB-08: the key was `currentArt.id`, but local media was constructed
         * with a hardcoded `id: 999` for every single image. React saw the same
         * key on every rotation, so AnimatePresence never mounted a new node and
         * the 2.5s crossfade never ran — local albums hard-cut between photos
         * while curated art faded. Keying on the URL is stable and unique.
         */
        key={shown.url ?? 'empty'}
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
        // L41: the 2.5 s crossfade becomes a cut for people who ask the
        // system to reduce motion.
        transition={{ duration: reducedMotion ? 0 : 2.5, ease: 'easeInOut' }}
        // E2: its own compositing layer, so the filtered picture is not
        // re-rasterised on every frame of the fade.
        className="absolute inset-0 z-0 will-change-[opacity]"
      >
        {loadingFirst ? (
          <div className="absolute inset-0 bg-canvas-ink" />
        ) : shown.url && !shown.failed ? (
          <div
            className={`absolute inset-0 bg-cover bg-center transition-[filter] ${filterTransition}`}
            style={{
              backgroundImage: cssUrl(shown.url),
              filter: `brightness(${(0.02 + overlayOpacity * 0.98).toFixed(3)}) contrast(1.1) sepia(0.2)`,
            }}
          >
            {/*
              E2: each layer is only drawn when it does something. A neutral
              warmth and zero grain used to cost two full-screen blend layers
              anyway.
              L31: the tint's opacity now fades too; transition-colors did not
              cover it, so it snapped.
            */}
            {tint.opacity > 0 ? (
              <div
                className={`absolute inset-0 mix-blend-multiply transition-[background-color,opacity] ${filterTransition}`}
                style={{ backgroundColor: tint.color, opacity: tint.opacity }}
              />
            ) : null}
            {/* WEB-16: both textures are bundled. L30: Grain at 0 used to
                leave the paper texture on; both now follow the slider. */}
            {grain > 0 ? (
              <>
                <div
                  className="pointer-events-none absolute inset-0 mix-blend-overlay"
                  style={{
                    backgroundImage: cssUrl(paperTexture),
                    opacity: Math.min(1, grain * 2) * 0.3,
                  }}
                />
                <div
                  className="pointer-events-none absolute inset-0 mix-blend-soft-light transition-opacity duration-500"
                  style={{
                    backgroundImage: cssUrl(grainTexture),
                    opacity: grain * 0.8,
                  }}
                />
              </>
            ) : null}
          </div>
        ) : !showErrors ? (
          <div className="absolute inset-0 bg-canvas-ink" />
        ) : (
          <div className="absolute inset-0 flex items-center justify-center bg-canvas-ink">
            <p className="max-w-lg text-center text-tv-sm leading-relaxed tracking-[0.2em] text-white/35 uppercase">
              {shown.url
                ? 'This image could not be loaded. Check your network, or switch to a local album.'
                : 'No artwork selected.'}
            </p>
          </div>
        )}
      </motion.div>
    </AnimatePresence>
  );
}
