import { describe, expect, it } from 'vitest';
import TerrariumUI from '../../public/components.js';

function loadComponents() {
  window.TerrariumUI = TerrariumUI;
  return TerrariumUI;
}

describe('shared system dialog acknowledgement gate (Evergreen EV-02)', () => {
  it('disables Confirm until the native checkbox is checked, and resets on the next open', async () => {
    const ui = loadComponents();
    const confirmPromise = ui.showConfirmDialog({
      title: 'Create protected export?',
      message: 'Review before continuing.',
      acknowledge: { id: 'export-ack', label: 'I understand this is private and not encrypted.' }
    });
    const modal = document.getElementById('system-dialog-modal');
    const confirmBtn = modal.querySelector('#system-dialog-confirm');
    const checkbox = document.getElementById('export-ack');

    expect(checkbox).not.toBeNull();
    expect(checkbox.type).toBe('checkbox');
    expect(checkbox.checked).toBe(false);
    expect(confirmBtn.disabled).toBe(true);

    // Clicking a disabled button never resolves the dialog.
    confirmBtn.click();
    checkbox.checked = true;
    checkbox.dispatchEvent(new Event('change'));
    expect(confirmBtn.disabled).toBe(false);
    confirmBtn.click();
    await expect(confirmPromise).resolves.toBe(true);

    // A brand-new dialog (e.g. a retry after a failed export) always starts unchecked again --
    // acknowledgement never carries over from a previous open.
    const secondPromise = ui.showConfirmDialog({
      title: 'Create protected export?',
      message: 'Review before continuing.',
      acknowledge: { id: 'export-ack', label: 'I understand this is private and not encrypted.' }
    });
    const secondCheckbox = document.getElementById('export-ack');
    expect(secondCheckbox.checked).toBe(false);
    expect(modal.querySelector('#system-dialog-confirm').disabled).toBe(true);
    modal.querySelector('#system-dialog-cancel').click();
    await expect(secondPromise).resolves.toBe(false);
  });

  it('leaves Confirm enabled and renders no checkbox when acknowledge is omitted', async () => {
    const ui = loadComponents();
    const confirmPromise = ui.showConfirmDialog({ title: 'Plain confirm', message: 'Proceed?' });
    const modal = document.getElementById('system-dialog-modal');
    expect(modal.querySelector('.system-dialog-acknowledge')).toBeNull();
    expect(modal.querySelector('#system-dialog-confirm').disabled).toBe(false);
    modal.querySelector('#system-dialog-confirm').click();
    await expect(confirmPromise).resolves.toBe(true);
  });

  it('ignores a blank acknowledge label the same as omitting it', () => {
    const ui = loadComponents();
    ui.showConfirmDialog({ message: 'x', acknowledge: { label: '   ' } });
    const modal = document.getElementById('system-dialog-modal');
    expect(modal.querySelector('.system-dialog-acknowledge')).toBeNull();
    expect(modal.querySelector('#system-dialog-confirm').disabled).toBe(false);
    modal.querySelector('#system-dialog-cancel').click();
  });
});
