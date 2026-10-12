import { describe, expect, it, vi } from 'vitest';
import { moduleSmoke } from '../../public/app/core/module-smoke.js';
import * as events from '../../public/app/core/events.js';

// events.js intentionally supports classic script + CommonJS + Vite interop.
const { createActionRouter, installCompatibilityAction } = events.default || events;

describe('frontend module tooling smoke', () => {
  it('imports and covers native source modules through Vite/Vitest', () => {
    expect(moduleSmoke(' gecko ')).toBe('esm:gecko');
    expect(moduleSmoke('')).toBe('esm:terrarium');
  });

  it('routes data-action clicks through a delegated router', () => {
    document.body.innerHTML = '<div id="root"><button data-action="save">Save</button><button data-action="skip">Skip</button></div>';
    const root = document.getElementById('root');
    const onSave = vi.fn();
    const router = createActionRouter(root).register('save', onSave);

    root.querySelector('[data-action="save"]').click();
    root.querySelector('[data-action="skip"]').click();

    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave.mock.calls[0][1]).toBe(root.querySelector('[data-action="save"]'));

    router.unregister('save');
    root.querySelector('[data-action="save"]').click();
    expect(onSave).toHaveBeenCalledTimes(1);

    router.destroy();
  });

  it('installs and restores compatibility globals for inline-handler migration', () => {
    const win = { existing: () => 'old' };
    const replacement = () => 'new';
    const restoreExisting = installCompatibilityAction(win, 'existing', replacement);
    expect(win.existing()).toBe('new');
    restoreExisting();
    expect(win.existing()).toBe('old');

    const restoreNew = installCompatibilityAction(win, 'temporary', replacement);
    expect(win.temporary()).toBe('new');
    restoreNew();
    expect(Object.prototype.hasOwnProperty.call(win, 'temporary')).toBe(false);
  });
});
