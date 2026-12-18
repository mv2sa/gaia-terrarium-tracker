import { describe, expect, it, vi } from 'vitest';
import { lastLoadedFetchMock, loadApp, loadAppModules } from './helpers/load-app.js';
let downloadBackupArchive;
let dryRunRestoreArchive;
let restoreArchiveRequest;
let showRestoreAuditActions;

async function boot(search = '') {
  const app = await loadApp(search, { experimental: 'blue_whale' });
  ({ downloadBackupArchive, dryRunRestoreArchive, restoreArchiveRequest, showRestoreAuditActions } = await loadAppModules());
  return app;
}
describe('public app data protection helpers', () => {
  it('injects the active terrarium into global fetch calls for /api/* while exempting registry and pre-scoped requests', async () => {
    // `activeTerrarium` is derived synchronously from the URL at module load
    // (`let activeTerrarium = getTerrariumIdFromUrl();`), so `?terrarium=gaia`
    // makes it deterministic without waiting on any async bootstrap fetch.
    await boot('?terrarium=gaia');
    const fetchMock = lastLoadedFetchMock;

    // window.fetch now refers to app.js's wrapper (it reassigns window.fetch at
    // module load), while fetchMock is the underlying vi.fn it delegates to.
    fetchMock.mockClear();

    await window.fetch('/api/data');
    expect(fetchMock).toHaveBeenLastCalledWith('/api/data?terrarium=gaia', undefined);

    await window.fetch('/api/terrariums');
    // Registry endpoint must never be terrarium-scoped, even with an active terrarium set.
    expect(fetchMock).toHaveBeenLastCalledWith('/api/terrariums', undefined);

    await window.fetch('/api/backup/export/jobs', { method: 'POST' });
    // Backup and restore are global data-protection operations, not per-terrarium reads.
    expect(fetchMock).toHaveBeenLastCalledWith('/api/backup/export/jobs', { method: 'POST' });

    await window.fetch('/api/demo/observations');
    // Demo fixture endpoints resolve outside the real terrarium registry and must stay unscoped.
    expect(fetchMock).toHaveBeenLastCalledWith('/api/demo/observations', undefined);

    await window.fetch('/api/demo', { method: 'DELETE' });
    // Bare demo workspace mutation endpoint must also remain unscoped.
    expect(fetchMock).toHaveBeenLastCalledWith('/api/demo', { method: 'DELETE' });

    await window.fetch('/api/config?terrarium=explicit');
    // A pre-existing terrarium param must not be duplicated/overwritten.
    expect(fetchMock).toHaveBeenLastCalledWith('/api/config?terrarium=explicit', undefined);

    await window.fetch('/assets/app.js');
    // Non-API paths must pass through untouched.
    expect(fetchMock).toHaveBeenLastCalledWith('/assets/app.js', undefined);

    // Non-string input (e.g. a Request object) must be passed through as-is,
    // never coerced or mutated by the wrapper.
    const requestLike = { url: '/api/data' };
    const init = { method: 'POST' };
    await window.fetch(requestLike, init);
    expect(fetchMock).toHaveBeenLastCalledWith(requestLike, init);
  });

  it('does not follow a competing job in the legacy download surface', async () => {
    await boot('?terrarium=gaia');
    document.body.innerHTML += '<button id="btn-download-backup">Download</button><pre id="restore-preview-output"></pre>';
    lastLoadedFetchMock.mockResolvedValueOnce({ ok: false, status: 409, json: async () => ({ active_job_id: 'another' }) });
    await downloadBackupArchive();
    expect(lastLoadedFetchMock).toHaveBeenCalledTimes(1);
    expect(document.getElementById('restore-preview-output').textContent).toContain('Another backup is running');
  });

  it('never retries a failed integrity check as an unverified legacy download', async () => {
    await boot('?terrarium=gaia');
    document.body.innerHTML += '<button id="btn-download-backup">Download</button><pre id="restore-preview-output"></pre>';
    const click = vi.spyOn(window.HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const digest = Buffer.from(Array.from({ length: 32 }, (_, i) => i));
    lastLoadedFetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({
      job_id: 'job-1', status: 'ready', sha256: digest.toString('hex'), bytes: { archive: 1024 }
    }) }).mockRejectedValueOnce(new TypeError('Synthetic integrity failure'));
    try {
      await downloadBackupArchive();
      expect(lastLoadedFetchMock).toHaveBeenCalledTimes(2);
      expect(lastLoadedFetchMock.mock.calls[1][1].integrity).toBe(`sha256-${digest.toString('base64')}`);
      expect(click).not.toHaveBeenCalled();
      expect(document.getElementById('restore-preview-output').textContent).toContain('could not be verified');
    } finally { click.mockRestore(); }
  });

  it('starts and polls backup export jobs before downloading the ready archive', async () => {
    const app = await boot('?terrarium=gaia');
    const fetchMock = lastLoadedFetchMock;
    document.body.innerHTML += `
      <button id="btn-download-backup">Download Backup</button>
      <pre id="restore-preview-output"></pre>
    `;
    const blob = new Blob([new Uint8Array(1024)], { type: 'application/zip' });
    const sha256 = 'b'.repeat(64);
    const originalCreateObjectUrl = URL.createObjectURL;
    const originalRevokeObjectUrl = URL.revokeObjectURL;
    const originalClick = window.HTMLAnchorElement.prototype.click;
    URL.createObjectURL = vi.fn(() => 'blob:backup');
    URL.revokeObjectURL = vi.fn();
    window.HTMLAnchorElement.prototype.click = vi.fn();
    const timerSpy = vi.spyOn(global, 'setTimeout').mockImplementation(callback => {
      callback();
      return 1;
    });
    fetchMock
      .mockResolvedValueOnce({
        ok: true,
        status: 202,
        json: () => Promise.resolve({
          job_id: 'job-1',
          status: 'queued',
          phase: 'queued',
          counts: { files_processed: 0, files_total: 0 },
          bytes: { processed: 0, total: 0, archive: 0 },
          excluded_roots: []
        })
      })
      .mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({
          job_id: 'job-1',
          status: 'running',
          phase: 'hashing',
          counts: { files_processed: 1, files_total: 2 },
          bytes: { processed: 512, total: 2048, archive: 0 },
          current_item: '/home/keeper/private.txt',
          excluded_roots: [{ root: 'setup-token.txt', reason: 'auth-safety-checklist-state' }],
          elapsed_ms: 100
        })
      })
      .mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({
          job_id: 'job-1',
          status: 'ready',
          phase: 'ready',
          sha256,
          counts: { files_processed: 2, files_total: 2 },
          bytes: { processed: 2048, total: 2048, archive: 1024 },
          excluded_roots: [{ root: 'setup-token.txt', reason: 'auth-safety-checklist-state' }],
          elapsed_ms: 200
        })
      })
      .mockResolvedValueOnce({
        ok: true,
        blob: () => Promise.resolve(blob),
        headers: { get: name => name === 'x-backup-sha256' ? sha256 : 'attachment; filename="backup.zip"' }
      });

    try {
      await downloadBackupArchive();
    } finally {
      timerSpy.mockRestore();
      URL.createObjectURL = originalCreateObjectUrl;
      URL.revokeObjectURL = originalRevokeObjectUrl;
      window.HTMLAnchorElement.prototype.click = originalClick;
    }

    expect(fetchMock).toHaveBeenNthCalledWith(1, '/api/backup/export/jobs', { method: 'POST' });
    expect(fetchMock).toHaveBeenNthCalledWith(2, '/api/backup/export/jobs/job-1', undefined);
    expect(fetchMock).toHaveBeenNthCalledWith(3, '/api/backup/export/jobs/job-1', undefined);
    expect(fetchMock).toHaveBeenNthCalledWith(4, '/api/backup/export/jobs/job-1/download',
      expect.objectContaining({ integrity: `sha256-${Buffer.from(sha256, 'hex').toString('base64')}` }));
    const output = document.getElementById('restore-preview-output').textContent;
    expect(output).toContain('Status: Ready to download');
    expect(output).toContain('Phase: ready');
    expect(output).toContain('Files: 2 / 2');
    expect(output).toContain('Archive: 1 KB');
    expect(output).toContain('setup-token.txt (auth-safety-checklist-state)');
    expect(output).not.toContain('/home/keeper');
    expect(output).toContain('Download started.');
    expect(document.getElementById('btn-download-backup').disabled).toBe(false);
  });

  it('sends restore dry-run archives as multipart form data', async () => {
    const app = await boot('?terrarium=gaia');
    const file = new File(['zip-bytes'], 'backup.zip', { type: 'application/zip' });
    Object.defineProperty(document.getElementById('restore-archive-file'), 'files', {
      value: [file],
      configurable: true
    });
    const fetchMock = lastLoadedFetchMock;
    fetchMock.mockClear();
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ source: 'restore_dry_run' })
    });

    const data = await restoreArchiveRequest(false);

    expect(data.source).toBe('restore_dry_run');
    expect(fetchMock).toHaveBeenCalledWith('/api/backup/restore/dry-run', expect.objectContaining({
      method: 'POST',
      body: expect.any(FormData)
    }));
    const body = fetchMock.mock.calls[0][1].body;
    expect(body.get('archive').name).toBe('backup.zip');
    expect(body.get('mode')).toBe('additive');
    expect(fetchMock.mock.calls[0][1].headers).toBeUndefined();
  });

  it('shows immediate restore dry-run progress while upload is pending', async () => {
    const app = await boot('?terrarium=gaia');
    const file = new File(['zip-bytes'], 'large-backup.zip', { type: 'application/zip' });
    Object.defineProperty(document.getElementById('restore-archive-file'), 'files', {
      value: [file],
      configurable: true
    });
    const fetchMock = lastLoadedFetchMock;
    let resolveFetch;
    fetchMock.mockClear();
    fetchMock.mockImplementationOnce(() => new Promise(resolve => { resolveFetch = resolve; }));

    const promise = dryRunRestoreArchive();
    await Promise.resolve();

    const output = document.getElementById('restore-preview-output').textContent;
    expect(output).toContain('Restore dry-run progress');
    expect(output).toContain('Uploading backup ZIP');
    expect(output).toContain('large-backup.zip');
    expect(document.getElementById('btn-restore-dry-run')?.disabled).toBe(true);

    resolveFetch({
      ok: true,
      json: () => Promise.resolve({ source: 'restore_dry_run', archive: { entries: 1, files: 0 }, files: [], terrariums: [] })
    });
    await promise;
    expect(document.getElementById('btn-restore-dry-run')?.disabled).toBe(false);
  });

  it('shows a latest restored data action that updates the selected date', async () => {
    const app = await boot('?date=2026-01-01&tab=tab-settings&terrarium=gaia');

    showRestoreAuditActions({ view_latest_data_date: '2026-06-21' });
    const actions = document.getElementById('restore-audit-actions');
    const button = actions.querySelector('button');

    expect(actions.hidden).toBe(false);
    expect(button.textContent).toContain('View latest restored data (2026-06-21)');
    button.click();
    expect(document.getElementById('date-select').value).toBe('2026-06-21');
    expect(window.location.search).toContain('date=2026-06-21');
    expect(window.location.search).toContain('tab=tab-timeline');
  });

});
