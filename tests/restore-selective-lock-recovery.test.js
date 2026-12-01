'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { createResidentLifecycleService } = require('../lib/services/resident-lifecycle');
const { migrateLegacyOccupancy, validateOccupancyAuthority } = require('../lib/occupancy-authority');
const { registryRepairIntentSha256 } = require('../lib/restore-job/registry-publication-proof');
const registryRestoreProof = require('../lib/restore-job/registry-publication-proof');
const {
  acquireRestoreLock,
  isValidRegistryRestoreAuth,
  readRestoreLock,
  restoreJobPaths,
  restoreLockPath,
  sweepRestoreStagingDir,
  writeRestoreJobRecord
} = require('../lib/restore-jobs');

describe('selective restore terminal lock recovery', () => {
  let stagingDir;
  let id;

  beforeEach(() => {
    stagingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'restore-selective-recovery-'));
    id = 'a'.repeat(32);
  });

  afterEach(() => fs.rmSync(stagingDir, { recursive: true, force: true }));

  function appliedRecord({ authority = false, overrides = {} } = {}) {
    const written = ['notes/terrariums.json', 'notes/habitat/enclosure_baseline.json'];
    const result = {
      success: true,
      job_id: id,
      archive_scope: 'selective',
      files_written: written,
      ...(authority ? { sensor_authority: { status: 'dormant', dla_root: 'b'.repeat(64) } } : {})
    };
    const record = {
      id,
      createdAt: Date.now(),
      appliedAt: 200,
      status: 'applied',
      sha256: 'c'.repeat(64),
      size: 123,
      filesWritten: written,
      selectivePlan: {
        archive_scope: 'selective',
        manifest: {
          version: 2,
          archive_scope: 'selective',
          files: written.map(file => ({ path: file })),
          sensor_authority: authority ? { dla_root: 'b'.repeat(64) } : null
        }
      },
      registryPlan: {
        repairIds: ['habitat'],
        expected: { habitat: null },
        target: { habitat: { id: 'habitat' } },
        targetRegistry: { terrariums: [{ id: 'habitat' }] },
        publication: { completed: true }
      },
      result,
      ...(authority ? {
        recoveryId: 'recovery-1',
        dlaPublished: true,
        dlaCheckpoint: { phase: 'published', recoveryId: 'recovery-1', dlaRoot: 'b'.repeat(64), publishedAt: 190 },
        sensorAuthorityResult: result.sensor_authority
      } : {}),
      ...overrides
    };
    const { recordPath, uploadPath } = restoreJobPaths(stagingDir, id);
    writeRestoreJobRecord(recordPath, record);
    fs.writeFileSync(uploadPath, 'immutable staged archive', { mode: 0o600 });
    return record;
  }

  test('restart releases the same selective job lock and subsequent sweeps keep the cached success', () => {
    const record = appliedRecord();
    const lockPath = restoreLockPath(stagingDir);
    const held = acquireRestoreLock(lockPath, id);

    const recovered = sweepRestoreStagingDir(stagingDir);

    expect(recovered.lock).toBeNull();
    expect(readRestoreLock(lockPath)).toBeNull();
    expect(recovered.jobs).toEqual([record]);
    const next = acquireRestoreLock(lockPath, 'b'.repeat(32));
    expect(next.jobId).toBe('b'.repeat(32));
    expect(readRestoreLock(lockPath)).toEqual(next);
    const { recordPath } = restoreJobPaths(stagingDir, id);
    const persisted = fs.readFileSync(recordPath, 'utf8');
    const again = sweepRestoreStagingDir(stagingDir);
    expect(again.jobs.find(job => job.id === id)).toEqual(record);
    expect(again.lock).toEqual(next);
    expect(fs.readFileSync(recordPath, 'utf8')).toBe(persisted);
    expect(held.token).not.toBe(next.token);
  });

  test('published sensor authority DLA is retained while its terminal selective lock is recovered', () => {
    const record = appliedRecord({ authority: true });
    const publishedDla = path.join(stagingDir, 'published-dla.sqlite');
    fs.writeFileSync(publishedDla, 'published DLA bytes', { mode: 0o600 });
    const before = fs.readFileSync(publishedDla);
    const lockPath = restoreLockPath(stagingDir);
    acquireRestoreLock(lockPath, id);

    const recovered = sweepRestoreStagingDir(stagingDir);

    expect(recovered.jobs[0]).toMatchObject({
      status: 'applied',
      dlaPublished: true,
      dlaCheckpoint: { phase: 'published', recoveryId: 'recovery-1' },
      sensorAuthorityResult: { status: 'dormant' },
      result: { success: true, sensor_authority: { status: 'dormant' } }
    });
    expect(readRestoreLock(lockPath)).toBeNull();
    expect(fs.readFileSync(publishedDla)).toEqual(before);
    expect(fs.statSync(publishedDla).mode & 0o777).toBe(0o600);
    expect(record.dlaCheckpoint.phase).toBe('published');
  });

  test('pre-terminal applying record remains interrupted and keeps its lock for resume', () => {
    const record = appliedRecord({ overrides: { status: 'applying', appliedAt: undefined, result: undefined } });
    const lockPath = restoreLockPath(stagingDir);
    const held = acquireRestoreLock(lockPath, id);

    const recovered = sweepRestoreStagingDir(stagingDir);

    expect(recovered.jobs[0]).toMatchObject({ id, status: 'interrupted' });
    expect(recovered.lock).toEqual(held);
    expect(readRestoreLock(lockPath)).toEqual(held);
  });

  test('foreign job and operation-token locks are never released as selective-owned locks', () => {
    const record = appliedRecord();
    const lockPath = restoreLockPath(stagingDir);
    const foreign = acquireRestoreLock(lockPath, 'd'.repeat(32));

    const recovered = sweepRestoreStagingDir(stagingDir);

    expect(readRestoreLock(lockPath)).toEqual(foreign);
    expect(recovered.jobs.find(job => job.id === id)).toEqual(record);
    expect(recovered.jobs.find(job => job.id === foreign.jobId)).toMatchObject({
      id: foreign.jobId,
      status: 'interrupted',
      recoveryAbortRequired: true
    });

    fs.unlinkSync(lockPath);
    const operationLock = acquireRestoreLock(lockPath, id, 'protected-operation-token');
    const operationRecovery = sweepRestoreStagingDir(stagingDir);
    expect(operationRecovery.jobs[0]).toMatchObject({ status: 'applied', protectedLockCleanupPending: true });
    expect(readRestoreLock(lockPath)).toEqual(operationLock);
  });

  test.each([
    ['missing completion journal', { filesWritten: undefined }],
    ['wrong record identity', { id: 'e'.repeat(32) }],
    ['unpublished registry', { registryPlan: {
      repairIds: ['habitat'], expected: { habitat: null }, target: { habitat: { id: 'habitat' } },
      targetRegistry: { terrariums: [{ id: 'habitat' }] }, publication: { completed: false }
    } }]
  ])('malformed terminal proof (%s) fails closed without releasing lock', (_label, overrides) => {
    appliedRecord({ overrides });
    const lockPath = restoreLockPath(stagingDir);
    const held = acquireRestoreLock(lockPath, id);

    const recovered = sweepRestoreStagingDir(stagingDir);

    expect(recovered.jobs[0]).toMatchObject({ id, status: 'interrupted' });
    expect(readRestoreLock(lockPath)).toEqual(held);
  });

  test('terminal record with an already-released lock remains an idempotent cached success', () => {
    const record = appliedRecord();
    const recovered = sweepRestoreStagingDir(stagingDir);
    expect(recovered.lock).toBeNull();
    expect(recovered.jobs).toEqual([record]);
    expect(sweepRestoreStagingDir(stagingDir)).toEqual(recovered);
  });

  test('registry restore authorization requires its exact versioned shape', () => {
    const auth = { version: 1, lockToken: 'a'.repeat(48), mode: 'additive' };
    expect(isValidRegistryRestoreAuth(auth)).toBe(true);
    expect(isValidRegistryRestoreAuth({ ...auth, mode: 'overwrite' })).toBe(true);
    for (const invalid of [null, [], { ...auth, extra: true }, { ...auth, version: 2 },
      { ...auth, lockToken: 'A'.repeat(48) }, { ...auth, lockToken: 'a'.repeat(47) },
      { ...auth, mode: 'replace' }]) {
      expect(isValidRegistryRestoreAuth(invalid)).toBe(false);
    }
  });

  test('typed cleanup retries a failed directory fsync without rewriting authorities or accepting a foreign id', () => {
    const binding = { jobId: '12345678-1234-4234-8234-123456789abc', archiveSha256: 'a'.repeat(64),
      mode: 'overwrite', lockToken: 'b'.repeat(48), planSha256: 'c'.repeat(64) };
    const epoch = 'd'.repeat(64);
    const registry = { default_terrarium: 'habitat', terrariums: [{ id: 'habitat' }] };
    const registryFile = path.join(stagingDir, 'registry.json');
    fs.writeFileSync(registryFile, JSON.stringify(registry));
    const baseline = path.join(stagingDir, 'enclosure_baseline.json');
    const bytes = Buffer.from(JSON.stringify({ context_epoch: epoch }));
    fs.writeFileSync(baseline, bytes);
    const p = { terrariumId: 'habitat', baselineJsonFile: baseline, baselineFile: `${baseline}.txt` };
    const journal = `${baseline}.restore-repair-journals/habitat.json`;
    let failSync = false;
    const injected = { ...fs, unlinkSync(file) { fs.unlinkSync(file); if (file === journal) failSync = true; },
      fsyncSync(fd) { if (failSync) { failSync = false; throw Object.assign(new Error('synthetic fsync failure'), { code: 'EIO' }); } fs.fsyncSync(fd); } };
    const service = createResidentLifecycleService({ fs: injected, loadRegistry: () => registry, registryRestoreProof });
    const owned = jest.fn();
    const record = service.prepareRestoreRepairLocked(p, { targetBytes: bytes, expectedRegistry: registry,
      targetRegistry: registry, registryRestoreBinding: binding, assertBaselineLocksOwned: owned });
    const digest = registryRepairIntentSha256(record);
    const verify = jest.fn((id, hash, actual, phase) => id === 'habitat' && hash === digest &&
      JSON.stringify(actual) === JSON.stringify(binding) && phase === 'finalize');
    service.markRestorePublicationCompletedLocked(p, owned, () => true);
    const options = { epoch, assertBaselineLocksOwned: owned, verifyRegistryRestoreReceipt: verify,
      registryRestoreExpectedIntent: { binding, intentSha256: digest } };
    expect(() => service.finalizeRestoreRepairLocked(p, options)).toThrow('synthetic fsync failure');
    expect(fs.existsSync(journal)).toBe(false);
    expect(service.finalizeRestoreRepairLocked(p, options)).toEqual({ finalized: true });
    expect(fs.readFileSync(baseline)).toEqual(bytes);
    expect(fs.readFileSync(registryFile, 'utf8')).toBe(JSON.stringify(registry));
    expect(() => service.finalizeRestoreRepairLocked({ ...p, terrariumId: 'foreign' }, options))
      .toThrow(expect.objectContaining({ code: 'RESTORE_REGISTRY_PROOF_REQUIRED' }));
    expect(() => service.finalizeRestoreRepairLocked(p, { ...options, verifyRegistryRestoreReceipt: async () => true }))
      .toThrow(expect.objectContaining({ code: 'RESTORE_REGISTRY_PROOF_REQUIRED' }));
  });

  test('typed abort verifies the original preimage and retries only authorized durable absence', () => {
    const binding = { jobId: '12345678-1234-4234-8234-123456789abc', archiveSha256: 'a'.repeat(64),
      mode: 'overwrite', lockToken: 'b'.repeat(48), planSha256: 'c'.repeat(64) };
    const baseline = path.join(stagingDir, 'enclosure_baseline.json');
    const preimage = Buffer.from('original authority');
    const target = Buffer.from(JSON.stringify({ context_epoch: 'd'.repeat(64) }));
    fs.writeFileSync(baseline, preimage);
    const snapshot = { exists: true, sha256: crypto.createHash('sha256').update(preimage).digest('hex') };
    const p = { terrariumId: 'habitat', baselineJsonFile: baseline, baselineFile: `${baseline}.txt` };
    const dir = `${baseline}.restore-repair-journals`;
    const journal = path.join(dir, 'habitat.json');
    let failSync = false;
    const injected = { ...fs, unlinkSync(file) { fs.unlinkSync(file); if (file === journal) failSync = true; },
      fsyncSync(fd) { if (failSync) { failSync = false; throw Object.assign(new Error('abort sync failed'), { code: 'EIO' }); } fs.fsyncSync(fd); } };
    const service = createResidentLifecycleService({ fs: injected, registryRestoreProof });
    const owned = jest.fn();
    const args = { binding, expectedBaselineSnapshot: snapshot, assertBaselineLocksOwned: owned };
    expect(service.abandonRegistryRestoreRepairLocked(p, { ...args, expectedIntentSha256: null,
      verifyRegistryRestoreAbort: (id, hash) => id === 'habitat' && hash === null })).toEqual({ abandoned: true });
    expect(fs.existsSync(dir)).toBe(false);
    const record = service.prepareRestoreRepairLocked(p, { targetBytes: target, registryRestoreBinding: binding });
    const digest = registryRepairIntentSha256(record);
    const verify = jest.fn((id, hash, actual) => id === 'habitat' && hash === digest &&
      JSON.stringify(actual) === JSON.stringify(binding));
    const abort = { ...args, expectedIntentSha256: digest, verifyRegistryRestoreAbort: verify };
    expect(service.inspectRegistryRestoreAbortLocked(p, args)).toEqual({ terrariumId: 'habitat', intentSha256: digest });
    for (const bad of [{ ...args, expectedBaselineSnapshot: null },
      { ...args, binding: { ...binding, lockToken: 'e'.repeat(48) } }]) {
      expect(() => service.inspectRegistryRestoreAbortLocked(p, bad)).toThrow();
    }
    expect(() => service.abandonRegistryRestoreRepairLocked(p, { ...abort, expectedIntentSha256: null })).toThrow();
    expect(() => service.abandonRegistryRestoreRepairLocked(p, { ...abort, verifyRegistryRestoreAbort: async () => true })).toThrow();
    fs.writeFileSync(baseline, target);
    expect(() => service.abandonRegistryRestoreRepairLocked(p, abort)).toThrow();
    fs.writeFileSync(baseline, 'third authority');
    expect(() => service.abandonRegistryRestoreRepairLocked(p, abort)).toThrow();
    expect(fs.existsSync(journal)).toBe(true);
    fs.writeFileSync(baseline, preimage);
    expect(() => service.abandonRegistryRestoreRepairLocked(p, abort)).toThrow('abort sync failed');
    expect(fs.existsSync(journal)).toBe(false);
    expect(() => service.abandonRegistryRestoreRepairLocked(p, { ...abort, verifyRegistryRestoreAbort: () => false })).toThrow();
    expect(service.abandonRegistryRestoreRepairLocked(p, abort)).toEqual({ abandoned: true });
    expect(fs.readFileSync(baseline)).toEqual(preimage);
    fs.rmdirSync(dir);
    expect(() => service.abandonRegistryRestoreRepairLocked(p, abort)).toThrow();
  });

  test('typed abort refuses a published or legacy journal', () => {
    const binding = { jobId: '12345678-1234-4234-8234-123456789abc', archiveSha256: 'a'.repeat(64),
      mode: 'overwrite', lockToken: 'b'.repeat(48), planSha256: 'c'.repeat(64) };
    const baseline = path.join(stagingDir, 'enclosure_baseline.json');
    const p = { terrariumId: 'habitat', baselineJsonFile: baseline, baselineFile: `${baseline}.txt` };
    const target = Buffer.from(JSON.stringify({ context_epoch: 'd'.repeat(64) }));
    const service = createResidentLifecycleService({ fs, registryRestoreProof });
    const args = { binding, expectedBaselineSnapshot: { exists: false, sha256: null }, assertBaselineLocksOwned: () => {} };
    service.prepareRestoreRepairLocked(p, { targetBytes: target, registryRestoreBinding: binding });
    const journal = path.join(`${baseline}.restore-repair-journals`, 'habitat.json');
    const record = JSON.parse(fs.readFileSync(journal));
    fs.writeFileSync(journal, JSON.stringify({ ...record, publication_completed: true }));
    expect(() => service.inspectRegistryRestoreAbortLocked(p, args)).toThrow();
    const { registry_restore_binding: _binding, ...legacy } = record;
    fs.writeFileSync(journal, JSON.stringify({ ...legacy, version: 2 }));
    expect(() => service.inspectRegistryRestoreAbortLocked(p, args)).toThrow();
    expect(fs.existsSync(journal)).toBe(true);
  });

  test('typed abort removes an authorized journal when the original canonical baseline already equals its target', () => {
    const binding = { jobId: '12345678-1234-4234-8234-123456789abc', archiveSha256: 'a'.repeat(64),
      mode: 'overwrite', lockToken: 'b'.repeat(48), planSha256: 'c'.repeat(64) };
    const authority = migrateLegacyOccupancy({ baseline: { residents: [] }, installationTimezone: 'Etc/UTC',
      migrationInstant: '2026-08-10T12:00:00.000Z' });
    expect(authority.schema_version).toBe(2);
    expect(validateOccupancyAuthority(authority).valid).toBe(true);
    const bytes = Buffer.from(JSON.stringify(authority, null, 2));
    const baseline = path.join(stagingDir, 'enclosure_baseline.json');
    const registry = path.join(stagingDir, 'registry.json');
    fs.writeFileSync(baseline, bytes);
    fs.writeFileSync(registry, 'registry preimage');
    const p = { terrariumId: 'habitat', baselineJsonFile: baseline, baselineFile: `${baseline}.txt` };
    const journal = path.join(`${baseline}.restore-repair-journals`, 'habitat.json');
    const service = createResidentLifecycleService({ fs, registryRestoreProof });
    const owned = jest.fn();
    const record = service.prepareRestoreRepairLocked(p, { targetBytes: bytes, registryRestoreBinding: binding });
    const digest = registryRepairIntentSha256(record);
    const args = { binding, expectedBaselineSnapshot: { exists: true, sha256: crypto.createHash('sha256').update(bytes).digest('hex') },
      assertBaselineLocksOwned: owned };
    const verify = jest.fn((id, hash, actual) => id === 'habitat' && hash === digest &&
      JSON.stringify(actual) === JSON.stringify(binding));
    const before = fs.statSync(baseline);
    expect(service.inspectRegistryRestoreAbortLocked(p, args)).toEqual({ terrariumId: 'habitat', intentSha256: digest });
    expect(service.abandonRegistryRestoreRepairLocked(p, { ...args, expectedIntentSha256: digest, verifyRegistryRestoreAbort: verify }))
      .toEqual({ abandoned: true });
    expect(verify).toHaveBeenCalled();
    expect(owned).toHaveBeenCalled();
    expect(fs.existsSync(journal)).toBe(false);
    expect(fs.readFileSync(baseline)).toEqual(bytes);
    expect(fs.statSync(baseline).ino).toBe(before.ino);
    expect(fs.readFileSync(registry, 'utf8')).toBe('registry preimage');
  });

  test('verified typed terminal publication releases only the exact ordinary lock and preserves evidence', () => {
    const lockPath = restoreLockPath(stagingDir);
    const held = acquireRestoreLock(lockPath, id);
    const auth = { version: 1, lockToken: held.token, mode: 'overwrite' };
    const record = appliedRecord({ authority: true, overrides: { registryRestoreAuth: auth } });
    const receipt = path.join(stagingDir, `restore-registry-${id}.receipt`);
    fs.writeFileSync(receipt, 'independent receipt');
    const verify = jest.fn(() => true);
    const recovered = sweepRestoreStagingDir(stagingDir, { verifyRegistryRestoreTerminal: verify });
    expect(verify).toHaveBeenCalledWith(record, held);
    expect(recovered).toEqual({ jobs: [record], lock: null });
    expect(fs.readFileSync(receipt, 'utf8')).toBe('independent receipt');
    expect(fs.existsSync(restoreJobPaths(stagingDir, id).uploadPath)).toBe(true);
  });

  test.each(['foreign token', 'missing verification', 'false verification', 'async verification', 'throwing verification', 'invalid auth', 'invalid terminal'])(
    'typed terminal %s stays interrupted without changing evidence', scenario => {
      const lockPath = restoreLockPath(stagingDir);
      const held = acquireRestoreLock(lockPath, id);
      const auth = { version: 1, lockToken: scenario === 'foreign token' ? 'f'.repeat(48) : held.token,
        mode: scenario === 'invalid auth' ? 'bad' : 'additive' };
      appliedRecord({ authority: true, overrides: { registryRestoreAuth: auth,
        ...(scenario === 'invalid terminal' ? { filesWritten: undefined } : {}) } });
      const { recordPath, uploadPath } = restoreJobPaths(stagingDir, id);
      const before = fs.readFileSync(recordPath);
      const verify = scenario === 'missing verification' ? undefined :
        scenario === 'false verification' ? () => false :
          scenario === 'async verification' ? async () => true :
            scenario === 'throwing verification' ? () => { throw new Error('unavailable'); } : () => true;
      const recovered = sweepRestoreStagingDir(stagingDir, { verifyRegistryRestoreTerminal: verify, now: Date.now() + 9999999 });
      expect(recovered.jobs[0]).toMatchObject({ id, status: 'interrupted',
        error: { code: 'RESTORE_JOB_RECOVERY_PROOF_REQUIRED' } });
      expect(recovered.jobs[0].recoveryAbortRequired).toBeUndefined();
      expect(readRestoreLock(lockPath)).toEqual(held);
      expect(fs.readFileSync(recordPath)).toEqual(before);
      expect(fs.existsSync(uploadPath)).toBe(true);
    }
  );

  test.each(['missing record', 'invalid json', 'invalid plan', 'missing upload', 'expired'])(
    'typed or independently preserved %s is never orphan or TTL collected', scenario => {
      const { recordPath, uploadPath } = restoreJobPaths(stagingDir, id);
      appliedRecord({ overrides: { registryRestoreAuth: null, createdAt: 1,
        ...(scenario === 'invalid plan' ? { registryPlan: {} } : {}) } });
      if (scenario === 'missing record') fs.unlinkSync(recordPath);
      if (scenario === 'invalid json') fs.writeFileSync(recordPath, '{broken');
      if (scenario === 'missing upload') fs.unlinkSync(uploadPath);
      const before = fs.readdirSync(stagingDir).sort();
      const options = { now: 10000, ttlMs: 1,
        preserveRegistryRestoreJobs: new Set(['missing record', 'invalid json'].includes(scenario) ? [id] : []) };
      const recovered = sweepRestoreStagingDir(stagingDir, options);
      expect(recovered.jobs).toHaveLength(1);
      expect(fs.readdirSync(stagingDir).sort()).toEqual(before);
    }
  );
});
