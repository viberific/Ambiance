/**
 * @file Remote-control input: idle UI hiding, back button, arrow navigation.
 */

import { useCallback, useEffect, useRef, useState } from 'react';

const UI_IDLE_MS = 5000;

/**
 * The settings menu used to auto-close after 10 seconds. That is far too
 * aggressive for a remote-driven UI: entering an IP address or a 10-character
 * password one D-pad character at a time easily exceeds it, and the panel would
 * vanish mid-entry. 60s, reset on every interaction.
 */
const MENU_IDLE_MS = 60_000;

/**
 * E26: air-mouse remotes fire mousemove 60+ times a second. Each one used to
 * restart a timer and set state. Pointer movement now counts at most this
 * often; key presses always count.
 */
const POINTER_THROTTLE_MS = 250;
/** The activity tick handed to the display logic only needs minute precision. */
const ACTIVITY_TICK_MS = 10_000;

/* ------------------------------------------------------------ Back claimers */

/**
 * M5/M6: something on screen (a slider being adjusted) can claim the next
 * Back press, so Back cancels that adjustment instead of closing the menu
 * underneath it. The most recently registered claimer goes first.
 */
type BackClaimer = () => boolean;
const backClaimers: BackClaimer[] = [];

export function claimBack(claimer: BackClaimer): () => void {
  backClaimers.push(claimer);
  return () => {
    const index = backClaimers.lastIndexOf(claimer);
    if (index !== -1) backClaimers.splice(index, 1);
  };
}

function offerBack(): boolean {
  for (let i = backClaimers.length - 1; i >= 0; i -= 1) {
    if (backClaimers[i]?.()) return true;
  }
  return false;
}

export interface UseTvInputOptions {
  menuOpen: boolean;
  /** Suppresses navigation while a modal owns the screen. */
  dialogOpen: boolean;
  onCloseMenu: () => void;
  /** Dismisses the dialog on top, so Back peels off one layer at a time. */
  onCloseDialog: () => void;
  onOpenMenu: () => void;
  onPrevious: () => void;
  onNext: () => void;
}

export interface UseTvInputResult {
  /** False once the user has been idle, fading out the on-screen controls. */
  uiVisible: boolean;
  /** Call on any interaction inside the menu to postpone auto-close. */
  keepMenuAlive: () => void;
  /**
   * Bumps (at most every 10 s) whenever someone uses the remote. The display
   * logic treats it as presence (M2, OLED dimming), so it has no listeners of
   * its own (E26).
   */
  activityTick: number;
}

export function useTvInput(options: UseTvInputOptions): UseTvInputResult {
  const { menuOpen, dialogOpen, onCloseMenu, onCloseDialog, onOpenMenu, onPrevious, onNext } =
    options;

  const [uiVisible, setUiVisible] = useState(true);
  const [activityTick, setActivityTick] = useState(0);
  const uiTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const menuTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastActivityTick = useRef(0);

  const handlers = useRef({ onCloseMenu, onCloseDialog, onOpenMenu, onPrevious, onNext });
  handlers.current = { onCloseMenu, onCloseDialog, onOpenMenu, onPrevious, onNext };
  const dialogOpenRef = useRef(dialogOpen);
  dialogOpenRef.current = dialogOpen;

  const showUi = useCallback(() => {
    // Setting the same value is a no-op for React, so only the timer restarts.
    setUiVisible(true);
    if (uiTimer.current !== null) clearTimeout(uiTimer.current);
    uiTimer.current = setTimeout(() => {
      setUiVisible(false);
      uiTimer.current = null;
    }, UI_IDLE_MS);

    const now = Date.now();
    if (now - lastActivityTick.current >= ACTIVITY_TICK_MS) {
      lastActivityTick.current = now;
      setActivityTick((tick) => tick + 1);
    }
  }, []);

  const keepMenuAlive = useCallback(() => {
    if (menuTimer.current !== null) clearTimeout(menuTimer.current);
    menuTimer.current = setTimeout(() => {
      menuTimer.current = null;
      /*
       * M21: the menu used to close on its timer with a dialog still open on
       * top of it, leaving the dialog floating over the artwork — and the next
       * Back then exited the app. While a dialog is up the menu waits.
       */
      if (dialogOpenRef.current) {
        keepMenuAliveRef.current();
        return;
      }
      handlers.current.onCloseMenu();
    }, MENU_IDLE_MS);
  }, []);
  const keepMenuAliveRef = useRef(keepMenuAlive);
  keepMenuAliveRef.current = keepMenuAlive;

  /* ------------------------------------------------------- history / back key */

  useEffect(() => {
    if (!menuOpen) {
      if (menuTimer.current !== null) {
        clearTimeout(menuTimer.current);
        menuTimer.current = null;
      }
      return;
    }
    if (!window.history.state?.ambientSettings) {
      window.history.pushState({ ambientSettings: true }, '');
    }
    keepMenuAlive();
  }, [menuOpen, keepMenuAlive]);

  // The TV hardware back button closes the menu rather than exiting the app.
  useEffect(() => {
    const onPopState = () => {
      if (!menuOpen) return;
      // M5/M6: a slider mid-adjustment takes this Back press to cancel it.
      if (offerBack()) {
        window.history.pushState({ ambientSettings: true }, '');
        return;
      }
      /*
       * WEB-51: with a dialog open, Back closed the menu underneath it and
       * left the dialog floating over the artwork. Back now dismisses the
       * dialog only, and puts back the history entry it just consumed so the
       * next press still closes the menu.
       */
      if (dialogOpen) {
        handlers.current.onCloseDialog();
        window.history.pushState({ ambientSettings: true }, '');
        return;
      }
      handlers.current.onCloseMenu();
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [menuOpen, dialogOpen]);

  /* ------------------------------------------------------------- key handling */

  useEffect(() => {
    let lastPointer = 0;
    const onPointer = () => {
      const now = Date.now();
      if (now - lastPointer < POINTER_THROTTLE_MS) return;
      lastPointer = now;
      showUi();
      if (menuOpen) keepMenuAlive();
    };

    const onKeyDown = (event: KeyboardEvent) => {
      showUi();
      if (menuOpen) keepMenuAlive();

      const target = event.target as HTMLElement | null;
      const isTyping =
        !!target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.isContentEditable === true);

      if (isTyping || dialogOpen) return;

      if (event.key === 'Escape' || event.key === 'Backspace' || event.key === 'BrowserBack') {
        if (offerBack()) {
          event.preventDefault();
          return;
        }
        if (menuOpen) {
          event.preventDefault();
          handlers.current.onCloseMenu();
        }
        return;
      }

      if (menuOpen) return;

      if (event.key === 'ArrowLeft') {
        event.preventDefault();
        handlers.current.onPrevious();
      } else if (event.key === 'ArrowRight') {
        event.preventDefault();
        handlers.current.onNext();
      } else if (event.key === 'Enter' || event.key === ' ') {
        // Enter on the idle artwork screen opens settings, matching TV convention.
        event.preventDefault();
        handlers.current.onOpenMenu();
      }
    };

    window.addEventListener('mousemove', onPointer);
    window.addEventListener('mousedown', onPointer);
    window.addEventListener('touchstart', onPointer, { passive: true });
    window.addEventListener('keydown', onKeyDown);
    showUi();

    return () => {
      window.removeEventListener('mousemove', onPointer);
      window.removeEventListener('mousedown', onPointer);
      window.removeEventListener('touchstart', onPointer);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [menuOpen, dialogOpen, showUi, keepMenuAlive]);

  // Release both timers on unmount.
  useEffect(
    () => () => {
      if (uiTimer.current !== null) clearTimeout(uiTimer.current);
      if (menuTimer.current !== null) clearTimeout(menuTimer.current);
    },
    [],
  );

  return { uiVisible, keepMenuAlive, activityTick };
}

/** Closes the menu and unwinds the history entry pushed when it opened. */
export function closeMenuWithHistory(setOpen: (open: boolean) => void): void {
  setOpen(false);
  if (window.history.state?.ambientSettings) {
    window.history.back();
  }
}
