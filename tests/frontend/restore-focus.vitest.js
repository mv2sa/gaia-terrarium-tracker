import { describe, expect, it, vi } from 'vitest';
import { preserveRestoreFocus } from '../../public/app/features/backup-restore/restore-notice.js';
import { experimentalIdentityKey } from '../../public/app/core/experimental-access.js';

// A deterministic layout clock for cancellation between paint and settlement.
// Real keyboard focus, sticky bounds and native hit testing run in smoke.
function layout(row = '#backup-key-confirmation') {
  const job = { id: 'staged', sha256: 'a'.repeat(64), mode: 'overwrite' };
  const state = {
    stagedBackupRestore: { job, generation: 1 },
    auth: { role: 'owner' }, experimentalFeatures: { authorityVerified: true }
  };
  const ctx = { state };
  state.experimentalFeatures.identity = experimentalIdentityKey(ctx);
  const frames = new Set();
  const win = Object.assign(new EventTarget(), {
    requestAnimationFrame(fn) { frames.add(fn); return fn; },
    cancelAnimationFrame: fn => frames.delete(fn),
    getComputedStyle: () => ({ outlineWidth: '2px', outlineOffset: '2px', fontSize: '16px' }),
    localStorage: { getItem: () => JSON.stringify(job) },
    innerHeight: 844, innerWidth: 390, scrollBy: vi.fn()
  });
  const control = Object.assign(new EventTarget(), {
    isConnected: true, matches: selector => selector === ':enabled:focus-visible',
    closest: selector => selector.split(', ').includes(row) ? {} : null,
    contains: el => el === control
  });
  const doc = Object.assign(new EventTarget(), {
    defaultView: win, activeElement: control, hasFocus: () => true,
    elementFromPoint: () => control, querySelectorAll: () => []
  });
  control.ownerDocument = doc;
  const section = { ownerDocument: doc, contains: el => el === control, dataset: { experimentalState: 'recovery-only' } };
  let top = 420;
  control.getBoundingClientRect = () => ({ left: 40, right: 340, width: 300, height: 44, top, bottom: top + 44 });
  const tick = () => {
    const queue = [...frames];
    frames.clear();
    queue.forEach(fn => fn());
  };
  return {
    doc, control, win, state, section,
    start(before = 420, after = 1000) {
      top = before;
      preserveRestoreFocus(ctx, section);
      section.dataset.experimentalState = 'on';
      top = after;
      tick();
    },
    finish() {
      for (let frame = 0; frame < 100; frame++) tick();
      expect(frames.size).toBe(0);
    }
  };
}

describe('staged restore focus through recovery expansion', () => {
  it.each(['#backup-key-confirmation', '[data-existing-restore]', '.restore-audit-actions'])(
    'moves once for a displaced control in %s', row => {
      const f = layout(row);
      f.start();
      f.finish();
      expect(f.win.scrollBy).toHaveBeenCalledExactlyOnceWith({ top: 204, behavior: 'instant' });
    });

  it.each([
    ['departed focus', f => { f.doc.activeElement = {}; }],
    ['blur and immediate return', f => f.control.dispatchEvent(new Event('blur'))],
    ['disconnected', f => { f.control.isConnected = false; }],
    ['another actor', f => { f.state.auth.role = 'keeper'; }],
    ['authority withdrawn', f => { f.state.experimentalFeatures.authorityVerified = false; }],
    ['different workspace', f => { f.state.evidenceEpoch = 1; }],
    ['same archive, different request', f => { f.state.stagedBackupRestore.generation++; }],
    ['replaced model', f => { f.state.stagedBackupRestore = { ...f.state.stagedBackupRestore }; }],
    ['peer replacement', f => { f.win.localStorage.getItem = () => null; }],
    ['modal', f => {
      f.doc.querySelectorAll = selector => selector.includes('aria-modal') ? [{ isConnected: true, closest: () => null }] : [];
    }],
    ['gate closed', f => { f.section.dataset.experimentalState = 'recovery-only'; }],
    ['focus left window', f => f.win.dispatchEvent(new Event('blur'))],
    ['page cached', f => f.win.dispatchEvent(new Event('pagehide'))],
    ['scroll intent', f => f.doc.dispatchEvent(new Event('wheel'))],
    ['touch', f => f.doc.dispatchEvent(new Event('touchstart'))],
    ['pointer', f => f.doc.dispatchEvent(new Event('pointerdown'))],
    ['navigation', f => f.doc.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab' }))]
  ])('cancels rather than reclaiming a control after %s', (_reason, interrupt) => {
    const f = layout();
    f.start();
    interrupt(f);
    f.finish();
    expect(f.win.scrollBy).not.toHaveBeenCalled();
  });

  it.each([[1000, 1100], [400, 500]])('leaves unowned or already clear layout alone: %i to %i', (before, after) => {
    const f = layout();
    f.start(before, after);
    f.finish();
    expect(f.win.scrollBy).not.toHaveBeenCalled();
  });
});
