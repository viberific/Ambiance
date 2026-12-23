/**
 * @file In-app modal replacing alert()/confirm(). VISUAL.
 */
import { useCallback, useEffect, useRef, useState } from 'react';

import {
  BUTTON_DANGER,
  BUTTON_PRIMARY,
  BUTTON_SECONDARY,
  FIELD,
  GLASS_PANEL,
  GLASS_SOLID,
  cx,
} from './ui/styles';

/**
 * WEB-17: the app used window.alert() and window.confirm() for pairing errors,
 * unpair confirmation and factory reset. On Android TV those render as a small
 * system dialog with tiny text, they are modal to the whole WebView, and their
 * button focus order is not reliably reachable with a D-pad — on some launchers
 * the user simply cannot dismiss them without a mouse. They also block the JS
 * thread, freezing the artwork crossfade mid-animation.
 *
 * WEB-23: focus is trapped and restored, and the default action is focused on
 * open so a remote user can just press OK.
 */

export interface DialogAction {
  label: string;
  onSelect?: () => void;
  variant?: 'primary' | 'default' | 'danger';
}

export interface DialogRequest {
  title: string;
  message: string;
  actions?: DialogAction[];
  /** Optional single-line text input, e.g. sensor password. */
  input?: {
    placeholder?: string;
    type?: 'text' | 'password';
    initialValue?: string;
    onSubmit: (value: string) => void;
    submitLabel?: string;
  };
}

interface Props {
  request: DialogRequest | null;
  onClose: () => void;
  /** E4: true when the settings menu is open underneath, which already blurs. */
  overPanel?: boolean;
}

const FOCUSABLE = 'input, button, [tabindex]:not([tabindex="-1"])';

function canTakeFocus(element: HTMLElement | null): element is HTMLElement {
  if (!element || !element.isConnected) return false;
  if ((element as HTMLButtonElement).disabled) return false;
  if (element.getAttribute('aria-disabled') === 'true') return false;
  return element.offsetParent !== null || element === document.body;
}

/**
 * M19: focus used to go back to whatever had it before the dialog opened,
 * even when that button had since been disabled or removed (a sensor action
 * that was still running, a row that was forgotten). Focus then fell to the
 * page body and the remote lost its place. It now goes to the nearest thing
 * that can actually take it.
 */
function restoreFocus(previous: HTMLElement | null): void {
  if (canTakeFocus(previous)) {
    previous.focus();
    return;
  }
  const fallbacks = [
    // The settings menu's current section in the rail, if the menu is open.
    document.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]'),
    document.querySelector<HTMLElement>('[data-focus-home]'),
  ];
  for (const candidate of fallbacks) {
    if (canTakeFocus(candidate)) {
      candidate.focus();
      return;
    }
  }
}

export function Dialog({ request, onClose, overPanel = false }: Props) {
  const panelRef = useRef<HTMLDivElement>(null);
  const previousFocus = useRef<HTMLElement | null>(null);
  const [value, setValue] = useState('');

  useEffect(() => {
    if (!request) return;
    setValue(request.input?.initialValue ?? '');
    previousFocus.current = document.activeElement as HTMLElement | null;

    // Focus the first control so the remote has somewhere to land.
    const raf = requestAnimationFrame(() => {
      panelRef.current?.querySelector<HTMLElement>(FOCUSABLE)?.focus();
    });

    return () => {
      cancelAnimationFrame(raf);
      const previous = previousFocus.current;
      // After the next paint, so a button re-enabled by the same update counts.
      requestAnimationFrame(() => restoreFocus(previous));
    };
  }, [request]);

  /*
   * H11: only Tab was kept inside the dialog. The D-pad's arrow keys went to
   * the WebView's spatial navigation, which could move focus onto settings
   * controls hidden behind the dialog. Arrows now step through the dialog's
   * own controls, and focus that escapes anyway is pulled back.
   */
  useEffect(() => {
    if (!request) return;
    const onFocusIn = (event: FocusEvent) => {
      const panel = panelRef.current;
      const target = event.target as Node | null;
      if (!panel || (target && panel.contains(target))) return;
      panel.querySelector<HTMLElement>(FOCUSABLE)?.focus();
    };
    document.addEventListener('focusin', onFocusIn);
    return () => document.removeEventListener('focusin', onFocusIn);
  }, [request]);

  const moveWithArrows = useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
    const forward = event.key === 'ArrowDown' || event.key === 'ArrowRight';
    const backward = event.key === 'ArrowUp' || event.key === 'ArrowLeft';
    if (!forward && !backward) return;
    const target = event.target as HTMLElement;
    // Left and Right move the caret while typing.
    if (target.tagName === 'INPUT' && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
      return;
    }
    const focusable = Array.from(panelRef.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? []);
    event.preventDefault();
    event.stopPropagation();
    if (focusable.length === 0) return;
    const index = focusable.indexOf(document.activeElement as HTMLElement);
    const next =
      index === -1 ? 0 : Math.min(focusable.length - 1, Math.max(0, index + (forward ? 1 : -1)));
    focusable[next]?.focus();
  }, []);

  const trapFocus = useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Tab') return;
    const focusable = panelRef.current?.querySelectorAll<HTMLElement>(FOCUSABLE);
    if (!focusable || focusable.length === 0) return;

    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (!first || !last) return;

    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }, []);

  if (!request) return null;

  const actions: DialogAction[] = request.actions?.length
    ? request.actions
    : // Beside a text box the only other thing to do is back out. This used to
      // be a second gold "OK" next to the gold "Save", which read as two ways
      // to confirm when one of them actually threw the typing away.
      request.input
      ? [{ label: 'Cancel' }]
      : [{ label: 'OK', variant: 'primary' }];

  /*
   * Close first, then act. An action that opens a follow-up dialog (a
   * confirmation leading to a password prompt, say) calls show() from inside
   * onSelect; closing afterwards wiped that new dialog off the screen before
   * it ever rendered.
   */
  const handleAction = (action: DialogAction) => {
    onClose();
    action.onSelect?.();
  };

  const submitInput = () => {
    onClose();
    request.input?.onSubmit(value);
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="ambient-dialog-title"
      aria-describedby="ambient-dialog-message"
      className="fixed inset-0 z-[100] flex items-center justify-center px-8"
      onKeyDown={(event) => {
        trapFocus(event);
        moveWithArrows(event);
        if (event.key === 'Escape' || event.key === 'Backspace') {
          const target = event.target as HTMLElement;
          if (target.tagName === 'INPUT' && event.key === 'Backspace') return;
          event.preventDefault();
          event.stopPropagation();
          onClose();
        }
      }}
    >
      {/* A sibling, not a parent, of the panel — see the note in SettingsPanel. */}
      <div aria-hidden="true" className="animate-dialog-backdrop absolute inset-0 bg-black/55" />

      <div
        ref={panelRef}
        className={cx(
          overPanel ? GLASS_SOLID : GLASS_PANEL,
          'animate-dialog-panel relative w-full max-w-2xl rounded-[1.75rem] p-10',
        )}
      >
        <h2
          id="ambient-dialog-title"
          className="mb-4 text-tv-base font-bold tracking-[0.25em] text-canvas-gold uppercase"
        >
          {request.title}
        </h2>
        <p id="ambient-dialog-message" className="mb-8 text-tv-sm leading-relaxed text-white/80">
          {request.message}
        </p>

        {request.input ? (
          <div className="mb-8">
            <input
              type={request.input.type ?? 'text'}
              value={value}
              placeholder={request.input.placeholder ?? ''}
              // L34: a placeholder disappears as soon as you type, so the box
              // also carries a real label for screen readers.
              aria-label={request.input.placeholder || request.title}
              onChange={(event) => setValue(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  submitInput();
                }
              }}
              className={cx(FIELD, 'py-4 text-tv-sm')}
            />
          </div>
        ) : null}

        <div className="flex flex-wrap justify-end gap-4">
          {request.input ? (
            <button type="button" onClick={submitInput} className={BUTTON_PRIMARY}>
              {request.input.submitLabel ?? 'Save'}
            </button>
          ) : null}

          {actions.map((action) => (
            <button
              key={action.label}
              type="button"
              onClick={() => handleAction(action)}
              className={
                action.variant === 'primary'
                  ? BUTTON_PRIMARY
                  : action.variant === 'danger'
                    ? BUTTON_DANGER
                    : BUTTON_SECONDARY
              }
            >
              {action.label}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
