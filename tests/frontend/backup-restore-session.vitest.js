import { describe, expect, it, vi } from 'vitest';
import { createRestoreJobClient, readRestorePointer, writeRestorePointer, summarizeRestoreConflicts, validateRestoreApplyReceipt, SELECTIVE_RESTORE_STORAGE_KEY } from '../../public/app/features/backup-restore/restore-session.js';
import { captureRestoreMaterial, confirmStandaloneRestoreMaterial, wipeMaterialPayload } from '../../public/app/features/backup-restore/restore-material.js';
import { describeRestoreError } from '../../public/app/features/backup-restore/restore-copy.js';

const job = { id: '123e4567-e89b-42d3-a456-426614174000', sha256: 'a'.repeat(64) };
const ok = data => ({ ok: true, status: 200, json: async () => data });
const cryptoApi = { subtle: { digest: async () => new Uint8Array(32).buffer }, randomUUID: () => job.id };

describe('restore session', () => {
  it('tolerates inaccessible storage and rejects invalid continuity receipts', () => {
    const fail = () => { throw new Error('storage denied'); };
    const storage = { getItem: fail, setItem: fail, removeItem: fail };
    expect(readRestorePointer(storage)).toBeNull();
    expect(() => writeRestorePointer(storage, job)).not.toThrow();
    expect(() => writeRestorePointer(storage, null)).not.toThrow();
    const receipt = { success: true, job_id: job.id, archive_scope: 'keeper_continuity', additions: 1, no_ops: 0 };
    for (const value of [null, [], 'bad', { ...receipt, additions: -1 }, { ...receipt, no_ops: -1 }, { ...receipt, mode: 'overwrite' }]) {
      expect(validateRestoreApplyReceipt(value, job, 'additive')).toEqual({ valid: false });
    }
    expect(validateRestoreApplyReceipt({ job_id: job.id }, job, 'additive')).toEqual({ valid: false });
    expect(validateRestoreApplyReceipt({ success: true, job_id: job.id, mode: 'overwrite', files_written: [] }, job, 'additive')).toEqual({ valid: false });
  });
  it('normalizes abort and status transport and HTTP errors', async () => {
    const fetch = vi.fn().mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ ok: false, status: 500, json: vi.fn().mockRejectedValue(new Error('invalid')) });
    const client = createRestoreJobClient({ fetch });
    await expect(client.abort(job.id)).rejects.toMatchObject({ status: 0, safeCopy: true });
    await expect(client.status(job.id)).rejects.toMatchObject({ status: 500, safeCopy: true });
  });
  it('validates bound apply receipts without accepting ambiguous completion', () => {
    const check = (value, options) => validateRestoreApplyReceipt(value, job, 'additive', options);
    const strict = { allowContinuity: false };
    expect(check({})).toEqual({ valid: false });
    expect(check({ files_written: [] }, strict)).toEqual({ valid: false });
    expect(check({ success: true, job_id: job.id, mode: 'additive', files_written: [] }, strict)).toEqual({ valid: true, pending: false });
    expect(check({ files_written: [] })).toEqual({ valid: false });
    expect(check({ files_written: [], job_id: 'other' })).toEqual({ valid: false });
    expect(check({ files_written: [], mode: 'overwrite' })).toEqual({ valid: false });
    expect(check({ success: true, job_id: job.id, archive_scope: 'keeper_continuity', additions: 1, no_ops: 0 })).toEqual({ valid: true, pending: false });
    expect(check({ archive_scope: 'keeper_continuity', additions: -1, no_ops: 0 })).toEqual({ valid: false });
    expect(check({ persistence_warning: { code: 'RESTORE_APPLY_PERSIST_FAILED' } }, strict)).toEqual({ valid: false });
    expect(check({ completion_pending: true }, strict)).toEqual({ valid: false });
    expect(check({ success: true, job_id: job.id, mode: 'additive', files_written: [], completion_pending: true }, strict)).toEqual({ valid: true, pending: true });
    expect(check({ success: true, job_id: job.id, id: 'other', mode: 'additive', files_written: [] })).toEqual({ valid: false });
    expect(check({ success: true, job_id: job.id, mode: 'overwrite', archive_scope: 'keeper_continuity', additions: 1, no_ops: 0 })).toEqual({ valid: false });
    expect(check({ persistence_warning: 'bad' }, strict)).toEqual({ valid: false });
    expect(check({ persistence_warning: {}, completion_pending: false })).toEqual({ valid: false });
    expect(check({ completion_pending: 'yes' })).toEqual({ valid: false });
  });
  it('stores only a minimal validated pointer', () => {
    const storage = { setItem: vi.fn(), getItem: vi.fn(), removeItem: vi.fn() };
    writeRestorePointer(storage, { ...job, mode: 'overwrite', completion_pending: true, passphrase: 'secret', preview: { path: '/private' } });
    const [key, value] = storage.setItem.mock.calls[0];
    expect(key).toBe(SELECTIVE_RESTORE_STORAGE_KEY);
    expect(JSON.parse(value)).toEqual({ ...job, mode: 'overwrite', completion_pending: true });
    storage.getItem.mockReturnValue(value);
    expect(readRestorePointer(storage)).toEqual(JSON.parse(value));
  });
  it('uploads once and sends preview, apply, status and abort', async () => {
    const fetch = vi.fn().mockResolvedValue(ok(job));
    const client = createRestoreJobClient({ fetch });
    await client.upload(new File(['zip'], 'backup.zip'));
    expect(fetch.mock.calls[0][1].body.get('archive').name).toBe('backup.zip');
    const material = { passphrase: ' secret ' };
    await client.preview(job, material);
    expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({ sha256: job.sha256, passphrase: ' secret ' });
    expect(material.passphrase).toBe('');
    await client.apply(job, 'additive', { recoveryFile: 'key' }, { completionOnly: true });
    expect(JSON.parse(fetch.mock.calls[2][1].body).mode).toBe('additive');
    expect(JSON.parse(fetch.mock.calls[2][1].body).completion_only).toBe(true);
    await client.status(job.id);
    await client.abort(job.id);
    expect(fetch.mock.calls.map(call => call[0])).toEqual(['/api/backup/restore/jobs',
      `/api/backup/restore/jobs/${job.id}/preview`, `/api/backup/restore/jobs/${job.id}/apply`,
      `/api/backup/restore/jobs/${job.id}`, `/api/backup/restore/jobs/${job.id}/abort`]);
  });
  it('clears secrets and normalizes failures', async () => {
    const client = createRestoreJobClient({ fetch: vi.fn().mockResolvedValue({ ok: false, status: 409, json: async () => ({ code: 'RESTORE_CONFLICT', recovery_required: true, job_id: job.id }) }) });
    const payload = { passphrase: 'secret' };
    await expect(client.apply(job, 'additive', payload, { conflictJobId: job.id })).rejects.toMatchObject({ code: 'RESTORE_CONFLICT', safeCopy: true, restoreConflict: true });
    expect(payload.passphrase).toBe('');
  });
  it('summarizes conflicts and file actions', () => {
    expect(summarizeRestoreConflicts({ archive_scope: 'selective', terrariums: [{ id: 'room', role: 'reference', action: 'conflict' }],
      files: [{ action: 'write' }, { action: 'replace_conflict' }], sensor_authority: {} })).toMatchObject({
      hasConflicts: true, terrariumConflicts: ['room'], roomReferenceConflicts: ['room'],
      fileConflictCount: 1, totalFiles: 2, writeCount: 1, replaceCount: 1, hasDormantAuthority: true
    });
    expect(summarizeRestoreConflicts({ terrariums: [{ id: 'fern', role_conflict: true }] }, { role_conflict_terrarium: 'other' }).roleConflicts).toEqual(['fern', 'other']);
  });
  it('rejects unreadable and non-object successful responses', async () => {
    const fetch = vi.fn().mockResolvedValueOnce({ ok: true, status: 200, json: async () => { throw new Error('invalid'); } })
      .mockResolvedValueOnce(ok([]));
    const client = createRestoreJobClient({ fetch });
    await expect(client.status(job.id)).rejects.toMatchObject({ unreadableSuccess: true, safeCopy: true });
    await expect(client.status(job.id)).rejects.toMatchObject({ unreadableSuccess: true, safeCopy: true });
  });
  it('projects real conflict responses without file paths', () => {
    const details = describeRestoreError({ status: 409 }, { code: 'RESTORE_CONFLICT', file_conflicts: ['notes/fern/config.json'] }).details;
    expect(summarizeRestoreConflicts({}, details)).toMatchObject({ hasConflicts: true, fileConflictCount: 1 });
    const role = describeRestoreError({ status: 409 }, { code: 'RESTORE_ROLE_CONFLICT' }).details;
    expect(summarizeRestoreConflicts({}, role)).toMatchObject({ hasConflicts: true, hasRoleConflict: true });
  });
});

describe('restore material', () => {
  it('rejects invalid recovery material, hashing failures, and unsupported sources', async () => {
    for (const recoveryFile of [null, { size: -1 }, { size: 1.5 }, { size: 8193 }]) {
      await expect(captureRestoreMaterial({ source: 'recovery-file', recoveryFile, cryptoApi })).rejects.toMatchObject({ safeCopy: true });
    }
    const oversized = new Uint8Array(8193).fill(1).buffer;
    await expect(captureRestoreMaterial({ source: 'recovery-file', recoveryFile: { size: 1, arrayBuffer: async () => oversized }, cryptoApi })).rejects.toThrow('8 KiB');
    expect(new Uint8Array(oversized).every(byte => byte === 0)).toBe(true);
    const file = () => ({ size: 1, arrayBuffer: async () => new Uint8Array([65]).buffer });
    await expect(captureRestoreMaterial({ source: 'recovery-file', recoveryFile: file(), cryptoApi: {} })).rejects.toThrow('hashing is unavailable');
    await expect(captureRestoreMaterial({ source: 'recovery-file', recoveryFile: file(), cryptoApi: { subtle: { digest: vi.fn().mockRejectedValue(new Error('failed')) } } })).rejects.toThrow('hashing failed');
    await expect(captureRestoreMaterial({ source: 'passphrase', passphrase: '' })).rejects.toThrow('exact backup passphrase');
    await expect(captureRestoreMaterial({ source: 'unknown' })).rejects.toThrow('supported restore material');
  });

  it('captures canonical managed selections and rejects changed selections', async () => {
    const selection = { mode: 'managed-key', modelId: job.id, keyId: job.id, fingerprint: job.sha256, expectedRevision: 3 };
    const result = await captureRestoreMaterial({ source: 'managed-key', managedChoice: { selection, generation: 2 }, cryptoApi });
    expect(result).toMatchObject({ payload: { managedKey: selection }, expectedRevision: 3, sourceSha256: '0'.repeat(64), summary: expect.stringContaining('generation 2') });
    await expect(captureRestoreMaterial({ source: 'managed-key', managedSelection: {} })).rejects.toThrow('selected managed key changed');
  });

  it('generates a v4 operation ID with secure random fallback and fails closed without randomness', async () => {
    const args = { jobId: job.id, sha256: job.sha256, sourceSha256: 'b'.repeat(64), phase: 'preview', password: 'owner', fetch: vi.fn().mockResolvedValue(ok({ grant: 'g', expiresAt: '2030-01-01' })) };
    for (const randomUUID of [undefined, () => 'invalid']) {
      const getRandomValues = vi.fn(bytes => bytes.fill(0));
      const result = await confirmStandaloneRestoreMaterial({ ...args, windowObj: { crypto: { randomUUID, getRandomValues } } });
      expect(result.request.opId).toBe('00000000-0000-4000-8000-000000000000');
      expect(getRandomValues).toHaveBeenCalledOnce();
    }
    await expect(confirmStandaloneRestoreMaterial({ ...args, windowObj: { crypto: {} } })).rejects.toThrow('randomness is unavailable');
    await expect(confirmStandaloneRestoreMaterial({ ...args, windowObj: { crypto: { getRandomValues: () => { throw new Error('failed'); } } } })).rejects.toThrow('randomness failed');
  });

  it('rejects invalid confirmation bindings, passwords and unavailable confirmation', async () => {
    const fetch = vi.fn();
    const args = { fetch, windowObj: { crypto: cryptoApi }, jobId: job.id, sha256: job.sha256, sourceSha256: 'b'.repeat(64), phase: 'preview', password: 'owner' };
    for (const invalid of [{ jobId: 'bad' }, { sha256: 'bad' }, { sourceSha256: 'bad' }, { phase: 'bad' }, { expectedRevision: -1 }, { expectedRevision: 1.5 }]) {
      await expect(confirmStandaloneRestoreMaterial({ ...args, ...invalid })).rejects.toThrow('Fresh Owner confirmation');
    }
    for (const password of ['', 'é'.repeat(513)]) {
      await expect(confirmStandaloneRestoreMaterial({ ...args, password })).rejects.toThrow('Owner password');
    }
    expect(fetch).not.toHaveBeenCalled();
    await expect(confirmStandaloneRestoreMaterial({ ...args, fetch: vi.fn().mockRejectedValue(new Error('offline')) })).rejects.toMatchObject({ status: 0, safeCopy: true });
    await expect(confirmStandaloneRestoreMaterial({ ...args, fetch: vi.fn().mockResolvedValue({ ok: false, status: 500, json: vi.fn().mockRejectedValue(new Error('invalid')) }) })).rejects.toMatchObject({ status: 500, safeCopy: true });
    for (const data of [{ grant: '', expiresAt: '2030-01-01' }, { grant: 'g'.repeat(129), expiresAt: '2030-01-01' }, { grant: 'g', expiresAt: 'bad' }]) {
      await expect(confirmStandaloneRestoreMaterial({ ...args, fetch: vi.fn().mockResolvedValue(ok(data)) })).rejects.toMatchObject({ status: 500, safeCopy: true });
    }
  });
  it('preserves whitespace, enforces the byte limit and wipes payload', async () => {
    const material = await captureRestoreMaterial({ source: 'passphrase', passphrase: ' pass ' });
    expect(material.payload.passphrase).toBe(' pass ');
    wipeMaterialPayload(material);
    expect(material.payload.passphrase).toBe('');
    await expect(captureRestoreMaterial({ source: 'passphrase', passphrase: 'é'.repeat(513) })).rejects.toThrow('1 KiB');
  });
  it('hashes exact recovery bytes and wipes the backing buffer including on invalid UTF-8', async () => {
    const raw = new Uint8Array([65, 66]).buffer;
    const file = { size: 2, arrayBuffer: async () => raw };
    const captured = await captureRestoreMaterial({ source: 'recovery-file', recoveryFile: file, cryptoApi });
    expect(captured.payload.recoveryFile).toBe('AB');
    expect([...new Uint8Array(raw)]).toEqual([0, 0]);
    const invalid = new Uint8Array([255]).buffer;
    await expect(captureRestoreMaterial({ source: 'recovery-file', recoveryFile: { size: 1, arrayBuffer: async () => invalid }, cryptoApi })).rejects.toThrow('UTF-8');
    expect([...new Uint8Array(invalid)]).toEqual([0]);
    await expect(captureRestoreMaterial({ source: 'recovery-file', recoveryFile: { size: 8193 }, cryptoApi })).rejects.toThrow('8 KiB');
  });
  it('confirms material and validates grants and mapped errors', async () => {
    const args = { windowObj: { crypto: cryptoApi }, jobId: job.id, sha256: job.sha256, sourceSha256: 'b'.repeat(64), phase: 'preview', password: 'password' };
    const fetch = vi.fn().mockResolvedValue(ok({ grant: 'grant', expiresAt: '2030-01-01T00:00:00Z' }));
    const result = await confirmStandaloneRestoreMaterial({ ...args, fetch });
    expect(result.request).toMatchObject({ type: 'RESTORE_MATERIAL', jobId: job.id });
    expect(JSON.parse(fetch.mock.calls[0][1].body).password).toBe('password');
    await expect(confirmStandaloneRestoreMaterial({ ...args, fetch: vi.fn().mockResolvedValue(ok({})) })).rejects.toMatchObject({ safeCopy: true, code: 'BACKUP_KEY_CONFIRM_UNAVAILABLE' });
    await expect(confirmStandaloneRestoreMaterial({ ...args, fetch: vi.fn().mockResolvedValue({ ok: false, status: 429, json: async () => ({ code: 'BACKUP_KEY_CONFIRM_RATE_LIMITED' }) }) })).rejects.toMatchObject({ kind: 'rate-limit' });
  });
});
