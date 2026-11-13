import { describe, expect, it, vi } from 'vitest';
import { installScopedFetch } from '../../public/app/core/browser-compatibility.js';
import { apiPathForTerrarium } from '../../public/app/features/terrarium-manager/index.js';

describe('C07 actual installation-wide request construction', () => {
  it('keeps exact lifecycle and secret download URLs unchanged across enclosure changes', async () => {
    const fetch = vi.fn(async () => ({ ok: true }));
    const browser = { fetch };
    const ctx = { state: { activeTerrarium: 'arbitrary-first' }, deps: { apiPathForTerrarium } };
    installScopedFetch(ctx, browser);
    const id = encodeURIComponent('04674a69-e99f-4eb9-af90-2e552e8f2130');
    const routes = [
      ['/api/backup/keys/status', undefined],
      ['/api/backup/keys/confirm', { method: 'POST' }],
      ['/api/backup/keys/operations', { method: 'POST' }],
      [`/api/backup/keys/exports/${id}/download`, { method: 'POST' }]
    ];
    for (const terrarium of ['arbitrary-first', 'a-second-zone', null]) {
      ctx.state.activeTerrarium = terrarium;
      for (const [url, options] of routes) {
        expect(apiPathForTerrarium(url, terrarium)).toBe(url);
        await browser.fetch(url, options);
        expect(fetch).toHaveBeenLastCalledWith(url, options);
      }
    }
    expect(ctx.state.pendingBrowserWrites).toBe(0);
    expect(apiPathForTerrarium('/api/config', 'a-second-zone')).toContain('terrarium=a-second-zone');
  });
});
