import { useEffect, useRef, type RefObject } from 'react';

/**
 * Shared focus-trap hook for modal dialogs (audit 2026-12-17, item 14).
 *
 * Extracted from the identical useEffect blocks in Modal.tsx and
 * ConfirmDialog.tsx: focus moves into the dialog on open, Tab and
 * Shift+Tab wrap at the dialog's bounds so keyboard users never cycle
 * the page behind the overlay, Escape fires `onEscape`, and focus
 * returns to the trigger on close.
 *
 * The `onEscape` callback is read through a ref so the keydown
 * subscription never needs to re-subscribe when the caller's callback
 * identity changes.
 *
 * Disabled controls are excluded from the tab order (the `disabled`
 * attribute filter) — a disabled confirm button during an in-flight
 * request must not receive Tab focus.
 */
export function useFocusTrap(
  open: boolean,
  dialogRef: RefObject<HTMLElement | null>,
  onEscape: () => void,
): void {
  const triggerRef = useRef<HTMLElement | null>(null);
  // The handler reads the latest onEscape without re-subscribing.
  const escapeRef = useRef(onEscape);
  escapeRef.current = onEscape;

  useEffect(() => {
    if (!open) return;
    triggerRef.current = document.activeElement as HTMLElement | null;
    const dialog = dialogRef.current;
    dialog?.focus();
    const focusables = () =>
      dialog
        ? Array.from(
            dialog.querySelectorAll<HTMLElement>(
              'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])',
            ),
          ).filter((el) => !el.hasAttribute('disabled'))
        : [];
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        escapeRef.current();
        return;
      }
      if (event.key !== 'Tab') return;
      const list = focusables();
      if (list.length === 0) return;
      const active = document.activeElement as HTMLElement | null;
      const index = active ? list.indexOf(active) : -1;
      event.preventDefault();
      // Fully managed tab order: focus on the dialog itself (index -1, the
      // open state) or past the last wraps forward to the first; Shift+Tab
      // mirrors it backwards.
      const target = event.shiftKey
        ? list[index <= 0 ? list.length - 1 : index - 1]
        : list[index === -1 || index === list.length - 1 ? 0 : index + 1];
      target.focus();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      triggerRef.current?.focus();
    };
  }, [open, dialogRef]);
}
