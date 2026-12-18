import { useRef } from 'react';
import { createPortal } from 'react-dom';
import type { ReactNode } from 'react';
import { useI18n } from '@/i18n';
import { useFocusTrap } from './useFocusTrap';

/**
 * Reusable confirmation dialog.
 *
 * Renders a modal overlay asking the user to confirm a destructive
 * or otherwise meaningful action. The dialog is only rendered when
 * `open` is true; callers control visibility and the confirm/cancel
 * callbacks.
 *
 * Keyboard containment (audit 2026-12-14, accessibility; extracted into
 * the shared useFocusTrap hook, audit 2026-12-17 item 14): focus enters
 * the dialog on open, Tab wraps at its bounds, focus returns to the
 * trigger on close, Escape cancels.
 *
 * The overlay is portaled to document.body: `position: fixed` is contained
 * by any ancestor with a filter/backdrop-filter/transform, so an in-place
 * overlay inside such an ancestor would be sized against the ancestor
 * instead of the viewport. (Current usages sit outside filtered ancestors;
 * this keeps the next usage safe by construction.)
 */
export function ConfirmDialog({
  open,
  title,
  message,
  confirmLabel,
  cancelLabel,
  confirmDisabled,
  onConfirm,
  onCancel,
}: {
  /** Whether the dialog is visible. */
  open: boolean;
  /** Dialog title. */
  title: string;
  /** Child content (description or extra context). */
  message: ReactNode;
  /** Label for the confirm button (defaults to the translated "Confirm"). */
  confirmLabel?: string;
  /** Label for the cancel button (defaults to the translated "Cancel"). */
  cancelLabel?: string;
  /**
   * Disables the confirm button (audit 2026-12-17, follow-up B): while a
   * destructive request is in flight the button must not fire again. The
   * focus trap's `disabled` filter keeps it out of the tab order too.
   * Optional — absent means enabled, so existing callers are unchanged.
   */
  confirmDisabled?: boolean;
  /** Called when the user confirms. */
  onConfirm: () => void;
  /** Called when the user cancels or dismisses. */
  onCancel: () => void;
}) {
  const { m } = useI18n();
  const dialogRef = useRef<HTMLDivElement>(null);
  useFocusTrap(open, dialogRef, onCancel);

  if (!open) return null;

  return createPortal(
    <div className="confirm-dialog__overlay" role="presentation" onMouseDown={onCancel}>
      <div
        className="confirm-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="confirm-dialog-title"
        tabIndex={-1}
        ref={dialogRef}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <h3 className="confirm-dialog__title" id="confirm-dialog-title">
          {title}
        </h3>
        <div className="confirm-dialog__message">{message}</div>
        <div className="confirm-dialog__actions">
          <button type="button" className="btn" onClick={onCancel}>
            {cancelLabel ?? m.common.cancel}
          </button>
          <button
            type="button"
            className="btn btn--danger"
            onClick={onConfirm}
            disabled={confirmDisabled}
          >
            {confirmLabel ?? m.common.confirm}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
