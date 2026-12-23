/**
 * @file D-pad operable slider + tooltip. VISUAL.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Info } from 'lucide-react';

import { cx } from './ui/styles';
import { claimBack } from '../hooks/useTvInput';

/**
 * WEB-23: this control had no ARIA role, no value semantics and no label
 * association, so it was invisible to accessibility services and to Android
 * TV's own focus engine. It is now a proper slider.
 *
 * BUILD-05: every prop was typed `any`.
 */
export interface TvSliderProps {
  label: string;
  tooltip?: string;
  value: number;
  min: number;
  max: number;
  step: number;
  suffix?: string;
  /** How the value is written on screen; defaults to the number and suffix. */
  format?: (value: number) => string;
  gradientClasses: string;
  thumbColor: string;
  onChange: (value: number) => void;
  onSave?: (value: number) => void;
}

/**
 * L35: the little (i) badge used to be its own D-pad stop — every section
 * heading and slider label added one more press to get anywhere — and its
 * hidden tooltip was still read out. The badge is no longer a stop; the
 * tooltip shows while its control (or the badge, by pointer) is focused or
 * hovered, and is hidden from screen readers otherwise (the badge itself
 * carries the text as its label).
 *
 * L33: the tooltip opened to the right and downwards from the badge, so near
 * the panel's right or bottom edge it was cut off. It now measures the room
 * it has inside the menu and opens left and/or upwards when it would not fit.
 */
export function SettingTooltip({ text }: { text: string }) {
  const anchorRef = useRef<HTMLSpanElement>(null);
  const tipRef = useRef<HTMLSpanElement>(null);
  const [placement, setPlacement] = useState({ alignRight: false, above: false });
  const [shown, setShown] = useState(false);

  const measure = useCallback(() => {
    const anchor = anchorRef.current;
    const tip = tipRef.current;
    if (!anchor || !tip) return;
    const bounds =
      anchor.closest<HTMLElement>('[role="dialog"]')?.getBoundingClientRect() ??
      new DOMRect(0, 0, window.innerWidth, window.innerHeight);
    const a = anchor.getBoundingClientRect();
    const t = tip.getBoundingClientRect();
    setPlacement({
      alignRight: a.left + t.width > bounds.right - 8,
      above: a.bottom + 8 + t.height > bounds.bottom - 8,
    });
  }, []);

  useLayoutEffect(() => {
    if (shown) measure();
  }, [shown, measure]);

  useEffect(() => {
    const group = anchorRef.current?.closest<HTMLElement>('[data-tooltip-group]');
    const target = group ?? anchorRef.current;
    if (!target) return;
    const show = () => setShown(true);
    const hide = () => setShown(false);
    const onFocusOut = (event: FocusEvent) => {
      if (!target.contains(event.relatedTarget as Node | null)) hide();
    };
    target.addEventListener('mouseenter', show);
    target.addEventListener('mouseleave', hide);
    target.addEventListener('focusin', show);
    target.addEventListener('focusout', onFocusOut);
    return () => {
      target.removeEventListener('mouseenter', show);
      target.removeEventListener('mouseleave', hide);
      target.removeEventListener('focusin', show);
      target.removeEventListener('focusout', onFocusOut);
    };
  }, []);

  return (
    <span ref={anchorRef} className="relative inline-flex items-center">
      <span
        role="img"
        aria-label={text}
        className="inline-flex h-5 w-5 cursor-help items-center justify-center rounded-full border border-white/15 bg-white/10 text-canvas-gold/90"
      >
        <Info className="h-3 w-3" aria-hidden="true" />
      </span>
      <span
        ref={tipRef}
        role="tooltip"
        aria-hidden={!shown}
        className={cx(
          'pointer-events-none absolute z-50 w-max max-w-64 rounded-xl border border-white/15 bg-canvas-ink/92 px-4 py-3 text-tv-xs leading-relaxed font-normal tracking-normal text-white/85 normal-case shadow-[0_0.75rem_2rem_rgba(0,0,0,0.45)] transition-[opacity,transform] duration-200',
          placement.alignRight ? 'right-0' : 'left-0',
          placement.above ? 'bottom-7' : 'top-7',
          shown ? 'translate-y-0 opacity-100' : 'translate-y-1 opacity-0',
        )}
      >
        {text}
      </span>
    </span>
  );
}

export function TvSlider(props: TvSliderProps) {
  const {
    label,
    tooltip,
    value,
    min,
    max,
    step,
    suffix = '',
    format,
    gradientClasses,
    thumbColor,
    onChange,
    onSave,
  } = props;

  const [isEditing, setIsEditing] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  /** The value when this adjustment began, so it can be undone (M6). */
  const startValue = useRef(value);

  const latest = useRef({ value, onSave, onChange, isEditing });
  latest.current = { value, onSave, onChange, isEditing };

  const begin = useCallback(() => {
    startValue.current = latest.current.value;
    setIsEditing(true);
  }, []);

  /*
   * WEB-42: only an actual adjustment saves.
   * M6: entering and leaving without changing anything used to save anyway,
   * freezing the current automatic look as the learned one for the room's
   * light. Nothing is saved unless the value moved.
   */
  const commit = useCallback(() => {
    if (!latest.current.isEditing) return;
    setIsEditing(false);
    if (latest.current.value !== startValue.current) latest.current.onSave?.(latest.current.value);
  }, []);

  /*
   * M6: Back used to save. It now cancels — the value goes back to what it
   * was — which is what Back means everywhere else on a TV.
   * M5: the remote's Back arrives as a history event, not a key press, so it
   * used to close the menu with the adjustment neither saved nor undone (and
   * the automatic look then overwrote it). While adjusting, this slider claims
   * that Back press for itself.
   */
  const cancel = useCallback(() => {
    if (!latest.current.isEditing) return;
    setIsEditing(false);
    if (latest.current.value !== startValue.current) latest.current.onChange(startValue.current);
  }, []);

  useEffect(() => {
    if (!isEditing) return;
    return claimBack(() => {
      cancel();
      return true;
    });
  }, [isEditing, cancel]);

  // M5: if the menu closes on its own (its idle timer) mid-adjustment, keep
  // what the person was looking at rather than silently dropping it.
  useEffect(() => () => commit(), [commit]);

  const handleKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (!isEditing) {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          event.stopPropagation();
          begin();
        }
        return;
      }

      const set = (next: number) => {
        event.preventDefault();
        event.stopPropagation();
        onChange(Math.min(max, Math.max(min, next)));
      };

      switch (event.key) {
        case 'Enter':
        case ' ':
          event.preventDefault();
          event.stopPropagation();
          commit();
          break;
        case 'Escape':
        case 'Backspace':
        case 'BrowserBack':
          event.preventDefault();
          event.stopPropagation();
          cancel();
          break;
        case 'ArrowLeft':
          set(value - step);
          break;
        case 'ArrowRight':
          set(value + step);
          break;
        case 'PageDown':
          set(value - step * 10);
          break;
        case 'PageUp':
          set(value + step * 10);
          break;
        case 'Home':
          set(min);
          break;
        case 'End':
          set(max);
          break;
        case 'ArrowUp':
        case 'ArrowDown':
          // Swallow vertical movement so the D-pad cannot silently jump out of
          // a slider the user is mid-adjustment on.
          event.preventDefault();
          event.stopPropagation();
          break;
        default:
          break;
      }
    },
    [isEditing, begin, commit, cancel, onChange, min, max, step, value],
  );

  /*
   * L36: a click or tap used to only enter edit mode, wherever it landed. It
   * now also moves the value to where it was pressed. (Plain arrow keys still
   * move focus until the slider is entered with OK: on a TV the D-pad has to
   * be able to travel past a slider.)
   */
  const onPointerDown = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      const track = trackRef.current;
      if (!track) return;
      if (!latest.current.isEditing) begin();
      containerRef.current?.focus();
      const rect = track.getBoundingClientRect();
      if (rect.width <= 0) return;
      const ratio = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
      const raw = min + ratio * (max - min);
      onChange(Math.min(max, Math.max(min, Math.round(raw / step) * step)));
    },
    [begin, min, max, step, onChange],
  );

  const percent = max === min ? 0 : ((value - min) / (max - min)) * 100;
  const shownValue = format ? format(value) : `${value}${suffix}`;

  return (
    <div className="space-y-2" data-tooltip-group>
      <div className="flex items-center justify-between text-tv-xs font-bold tracking-[0.25em] text-white/60 uppercase">
        <span className="flex items-center gap-2">
          {label}
          {tooltip ? <SettingTooltip text={tooltip} /> : null}
        </span>
        <span
          className={cx(
            'font-mono text-tv-sm transition-colors duration-200',
            isEditing ? 'text-canvas-gold' : 'text-canvas-sage',
          )}
        >
          {isEditing ? <span aria-hidden="true">‹ </span> : null}
          {shownValue}
          {isEditing ? <span aria-hidden="true"> ›</span> : null}
        </span>
      </div>

      <div
        ref={containerRef}
        role="slider"
        tabIndex={0}
        aria-label={label}
        aria-valuenow={value}
        aria-valuemin={min}
        aria-valuemax={max}
        aria-valuetext={shownValue}
        className="tv-focusable relative flex h-6 cursor-pointer items-center rounded-full outline-none select-none"
        onPointerDown={onPointerDown}
        onBlur={commit}
        onKeyDown={handleKeyDown}
      >
        {/*
          E23: the track's height and the thumb's position and size used to be
          animated as layout properties (height, left, width), which relays the
          whole pane on every step. They now move with transforms only.
        */}
        <div
          ref={trackRef}
          className={cx(
            'relative h-3.5 w-full origin-center rounded-full bg-white/10 shadow-[inset_0_0.0625rem_0.125rem_rgba(0,0,0,0.35)] transition-transform duration-200',
            isEditing ? 'scale-y-100' : 'scale-y-[0.72]',
          )}
        >
          <div className={`absolute inset-0 rounded-full ${gradientClasses}`} />
        </div>
        <div
          className="pointer-events-none absolute inset-y-0 left-0 w-full transition-transform duration-150"
          style={{ transform: `translateX(${percent}%)` }}
        >
          <div
            className={cx(
              'absolute top-1/2 left-0 h-7 w-7 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white/80 shadow-[0_0.125rem_0.5rem_rgba(0,0,0,0.45)] transition-transform duration-200',
              isEditing ? 'scale-100' : 'scale-[0.72]',
            )}
            style={{
              backgroundColor: thumbColor,
              // E22: a crisp ring instead of a 1.25rem blurred glow.
              outline: isEditing ? `0.25rem solid ${thumbColor}55` : undefined,
            }}
          />
        </div>
      </div>
    </div>
  );
}
