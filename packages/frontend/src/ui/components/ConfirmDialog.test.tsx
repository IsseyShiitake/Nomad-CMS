/**
 * Component tests for the confirmation dialog's keyboard focus (audit
 * 2026-12-14, accessibility): focus must enter the dialog on open, Tab
 * must stay inside it, and the trigger must get focus back on close.
 */
import { useState } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { I18nProvider } from '@/i18n';
import { ConfirmDialog } from './ConfirmDialog';

function Harness({ onConfirm }: { onConfirm: () => void }) {
  const [open, setOpen] = useState(false);
  return (
    <I18nProvider>
      <button type="button" onClick={() => setOpen(true)}>
        Delete
      </button>
      <ConfirmDialog
        open={open}
        title="Delete element"
        message="Are you sure?"
        onConfirm={() => {
          onConfirm();
          setOpen(false);
        }}
        onCancel={() => setOpen(false)}
      />
    </I18nProvider>
  );
}

afterEach(() => {
  cleanup();
});

describe('ConfirmDialog focus management (audit 2026-12-14)', () => {
  it('moves focus into the dialog on open and labels it by its title', () => {
    render(<Harness onConfirm={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));

    const dialog = screen.getByRole('dialog', { name: 'Delete element' });
    expect(document.activeElement).toBe(dialog);
  });

  it('keeps Tab cycling inside the dialog', () => {
    render(<Harness onConfirm={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));

    // Tab from the dialog itself → the first focusable (Cancel).
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Tab' });
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Cancel' }));

    // Cancel → Confirm.
    fireEvent.keyDown(screen.getByRole('button', { name: 'Cancel' }), { key: 'Tab' });
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Confirm' }));

    // Past the last focusable wraps to the first.
    fireEvent.keyDown(screen.getByRole('button', { name: 'Confirm' }), { key: 'Tab' });
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Cancel' }));

    // Shift+Tab from the first wraps to the last.
    fireEvent.keyDown(screen.getByRole('button', { name: 'Cancel' }), {
      key: 'Tab',
      shiftKey: true,
    });
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Confirm' }));
  });

  it('returns focus to the trigger when the dialog closes', () => {
    render(<Harness onConfirm={() => {}} />);
    const trigger = screen.getByRole('button', { name: 'Delete' });
    // jsdom's click does not focus the button (browsers do) — establish the
    // real-browser precondition the dialog's trigger capture relies on.
    trigger.focus();
    fireEvent.click(trigger);
    expect(document.activeElement).not.toBe(trigger);

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(document.activeElement).toBe(trigger);
  });
});
