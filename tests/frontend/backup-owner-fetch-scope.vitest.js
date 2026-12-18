import { describe, expect, it, vi } from 'vitest';
import { installScopedFetch } from '../../public/app/core/browser-compatibility.js';
import { apiPathForTerrarium } from '../../public/app/features/terrarium-manager/index.js';

describe('C07/C09 actual installation-wide request construction', () => {
  it('keeps exact lifecycle, secret-download, destination, delivery, and cancellation URLs unchanged across enclosure changes', async () => {
    const fetch = vi.fn(async () => ({ ok: true }));
    const browser = { fetch };
    const ctx = { state: { activeTerrarium: 'arbitrary-first' }, deps: { apiPathForTerrarium } };
    installScopedFetch(ctx, browser);
    const id = encodeURIComponent('04674a69-e99f-4eb9-af90-2e552e8f2130');
    const sourceId = '04674a69-e99f-4eb9-af90-2e552e8f2131';
    const sourceHash = 'a'.repeat(64);
    const destinationHash = 'b'.repeat(64);
    const deliveryBody = JSON.stringify({ destination_id: 'registered-archive', config_revision: destinationHash,
      source_job_id: sourceId, sha256: sourceHash, bytes: 2048,
      idempotency_key: '14674a69-e99f-4eb9-af90-2e552e8f2132',
      risk_acknowledgement: { accepted: true, condition: 'unknown' } });
    const routes = [
      ...['preview', 'apply', 'reconcile', 'sensor-preview'].map(action =>
        [`/api/backup/retention/${action}`, { method: 'POST' }]),
      ['/api/backup/keys/status', undefined],
      ['/api/backup/keys/confirm', { method: 'POST' }],
      ['/api/backup/keys/operations', { method: 'POST' }],
      [`/api/backup/keys/exports/${id}/download`, { method: 'POST' }],
      ['/api/backup/destinations', undefined],
      [`/api/backup/destinations?source_job_id=${sourceId}&sha256=${sourceHash}&bytes=2048`, undefined],
      ['/api/backup/deliveries', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: deliveryBody }],
      [`/api/backup/deliveries/${id}`, undefined],
      [`/api/backup/deliveries/${id}/cancel`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }]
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
    expect(apiPathForTerrarium('/api/config', 'a-second-zone')).toBe('/api/config?terrarium=a-second-zone');
  });
});
