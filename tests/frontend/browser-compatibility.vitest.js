import { describe, expect, it, vi } from 'vitest';
import { BRIDGED_INLINE_GLOBAL_NAMES, init, installScopedFetch } from '../../public/app/core/browser-compatibility.js';

describe('browser compatibility lifecycle module', () => {
  it('scopes bare API string fetches through the shared app context', async () => {
    const rawFetch = vi.fn(input => Promise.resolve(input));
    const windowObj = { fetch: rawFetch };
    const ctx = {
      state: { activeTerrarium: 'gaia' },
      deps: {
        apiPathForTerrarium: (input, terrarium) => `${input}?terrarium=${terrarium}`
      }
    };

    installScopedFetch(ctx, windowObj);
    await windowObj.fetch('/api/config');
    await windowObj.fetch('https://example.test/api/config');

    expect(rawFetch.mock.calls).toEqual([
      ['/api/config?terrarium=gaia', undefined],
      ['https://example.test/api/config', undefined]
    ]);
  });

  it('leaves install-wide endpoints unscoped so the transport matches their semantics', async () => {
    // /api/vision/status describes the INSTALLATION, not one enclosure. The server ignores a
    // terrarium parameter, so appending one would imply a per-enclosure answer that does not exist.
    // /api/vision/camera-status is the same shape of endpoint: it reports every camera-bearing
    // enclosure's frame freshness in one call.
    const rawFetch = vi.fn(input => Promise.resolve(input));
    const windowObj = { fetch: rawFetch };
    const ctx = {
      state: { activeTerrarium: 'gaia' },
      deps: {
        apiPathForTerrarium: (input, terrarium) => `${input}?terrarium=${terrarium}`
      }
    };

    installScopedFetch(ctx, windowObj);
    await windowObj.fetch('/api/sensors/map');
    await windowObj.fetch('/api/sensors/map/cancel');
    await windowObj.fetch('/api/live-monitor-mode');
    await windowObj.fetch('/api/experimental-features');
    await windowObj.fetch('/api/observations');

    expect(rawFetch.mock.calls).toEqual([
      ['/api/sensors/map', undefined],
      ['/api/sensors/map/cancel', undefined],
      ['/api/live-monitor-mode', undefined],
      ['/api/experimental-features', undefined],
      ['/api/observations?terrarium=gaia', undefined]
    ]);
  });

  it('installs only known inline-handler globals from ctx.actions', () => {
    const windowObj = {};
    const restoreFns = init({
      actions: {
        removeSensorProbe: () => 'sensor-probe',
        fetchData: () => 'data',
        startDemoModeFromOnboarding: () => 'demo',
        exitDemoMode: () => 'exit-demo',
        downloadBackupArchive: () => 'backup',
        dryRunRestoreArchive: () => 'dry-run',
        applyRestoreArchive: () => 'apply',
        notInline: () => 'ignored'
      }
    }, windowObj);

    expect(restoreFns).toHaveLength(7);
    expect(windowObj.removeSensorProbe()).toBe('sensor-probe');
    expect(windowObj.fetchData()).toBe('data');
    expect(windowObj.startDemoModeFromOnboarding()).toBe('demo');
    expect(windowObj.exitDemoMode()).toBe('exit-demo');
    expect(windowObj.downloadBackupArchive()).toBe('backup');
    expect(windowObj.dryRunRestoreArchive()).toBe('dry-run');
    expect(windowObj.applyRestoreArchive()).toBe('apply');
    expect(windowObj.notInline).toBeUndefined();
    expect(BRIDGED_INLINE_GLOBAL_NAMES).toContain('removeSensorProbe');
    expect(BRIDGED_INLINE_GLOBAL_NAMES).toContain('startDemoModeFromOnboarding');
    expect(BRIDGED_INLINE_GLOBAL_NAMES).toContain('exitDemoMode');
    expect(BRIDGED_INLINE_GLOBAL_NAMES).toContain('downloadBackupArchive');
    expect(BRIDGED_INLINE_GLOBAL_NAMES).toContain('dryRunRestoreArchive');
    expect(BRIDGED_INLINE_GLOBAL_NAMES).toContain('applyRestoreArchive');
    expect(init({ actions: {} }, undefined)).toEqual([]);
  });
});
