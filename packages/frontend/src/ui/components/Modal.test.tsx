/**
 * Component tests for the modal dialog's keyboard focus (audit
 * 2026-12-14, accessibility). Escape and the overlay already worked; what
 * was missing: focus never entered the dialog, Tab cycled the page behind
 * it, and focus never returned to the trigger on close.
 */
import { useState } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { I18nProvider } from '@/i18n';
import { Modal } from './Modal';

function Harness() {
  const [open, setOpen] = useState(false);
  return (
    <I18nProvider>
      <button type="button" onClick={() => setOpen(true)}>
        Open
      </button>
      <Modal
        open={open}
        title="Example dialog"
        onClose={() => setOpen(false)}
        footer={
          <button type="button" onClick={() => setOpen(false)}>
            Footer action
          </button>
        }
      >
        <button type="button">Body action</button>
      </Modal>
    </I18nProvider>
  );
}

afterEach(() => {
  cleanup();
});

describe('Modal focus management (audit 2026-12-14)', () => {
  it('moves focus into the dialog on open and labels it by its title', () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole('button', { name: 'Open' }));

    const dialog = screen.getByRole('dialog', { name: 'Example dialog' });
    expect(document.activeElement).toBe(dialog);
  });

  it('wraps Tab at the dialog bounds instead of cycling the page behind it', () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole('button', { name: 'Open' }));

    // Tab from the dialog itself → first focusable (the close button).
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Tab' });
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Close' }));

    // Forward from Close walks the dialog's own controls.
    screen.getByRole('button', { name: 'Close' }).focus();
    fireEvent.keyDown(screen.getByRole('button', { name: 'Close' }), { key: 'Tab' });
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Body action' }));
    screen.getByRole('button', { name: 'Body action' }).focus();
    fireEvent.keyDown(screen.getByRole('button', { name: 'Body action' }), { key: 'Tab' });
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Footer action' }));

    // Tab past the last focusable (footer action) wraps to the first.
    fireEvent.keyDown(screen.getByRole('button', { name: 'Footer action' }), { key: 'Tab' });
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Close' }));

    // Shift+Tab from the first wraps to the last.
    screen.getByRole('button', { name: 'Close' }).focus();
    fireEvent.keyDown(screen.getByRole('button', { name: 'Close' }), {
      key: 'Tab',
      shiftKey: true,
    });
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Footer action' }));
  });

  it('returns focus to the trigger when the dialog closes', () => {
    render(<Harness />);
    const trigger = screen.getByRole('button', { name: 'Open' });
    // jsdom's click does not focus the button (browsers do) — establish the
    // real-browser precondition the dialog's trigger capture relies on.
    trigger.focus();
    fireEvent.click(trigger);
    expect(document.activeElement).not.toBe(trigger);

    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(document.activeElement).toBe(trigger);
  });
});
