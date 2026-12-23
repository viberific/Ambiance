/**
 * @file Catches render crashes and restarts the app. VISUAL.
 */
import { Component, type ErrorInfo, type ReactNode } from 'react';

import { clearStoredData } from '../lib/storage';

interface Props {
  children: ReactNode;
  /**
   * M10: the screensaver must never show an error or keep reloading itself.
   * With `silent` a crash shows plain black and stays that way.
   */
  silent?: boolean;
}

interface State {
  message: string | null;
  countdown: number;
}

/** Crashes remembered across restarts, so a crash loop can be recognised. */
const CRASH_LOG_KEY = 'ambient.crashLog';
const CRASH_WINDOW_MS = 10 * 60_000;
/** Seconds before an automatic restart: the more recent crashes, the longer. */
const BACKOFF_SECONDS = [15, 60, 300];
/** What survives a reset: the sensor pairing, so the TV is not lost from it. */
const KEEP_ON_RESET = ['sensors', 'selectedSensorId', 'tvId', 'sensorCredentials', 'schemaVersion'];

function recentCrashes(): number[] {
  try {
    const raw = JSON.parse(window.localStorage.getItem(CRASH_LOG_KEY) ?? '[]') as unknown;
    if (!Array.isArray(raw)) return [];
    const now = Date.now();
    return raw.filter(
      (at): at is number => typeof at === 'number' && at <= now && now - at < CRASH_WINDOW_MS,
    );
  } catch {
    return [];
  }
}

function recordCrash(): number {
  const crashes = [...recentCrashes(), Date.now()];
  try {
    window.localStorage.setItem(CRASH_LOG_KEY, JSON.stringify(crashes));
  } catch {
    /* storage unavailable; the backoff just starts from the bottom */
  }
  return crashes.length;
}

/**
 * L40: a throw that is not an Error (a string, a rejected value) used to
 * crash the crash screen itself, because it read `error.message`.
 */
function describe(error: unknown): string {
  if (error instanceof Error) return error.message || error.name;
  if (typeof error === 'string') return error;
  try {
    return JSON.stringify(error) ?? String(error);
  } catch {
    return String(error);
  }
}

/**
 * WEB-20: a single render throw used to unmount the whole app and leave a
 * black screen on a device with no keyboard and no dev tools.
 *
 * M10: the recovery was a reload every 15 seconds, forever, with nothing done
 * about stored data — which the old comment itself named as a likely cause.
 * Restarts now back off (15 s, then 1 min, then 5 min), and a crash that keeps
 * coming back clears the stored settings and learned brightness (keeping the
 * sensor pairing) before the restart. There is also a button to do that now.
 */
export class ErrorBoundary extends Component<Props, State> {
  private timer: ReturnType<typeof setInterval> | null = null;
  private crashCount = 0;

  override state: State = { message: null, countdown: BACKOFF_SECONDS[0] ?? 15 };

  static getDerivedStateFromError(error: unknown): Partial<State> {
    return { message: describe(error) };
  }

  override componentDidCatch(error: unknown, info: ErrorInfo): void {
    // Kept as console output: on a TV this is retrievable via `adb logcat`.
    console.error('[AmbientCanvas] Unhandled render error', error, info.componentStack);

    if (this.props.silent) return;
    // Several errors can be caught in one commit; run exactly one countdown.
    if (this.timer !== null) return;

    this.crashCount = recordCrash();
    const index = Math.min(this.crashCount - 1, BACKOFF_SECONDS.length - 1);
    this.setState({ countdown: BACKOFF_SECONDS[index] ?? 15 });

    this.timer = setInterval(() => {
      this.setState((previous) => {
        if (previous.countdown <= 1) {
          if (this.timer !== null) clearInterval(this.timer);
          this.timer = null;
          // The third crash inside ten minutes: stored data is the suspect.
          this.restart(this.crashCount >= BACKOFF_SECONDS.length);
          return { countdown: 0 };
        }
        return { countdown: previous.countdown - 1 };
      });
    }, 1000);
  }

  override componentWillUnmount(): void {
    if (this.timer !== null) clearInterval(this.timer);
  }

  private restart(resetData: boolean): void {
    if (resetData) {
      clearStoredData(KEEP_ON_RESET);
      try {
        window.localStorage.removeItem(CRASH_LOG_KEY);
      } catch {
        /* nothing to clear */
      }
    }
    window.location.reload();
  }

  private restartNow = (): void => this.restart(false);
  private resetAndRestart = (): void => this.restart(true);

  override render(): ReactNode {
    const { message, countdown } = this.state;
    if (message === null) return this.props.children;
    if (this.props.silent) return <div className="h-screen w-full bg-black" aria-hidden="true" />;

    const willReset = this.crashCount >= BACKOFF_SECONDS.length;
    const wait =
      countdown >= 60
        ? `${Math.ceil(countdown / 60)} minute${Math.ceil(countdown / 60) === 1 ? '' : 's'}`
        : `${countdown} second${countdown === 1 ? '' : 's'}`;

    return (
      <div className="flex h-screen w-full flex-col items-center justify-center gap-6 bg-black px-12 text-center">
        <h1 className="text-tv-lg font-bold tracking-[0.3em] text-canvas-gold uppercase">
          Ambient Canvas stopped
        </h1>
        <p className="max-w-2xl text-tv-sm leading-relaxed text-white/70">
          Something went wrong while drawing the screen. The app will restart on its own in {wait}
          {willReset ? ', with its settings reset' : ''}.
        </p>
        <code className="max-w-2xl truncate rounded-lg border border-white/10 bg-white/5 px-4 py-2 font-mono text-tv-xs text-white/50">
          {message}
        </code>
        <div className="flex gap-6">
          <button
            type="button"
            autoFocus
            onClick={this.restartNow}
            className="tv-focusable rounded-full border border-canvas-gold bg-canvas-gold/10 px-10 py-4 text-tv-xs font-bold tracking-[0.3em] text-canvas-gold uppercase transition-colors hover:bg-canvas-gold/20 hover:text-white"
          >
            Restart now
          </button>
          <button
            type="button"
            onClick={this.resetAndRestart}
            className="tv-focusable rounded-full border border-white/20 px-10 py-4 text-tv-xs font-bold tracking-[0.3em] text-white/70 uppercase transition-colors hover:border-white/40 hover:text-white"
          >
            Reset settings
          </button>
        </div>
      </div>
    );
  }
}
