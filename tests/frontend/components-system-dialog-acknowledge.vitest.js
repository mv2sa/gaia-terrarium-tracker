import { afterEach, describe, expect, it, vi } from 'vitest';
import TerrariumUI from '../../public/components.js';

function loadComponents() {
  window.TerrariumUI = TerrariumUI;
  return TerrariumUI;
}

describe('shared system dialog acknowledgement gate (Evergreen EV-02)', () => {
  afterEach(() => vi.useRealTimers());

  it.each(['cancel', 'confirm', 'abort'])('announces only final dismissal after restoration: %s', async how => {
    const ui = loadComponents();
    const trigger = document.createElement('button');
    document.body.append(trigger);
    trigger.focus();
    const first = ui.showConfirmDialog({ message: 'First' });
    const modal = document.getElementById('system-dialog-modal');
    const observed = [];
    const closed = event => observed.push([event.bubbles, event.detail, modal.hidden,
      document.body.classList.contains('modal-open'), document.activeElement === trigger]);
    modal.addEventListener('system-dialog-closed', closed);
    try {
      const controller = new AbortController();
      const next = ui.showConfirmDialog({ message: 'Second', signal: controller.signal });
      await expect(first).resolves.toBe(false);
      expect(observed).toEqual([]);
      document.getElementById('system-dialog-cancel').focus();
      if (how === 'abort') controller.abort();
      else document.getElementById(`system-dialog-${how}`).click();
      await expect(next).resolves.toBe(how === 'confirm');
      controller.abort();
      expect(observed).toEqual([[false, undefined, true, false, true]]);
    } finally {
      modal.removeEventListener('system-dialog-closed', closed);
      trigger.remove();
    }
  });

  it('defers the final close signal if focus restoration opens another prompt', async () => {
    const ui = loadComponents();
    const trigger = document.createElement('button');
    document.body.append(trigger);
    trigger.focus();
    const first = ui.showConfirmDialog({ message: 'First' });
    const modal = document.getElementById('system-dialog-modal');
    const closed = vi.fn();
    modal.addEventListener('system-dialog-closed', closed);
    try {
      const cancel = document.getElementById('system-dialog-cancel');
      cancel.focus();
      let next;
      trigger.addEventListener('focus', () => { next = ui.showConfirmDialog({ message: 'Second' }); }, { once: true });
      cancel.click();
      await expect(first).resolves.toBe(false);
      expect(modal.hidden).toBe(false);
      expect(closed).not.toHaveBeenCalled();
      cancel.click();
      await expect(next).resolves.toBe(false);
      expect(closed).toHaveBeenCalledTimes(1);
    } finally {
      modal.removeEventListener('system-dialog-closed', closed);
      trigger.remove();
    }
  });

  it.each([
    ['plug acknowledgement', true, false, 'test-ack'],
    ['archived export review', true, true, 'system-dialog-message'],
    ['account confirmation', false, false, 'system-dialog-confirm']
  ])('owns focus and both Tab edges for %s', async (_, gated, scrollable, initial) => {
    vi.useFakeTimers();
    const trigger = document.createElement('button');
    document.body.append(trigger);
    trigger.focus();
    const result = loadComponents().showConfirmDialog({
      scrollable, acknowledge: gated ? { id: 'test-ack', label: 'I understand' } : null
    });
    const key = (key, shiftKey = false) => document.activeElement.dispatchEvent(
      new KeyboardEvent('keydown', { key, shiftKey, bubbles: true, cancelable: true }));
    try {
      vi.runOnlyPendingTimers();
      expect(document.activeElement.id).toBe(initial);
      const first = document.getElementById(gated ? initial : 'system-dialog-cancel');
      first.focus();
      key('Tab', true);
      expect(document.activeElement.id).toBe(gated ? 'system-dialog-cancel' : 'system-dialog-confirm');
      key('Tab');
      expect(document.activeElement).toBe(first);
      if (gated) document.getElementById('test-ack').click();
      key('Tab', true);
      expect(document.activeElement.id).toBe('system-dialog-confirm');
      key('Escape');
      await expect(result).resolves.toBe(false);
      expect(document.activeElement).toBe(trigger);
    } finally {
      document.getElementById('system-dialog-cancel').click();
      trigger.remove();
    }
  });

  it.each(['hidden', 'inert', 'detached', 'disabled', 'display'])('retires the prior gate and skips restoration: %s', async state => {
    const ui = loadComponents();
    const parent = document.createElement('div');
    const trigger = document.createElement('button');
    parent.append(trigger);
    document.body.append(parent);
    try {
      trigger.focus();
      const old = ui.showConfirmDialog({ acknowledge: { label: 'Old recipient' } });
      const gate = document.querySelector('.system-dialog-acknowledge input');
      const abort = new AbortController();
      const current = ui.showConfirmDialog({ signal: abort.signal, acknowledge: { label: 'New recipient' } });
      await expect(old).resolves.toBe(false);
      gate.click();
      expect(document.getElementById('system-dialog-confirm').disabled).toBe(true);
      document.getElementById('system-dialog-cancel').focus();
      if (state === 'detached') parent.remove();
      else if (state === 'disabled') trigger.disabled = true;
      else if (state === 'display') parent.style.display = 'none';
      else parent.setAttribute(state, '');
      abort.abort();
      await expect(current).resolves.toBe(false);
      expect(document.activeElement === trigger).toBe(false);
    } finally {
      parent.remove();
    }
  });

  it.each(['restore', 'action', 'fitted'])('starts a reused %s review at the beginning without a fixed height deduction', async kind => {
    vi.useFakeTimers();
    const ui = loadComponents();
    const opener = document.createElement('button');
    document.body.append(opener);
    opener.focus();
    const options = { message: 'Check the archive before applying.', scrollable: true,
      actionReview: kind !== 'restore', fitReview: kind === 'fitted' };
    const old = ui.showConfirmDialog(options);
    const card = document.querySelector('.system-dialog-card');
    document.getElementById('system-dialog-cancel').focus();
    card.scrollTop = 45;
    document.getElementById('system-dialog-message').scrollTop = 120;
    const current = ui.showConfirmDialog(options);
    await expect(old).resolves.toBe(false);
    try {
      vi.runOnlyPendingTimers();
      const review = document.getElementById('system-dialog-message');
      expect(document.activeElement).toBe(review);
      expect(review.style.maxBlockSize).toBe('');
      expect([card.scrollTop, review.scrollTop]).toEqual([0, 0]);
      expect(card.classList.contains('scroll-review')).toBe(kind === 'restore');
      expect(review.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true }))).toBe(false);
    } finally {
      document.getElementById('system-dialog-cancel').click();
      opener.remove();
    }
    await expect(current).resolves.toBe(false);
  });

  it('keeps a deliberate move to Cancel after a fresh review opens', async () => {
    vi.useFakeTimers();
    const opener = document.createElement('button');
    document.body.append(opener);
    opener.focus();
    const decision = loadComponents().showConfirmDialog({ scrollable: true, message: 'Review this change.' });
    const cancel = document.getElementById('system-dialog-cancel');
    try {
      cancel.focus();
      vi.runOnlyPendingTimers();
      expect(document.activeElement).toBe(cancel);
      cancel.click();
      await expect(decision).resolves.toBe(false);
      expect(document.activeElement).toBe(opener);
    } finally {
      cancel.click();
      opener.remove();
    }
  });

  it('isolates replaced review gates and cancels scheduled focus on abort', async () => {
    vi.useFakeTimers();
    const ui = loadComponents();
    const controller = new AbortController();
    const options = { scrollable: true, fitReview: true, acknowledge: { label: 'I understand' } };
    const prior = ui.showConfirmDialog(options);
    const old = document.querySelector('.system-dialog-acknowledge input');
    const next = ui.showConfirmDialog({ ...options, signal: controller.signal });
    await expect(prior).resolves.toBe(false);
    expect(old.isConnected).toBe(false);
    old.checked = true;
    old.dispatchEvent(new Event('change'));
    const enabled = !document.getElementById('system-dialog-confirm').disabled;
    controller.abort();
    await expect(next).resolves.toBe(false);
    const peer = document.createElement('button');
    document.body.append(peer);
    peer.focus();
    vi.runOnlyPendingTimers();
    expect(document.activeElement).toBe(peer);
    peer.remove();
    expect(enabled).toBe(false);
  });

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
