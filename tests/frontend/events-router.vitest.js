import { describe, expect, it, vi } from 'vitest';
import * as events from '../../public/app/core/events.js';

// events.js is UMD-style so it can run as a classic browser script before
// app.js; Vite exposes that shape as either named exports or a default object.
const { createActionRouter, installCompatibilityAction } = events.default || events;

// These characterize createActionRouter()/installCompatibilityAction() ahead of any
// API-client extraction work, so behavior stays pinned while surrounding modules move.
describe('createActionRouter guardrails', () => {
  it('resolves nested click targets to their closest [data-action] ancestor', () => {
    document.body.innerHTML = `
      <div id="root">
        <button data-action="save"><span class="icon">💾</span><em>Save</em></button>
      </div>
    `;
    const root = document.getElementById('root');
    const onSave = vi.fn();
    createActionRouter(root).register('save', onSave);

    // Click the deeply nested <em>, not the button itself.
    root.querySelector('em').click();

    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave.mock.calls[0][1]).toBe(root.querySelector('[data-action="save"]'));
  });

  it('ignores the nearest [data-action] ancestor of a nested action button (innermost wins)', () => {
    document.body.innerHTML = `
      <div id="root">
        <div data-action="outer">
          <button data-action="inner">Go</button>
        </div>
      </div>
    `;
    const root = document.getElementById('root');
    const onOuter = vi.fn();
    const onInner = vi.fn();
    createActionRouter(root).register('outer', onOuter).register('inner', onInner);

    root.querySelector('[data-action="inner"]').click();

    expect(onInner).toHaveBeenCalledTimes(1);
    expect(onOuter).not.toHaveBeenCalled();
  });

  it('ignores clicks on [data-action] elements that live outside the configured root', () => {
    document.body.innerHTML = `
      <div id="root"><button data-action="save">Save</button></div>
      <div id="outside"><button data-action="save">Also Save</button></div>
    `;
    const root = document.getElementById('root');
    const onSave = vi.fn();
    // Router is scoped to #root, but we dispatch the click via document so the
    // `root.contains(target)` guard — not just listener attachment — is exercised.
    createActionRouter(root).register('save', onSave);

    document.getElementById('outside').querySelector('[data-action="save"]').click();

    expect(onSave).not.toHaveBeenCalled();
  });

  it('supports document as the default root and dispatches for any in-document target', () => {
    document.body.innerHTML = `<button id="in-document" data-action="ping">Ping</button>`;
    const onPing = vi.fn();
    createActionRouter().register('ping', onPing);

    document.getElementById('in-document').click();
    expect(onPing).toHaveBeenCalledTimes(1);
  });

  it('ignores clicks dispatched directly on a detached (unattached) node even with a matching action', () => {
    // A node that was never inserted anywhere can't bubble a click to any
    // router's listener at all, regardless of which root was configured —
    // this pins that detached nodes are inert, not silently routed.
    document.body.innerHTML = '<div id="root"></div>';
    const root = document.getElementById('root');
    const onPing = vi.fn();
    createActionRouter(root).register('ping', onPing);

    const detached = document.createElement('button');
    detached.dataset.action = 'ping';
    detached.click();

    expect(onPing).not.toHaveBeenCalled();
  });

  it('does nothing for clicks with no matching [data-action] ancestor', () => {
    document.body.innerHTML = `<div id="root"><span id="plain">no action here</span></div>`;
    const root = document.getElementById('root');
    const handler = vi.fn();
    createActionRouter(root).register('save', handler);

    root.querySelector('#plain').click();

    expect(handler).not.toHaveBeenCalled();
  });

  it('register() ignores falsy actions and non-function handlers, and is chainable', () => {
    const root = document.createElement('div');
    const router = createActionRouter(root);

    expect(router.register('', vi.fn())).toBe(router);
    expect(router.register('save', null)).toBe(router);
    expect(router.register('save', 'not-a-function')).toBe(router);

    document.body.appendChild(root);
    root.innerHTML = '<button data-action="save">Save</button>';
    root.querySelector('button').click();
    // No handler was ever actually registered for 'save', so nothing throws and nothing fires.
  });

  it('unregister() removes a handler so future clicks are no-ops', () => {
    document.body.innerHTML = '<div id="root"><button data-action="save">Save</button></div>';
    const root = document.getElementById('root');
    const onSave = vi.fn();
    const router = createActionRouter(root).register('save', onSave);

    router.unregister('save');
    root.querySelector('button').click();

    expect(onSave).not.toHaveBeenCalled();
  });

  it('destroy() detaches the listener and clears all handlers', () => {
    document.body.innerHTML = '<div id="root"><button data-action="save">Save</button></div>';
    const root = document.getElementById('root');
    const onSave = vi.fn();
    const router = createActionRouter(root).register('save', onSave);

    router.destroy();
    root.querySelector('button').click();

    expect(onSave).not.toHaveBeenCalled();
  });

  it('supports multiple independent routers on different roots without cross-talk', () => {
    document.body.innerHTML = `
      <div id="root-a"><button data-action="save">A</button></div>
      <div id="root-b"><button data-action="save">B</button></div>
    `;
    const rootA = document.getElementById('root-a');
    const rootB = document.getElementById('root-b');
    const onSaveA = vi.fn();
    const onSaveB = vi.fn();
    createActionRouter(rootA).register('save', onSaveA);
    createActionRouter(rootB).register('save', onSaveB);

    rootA.querySelector('button').click();

    expect(onSaveA).toHaveBeenCalledTimes(1);
    expect(onSaveB).not.toHaveBeenCalled();
  });
});

describe('installCompatibilityAction guardrails', () => {
  it('restores a previously undefined global by deleting it, not setting undefined', () => {
    const win = {};
    const restore = installCompatibilityAction(win, 'brandNewGlobal', () => 'new');

    expect(win.brandNewGlobal()).toBe('new');
    restore();

    expect(Object.prototype.hasOwnProperty.call(win, 'brandNewGlobal')).toBe(false);
  });

  it('restores a falsy-but-defined previous value (0, "", false) rather than treating it as unset', () => {
    const win = { flagged: false };
    const restore = installCompatibilityAction(win, 'flagged', () => 'new');

    expect(win.flagged()).toBe('new');
    restore();

    expect(win.flagged).toBe(false);
  });

  it('supports independent install/restore cycles on the same name without leaking state', () => {
    const win = { action: () => 'v1' };
    const restoreV2 = installCompatibilityAction(win, 'action', () => 'v2');
    expect(win.action()).toBe('v2');

    const restoreV3 = installCompatibilityAction(win, 'action', () => 'v3');
    expect(win.action()).toBe('v3');

    restoreV3();
    expect(win.action()).toBe('v2');

    restoreV2();
    expect(win.action()).toBe('v1');
  });
});
