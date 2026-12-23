/**
 * @file Owns which image is showing and when it changes.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { useConstant } from './useConstant';
import {
  LocalMediaLibrary,
  activeArtwork,
  artworkAt,
  nextIndex,
  previousIndex,
} from '../lib/artwork';
import type { Artwork, ImageSource } from '../lib/types';

export interface UseArtRotationOptions {
  source: ImageSource;
  rotationMinutes: number;
  isStatic: boolean;
  /**
   * Rotation pauses while the settings menu is open, while the screen is
   * blacked out (E16: big pictures used to decode and crossfade all night
   * under the blackout) and while another app is in front (E9).
   */
  paused: boolean;
}

export interface UseArtRotationResult {
  current: Artwork | null;
  list: Artwork[];
  index: number;
  next: () => void;
  previous: () => void;
  localCount: number;
  loadLocalFiles: (files: File[]) => number;
}

export function useArtRotation(options: UseArtRotationOptions): UseArtRotationResult {
  const { source, rotationMinutes, isStatic, paused } = options;

  const [localFiles, setLocalFiles] = useState<Artwork[]>([]);
  const [index, setIndex] = useState(0);
  const library = useConstant(() => new LocalMediaLibrary());

  const list = useMemo(() => activeArtwork(source, localFiles), [source, localFiles]);

  // WEB-07: keep the index inside the ACTIVE list. Switching between a 5-item
  // curated set and a 200-item folder previously left the index dangling.
  useEffect(() => {
    setIndex((current) => (list.length === 0 ? 0 : current % list.length));
  }, [list.length]);

  /*
   * L12: the rotation interval used to ignore Left/Right (a picture chosen by
   * hand could be replaced seconds later) and restarted in full every time
   * the settings menu was opened. Each change now starts the clock again, and
   * a pause keeps whatever time was left.
   */
  const changedAt = useRef(Date.now());
  const remainingMs = useRef<number | null>(null);
  const [rotationEpoch, setRotationEpoch] = useState(0);

  const markChanged = useCallback(() => {
    changedAt.current = Date.now();
    remainingMs.current = null;
    setRotationEpoch((epoch) => epoch + 1);
  }, []);

  const next = useCallback(() => {
    setIndex((current) => nextIndex(current, list.length));
    markChanged();
  }, [list.length, markChanged]);
  const previous = useCallback(() => {
    setIndex((current) => previousIndex(current, list.length));
    markChanged();
  }, [list.length, markChanged]);

  /*
   * WEB-07: the rotation timer derives its length from the ACTIVE list, so a
   * local album of any size rotates through every picture.
   */
  const intervalMs = Math.max(1, rotationMinutes) * 60_000;
  useEffect(() => {
    if (isStatic || list.length <= 1) return;
    if (paused) {
      // Keep the time that was left, so closing the menu resumes rather than restarts.
      if (remainingMs.current === null) {
        remainingMs.current = Math.max(0, intervalMs - (Date.now() - changedAt.current));
      }
      return;
    }
    const wait = remainingMs.current ?? Math.max(0, intervalMs - (Date.now() - changedAt.current));
    remainingMs.current = null;
    changedAt.current = Date.now() - (intervalMs - wait);
    const timer = setTimeout(() => {
      setIndex((current) => nextIndex(current, list.length));
      markChanged();
    }, wait);
    return () => clearTimeout(timer);
  }, [isStatic, paused, intervalMs, list.length, rotationEpoch, markChanged]);

  const loadLocalFiles = useCallback(
    (files: File[]) => {
      // WEB-09: LocalMediaLibrary revokes the previous object URLs before minting
      // new ones. The old handler leaked every URL it ever created.
      const artwork = library.replace(files);
      // Nothing usable: keep showing the album that is already loaded.
      if (artwork.length === 0) return 0;
      setLocalFiles(artwork);
      setIndex(0);
      markChanged();
      return artwork.length;
    },
    [library, markChanged],
  );

  // WEB-09: release every blob URL on unmount.
  useEffect(() => () => library.revokeAll(), [library]);

  return {
    current: artworkAt(list, index),
    list,
    index,
    next,
    previous,
    localCount: localFiles.length,
    loadLocalFiles,
  };
}
