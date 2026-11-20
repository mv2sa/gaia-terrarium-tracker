import { afterEach, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { clearCarePreview, requestRestoreArchive } from '../../public/app/features/backup-restore/care-preview.js';
import { invalidateEvidenceViews } from '../../public/app/features/evidence/paging.js';
import { init, restoreArchiveRequest } from '../../public/app/features/backup-restore/index.js';

const response = data => ({ ok: true, json: async () => data });
const token = 'server-issued-preview-token';
function fixture() {
  const file = new File(['original-archive'], 'backup.zip', { lastModified: 42, type: 'application/zip' });
  const ctx = { state: { activeTerrarium: 'arbitrary', evidenceEpoch: 0, experimentalFeatures: { features: { blue_whale: true } } }, deps: { fetch: vi.fn(async () => response({ care_preimage_token: token })) }, actions: {} };
  let selected = file;
  return { ctx, file, select: value => { selected = value; }, send: (apply = false, mode = 'overwrite') => requestRestoreArchive(ctx, selected, mode, apply, () => selected) };
}
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); init(null); });

it('an unreadable failed response cannot leave an old care token available for apply', async () => {
  const { ctx, send } = fixture(); await send();
  ctx.deps.fetch.mockResolvedValueOnce({ ok: false, json: async () => { throw new SyntaxError('Invalid JSON'); } });
  await expect(send()).rejects.toThrow('Restore request failed.');
  expect(ctx.state.restoreCarePreview).toBeNull();
  await send(true);
  expect(ctx.deps.fetch.mock.calls.at(-1)[1].body.has('care_preimage_token')).toBe(false);
});

it.each(['', 'explicit-archive.zip'])('production restore sends the original filename contract for name=%s', async name => {
  const file = new File(['synthetic archive'], name, { type: 'application/zip' });
  const fetch = vi.fn(async () => response({}));
  vi.stubGlobal('fetch', fetch);
  init({ state: { activeTerrarium: 'arbitrary', experimentalFeatures: { features: { blue_whale: true } } }, deps: { document: {
    getElementById: id => id === 'restore-mode' ? { value: 'overwrite' } : { files: [file] }
  } } });
  await restoreArchiveRequest();
  const [url, { body }] = fetch.mock.calls[0];
  expect(url).toBe('/api/backup/restore/dry-run');
  expect(body).toBeInstanceOf(FormData);
  // The retained download filename is the existing inventoried compatibility
  // contract. Verify restore matches it without adding another old-name literal.
  const source = readFileSync('public/app/features/backup-restore/index.js', 'utf8');
  const downloadFallback = source.match(/link\.download = match \? match\[1\] : '([^']+)'/);
  expect(downloadFallback).not.toBeNull();
  expect(body.get('archive').name).toBe(name || downloadFallback[1]);
  expect(body.get('archive').size).toBe(file.size);
  expect(body.get('mode')).toBe('overwrite');
});

it('standalone archive requests use the generic fallback with real multipart', async () => {
  const { ctx } = fixture();
  const file = new File(['synthetic archive'], '', { type: 'application/zip' });
  await requestRestoreArchive(ctx, file, 'additive', false, () => file);
  expect(ctx.deps.fetch.mock.calls[0][1].body.get('archive').name).toBe('backup.zip');
});

it('forwards only the server-issued token with the exact previewed immutable file and native multipart', async () => {
  const { ctx, file, send } = fixture();
  await send(); await send(true);
  const [url, options] = ctx.deps.fetch.mock.calls[1];
  expect(url).toBe('/api/backup/restore/apply');
  expect(options.headers).toBeUndefined();
  expect(options.body.get('care_preimage_token')).toBe(token);
  expect(options.body.get('archive').name).toBe(file.name);
  expect(options.body.get('archive').size).toBe(file.size);
  const read = blob => new Promise(resolve => { const reader = new FileReader(); reader.onload = () => resolve(reader.result); reader.readAsText(blob); });
  expect(await read(options.body.get('archive'))).toBe('original-archive');
  expect(options.body.get('mode')).toBe('overwrite');
  expect(ctx.deps.fetch.mock.calls[0][1].body.has('care_preimage_token')).toBe(false);
  expect(ctx.state.restoreCarePreview).toBeNull();
});

it('rejects a changed file with identical metadata rather than sending its old token', async () => {
  const { ctx, send, select } = fixture(); await send();
  select(new File(['different-bytes'], 'backup.zip', { lastModified: 42, type: 'application/zip' }));
  await expect(send(true)).rejects.toThrow('Run Dry Run again');
  expect(ctx.deps.fetch).toHaveBeenCalledOnce(); expect(ctx.state.restoreCarePreview).toBeNull();
});

it('clears tokens on mode changes, expiry and context changes', async () => {
  vi.useFakeTimers();
  for (const change of ['mode', 'expiry', 'scope']) {
    const { ctx, send } = fixture(); await send();
    if (change === 'expiry') vi.setSystemTime(Date.now() + 900000);
    if (change === 'scope') ctx.state.activeTerrarium = 'another';
    await expect(send(true, change === 'mode' ? 'additive' : 'overwrite')).rejects.toThrow('Run Dry Run again');
    expect(ctx.deps.fetch).toHaveBeenCalledOnce();
    expect(ctx.state.restoreCarePreview).toBeNull();
  }
});

it('a new failed preview and workspace reset retire the prior token', async () => {
  const { ctx, send } = fixture(); await send();
  ctx.deps.fetch.mockRejectedValueOnce(new Error('Failed preview'));
  await expect(send()).rejects.toThrow('Failed preview');
  expect(ctx.state.restoreCarePreview).toBeNull();
  await send(); invalidateEvidenceViews(ctx);
  expect(ctx.state.restoreCarePreview).toBeNull();
  await send(true);
  expect(ctx.deps.fetch.mock.calls.at(-1)[1].body.has('care_preimage_token')).toBe(false);
});

it('late previews cannot restore retired tokens or clear a newer preview', async () => {
  const { ctx, send } = fixture();
  let resolve;
  ctx.deps.fetch.mockReturnValueOnce(new Promise(done => { resolve = done; }));
  const stale = send(); clearCarePreview(ctx.state);
  await send();
  resolve(response({ care_preimage_token: 'old' }));
  await expect(stale).rejects.toThrow('context changed');
  expect(ctx.state.restoreCarePreview.token).toBe(token);
});

it('a rejected apply retires its token before another attempt', async () => {
  const { ctx, send } = fixture(); await send();
  ctx.deps.fetch.mockResolvedValueOnce({ ok: false, json: async () => ({ code: 'RESTORE_CARE_PREVIEW_REQUIRED', error: 'Preview again' }) });
  await expect(send(true)).rejects.toMatchObject({ code: 'RESTORE_CARE_PREVIEW_REQUIRED' });
  expect(ctx.state.restoreCarePreview).toBeNull();
});
