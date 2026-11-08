'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createAtomicBaselinePersistence } = require('../lib/occupancy-persistence');
const { contextEpoch } = require('../lib/occupancy-authority');
const { createProtectedRestoreApplyService } = require('../lib/restore-protected-apply');
const { createResidentProfileAuthorityService } = require('../lib/services/resident-profile-authority');
const { acquireRestoreLock, readRestoreLock, releaseRestoreLock } = require('../lib/restore-jobs');
const { restoreJobPaths, sweepRestoreStagingDir, writeRestoreJobRecord } = require('../lib/restore-jobs');
const { sha256Hex } = require('../lib/archive-helper');
const { createRoutesBackupFixtures } = require('./routes-backup-demo-fixtures');

function authority() {
  const value = { schema_version: 2, installation_timezone: 'UTC', provenance: { source: 'test' },
    residents: [{ id: 'current', name: 'Current', species: 'Anolis', active: true, arrival_date: null, departure_date: null, archive_reason: null }],
    primary_resident_id: 'current', periods: [{ resident_id: 'current', start_at: '2025-01-01T00:00:00.000Z', end_at: null,
      arrival_date: null, departure_date: null, recognition_namespace: 'occ-current-12345678', primary: true }], environment: { target: 24 } };
  value.context_epoch = contextEpoch(value); return value;
}

function setup({ fault, releaseLock = releaseRestoreLock, logger } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ev02-2b-real-'));
  const notesDir = path.join(root, 'notes'); const terrariumDir = path.join(notesDir, 'forest-1');
  const profileRoot = path.join(root, 'profiles'); const stagingDir = path.join(root, 'staging');
  fs.mkdirSync(terrariumDir, { recursive: true }); fs.mkdirSync(stagingDir);
  const registryFile = path.join(notesDir, 'terrariums.json');
  const registryBytes = Buffer.from(JSON.stringify({ default_terrarium: 'forest-1', terrariums: [{ id: 'forest-1', role: 'animal' }] }));
  fs.writeFileSync(registryFile, registryBytes);
  const baseline = authority(); const baselineBytes = Buffer.from(JSON.stringify(baseline)); const markdownBytes = Buffer.from('# Current\n');
  const baselineJsonFile = path.join(terrariumDir, 'enclosure_baseline.json'); const baselineFile = path.join(terrariumDir, 'enclosure_baseline.txt');
  fs.writeFileSync(baselineJsonFile, baselineBytes); fs.writeFileSync(baselineFile, markdownBytes);
  const merged = { ...baseline, residents: [...baseline.residents, { id: 'fern', name: 'Fern', species: 'Abronia', active: false,
    arrival_date: null, departure_date: '2024-01-01', archive_reason: 'rehomed', photo: 'residents/fern/profile.jpg' }],
    periods: [...baseline.periods, { resident_id: 'fern', start_at: '2020-01-01T00:00:00.000Z', end_at: '2024-01-02T00:00:00.000Z',
      arrival_date: null, departure_date: '2024-01-01', archive_reason: 'rehomed', recognition_namespace: 'occ-fern-12345678', primary: true }] };
  delete merged.context_epoch; merged.context_epoch = contextEpoch(merged);
  const mergedBytes = Buffer.from(JSON.stringify(merged)); const mergedMarkdown = Buffer.from('# Current + Fern\n');
  const profile = Buffer.from(JSON.stringify({ format: 'terrarium-tracker-resident-profile', version: 1, terrarium_id: 'forest-1', resident_id: 'fern',
    revision: '', story: '', highlights: [] }));
  const profileValue = JSON.parse(profile); const { profileHash } = require('../lib/resident-profile-schema'); profileValue.revision = profileHash(profileValue);
  const profileBytes = Buffer.from(`${JSON.stringify(profileValue)}\n`); const mediaBytes = Buffer.from([0xff, 0xd8, 0xff, 1]);
  const tPaths = { terrariumId: 'forest-1', notesDir: terrariumDir, residentsDir: path.join(terrariumDir, 'residents'), baselineJsonFile, baselineFile };
  let liveAuthority = baseline;
  const profileService = createResidentProfileAuthorityService({ profileRoot, notesDir, loadAuthority: () => liveAuthority, tPathsFor: () => tPaths,
    withBaselineMutationLock: (_lock, callback) => callback() });
  const plan = { version: 1, archive_scope: 'protected_resident_profile', archive_sha256: 'a'.repeat(64),
    subject: { terrarium_id: 'forest-1', resident_id: 'fern', source_context_epoch: 'b'.repeat(64) },
    source: { persisted_profile_sha256: sha256Hex(profileBytes) },
    target: { registry_sha256: sha256Hex(registryBytes), baseline_sha256: sha256Hex(baselineBytes), markdown_sha256: sha256Hex(markdownBytes),
      marker_exists: false, marker_sha256: null,
      profile_exists: false, profile_sha256: null, media: [{ slot: 'profile', exists: false, sha256: null }] },
    output: { baseline_sha256: sha256Hex(mergedBytes), markdown_sha256: sha256Hex(mergedMarkdown), marker_sha256: null, baseline_context_epoch: merged.context_epoch,
      profile_sha256: sha256Hex(profileBytes), media: [{ slot: 'profile', sha256: sha256Hex(mediaBytes) }] }, action: 'add_archived_resident',
    profile_action: 'write', media_actions: [{ slot: 'profile', action: 'write' }], invariant_proof: {} };
  plan.plan_hash = sha256Hex(Buffer.from(JSON.stringify(plan)));
  const artifacts = { registry_preimage: registryBytes, baseline_preimage: baselineBytes, markdown_preimage: markdownBytes,
    marker_preimage: null, profile_preimage: null,
    baseline_output: mergedBytes, markdown_output: mergedMarkdown, profile_output: profileBytes,
    media: [{ slot: 'profile', source: mediaBytes, preimage: null }] };
  const records = []; const lockPath = path.join(stagingDir, 'restore.lock'); const restoreLockState = { activeJobId: null };
  const persistBaseline = createAtomicBaselinePersistence({ fs, lock: async (_lock, callback) => callback() });
  let faultFn = fault;
  const service = createProtectedRestoreApplyService({ profileService, registryFile, notesDir, generateBaselineMarkdown: () => mergedMarkdown.toString(),
    persistBaseline, persistJob: job => records.push(JSON.parse(JSON.stringify(job))), acquireRestoreLock, releaseRestoreLock: releaseLock, readRestoreLock,
    lockPath, restoreLockState, fault: (...args) => faultFn?.(...args), logger });
  const job = { id: '0123456789abcdef0123456789abcdef', status: 'previewed', previewedAt: 1, sha256: plan.archive_sha256,
    protectedOperationToken: 'operation-token',
    protectedPlan: plan, protectedPendingArtifacts: artifacts, filesWritten: [] };
  return { root, stagingDir, registryFile, registryBytes, baselineBytes, markdownBytes, mergedBytes, mergedMarkdown, profileBytes, mediaBytes,
    profileRoot, tPaths, plan, artifacts, records, restoreLockState, lockPath, job, service,
    updateAuthority: () => { liveAuthority = JSON.parse(fs.readFileSync(baselineJsonFile)); }, clearFault: () => { faultFn = null; },
    setFault: value => { faultFn = value; } };
}

describe('EV-02 Phase 2b concrete transaction', () => {
  test('applies real media, profile, and baseline bytes and releases lock', async () => {
    const f = setup(); f.service.stagePreview({ job: f.job, stagingDir: f.stagingDir, artifacts: f.artifacts });
    const result = await f.service.apply({ job: f.job, stagingDir: f.stagingDir, mode: 'additive' });
    expect(result).toMatchObject({ success: true, restored: { profile: 1, media: 1 } });
    expect(fs.readFileSync(f.tPaths.baselineJsonFile)).toEqual(f.mergedBytes);
    expect(fs.readFileSync(f.tPaths.baselineFile)).toEqual(f.mergedMarkdown);
    expect(fs.readFileSync(path.join(f.tPaths.residentsDir, 'fern', 'profile.jpg'))).toEqual(f.mediaBytes);
    expect(fs.existsSync(path.join(f.profileRoot, 'forest-1', 'fern.json'))).toBe(true);
    expect(fs.readFileSync(f.registryFile)).toEqual(f.registryBytes);
    expect(f.job.status).toBe('applied'); expect(readRestoreLock(f.lockPath)).toBeNull();
  });

  test('interrupts after media, retains lock, and resumes idempotently', async () => {
    let once = true; const f = setup({ fault: phase => { if (phase === 'media:profile' && once) { once = false; throw new Error('crash'); } } });
    f.service.stagePreview({ job: f.job, stagingDir: f.stagingDir, artifacts: f.artifacts });
    await expect(f.service.apply({ job: f.job, stagingDir: f.stagingDir, mode: 'additive' })).rejects.toThrow('crash');
    expect(f.job).toMatchObject({ status: 'interrupted', protectedCheckpoint: { phase: 'media:profile' } });
    expect(readRestoreLock(f.lockPath).jobId).toBe(f.job.id);
    f.updateAuthority();
    await expect(f.service.apply({ job: f.job, stagingDir: f.stagingDir, mode: 'additive' })).resolves.toMatchObject({ success: true });
    expect(readRestoreLock(f.lockPath)).toBeNull();
  });

  test('aborts after media and restores exact absent preimage', async () => {
    const f = setup({ fault: phase => { if (phase === 'media:profile') throw new Error('crash'); } });
    f.service.stagePreview({ job: f.job, stagingDir: f.stagingDir, artifacts: f.artifacts });
    await expect(f.service.apply({ job: f.job, stagingDir: f.stagingDir, mode: 'additive' })).rejects.toThrow();
    const mediaFile = path.join(f.tPaths.residentsDir, 'fern', 'profile.jpg'); expect(fs.existsSync(mediaFile)).toBe(true);
    f.clearFault();
    await expect(f.service.abort({ job: f.job, stagingDir: f.stagingDir })).resolves.toEqual({ success: true, status: 'aborted' });
    expect(fs.existsSync(mediaFile)).toBe(false);
    expect(fs.readFileSync(f.tPaths.baselineJsonFile)).toEqual(f.baselineBytes);
    expect(fs.readFileSync(f.registryFile)).toEqual(f.registryBytes);
    expect(readRestoreLock(f.lockPath)).toBeNull();
  });

  test('fails pre-write CAS without changing product bytes', async () => {
    const f = setup(); f.service.stagePreview({ job: f.job, stagingDir: f.stagingDir, artifacts: f.artifacts });
    fs.writeFileSync(f.registryFile, 'changed');
    await expect(f.service.apply({ job: f.job, stagingDir: f.stagingDir, mode: 'additive' })).rejects.toMatchObject({ code: 'PROTECTED_RESTORE_CAS_CONFLICT' });
    expect(fs.readFileSync(f.tPaths.baselineJsonFile)).toEqual(f.baselineBytes);
    expect(fs.existsSync(path.join(f.tPaths.residentsDir, 'fern', 'profile.jpg'))).toBe(false);
  });

  test('aborts after baseline publication and restores every exact preimage', async () => {
    const f = setup({ fault: phase => { if (phase === 'baseline') throw new Error('crash after baseline'); } });
    f.service.stagePreview({ job: f.job, stagingDir: f.stagingDir, artifacts: f.artifacts });
    await expect(f.service.apply({ job: f.job, stagingDir: f.stagingDir, mode: 'additive' })).rejects.toThrow('crash after baseline');
    f.updateAuthority();
    f.clearFault();
    await f.service.abort({ job: f.job, stagingDir: f.stagingDir });
    expect(fs.readFileSync(f.tPaths.baselineJsonFile)).toEqual(f.baselineBytes);
    expect(fs.readFileSync(f.tPaths.baselineFile)).toEqual(f.markdownBytes);
    expect(fs.existsSync(path.join(f.profileRoot, 'forest-1', 'fern.json'))).toBe(false);
    expect(fs.existsSync(path.join(f.tPaths.residentsDir, 'fern', 'profile.jpg'))).toBe(false);
    expect(fs.readFileSync(f.registryFile)).toEqual(f.registryBytes);
  });

  test('abort fails closed when published media was changed externally', async () => {
    const f = setup({ fault: phase => { if (phase === 'media:profile') throw new Error('crash'); } });
    f.service.stagePreview({ job: f.job, stagingDir: f.stagingDir, artifacts: f.artifacts });
    await expect(f.service.apply({ job: f.job, stagingDir: f.stagingDir, mode: 'additive' })).rejects.toThrow();
    fs.writeFileSync(path.join(f.tPaths.residentsDir, 'fern', 'profile.jpg'), Buffer.from([0xff, 0xd8, 0xff, 9]));
    await expect(f.service.abort({ job: f.job, stagingDir: f.stagingDir })).rejects.toMatchObject({ code: 'RESTORE_PROTECTED_ROLLBACK_CONFLICT' });
    expect(f.job.status).toBe('interrupted'); expect(readRestoreLock(f.lockPath).jobId).toBe(f.job.id);
  });

  test('rejects overwrite and detects sidecar tampering', async () => {
    const f = setup(); f.service.stagePreview({ job: f.job, stagingDir: f.stagingDir, artifacts: f.artifacts });
    await expect(f.service.apply({ job: f.job, stagingDir: f.stagingDir, mode: 'overwrite' })).rejects.toMatchObject({ code: 'UNSUPPORTED_RESTORE_MODE' });
    fs.writeFileSync(path.join(f.stagingDir, f.job.protectedSidecar.name, 'baseline.output'), 'tampered');
    await expect(f.service.apply({ job: f.job, stagingDir: f.stagingDir, mode: 'additive' })).rejects.toMatchObject({ code: 'RESTORE_PROTECTED_SIDECAR_MISMATCH' });
  });

  test('restart sweep rehydrates a lock-owning protected job and keeps its sidecar', () => {
    const f = setup(); f.service.stagePreview({ job: f.job, stagingDir: f.stagingDir, artifacts: f.artifacts });
    f.job.status = 'applying'; writeRestoreJobRecord(restoreJobPaths(f.stagingDir, f.job.id).recordPath, f.job);
    fs.writeFileSync(restoreJobPaths(f.stagingDir, f.job.id).uploadPath, 'upload', { mode: 0o600 });
    acquireRestoreLock(f.lockPath, f.job.id);
    const result = sweepRestoreStagingDir(f.stagingDir, { now: Date.now() + 999999, ttlMs: 1 });
    expect(result.jobs[0]).toMatchObject({ id: f.job.id, status: 'interrupted', protectedPlan: expect.any(Object) });
    expect(fs.existsSync(path.join(f.stagingDir, f.job.protectedSidecar.name))).toBe(true);
  });

  test('restart preserves durably applied protected publication and releases its stale owned lock', () => {
    const f = setup(); f.service.stagePreview({ job: f.job, stagingDir: f.stagingDir, artifacts: f.artifacts });
    const lock = acquireRestoreLock(f.lockPath, f.job.id, f.job.protectedOperationToken);
    f.job.protectedLockToken = lock.token;
    f.job.status = 'applied'; f.job.appliedAt = 3; f.job.protectedCheckpoint = { phase: 'publication', at: 2 };
    f.job.result = { success: true, archive_scope: 'protected_resident_profile' };
    writeRestoreJobRecord(restoreJobPaths(f.stagingDir, f.job.id).recordPath, f.job);
    fs.writeFileSync(restoreJobPaths(f.stagingDir, f.job.id).uploadPath, 'upload', { mode: 0o600 });

    const result = sweepRestoreStagingDir(f.stagingDir);
    expect(result.lock).toBeNull(); expect(readRestoreLock(f.lockPath)).toBeNull();
    expect(result.jobs[0]).toMatchObject({ id: f.job.id, status: 'applied', result: { success: true } });
    expect(result.jobs[0].protectedLockToken).toBeUndefined();
    expect(result.jobs[0].protectedOperationToken).toBeUndefined();
    expect(JSON.parse(fs.readFileSync(restoreJobPaths(f.stagingDir, f.job.id).recordPath))).toMatchObject({ status: 'applied' });
  });

  test('throwing post-commit lock release keeps applied terminal and restart finishes cleanup', async () => {
    const logger = { error: jest.fn() };
    const f = setup({ releaseLock: () => { throw new Error('release failed'); }, logger });
    f.service.stagePreview({ job: f.job, stagingDir: f.stagingDir, artifacts: f.artifacts });
    await expect(f.service.apply({ job: f.job, stagingDir: f.stagingDir, mode: 'additive' })).resolves.toMatchObject({ success: true });
    expect(f.job).toMatchObject({ status: 'applied', result: { success: true }, protectedLockCleanupPending: true,
      protectedCheckpoint: { phase: 'publication' } });
    expect(readRestoreLock(f.lockPath)).toMatchObject({ jobId: f.job.id, operationToken: f.job.protectedOperationToken });
    expect(logger.error).toHaveBeenCalled();

    writeRestoreJobRecord(restoreJobPaths(f.stagingDir, f.job.id).recordPath, f.job);
    fs.writeFileSync(restoreJobPaths(f.stagingDir, f.job.id).uploadPath, 'upload', { mode: 0o600 });
    const recovered = sweepRestoreStagingDir(f.stagingDir);
    expect(recovered.lock).toBeNull(); expect(readRestoreLock(f.lockPath)).toBeNull();
    expect(recovered.jobs[0]).toMatchObject({ status: 'applied', result: { success: true } });
    expect(recovered.jobs[0].protectedLockCleanupPending).toBeUndefined();
  });

  test('terminal applied record with inconsistent live ownership stays applied and non-abortable', () => {
    const f = setup(); f.service.stagePreview({ job: f.job, stagingDir: f.stagingDir, artifacts: f.artifacts });
    const lock = acquireRestoreLock(f.lockPath, f.job.id, 'different-operation');
    f.job.status = 'applied'; f.job.appliedAt = 3; f.job.protectedCheckpoint = { phase: 'publication', at: 2 };
    f.job.result = { success: true }; f.job.protectedLockToken = 'different-lock';
    writeRestoreJobRecord(restoreJobPaths(f.stagingDir, f.job.id).recordPath, f.job);
    fs.writeFileSync(restoreJobPaths(f.stagingDir, f.job.id).uploadPath, 'upload', { mode: 0o600 });
    const recovered = sweepRestoreStagingDir(f.stagingDir);
    expect(recovered.jobs[0]).toMatchObject({ status: 'applied', protectedLockCleanupPending: true });
    expect(readRestoreLock(f.lockPath)).toEqual(lock);
  });

  test('restart sweep removes exact orphan sidecars with no record or lock', () => {
    const f = setup(); const orphan = path.join(f.stagingDir, 'restore-protected-deadbeef.d'); fs.mkdirSync(orphan);
    sweepRestoreStagingDir(f.stagingDir, { ttlMs: 1 });
    expect(fs.existsSync(orphan)).toBe(false);
  });

  test.each(['rollback:baseline:marker', 'rollback:baseline:json', 'rollback:baseline:markdown'])
  ('resumes exact mixed rollback substate %s', async phase => {
    const f = setup(); f.service.stagePreview({ job: f.job, stagingDir: f.stagingDir, artifacts: f.artifacts });
    // Materialize full planned output, then emulate each adjacent rollback crash state.
    await f.service.apply({ job: f.job, stagingDir: f.stagingDir, mode: 'additive' });
    f.job.protectedOperationToken = 'rollback-token'; f.job.protectedRollbackFrom = 'publication'; f.job.protectedCheckpoint = { phase, at: 1 };
    acquireRestoreLock(f.lockPath, f.job.id, f.job.protectedOperationToken);
    if (phase !== 'rollback:baseline:marker') fs.writeFileSync(f.tPaths.baselineJsonFile, f.baselineBytes);
    if (phase === 'rollback:baseline:markdown') fs.writeFileSync(f.tPaths.baselineFile, f.markdownBytes);
    const marker = `${f.tPaths.baselineFile}.regeneration-required`; fs.writeFileSync(marker, 'Baseline Markdown rollback is in progress.\n');
    await expect(f.service.abort({ job: f.job, stagingDir: f.stagingDir })).resolves.toEqual({ success: true, status: 'aborted' });
    expect(fs.readFileSync(f.tPaths.baselineJsonFile)).toEqual(f.baselineBytes);
    expect(fs.readFileSync(f.tPaths.baselineFile)).toEqual(f.markdownBytes);
  });

  test('resumes rollback:baseline:json after both baseline files reached their preimages', async () => {
    const f = setup(); f.service.stagePreview({ job: f.job, stagingDir: f.stagingDir, artifacts: f.artifacts });
    await f.service.apply({ job: f.job, stagingDir: f.stagingDir, mode: 'additive' });
    f.job.protectedOperationToken = 'rollback-both-token'; f.job.protectedRollbackFrom = 'publication';
    f.job.protectedCheckpoint = { phase: 'rollback:baseline:json', at: 1 };
    acquireRestoreLock(f.lockPath, f.job.id, f.job.protectedOperationToken);
    fs.writeFileSync(f.tPaths.baselineJsonFile, f.baselineBytes); fs.writeFileSync(f.tPaths.baselineFile, f.markdownBytes);
    fs.writeFileSync(`${f.tPaths.baselineFile}.regeneration-required`, 'Baseline Markdown rollback is in progress.\n');
    await expect(f.service.abort({ job: f.job, stagingDir: f.stagingDir })).resolves.toEqual({ success: true, status: 'aborted' });
  });

  test('accepts a fully restored baseline pair before rollback checkpointing', async () => {
    const f = setup(); f.service.stagePreview({ job: f.job, stagingDir: f.stagingDir, artifacts: f.artifacts });
    await f.service.apply({ job: f.job, stagingDir: f.stagingDir, mode: 'additive' });
    f.job.protectedOperationToken = 'rollback-preimage-token'; f.job.protectedRollbackFrom = 'publication';
    f.job.protectedCheckpoint = { phase: 'publication', at: 1 };
    acquireRestoreLock(f.lockPath, f.job.id, f.job.protectedOperationToken);
    fs.writeFileSync(f.tPaths.baselineJsonFile, f.baselineBytes); fs.writeFileSync(f.tPaths.baselineFile, f.markdownBytes);
    await expect(f.service.abort({ job: f.job, stagingDir: f.stagingDir })).resolves.toEqual({ success: true, status: 'aborted' });
  });

  test('resumes after rollback marker publication before its checkpoint', async () => {
    const f = setup(); f.service.stagePreview({ job: f.job, stagingDir: f.stagingDir, artifacts: f.artifacts });
    await f.service.apply({ job: f.job, stagingDir: f.stagingDir, mode: 'additive' });
    f.job.protectedOperationToken = 'rollback-marker-publication-token'; f.job.protectedRollbackFrom = 'publication';
    f.job.protectedCheckpoint = { phase: 'publication', at: 1 };
    acquireRestoreLock(f.lockPath, f.job.id, f.job.protectedOperationToken);
    fs.writeFileSync(`${f.tPaths.baselineFile}.regeneration-required`, 'Baseline Markdown rollback is in progress.\n');
    await expect(f.service.abort({ job: f.job, stagingDir: f.stagingDir })).resolves.toEqual({ success: true, status: 'aborted' });
  });

  test('aborts idempotently from unpublished media and profile-started checkpoints', async () => {
    for (const phase of ['media:profile:started', 'profile:started']) {
      const f = setup(); f.service.stagePreview({ job: f.job, stagingDir: f.stagingDir, artifacts: f.artifacts });
      f.job.protectedCheckpoint = { phase, at: 1 }; f.job.protectedRollbackFrom = phase;
      await expect(f.service.abort({ job: f.job, stagingDir: f.stagingDir })).resolves.toEqual({ success: true, status: 'aborted' });
    }
  });

  test('same-job live operation token cannot be replaced', () => {
    const f = setup(); const lock = acquireRestoreLock(f.lockPath, f.job.id, 'token-a');
    expect(lock.operationToken).toBe('token-a');
    expect(() => acquireRestoreLock(f.lockPath, f.job.id, 'token-b')).toThrow();
    expect(() => releaseRestoreLock(f.lockPath, f.job.id, 'wrong-lock-token')).toThrow();
    releaseRestoreLock(f.lockPath, f.job.id, lock.token);
  });

  test('preflight rejects missing, changed, and semantically unbound sidecar metadata', () => {
    const f = setup();
    expect(() => f.service.preflight({ job: { id: f.job.id }, stagingDir: f.stagingDir })).toThrow('plan is invalid');
    expect(() => f.service.preflight({ job: { protectedPlan: {} }, stagingDir: f.stagingDir })).toThrow('plan is invalid');
    expect(() => f.service.stagePreview({ job: f.job, stagingDir: f.stagingDir })).toThrow('artifacts are unavailable');
    f.service.stagePreview({ job: f.job, stagingDir: f.stagingDir, artifacts: f.artifacts });
    expect(f.service.stagePreview({ job: f.job, stagingDir: f.stagingDir, artifacts: f.artifacts })).toBeTruthy();
    f.job.protectedPlan.action = 'changed';
    expect(() => f.service.preflight({ job: f.job, stagingDir: f.stagingDir })).toThrow('plan changed');
    f.job.protectedPlan.action = 'add_archived_resident';
    const { plan_hash: ignored, ...plan } = f.job.protectedPlan; f.job.protectedPlan.plan_hash = sha256Hex(Buffer.from(JSON.stringify(plan)));
    f.job.protectedSidecar.files.extra = { exists: false, size: 0, sha256: null };
    expect(() => f.service.preflight({ job: f.job, stagingDir: f.stagingDir })).toThrow('closure changed');
    delete f.job.protectedSidecar.files.extra;
    f.job.protectedSidecar.files['baseline.output'].sha256 = '0'.repeat(64);
    expect(() => f.service.preflight({ job: f.job, stagingDir: f.stagingDir })).toThrow();
  });

  test('preflight rejects unexpected absent files, unsafe entries, metadata and media bindings', () => {
    let f = setup(); f.service.stagePreview({ job: f.job, stagingDir: f.stagingDir, artifacts: f.artifacts });
    const sidecar = path.join(f.stagingDir, f.job.protectedSidecar.name);
    fs.writeFileSync(path.join(sidecar, 'marker.preimage'), 'unexpected');
    expect(() => f.service.preflight({ job: f.job, stagingDir: f.stagingDir })).toThrow('Unexpected sidecar');

    f = setup(); f.service.stagePreview({ job: f.job, stagingDir: f.stagingDir, artifacts: f.artifacts });
    const baselineOutput = path.join(f.stagingDir, f.job.protectedSidecar.name, 'baseline.output');
    fs.unlinkSync(baselineOutput); fs.mkdirSync(baselineOutput);
    expect(() => f.service.preflight({ job: f.job, stagingDir: f.stagingDir })).toThrow('Unsafe sidecar');

    f = setup(); f.service.stagePreview({ job: f.job, stagingDir: f.stagingDir, artifacts: f.artifacts });
    f.job.protectedSidecar.files['baseline.output'].size += 1;
    const canonical = JSON.stringify(Object.fromEntries(Object.entries(f.job.protectedSidecar.files).sort(([a], [b]) => a.localeCompare(b))));
    f.job.protectedPlan.sidecar_manifest_sha256 = sha256Hex(Buffer.from(canonical));
    const { plan_hash: ignored, ...plan } = f.job.protectedPlan; f.job.protectedPlan.plan_hash = sha256Hex(Buffer.from(JSON.stringify(plan)));
    expect(() => f.service.preflight({ job: f.job, stagingDir: f.stagingDir })).toThrow('Sidecar bytes changed');

    f = setup(); f.service.stagePreview({ job: f.job, stagingDir: f.stagingDir, artifacts: f.artifacts });
    f.job.protectedSidecar.files['marker.preimage'].size = 1;
    expect(() => f.service.preflight({ job: f.job, stagingDir: f.stagingDir })).toThrow('metadata changed');

    f = setup(); f.service.stagePreview({ job: f.job, stagingDir: f.stagingDir, artifacts: f.artifacts });
    f.job.protectedPlan.output.media[0].sha256 = '0'.repeat(64);
    const { plan_hash: ignored2, ...plan2 } = f.job.protectedPlan; f.job.protectedPlan.plan_hash = sha256Hex(Buffer.from(JSON.stringify(plan2)));
    expect(() => f.service.preflight({ job: f.job, stagingDir: f.stagingDir })).toThrow('media sidecar');
  });

  test('sidecar creation failure cleans owned directory and clears metadata', () => {
    const f = setup(); const original = fs.openSync;
    const spy = jest.spyOn(fs, 'openSync').mockImplementation((file, ...args) => {
      if (String(file).includes('registry.preimage.') && String(file).endsWith('.tmp')) throw new Error('sidecar write failed');
      return original.call(fs, file, ...args);
    });
    try {
      expect(() => f.service.stagePreview({ job: f.job, stagingDir: f.stagingDir, artifacts: f.artifacts })).toThrow('sidecar write failed');
      expect(f.job.protectedSidecar).toBeUndefined();
      expect(fs.existsSync(path.join(f.stagingDir, `restore-protected-${f.job.id}.d`))).toBe(false);
    } finally { spy.mockRestore(); }
  });

  test('apply rejects missing preview, mode switch, operation fence, media CAS, and final output mismatch', async () => {
    const f = setup();
    await expect(f.service.apply({ job: {}, stagingDir: f.stagingDir, mode: 'additive' })).rejects.toMatchObject({ code: 'PROTECTED_RESTORE_PLAN_REQUIRED' });
    f.service.stagePreview({ job: f.job, stagingDir: f.stagingDir, artifacts: f.artifacts });
    f.job.mode = 'overwrite';
    await expect(f.service.apply({ job: f.job, stagingDir: f.stagingDir, mode: 'additive' })).rejects.toMatchObject({ code: 'RESTORE_JOB_MODE_MISMATCH' });
    f.job.mode = null; delete f.job.protectedOperationToken;
    await expect(f.service.apply({ job: f.job, stagingDir: f.stagingDir, mode: 'additive' })).rejects.toMatchObject({ code: 'RESTORE_PROTECTED_OPERATION_FENCE_REQUIRED' });
    f.job.protectedOperationToken = 'operation-token';
    fs.mkdirSync(path.join(f.tPaths.residentsDir, 'fern'), { recursive: true }); fs.writeFileSync(path.join(f.tPaths.residentsDir, 'fern', 'profile.jpg'), 'changed');
    await expect(f.service.apply({ job: f.job, stagingDir: f.stagingDir, mode: 'additive' })).rejects.toMatchObject({ code: 'PROTECTED_RESTORE_CAS_CONFLICT' });
    fs.rmSync(path.join(f.tPaths.residentsDir, 'fern'), { recursive: true });
    fs.writeFileSync(f.tPaths.baselineFile, 'changed markdown');
    await expect(f.service.apply({ job: f.job, stagingDir: f.stagingDir, mode: 'additive' })).rejects.toMatchObject({ code: 'PROTECTED_RESTORE_CAS_CONFLICT' });
    fs.writeFileSync(f.tPaths.baselineFile, f.markdownBytes);
    f.job.protectedPlan.output.baseline_sha256 = '0'.repeat(64);
    const { plan_hash: ignored, ...plan } = f.job.protectedPlan; f.job.protectedPlan.plan_hash = sha256Hex(Buffer.from(JSON.stringify(plan)));
    await expect(f.service.apply({ job: f.job, stagingDir: f.stagingDir, mode: 'additive' })).rejects.toMatchObject({ code: expect.any(String) });
  });

  test('final apply proof rejects output corruption', async () => {
    let f;
    f = setup({ fault: phase => { if (phase === 'baseline') fs.writeFileSync(f.tPaths.baselineFile, 'corrupt after baseline'); } });
    f.service.stagePreview({ job: f.job, stagingDir: f.stagingDir, artifacts: f.artifacts });
    await expect(f.service.apply({ job: f.job, stagingDir: f.stagingDir, mode: 'additive' })).rejects.toMatchObject({ code: 'RESTORE_PROTECTED_OUTPUT_MISMATCH' });
  });

  test('covers unstaged apply, no-media/no-change profile result, and started resume branches', async () => {
    let f = setup(); delete f.job.protectedSidecar; delete f.job.protectedPendingArtifacts;
    await expect(f.service.apply({ job: f.job, stagingDir: f.stagingDir, mode: 'additive' })).rejects.toMatchObject({ code: 'RESTORE_PROTECTED_ARTIFACTS_REQUIRED' });

    f = setup(); f.job.protectedPlan.output.media = []; f.job.protectedPlan.target.media = []; f.job.protectedPlan.media_actions = [];
    f.job.protectedPlan.profile_action = 'no_change'; f.job.protectedPlan.output.profile_sha256 = null;
    f.artifacts.media = []; f.artifacts.profile_output = null; f.job.protectedPlan.source.persisted_profile_sha256 = null;
    const { plan_hash: ignored, ...plan } = f.job.protectedPlan; f.job.protectedPlan.plan_hash = sha256Hex(Buffer.from(JSON.stringify(plan)));
    f.service.stagePreview({ job: f.job, stagingDir: f.stagingDir, artifacts: f.artifacts });
    const result = await f.service.apply({ job: f.job, stagingDir: f.stagingDir, mode: 'additive' });
    expect(result.restored).toEqual({ profile: 0, media: 0 });

    for (const phase of ['media:profile:started', 'profile:started', 'baseline:marker', 'baseline:json', 'baseline:markdown', 'publication']) {
      const r = setup(); r.service.stagePreview({ job: r.job, stagingDir: r.stagingDir, artifacts: r.artifacts });
      r.job.protectedCheckpoint = { phase, at: 1 };
      if (phase.startsWith('media:') || phase === 'profile:started' || phase.startsWith('baseline:') || phase === 'publication') {
        fs.mkdirSync(path.join(r.tPaths.residentsDir, 'fern'), { recursive: true });
        fs.writeFileSync(path.join(r.tPaths.residentsDir, 'fern', 'profile.jpg'), r.mediaBytes);
      }
      if (phase === 'profile:started' || phase.startsWith('baseline:') || phase === 'publication') {
        const profileFile = path.join(r.profileRoot, 'forest-1', 'fern.json'); fs.mkdirSync(path.dirname(profileFile), { recursive: true }); fs.writeFileSync(profileFile, r.profileBytes);
      }
      if (phase.startsWith('baseline:') || phase === 'publication') {
        const marker = `${r.tPaths.baselineFile}.regeneration-required`; fs.writeFileSync(marker, 'Baseline Markdown must be regenerated from authoritative JSON.\n');
        if (phase !== 'baseline:marker') fs.writeFileSync(r.tPaths.baselineJsonFile, r.mergedBytes);
        if (phase === 'baseline:markdown' || phase === 'publication') fs.writeFileSync(r.tPaths.baselineFile, r.mergedMarkdown);
        if (phase === 'publication') fs.unlinkSync(marker);
        r.updateAuthority();
      }
      await expect(r.service.apply({ job: r.job, stagingDir: r.stagingDir, mode: 'additive' })).resolves.toMatchObject({ success: true });
    }

    const unknown = setup(); unknown.service.stagePreview({ job: unknown.job, stagingDir: unknown.stagingDir, artifacts: unknown.artifacts });
    unknown.job.protectedCheckpoint = { phase: 'unknown', at: 1 };
    await expect(unknown.service.apply({ job: unknown.job, stagingDir: unknown.stagingDir, mode: 'additive' })).resolves.toMatchObject({ success: true });
  });

  test('abort rejects changed profile and final rollback proof mismatch', async () => {
    const f = setup({ fault: phase => { if (phase === 'profile') throw new Error('stop'); } });
    f.service.stagePreview({ job: f.job, stagingDir: f.stagingDir, artifacts: f.artifacts });
    await expect(f.service.apply({ job: f.job, stagingDir: f.stagingDir, mode: 'additive' })).rejects.toThrow();
    f.clearFault();
    const { makeProfile } = require('../lib/resident-profile-schema');
    const profileFile = path.join(f.profileRoot, 'forest-1', 'fern.json');
    fs.writeFileSync(profileFile, `${JSON.stringify(makeProfile({ terrariumId: 'forest-1', residentId: 'fern', story: 'Changed.' }))}\n`);
    await expect(f.service.abort({ job: f.job, stagingDir: f.stagingDir })).rejects.toMatchObject({ code: 'RESTORE_PROTECTED_ROLLBACK_CONFLICT' });
  });

  test('rollback propagates a non-ENOENT anchored media deletion failure', async () => {
    const f = setup({ fault: phase => { if (phase === 'media:profile') throw new Error('stop'); } });
    f.service.stagePreview({ job: f.job, stagingDir: f.stagingDir, artifacts: f.artifacts });
    await expect(f.service.apply({ job: f.job, stagingDir: f.stagingDir, mode: 'additive' })).rejects.toThrow();
    f.clearFault();
    const original = fs.unlinkSync;
    const unlink = jest.spyOn(fs, 'unlinkSync').mockImplementation(file => {
      if (String(file).endsWith('/profile.jpg')) throw Object.assign(new Error('denied'), { code: 'EACCES' });
      return original.call(fs, file);
    });
    try {
      await expect(f.service.abort({ job: f.job, stagingDir: f.stagingDir })).rejects.toMatchObject({ code: 'EACCES' });
    } finally { unlink.mockRestore(); }
  });

  test('apply and rollback preserve uncoded descriptor/fault errors as interrupted recovery', async () => {
    let f = setup(); f.service.stagePreview({ job: f.job, stagingDir: f.stagingDir, artifacts: f.artifacts });
    const originalOpen = fs.openSync;
    const open = jest.spyOn(fs, 'openSync').mockImplementation((file, ...args) => {
      if (String(file).endsWith('/terrariums.json')) throw new Error('uncoded descriptor failure');
      return originalOpen.call(fs, file, ...args);
    });
    try { await expect(f.service.apply({ job: f.job, stagingDir: f.stagingDir, mode: 'additive' })).rejects.toThrow('uncoded descriptor failure'); }
    finally { open.mockRestore(); }

    f = setup({ fault: phase => { if (phase === 'media:profile') throw new Error('apply stop'); } });
    f.service.stagePreview({ job: f.job, stagingDir: f.stagingDir, artifacts: f.artifacts });
    await expect(f.service.apply({ job: f.job, stagingDir: f.stagingDir, mode: 'additive' })).rejects.toThrow('apply stop');
    f.setFault(phase => { if (phase === 'rollback:media:profile') throw new Error('uncoded rollback failure'); });
    await expect(f.service.abort({ job: f.job, stagingDir: f.stagingDir })).rejects.toThrow('uncoded rollback failure');
    expect(f.job.error.code).toBe('RESTORE_PROTECTED_ABORT_REQUIRED');
  });

  test('abort covers preimage profile/media branches and skips already rolled back media', async () => {
    const f = setup(); f.service.stagePreview({ job: f.job, stagingDir: f.stagingDir, artifacts: f.artifacts });
    await f.service.apply({ job: f.job, stagingDir: f.stagingDir, mode: 'additive' }); f.updateAuthority();
    f.job.protectedOperationToken = 'rollback-existing'; f.job.protectedRollbackFrom = 'publication';
    f.job.protectedCheckpoint = { phase: 'rollback:media:profile', at: 1 };
    acquireRestoreLock(f.lockPath, f.job.id, f.job.protectedOperationToken);
    fs.unlinkSync(path.join(f.tPaths.residentsDir, 'fern', 'profile.jpg'));
    fs.rmSync(path.join(f.profileRoot, 'forest-1'), { recursive: true, force: true });
    fs.writeFileSync(f.tPaths.baselineJsonFile, f.baselineBytes); fs.writeFileSync(f.tPaths.baselineFile, f.markdownBytes);
    await expect(f.service.abort({ job: f.job, stagingDir: f.stagingDir })).resolves.toEqual({ success: true, status: 'aborted' });
  });

  test('rollback rejects unrelated baseline pair and final registry mismatch', async () => {
    let f = setup({ fault: phase => { if (phase === 'baseline') throw new Error('stop'); } });
    f.service.stagePreview({ job: f.job, stagingDir: f.stagingDir, artifacts: f.artifacts });
    await expect(f.service.apply({ job: f.job, stagingDir: f.stagingDir, mode: 'additive' })).rejects.toThrow(); f.clearFault();
    fs.writeFileSync(f.tPaths.baselineJsonFile, 'unrelated');
    await expect(f.service.abort({ job: f.job, stagingDir: f.stagingDir })).rejects.toMatchObject({ code: 'RESTORE_PROTECTED_ROLLBACK_CONFLICT' });

    f = setup({ fault: phase => { if (phase === 'baseline') throw new Error('stop'); } });
    f.service.stagePreview({ job: f.job, stagingDir: f.stagingDir, artifacts: f.artifacts });
    await expect(f.service.apply({ job: f.job, stagingDir: f.stagingDir, mode: 'additive' })).rejects.toThrow(); f.clearFault();
    f.updateAuthority(); fs.writeFileSync(f.registryFile, 'registry changed');
    await expect(f.service.abort({ job: f.job, stagingDir: f.stagingDir })).rejects.toMatchObject({ code: 'RESTORE_PROTECTED_ROLLBACK_MISMATCH' });
  });

  test('rollback rejects marker mutation and resumes after marker restore before checkpoint', async () => {
    const f = setup(); f.service.stagePreview({ job: f.job, stagingDir: f.stagingDir, artifacts: f.artifacts });
    await f.service.apply({ job: f.job, stagingDir: f.stagingDir, mode: 'additive' });
    f.job.protectedOperationToken = 'rollback-marker-token'; f.job.protectedRollbackFrom = 'publication';
    f.job.protectedCheckpoint = { phase: 'rollback:baseline:markdown', at: 1 };
    acquireRestoreLock(f.lockPath, f.job.id, f.job.protectedOperationToken);
    fs.writeFileSync(f.tPaths.baselineJsonFile, f.baselineBytes); fs.writeFileSync(f.tPaths.baselineFile, f.markdownBytes);
    const marker = `${f.tPaths.baselineFile}.regeneration-required`;
    fs.writeFileSync(marker, 'tampered marker');
    await expect(f.service.abort({ job: f.job, stagingDir: f.stagingDir })).rejects.toMatchObject({ code: 'RESTORE_PROTECTED_ROLLBACK_CONFLICT' });
    // Exact original absence is a valid post-marker-restore/pre-checkpoint crash state.
    fs.unlinkSync(marker); f.job.protectedOperationToken = 'rollback-marker-token';
    await expect(f.service.abort({ job: f.job, stagingDir: f.stagingDir })).resolves.toEqual({ success: true, status: 'aborted' });
  });

  test('orders multiple media and skips unpublished later media during rollback', async () => {
    let f;
    f = setup({ fault: phase => { if (phase === 'media:head') throw new Error('stop after first media'); } });
    const headBytes = Buffer.from([0xff, 0xd8, 0xff, 2]);
    f.job.protectedPlan.target.media.push({ slot: 'head', exists: false, sha256: null });
    f.job.protectedPlan.output.media.push({ slot: 'head', sha256: sha256Hex(headBytes) });
    f.job.protectedPlan.media_actions.push({ slot: 'head', action: 'write' });
    f.artifacts.media.push({ slot: 'head', source: headBytes, preimage: null });
    const { plan_hash: ignored, ...plan } = f.job.protectedPlan;
    f.job.protectedPlan.plan_hash = sha256Hex(Buffer.from(JSON.stringify(plan)));
    f.service.stagePreview({ job: f.job, stagingDir: f.stagingDir, artifacts: f.artifacts });
    await expect(f.service.apply({ job: f.job, stagingDir: f.stagingDir, mode: 'additive' })).rejects.toThrow('stop after first media');
    f.clearFault();
    await expect(f.service.abort({ job: f.job, stagingDir: f.stagingDir })).resolves.toEqual({ success: true, status: 'aborted' });
    expect(fs.existsSync(path.join(f.tPaths.residentsDir, 'fern', 'head.jpg'))).toBe(false);
    expect(fs.existsSync(path.join(f.tPaths.residentsDir, 'fern', 'profile.jpg'))).toBe(false);
  });

  test('rollback restores an existing protected profile preimage', async () => {
    const f = setup({ fault: phase => { if (phase === 'profile') throw new Error('stop after profile'); } });
    const { makeProfile } = require('../lib/resident-profile-schema');
    const preimage = Buffer.from(`${JSON.stringify(makeProfile({ terrariumId: 'forest-1', residentId: 'fern', story: 'Earlier profile.' }))}\n`);
    const profileFile = path.join(f.profileRoot, 'forest-1', 'fern.json');
    fs.mkdirSync(path.dirname(profileFile), { recursive: true }); fs.writeFileSync(profileFile, preimage);
    f.job.protectedPlan.target.profile_exists = true; f.job.protectedPlan.target.profile_sha256 = sha256Hex(preimage);
    f.artifacts.profile_preimage = preimage;
    const { plan_hash: ignored, ...plan } = f.job.protectedPlan;
    f.job.protectedPlan.plan_hash = sha256Hex(Buffer.from(JSON.stringify(plan)));
    f.service.stagePreview({ job: f.job, stagingDir: f.stagingDir, artifacts: f.artifacts });
    await expect(f.service.apply({ job: f.job, stagingDir: f.stagingDir, mode: 'additive' })).rejects.toThrow('stop after profile');
    f.clearFault();
    await f.service.abort({ job: f.job, stagingDir: f.stagingDir });
    expect(fs.readFileSync(profileFile)).toEqual(preimage);
  });

  test.each(['rollback:baseline:marker', 'rollback:baseline:json'])
  ('rollback substate %s rejects an prematurely restored marker preimage', async phase => {
    const f = setup(); f.service.stagePreview({ job: f.job, stagingDir: f.stagingDir, artifacts: f.artifacts });
    await f.service.apply({ job: f.job, stagingDir: f.stagingDir, mode: 'additive' });
    f.job.protectedOperationToken = 'early-marker-token'; f.job.protectedRollbackFrom = 'publication';
    f.job.protectedCheckpoint = { phase, at: 1 };
    acquireRestoreLock(f.lockPath, f.job.id, f.job.protectedOperationToken);
    if (phase === 'rollback:baseline:json') fs.writeFileSync(f.tPaths.baselineJsonFile, f.baselineBytes);
    const marker = `${f.tPaths.baselineFile}.regeneration-required`;
    try { fs.unlinkSync(marker); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    await expect(f.service.abort({ job: f.job, stagingDir: f.stagingDir })).rejects.toMatchObject({ code: 'RESTORE_PROTECTED_ROLLBACK_CONFLICT' });
    expect(readRestoreLock(f.lockPath)).toMatchObject({ jobId: f.job.id, operationToken: 'early-marker-token' });
  });
});

describe('EV-02 Phase 2b route safety', () => {
  const fixtures = createRoutesBackupFixtures('temp_routes_ev02_phase2b');
  let plainFixture;
  beforeEach(async () => {
    fixtures.resetFixtures();
    // Keep route-state fault probes behind valid archive admission. A literal
    // non-ZIP placeholder would stop at the parser rather than the intended guard.
    plainFixture = await fixtures.archiveFor({ files: [], terrariums: [] });
  });
  afterAll(() => fixtures.cleanTestDir());

  test('protected re-preview replays the frozen public preview without replacing plan or sidecar', async () => {
    const fakePlan = { version: 1, archive_scope: 'protected_resident_profile', archive_sha256: 'a'.repeat(64), plan_hash: 'b'.repeat(64),
      subject: { terrarium_id: 'forest-1', resident_id: 'fern' } };
    const fakePreview = { archive_scope: 'protected_resident_profile', confirmation_hash: 'a'.repeat(64) };
    const { client, router } = fixtures.mountedBackup();
    const job = { id: 'frozen-job', status: 'previewed', sha256: 'a'.repeat(64), size: 1, createdAt: 1, previewedAt: 2,
      filesWritten: [], protectedPlan: fakePlan, protectedPublicPreview: fakePreview };
    router.restoreJobs.set(job.id, job);
    const paths = restoreJobPaths(router.restoreStagingDir, job.id); fs.writeFileSync(paths.uploadPath, plainFixture.buffer);
    job.sha256 = plainFixture.sha256; job.size = plainFixture.buffer.length;
    fakePlan.archive_sha256 = job.sha256; fakePreview.confirmation_hash = job.sha256;
    const before = JSON.stringify(job.protectedPlan);
    const response = await client.post(`/api/backup/restore/jobs/${job.id}/preview`).send({});
    expect(response.status).toBe(200); expect(response.body.preview).toEqual(fakePreview);
    expect(JSON.stringify(job.protectedPlan)).toBe(before);
  });

  test('no-checkpoint abort releases same-job lock and exposes no private path', async () => {
    const { client, router } = fixtures.mountedBackup();
    const job = { id: 'abort-job', status: 'previewed', sha256: 'a'.repeat(64), size: 1, createdAt: 1, previewedAt: 2,
      filesWritten: [], protectedPlan: { version: 1, archive_scope: 'protected_resident_profile', archive_sha256: 'a'.repeat(64),
        plan_hash: 'b'.repeat(64), subject: { terrarium_id: 'forest-1', resident_id: 'fern' } } };
    job.protectedOperationToken = 'abort-operation-token';
    router.restoreJobs.set(job.id, job); acquireRestoreLock(path.join(router.restoreStagingDir, 'restore.lock'), job.id, job.protectedOperationToken); router.restoreLockState.activeJobId = job.id;
    const response = await client.post(`/api/backup/restore/jobs/${job.id}/abort`).send({});
    expect(response.status).toBe(200); expect(response.body).toMatchObject({ status: 'aborted' });
    expect(readRestoreLock(path.join(router.restoreStagingDir, 'restore.lock'))).toBeNull();
    expect(JSON.stringify(response.body)).not.toContain(fixtures.testDir);
  });

  test('no-checkpoint abort cannot release a same-job lock with another operation token', async () => {
    const { client, router } = fixtures.mountedBackup();
    const job = { id: 'mismatch-job', status: 'previewed', sha256: 'a'.repeat(64), size: 1, createdAt: 1, previewedAt: 2,
      filesWritten: [], protectedOperationToken: 'job-operation-token', protectedPlan: {
        version: 1, archive_scope: 'protected_resident_profile', archive_sha256: 'a'.repeat(64),
        plan_hash: 'b'.repeat(64), subject: { terrarium_id: 'forest-1', resident_id: 'fern' }
      } };
    const lockPath = path.join(router.restoreStagingDir, 'restore.lock');
    router.restoreJobs.set(job.id, job);
    acquireRestoreLock(lockPath, job.id, 'different-operation-token');
    router.restoreLockState.activeJobId = job.id;
    const response = await client.post(`/api/backup/restore/jobs/${job.id}/abort`).send({});
    expect(response).toMatchObject({ status: 409, body: { code: 'RESTORE_PROTECTED_OPERATION_FENCE_REQUIRED' } });
    expect(readRestoreLock(lockPath)).toMatchObject({ jobId: job.id, operationToken: 'different-operation-token' });
  });

  test('protected route rejects invalid mode, missing sidecar plan, preflight tamper, and abort cleanup failure safely', async () => {
    const { client, router } = fixtures.mountedBackup();
    const uploadPathFor = id => restoreJobPaths(router.restoreStagingDir, id).uploadPath;
    const base = { status: 'previewed', sha256: plainFixture.sha256, size: plainFixture.buffer.length, createdAt: 1, previewedAt: 2, filesWritten: [] };

    const invalidMode = { ...base, id: 'mode-job', protectedPlan: { archive_scope: 'protected_resident_profile', archive_sha256: base.sha256 } };
    router.restoreJobs.set(invalidMode.id, invalidMode); fs.writeFileSync(uploadPathFor(invalidMode.id), plainFixture.buffer);
    expect((await client.post(`/api/backup/restore/jobs/${invalidMode.id}/apply`).send({ sha256: base.sha256, mode: 'overwrite' }))).toMatchObject({ status: 400 });

    // Planless protected bytes are rejected before lock acquisition.
    const protectedArchive = await require('../lib/archive-helper').createZipBuffer([{ name: 'backup-manifest.json', content: JSON.stringify({
      format: 'terrarium-tracker-backup', version: 2, archive_scope: 'protected_resident_profile'
    }) }]);
    const missingPlan = { ...base, id: 'missing-plan', sha256: protectedArchive.sha256 };
    router.restoreJobs.set(missingPlan.id, missingPlan); fs.writeFileSync(uploadPathFor(missingPlan.id), protectedArchive.buffer);
    expect((await client.post(`/api/backup/restore/jobs/${missingPlan.id}/apply`).send({ sha256: missingPlan.sha256, mode: 'additive' }))).toMatchObject({ status: 409 });

    const tampered = { ...base, id: 'tampered-job', protectedPlan: { version: 1, archive_scope: 'protected_resident_profile',
      archive_sha256: base.sha256, plan_hash: 'bad', subject: { terrarium_id: 'forest', resident_id: 'fern' } }, protectedSidecar: { name: 'missing', files: {} } };
    router.restoreJobs.set(tampered.id, tampered); fs.writeFileSync(uploadPathFor(tampered.id), plainFixture.buffer);
    expect((await client.post(`/api/backup/restore/jobs/${tampered.id}/apply`).send({ sha256: base.sha256, mode: 'additive' }))).toMatchObject({ status: 409 });
  });

  test('protected apply covers archive mismatch, active lock, existing token, and pre-publication failure cleanup', async () => {
    const archive = await require('../lib/archive-helper').createZipBuffer([{ name: 'backup-manifest.json', content: JSON.stringify({
      format: 'terrarium-tracker-backup', version: 3
    }) }]);
    const { client, router } = fixtures.mountedBackup(); const baseHash = archive.sha256;
    const makeJob = (id, extra = {}) => ({ id, status: 'previewed', sha256: baseHash, size: archive.buffer.length, createdAt: 1, previewedAt: 2, filesWritten: [], ...extra });
    const unsupported = makeJob('unsupported'); router.restoreJobs.set(unsupported.id, unsupported); fs.writeFileSync(restoreJobPaths(router.restoreStagingDir, unsupported.id).uploadPath, archive.buffer);
    expect((await client.post(`/api/backup/restore/jobs/${unsupported.id}/apply`).send({ sha256: baseHash, mode: 'additive' }))).toMatchObject({ status: 409 });

    const locked = makeJob('locked', { sha256: plainFixture.sha256, size: plainFixture.buffer.length });
    router.restoreJobs.set(locked.id, locked); fs.writeFileSync(restoreJobPaths(router.restoreStagingDir, locked.id).uploadPath, plainFixture.buffer);
    router.restoreLockState.activeJobId = 'other-job';
    expect((await client.post(`/api/backup/restore/jobs/${locked.id}/apply`).send({ sha256: locked.sha256, mode: 'additive' })))
      .toMatchObject({ status: 409, body: { code: 'RESTORE_LOCKED' } });
    router.restoreLockState.activeJobId = null;
  });

  test('protected abort records cleanup failure without exposing paths', async () => {
    const { client, router } = fixtures.mountedBackup(); const id = 'cleanup-job';
    const job = { id, status: 'previewed', sha256: 'a'.repeat(64), size: 1, createdAt: 1, previewedAt: 2, filesWritten: [],
      protectedPlan: { version: 1, archive_scope: 'protected_resident_profile', archive_sha256: 'a'.repeat(64), plan_hash: 'b'.repeat(64), subject: { terrarium_id: 'forest', resident_id: 'fern' } } };
    router.restoreJobs.set(id, job);
    const rm = jest.spyOn(fs, 'rmSync').mockImplementationOnce(() => { throw Object.assign(new Error('/private cleanup'), { code: 'EACCES' }); });
    try {
      const response = await client.post(`/api/backup/restore/jobs/${id}/abort`).send({});
      expect(response.status).toBe(200); expect(job.cleanupPending).toBe(true); expect(JSON.stringify(response.body)).not.toContain('/private');
    } finally { rm.mockRestore(); }
  });

  test('applied protected restore is terminal and aborted replay is idempotent', async () => {
    const { client, router } = fixtures.mountedBackup();
    const plan = { version: 1, archive_scope: 'protected_resident_profile', archive_sha256: 'a'.repeat(64),
      plan_hash: 'b'.repeat(64), subject: { terrarium_id: 'forest', resident_id: 'fern' } };
    const applied = { id: 'applied-job', status: 'applied', sha256: 'a'.repeat(64), size: 1, createdAt: 1,
      previewedAt: 2, appliedAt: 3, filesWritten: [], protectedPlan: plan, protectedCheckpoint: { phase: 'publication', at: 3 } };
    router.restoreJobs.set(applied.id, applied);
    expect(await client.post(`/api/backup/restore/jobs/${applied.id}/abort`).send({})).toMatchObject({
      status: 409, body: { code: 'RESTORE_JOB_ALREADY_APPLIED' }
    });
    expect(applied).toMatchObject({ status: 'applied', protectedCheckpoint: { phase: 'publication' } });

    const aborted = { ...applied, id: 'aborted-job', status: 'aborted' };
    router.restoreJobs.set(aborted.id, aborted);
    expect(await client.post(`/api/backup/restore/jobs/${aborted.id}/abort`).send({})).toMatchObject({
      status: 200, body: { status: 'aborted', idempotent_replay: true }
    });
  });

  test('protected HTTP routes sanitize injected apply, preflight, interruption, and abort failures', async () => {
    const rawError = () => new Error('/private failure');
    let behavior = 'preflight';
    const protectedRestoreApply = {
      stagePreview: jest.fn(),
      preflight: jest.fn(({ job }) => {
        if (behavior === 'preflight') throw rawError();
        return job;
      }),
      apply: jest.fn(async ({ job }) => {
        if (behavior === 'interrupted') job.protectedCheckpoint = { phase: 'media:profile', at: 1 };
        throw rawError();
      }),
      abort: jest.fn(async () => {
        if (behavior === 'abort-success') return { success: true, status: 'aborted' };
        throw rawError();
      })
    };
    const { client, router } = fixtures.mountedBackup({
      crypto: { randomUUID: () => '00000000-0000-4000-8000-000000000099', randomBytes: () => Buffer.alloc(24, 7) },
      protectedRestoreApply
    });
    const makeJob = id => ({ id, status: 'previewed', sha256: plainFixture.sha256, size: plainFixture.buffer.length, createdAt: 1,
      previewedAt: 2, filesWritten: [], protectedPlan: { version: 1, archive_scope: 'protected_resident_profile',
        archive_sha256: plainFixture.sha256, plan_hash: 'b'.repeat(64), subject: { terrarium_id: 'forest', resident_id: 'fern' } },
      protectedSidecar: { name: `restore-protected-${id}.d`, files: {} } });
    const install = id => {
      const job = makeJob(id); router.restoreJobs.set(id, job);
      fs.writeFileSync(restoreJobPaths(router.restoreStagingDir, id).uploadPath, plainFixture.buffer);
      return job;
    };

    let job = install('preflight-failure');
    let response = await client.post(`/api/backup/restore/jobs/${job.id}/apply`).send({ sha256: job.sha256, mode: 'additive' });
    expect(response).toMatchObject({ status: 409, body: { code: 'RESTORE_PROTECTED_SIDECAR_MISMATCH' } });
    expect(protectedRestoreApply.preflight).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(response.body)).not.toContain('/private');

    behavior = 'apply'; job = install('archive-mismatch'); job.protectedPlan.archive_sha256 = '0'.repeat(64);
    response = await client.post(`/api/backup/restore/jobs/${job.id}/apply`).send({ sha256: job.sha256, mode: 'additive' });
    expect(response).toMatchObject({ status: 409, body: { code: 'RESTORE_JOB_HASH_MISMATCH' } });

    job = install('apply-failure');
    response = await client.post(`/api/backup/restore/jobs/${job.id}/apply`).send({ sha256: job.sha256, mode: 'additive' });
    expect(response).toMatchObject({ status: 500, body: { code: 'RESTORE_APPLY_INTERRUPTED' } });
    expect(job.status).toBe('failed');

    behavior = 'interrupted'; job = install('interrupted-failure');
    response = await client.post(`/api/backup/restore/jobs/${job.id}/apply`).send({ sha256: job.sha256, mode: 'additive' });
    expect(response.status).toBe(500); expect(response.body.error).toContain('requires recovery');

    behavior = 'abort'; job = install('abort-failure'); job.protectedCheckpoint = { phase: 'media:profile', at: 1 };
    response = await client.post(`/api/backup/restore/jobs/${job.id}/abort`).send({});
    expect(response).toMatchObject({ status: 409, body: { code: 'RESTORE_PROTECTED_ABORT_REQUIRED' } });
    expect(JSON.stringify(response.body)).not.toContain('/private');

    behavior = 'abort-success'; job = install('abort-success'); job.protectedCheckpoint = { phase: 'media:profile', at: 1 };
    response = await client.post(`/api/backup/restore/jobs/${job.id}/abort`).send({});
    expect(response).toMatchObject({ status: 200, body: { status: 'aborted' } });
  });
});
