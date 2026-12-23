/**
 * @file The dialog queue behind components/Dialog.tsx.
 */
import { useCallback, useRef, useState } from 'react';

import type { DialogRequest } from '../components/Dialog';

/**
 * Small queue so callers can `show({...})` from anywhere without prop drilling.
 *
 * M21: show() used to replace whatever was on screen, so a late result (a
 * sensor reply arriving after a confirm had opened) wiped out the confirm and
 * its action was lost. Requests now queue and show one at a time. A dialog
 * opened by pressing a button in another dialog goes to the front, so a
 * confirmation leading to a password prompt still flows straight on.
 */
export function useDialog() {
  const [queue, setQueue] = useState<DialogRequest[]>([]);
  /**
   * While the closing dialog's action runs, new dialogs go to the front, in
   * the order they were shown. Null at any other time.
   */
  const frontSlot = useRef<number | null>(null);

  const show = useCallback((next: DialogRequest) => {
    const slot = frontSlot.current;
    if (slot !== null) frontSlot.current = slot + 1;
    setQueue((current) => {
      // The same message already waiting is one dialog, not two.
      const duplicate = current.some(
        (item) => item.title === next.title && item.message === next.message,
      );
      if (duplicate) return current;
      if (slot === null) return [...current, next];
      const copy = [...current];
      copy.splice(Math.min(slot, copy.length), 0, next);
      return copy;
    });
  }, []);

  const close = useCallback(() => {
    setQueue((current) => current.slice(1));
    frontSlot.current = 0;
    queueMicrotask(() => {
      frontSlot.current = null;
    });
  }, []);

  const confirm = useCallback(
    (title: string, message: string, onConfirm: () => void, confirmLabel = 'Confirm') => {
      show({
        title,
        message,
        actions: [
          { label: 'Cancel' },
          { label: confirmLabel, variant: 'danger', onSelect: onConfirm },
        ],
      });
    },
    [show],
  );

  const notify = useCallback((title: string, message: string) => show({ title, message }), [show]);

  return { request: queue[0] ?? null, show, close, confirm, notify };
}
