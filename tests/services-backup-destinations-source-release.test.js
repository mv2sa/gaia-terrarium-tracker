'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { createBackupDestinationService } = require('../lib/services/backup-destinations');
const { assessFutureAllocations } = require('../lib/backup-capacity-preflight');
const { identityFromStat } = require('../lib/backup-destination-publication');
const { receiptBytes } = require('../lib/backup-destination-contract');
const { assertVerifiedDestinationEvidence, cleanupUnpublishedDestination,
  createBackupDestinationSourceReleaseCoordinator } =
  require('../lib/backup-destination-source-release');
const {
  createMemoryBackupDestinationJournal, prepareService, journalAttempt, deliveryPath, removeFixtureRoot
} = require('./helpers/backup-destinations-backend-fixture');

const SOURCE_RELEASE_SUCCESS = Object.freeze({ sourceReleased: true, cleanupComplete: true, reconciliationRequired: false });
const SOURCE_RELEASE_DEFERRED = Object.freeze({ sourceReleased: false, cleanupComplete: false, reconciliationRequired: true });

test('source-release coordinator defaults and missing local records fail toward a blocked projection', async () => {
  const defaults = createBackupDestinationSourceReleaseCoordinator();
  expect(defaults).toEqual(expect.objectContaining({ required: expect.any(Function),
    reconcile: expect.any(Function), projectPending: expect.any(Function) }));
  expect(defaults.projectPending({ attempts: [{ attemptId: 'journal-only' }], blocked: false, missingList: false }))
    .toMatchObject({ attempts: [{ attemptId: 'journal-only' }], blocked: false, missingList: false });
  const attempts = new Map();
  const journal = { getAttempt: id => attempts.get(id), needsSourceReleaseReconciliation: () => true };
  let rootCalls = 0;
  const coordinator = createBackupDestinationSourceReleaseCoordinator({ journal,
    artifactProvider: { async reconcileSourceRelease() { throw new Error('must not release without root evidence'); } },
    unsafeRuntime: new Set(), journalPendingAttempts: () => ({ attempts: [], blocked: false, missingList: false }),
    isActive: () => false, rememberAttempt() {}, rootForAttempt() { rootCalls++; throw new Error('generated root refusal'); },
    snapshot() {}, sourceReleaseDto: attempt => ({ attemptId: attempt.attemptId, held: true }), dto: attempt => attempt
  });
  function makeAttempt(index) {
    const attemptId = `attempt-${index}`;
    const request = { idempotencyKey: `key-${index}`, requestFingerprint: `fingerprint-${index}`,
      destinationId: 'destination', configRevision: 'revision', sourceJobId: 'source',
      sourceSha256: 'sha', sourceBytes: 1, riskAcknowledged: true, riskCondition: 'unknown' };
    const attempt = { attemptId, ...request, status: 'verified', phase: 'complete',
      resumePhase: 'complete', verifiedAt: 1, sourceHold: true };
    attempts.set(attemptId, attempt);
    return { attempt, request, fingerprint: request.requestFingerprint };
  }
  for (let index = 0; index < 129; index++) {
    const { attempt, request, fingerprint } = makeAttempt(index);
    await expect(coordinator.reconcile({}, {}, attempt, request, fingerprint))
      .resolves.toMatchObject({ attemptId: attempt.attemptId, held: true });
  }
  const projection = coordinator.projectPending({ attempts: null, blocked: false, missingList: false });
  expect(projection).toMatchObject({ blocked: true, missingList: false });
  expect(projection.attempts).toHaveLength(128);
  expect(projection.attempts.at(-1).attemptId).toBe('attempt-127');
  const overflow = makeAttempt(129);
  expect(coordinator.required(overflow.attempt)).toBe(true);
  expect(await coordinator.reconcile({}, {}, overflow.attempt, overflow.request, overflow.fingerprint))
    .toEqual({ attemptId: overflow.attempt.attemptId, held: true });
  expect(rootCalls).toBe(128);
  const cancelledReplay = createBackupDestinationSourceReleaseCoordinator({
    sourceReleaseDto: attempt => ({ attemptId: attempt.attemptId, held: true })
  });
  await expect(cancelledReplay.reconcile({}, {}, { attemptId: 'without-request' }, null, null))
    .resolves.toEqual({ attemptId: 'without-request', held: true });
});

function journalWithReleaseBarriers() {
  const memory = createMemoryBackupDestinationJournal();
  const barriers = new Set();
  return Object.freeze({
    ...memory,
    status() {
      const current = memory.status();
      return Object.freeze({ ...current,
        hasSourceHolds: current.attempts > 0 && (memory.listPending().length > 0 || barriers.size > 0) });
    },
    listPending() {
      const rows = new Map(memory.listPending().map(item => [item.attemptId, item]));
      for (const id of barriers) {
        const record = memory.getAttempt(id);
        if (record) rows.set(id, record);
      }
      return [...rows.values()];
    },
    needsSourceReleaseReconciliation(id) {
      const record = memory.getAttempt(id);
      return barriers.has(id) || Boolean(record && record.sourceHold === true &&
        ['verified', 'failed', 'cancelled'].includes(record.status));
    },
    markSourceReleaseBarrier(id) { barriers.add(id); },
    clearSourceReleaseBarrier(id) { barriers.delete(id); },
    holdsSourceJob(jobId) {
      return memory.holdsSourceJob(jobId) || [...barriers].some(id => memory.getAttempt(id)?.sourceJobId === jobId);
    }
  });
}

function createService(fixture, journal, artifactProvider) {
  return createBackupDestinationService({ fs, path, crypto, now: () => 1_800_000_000_000,
    getOwner: req => req?.actor || null, isOwnerLive: () => true,
    artifactProvider, journal, assessFutureAllocations, config: fixture.configured.config });
}

function seedVerifiedDestination(fixture, journal, attemptId, verifiedAt, bytes, idempotencyKey) {
  const archivePath = deliveryPath(fixture.destination, attemptId, 'zip');
  fs.writeFileSync(archivePath, bytes, { flag: 'wx', mode: 0o600 });
  const publishedIdentity = identityFromStat(fs.lstatSync(archivePath));
  const record = journalAttempt(fixture, { attemptId, ...(idempotencyKey ? { idempotencyKey } : {}),
    status: 'verified', phase: 'complete', resumePhase: 'complete',
    verifiedAt: Date.parse(verifiedAt), copiedBytes: bytes.length, outputSha256: fixture.sourceProvider.metadata.sha256,
    outputBytes: bytes.length, publishedIdentity });
  const receiptPath = deliveryPath(fixture.destination, attemptId, 'receipt.json');
  fs.writeFileSync(receiptPath, receiptBytes(record, verifiedAt), { flag: 'wx', mode: 0o600 });
  const receiptIdentity = identityFromStat(fs.lstatSync(receiptPath));
  return { ...record, receiptIdentity };
}

test('GET reports a verified restart barrier without cleanup; exact Owner POST validates receipt then reconciles it', async () => {
  const bytes = Buffer.from('verified restart barrier bytes');
  const journal = journalWithReleaseBarriers();
  const fixture = prepareService('service-release-verified', bytes, { journal });
  const attemptId = '00000000-0000-4000-8000-000000000481';
  const verifiedAt = '2026-02-03T04:05:06.000Z';
  const record = seedVerifiedDestination(fixture, journal, attemptId, verifiedAt, bytes);
  journal.seedAttempt({ ...record, sourceHold: false });
  journal.markSourceReleaseBarrier(attemptId);
  let releaseCalls = 0;
  const artifactProvider = Object.freeze({
    acquire: args => fixture.sourceProvider.provider.acquire(args),
    async reconcileSourceRelease(id) {
      releaseCalls++;
      expect(id).toBe(attemptId);
      fs.unlinkSync(fixture.sourceProvider.sourcePath);
      journal.updateAttempt(id, { sourceHold: false });
      journal.clearSourceReleaseBarrier(id);
      return SOURCE_RELEASE_SUCCESS;
    }
  });
  const service = createService(fixture, journal, artifactProvider);
  try {
    const before = await service.status(fixture.req);
    expect(before).toMatchObject({ state: 'reconciliation-required', attempts: [{
      attempt_id: attemptId, idempotency_key: record.idempotencyKey, status: 'verified',
      receipt: { verified_at: verifiedAt }, reconciliation_required: true,
      source_release_reconciliation_required: true
    }] });
    expect(fs.existsSync(fixture.sourceProvider.sourcePath)).toBe(true);
    expect(fs.existsSync(deliveryPath(fixture.destination, attemptId, 'zip'))).toBe(true);
    expect(releaseCalls).toBe(0);

    const reconciled = await service.create(fixture.req, fixture.request());
    expect(reconciled).toMatchObject({ attempt_id: attemptId, idempotency_key: record.idempotencyKey,
      status: 'verified', receipt: { verified_at: verifiedAt }, reconciliation_required: false,
      source_release_reconciliation_required: false });
    expect(releaseCalls).toBe(1);
    expect(fs.existsSync(fixture.sourceProvider.sourcePath)).toBe(false);
    expect(fs.existsSync(deliveryPath(fixture.destination, attemptId, 'zip'))).toBe(true);
    expect(fs.existsSync(deliveryPath(fixture.destination, attemptId, 'receipt.json'))).toBe(true);
    expect(fixture.sourceProvider.acquisitions).toBe(0);
  } finally {
    try { await service.close(); } catch (_) {}
    await fixture.service.close(); fixture.sourceProvider.close(); removeFixtureRoot(fixture.root);
    bytes.fill(0);
  }
});

test('failed or cancelled restart barriers clean only a closed owned temp; missing ports and bad destination proof retain them', async () => {
  const journal = journalWithReleaseBarriers();
  const fixture = prepareService('service-release-unpublished', Buffer.from('failed restart source'), { journal });
  const attemptId = '00000000-0000-4000-8000-000000000483';
  const tempPath = deliveryPath(fixture.destination, attemptId, 'tmp');
  fs.writeFileSync(tempPath, 'owned unpublished temp', { flag: 'wx', mode: 0o600 });
  const base = journalAttempt(fixture, { attemptId, idempotencyKey: '00000000-0000-4000-8000-000000000484',
    status: 'failed', phase: 'failed', resumePhase: 'failed', sourceHold: false,
    copiedBytes: 4, tempIdentity: identityFromStat(fs.lstatSync(tempPath)) });
  journal.seedAttempt(base);
  journal.markSourceReleaseBarrier(attemptId);
  let calls = 0;
  const provider = Object.freeze({ acquire: args => fixture.sourceProvider.provider.acquire(args),
    async reconcileSourceRelease(id) {
      calls++;
      expect(fs.existsSync(tempPath)).toBe(false);
      fs.unlinkSync(fixture.sourceProvider.sourcePath);
      journal.updateAttempt(id, { sourceHold: false });
      journal.clearSourceReleaseBarrier(id);
      return SOURCE_RELEASE_SUCCESS;
    } });
  const service = createService(fixture, journal, provider);
  try {
    const status = await service.status(fixture.req);
    expect(status.attempts).toMatchObject([{ attempt_id: attemptId, status: 'failed',
      reconciliation_required: true, source_release_reconciliation_required: true }]);
    expect(fs.existsSync(tempPath)).toBe(true);
    expect(calls).toBe(0);
    const complete = await service.create(fixture.req, fixture.request({ idempotency_key: base.idempotencyKey }));
    expect(complete).toMatchObject({ attempt_id: attemptId, status: 'failed',
      reconciliation_required: false, source_release_reconciliation_required: false });
    expect(fs.existsSync(tempPath)).toBe(false);
    expect(fs.existsSync(fixture.sourceProvider.sourcePath)).toBe(false);
    expect(calls).toBe(1);
  } finally {
    try { await service.close(); } catch (_) {}
    await fixture.service.close(); fixture.sourceProvider.close(); removeFixtureRoot(fixture.root);
  }
});

test('invalid verified destination evidence does not reach the source-release provider port', async () => {
  const bytes = Buffer.from('receipt evidence source');
  const journal = journalWithReleaseBarriers();
  const fixture = prepareService('service-release-invalid-destination', bytes, { journal });
  const attemptId = '00000000-0000-4000-8000-000000000485';
  const verifiedAt = '2026-03-04T05:06:07.000Z';
  const archivePath = deliveryPath(fixture.destination, attemptId, 'zip');
  fs.writeFileSync(archivePath, Buffer.from('different source bytes'), { flag: 'wx', mode: 0o600 });
  const record = journalAttempt(fixture, { attemptId, status: 'verified', phase: 'complete', resumePhase: 'complete',
    verifiedAt: Date.parse(verifiedAt), copiedBytes: bytes.length,
    outputSha256: fixture.sourceProvider.metadata.sha256, outputBytes: bytes.length,
    publishedIdentity: identityFromStat(fs.lstatSync(archivePath)) });
  const receiptPath = deliveryPath(fixture.destination, attemptId, 'receipt.json');
  fs.writeFileSync(receiptPath, receiptBytes(record, verifiedAt), { flag: 'wx', mode: 0o600 });
  journal.seedAttempt({ ...record, receiptIdentity: identityFromStat(fs.lstatSync(receiptPath)), sourceHold: false });
  journal.markSourceReleaseBarrier(attemptId);
  let calls = 0;
  const provider = Object.freeze({ acquire: args => fixture.sourceProvider.provider.acquire(args),
    async reconcileSourceRelease() { calls++; return SOURCE_RELEASE_SUCCESS; } });
  const service = createService(fixture, journal, provider);
  try {
    const result = await service.create(fixture.req, fixture.request());
    expect(result).toMatchObject({ attempt_id: attemptId, status: 'verified',
      reconciliation_required: true, source_release_reconciliation_required: true,
      error: { code: 'BACKUP_DELIVERY_RECONCILIATION_REQUIRED' } });
    expect(calls).toBe(0);
    expect(fs.existsSync(fixture.sourceProvider.sourcePath)).toBe(true);
  } finally {
    try { await service.close(); } catch (_) {}
    await fixture.service.close(); fixture.sourceProvider.close(); removeFixtureRoot(fixture.root);
    bytes.fill(0);
  }
});

test('a missing source-release provider port retains a verified restart barrier in status and replay', async () => {
  const bytes = Buffer.from('missing release port');
  const journal = journalWithReleaseBarriers();
  const fixture = prepareService('service-release-missing-port', bytes, { journal });
  const attemptId = '00000000-0000-4000-8000-000000000487';
  const record = seedVerifiedDestination(fixture, journal, attemptId, '2026-04-05T06:07:08.000Z', bytes);
  journal.seedAttempt({ ...record, sourceHold: false }); journal.markSourceReleaseBarrier(attemptId);
  const service = createService(fixture, journal, Object.freeze({
    acquire: args => fixture.sourceProvider.provider.acquire(args)
  }));
  try {
    expect(await service.create(fixture.req, fixture.request()))
      .toMatchObject({ attempt_id: attemptId, status: 'verified', reconciliation_required: true,
        source_release_reconciliation_required: true });
    expect(await service.status(fixture.req)).toMatchObject({ attempts: [{ attempt_id: attemptId,
      status: 'verified', reconciliation_required: true, source_release_reconciliation_required: true }] });
    expect(journal.needsSourceReleaseReconciliation(attemptId)).toBe(true);
    expect(fs.existsSync(fixture.sourceProvider.sourcePath)).toBe(true);
    expect(fixture.sourceProvider.acquisitions).toBe(0);
  } finally {
    try { await service.close(); } catch (_) {}
    await fixture.service.close(); fixture.sourceProvider.close(); removeFixtureRoot(fixture.root);
    bytes.fill(0);
  }
});

test('a missing journal barrier query is not replaced by a green provider response', async () => {
  const bytes = Buffer.from('journal release query missing');
  const memory = journalWithReleaseBarriers();
  const journal = { ...memory, needsSourceReleaseReconciliation: undefined };
  const fixture = prepareService('service-release-missing-journal-query', bytes, { journal });
  const attemptId = '00000000-0000-4000-8000-000000000497';
  const record = seedVerifiedDestination(fixture, journal, attemptId, '2026-04-05T06:07:08.000Z', bytes);
  journal.seedAttempt({ ...record, sourceHold: false }); journal.markSourceReleaseBarrier(attemptId);
  let calls = 0;
  const provider = Object.freeze({ acquire: args => fixture.sourceProvider.provider.acquire(args),
    async reconcileSourceRelease() { calls++; return SOURCE_RELEASE_SUCCESS; } });
  const service = createService(fixture, journal, provider);
  try {
    const status = await service.status(fixture.req);
    expect(status).toMatchObject({ state: 'reconciliation-required', attempts: [{ attempt_id: attemptId,
      status: 'verified', source_release_reconciliation_required: true }] });
    const refused = await service.create(fixture.req, fixture.request({ idempotency_key: record.idempotencyKey }));
    expect(refused).toMatchObject({ attempt_id: attemptId, status: 'verified',
      reconciliation_required: true, source_release_reconciliation_required: true });
    expect(calls).toBe(0);
    expect(fs.existsSync(fixture.sourceProvider.sourcePath)).toBe(true);
  } finally {
    try { await service.close(); } catch (_) {}
    await fixture.service.close(); fixture.sourceProvider.close(); removeFixtureRoot(fixture.root);
    bytes.fill(0);
  }
});

test('a missing journal release query fails closed and the service projection keeps the barrier visible', async () => {
  const bytes = Buffer.from('journal query missing');
  const memory = journalWithReleaseBarriers();
  const journal = { ...memory, needsSourceReleaseReconciliation: undefined };
  const fixture = prepareService('service-release-missing-query', bytes, { journal });
  const attemptId = '00000000-0000-4000-8000-000000000493';
  const record = seedVerifiedDestination(fixture, journal, attemptId, '2026-04-05T06:07:08.000Z', bytes);
  memory.seedAttempt({ ...record, sourceHold: false }); memory.markSourceReleaseBarrier(attemptId);
  let releaseCalls = 0;
  const provider = Object.freeze({ acquire: args => fixture.sourceProvider.provider.acquire(args),
    async reconcileSourceRelease() { releaseCalls++; return SOURCE_RELEASE_SUCCESS; } });
  const service = createService(fixture, journal, provider);
  try {
    const refused = await service.create(fixture.req, fixture.request({ idempotency_key: record.idempotencyKey }));
    expect(refused).toMatchObject({ attempt_id: attemptId, status: 'verified',
      reconciliation_required: true, source_release_reconciliation_required: true });
    expect(await service.status(fixture.req)).toMatchObject({ state: 'reconciliation-required', attempts: [{
      attempt_id: attemptId, status: 'verified', source_release_reconciliation_required: true
    }] });
    expect(releaseCalls).toBe(0);
    expect(fs.existsSync(fixture.sourceProvider.sourcePath)).toBe(true);
  } finally {
    try { await service.close(); } catch (_) {}
    await fixture.service.close(); fixture.sourceProvider.close(); removeFixtureRoot(fixture.root);
    bytes.fill(0);
  }
});

test('Owner loss during terminal source-release evidence closes the opened root before refusal', async () => {
  const bytes = Buffer.from('owner expires before release');
  const journal = journalWithReleaseBarriers();
  const fixture = prepareService('service-release-owner-loss', bytes, { journal });
  const attemptId = '00000000-0000-4000-8000-000000000497';
  const record = seedVerifiedDestination(fixture, journal, attemptId, '2026-04-05T06:07:08.000Z', bytes);
  journal.seedAttempt({ ...record, sourceHold: false }); journal.markSourceReleaseBarrier(attemptId);
  const opened = [];
  let ownerChecks = 0, releaseCalls = 0, closeCalls = 0;
  const provider = Object.freeze({ acquire: args => fixture.sourceProvider.provider.acquire(args),
    async reconcileSourceRelease() { releaseCalls++; return SOURCE_RELEASE_SUCCESS; } });
  const service = createBackupDestinationService({ fs, path, crypto, now: () => 1_800_000_000_000,
    getOwner: req => req?.actor || null, isOwnerLive: () => ++ownerChecks < 4,
    artifactProvider: provider, journal, assessFutureAllocations,
    config: { snapshot: () => fixture.configured.snapshot, openDestination(destination) {
      const session = fixture.configured.config.openDestination(destination);
      opened.push(...session.nodes.map(node => node.fd));
      return { ...session, close() { closeCalls++; return session.close(); } };
    } } });
  try {
    await expect(service.create(fixture.req, fixture.request({ idempotency_key: record.idempotencyKey })))
      .rejects.toMatchObject({ code: 'BACKUP_DELIVERY_AUTHORITY_REQUIRED', status: 403 });
    expect(ownerChecks).toBe(4);
    expect(closeCalls).toBe(1);
    expect(opened.every(fd => { try { fs.fstatSync(fd); return false; } catch (_) { return true; } })).toBe(true);
    expect(releaseCalls).toBe(0);
    expect(journal.needsSourceReleaseReconciliation(attemptId)).toBe(true);
    expect(fs.existsSync(fixture.sourceProvider.sourcePath)).toBe(true);
  } finally {
    for (const fd of opened) { try { fs.closeSync(fd); } catch (_) {} }
    try { await service.close(); } catch (_) {}
    await fixture.service.close(); fixture.sourceProvider.close(); removeFixtureRoot(fixture.root);
    bytes.fill(0);
  }
});

test('a blocked journal read keeps a released terminal attempt visible and refuses source cleanup', async () => {
  const bytes = Buffer.from('blocked journal release barrier');
  const base = journalWithReleaseBarriers();
  const journal = { ...base, needsSourceReleaseReconciliation: undefined,
    status() { return { loaded: true, blocked: true, hasSourceHolds: true, attempts: 1 }; } };
  const fixture = prepareService('service-release-blocked-journal', bytes, { journal });
  const attemptId = '00000000-0000-4000-8000-000000000505';
  const record = seedVerifiedDestination(fixture, journal, attemptId, '2026-04-05T06:07:08.000Z', bytes,
    '00000000-0000-4000-8000-000000000506');
  base.seedAttempt({ ...record, sourceHold: false }); base.markSourceReleaseBarrier(attemptId);
  let releaseCalls = 0;
  const provider = Object.freeze({ acquire: args => fixture.sourceProvider.provider.acquire(args),
    async reconcileSourceRelease() { releaseCalls++; return SOURCE_RELEASE_SUCCESS; } });
  const service = createService(fixture, journal, provider);
  try {
    expect(await service.create(fixture.req, fixture.request({ idempotency_key: record.idempotencyKey })))
      .toMatchObject({ attempt_id: attemptId, status: 'verified',
        reconciliation_required: true, source_release_reconciliation_required: true });
    expect(await service.status(fixture.req)).toMatchObject({ state: 'reconciliation-required',
      attempts: [{ attempt_id: attemptId, status: 'verified', source_release_reconciliation_required: true }] });
    expect(releaseCalls).toBe(0);
    expect(fs.existsSync(fixture.sourceProvider.sourcePath)).toBe(true);
  } finally {
    try { await service.close(); } catch (_) {}
    await fixture.service.close(); fixture.sourceProvider.close(); removeFixtureRoot(fixture.root);
    bytes.fill(0);
  }
});

test('a nonaffirmative release result keeps a bounded local barrier until a later exact success', async () => {
  const bytes = Buffer.from('local barrier after contradictory port');
  const journal = journalWithReleaseBarriers();
  const fixture = prepareService('service-release-local-barrier', bytes, { journal });
  const attemptId = '00000000-0000-4000-8000-000000000489';
  const record = seedVerifiedDestination(fixture, journal, attemptId, '2026-04-05T06:07:08.000Z', bytes,
    '00000000-0000-4000-8000-000000000490');
  journal.seedAttempt({ ...record, sourceHold: false }); journal.markSourceReleaseBarrier(attemptId);
  let calls = 0;
  const provider = Object.freeze({ acquire: args => fixture.sourceProvider.provider.acquire(args),
    async reconcileSourceRelease(id) {
      calls++;
      if (calls === 1) return SOURCE_RELEASE_SUCCESS;
      if (calls === 2) {
        journal.updateAttempt(id, { sourceHold: false });
        journal.clearSourceReleaseBarrier(id);
        return SOURCE_RELEASE_DEFERRED;
      }
      if (calls === 3) return true; // Deliberately malformed legacy result; the service must not accept it.
      fs.unlinkSync(fixture.sourceProvider.sourcePath);
      journal.updateAttempt(id, { sourceHold: false });
      journal.clearSourceReleaseBarrier(id);
      return SOURCE_RELEASE_SUCCESS;
    } });
  const service = createService(fixture, journal, provider);
  try {
    const deferred = await service.create(fixture.req, fixture.request({ idempotency_key: record.idempotencyKey }));
    expect(deferred).toMatchObject({ attempt_id: attemptId, status: 'verified',
      reconciliation_required: true, source_release_reconciliation_required: true });
    expect(journal.needsSourceReleaseReconciliation(attemptId)).toBe(true);
    expect(fs.existsSync(fixture.sourceProvider.sourcePath)).toBe(true);
    expect(await service.status(fixture.req)).toMatchObject({ state: 'reconciliation-required', attempts: [{
      attempt_id: attemptId, status: 'verified', reconciliation_required: true,
      source_release_reconciliation_required: true
    }] });
    expect(await service.get(fixture.req, attemptId)).toMatchObject({ status: 'verified',
      reconciliation_required: true, source_release_reconciliation_required: true });

    const deferredByProvider = await service.create(fixture.req, fixture.request({ idempotency_key: record.idempotencyKey }));
    expect(deferredByProvider).toMatchObject({ attempt_id: attemptId, status: 'verified',
      reconciliation_required: true, source_release_reconciliation_required: true });
    expect(journal.needsSourceReleaseReconciliation(attemptId)).toBe(false);
    expect(fs.existsSync(fixture.sourceProvider.sourcePath)).toBe(true);
    expect(await service.status(fixture.req)).toMatchObject({ state: 'reconciliation-required', attempts: [{
      attempt_id: attemptId, status: 'verified', reconciliation_required: true,
      source_release_reconciliation_required: true
    }] });

    const malformed = await service.create(fixture.req, fixture.request({ idempotency_key: record.idempotencyKey }));
    expect(malformed).toMatchObject({ attempt_id: attemptId, status: 'verified',
      reconciliation_required: true, source_release_reconciliation_required: true });
    expect(fs.existsSync(fixture.sourceProvider.sourcePath)).toBe(true);
    expect(journal.needsSourceReleaseReconciliation(attemptId)).toBe(false);

    const completed = await service.create(fixture.req, fixture.request({ idempotency_key: record.idempotencyKey }));
    expect(completed).toMatchObject({ attempt_id: attemptId, status: 'verified',
      reconciliation_required: false, source_release_reconciliation_required: false });
    expect(fs.existsSync(fixture.sourceProvider.sourcePath)).toBe(false);
    expect(calls).toBe(4);
    expect(await service.status(fixture.req)).toMatchObject({ state: 'available', attempts: [] });
    expect(await service.get(fixture.req, attemptId)).toMatchObject({ status: 'verified',
      reconciliation_required: false, source_release_reconciliation_required: false });
  } finally {
    try { await service.close(); } catch (_) {}
    await fixture.service.close(); fixture.sourceProvider.close(); removeFixtureRoot(fixture.root);
    bytes.fill(0);
  }
});

test('terminal release verification refuses absent receipts, unexpected temp/final files and unowned temps', async () => {
  const bytes = Buffer.from('terminal evidence bytes');
  const journal = journalWithReleaseBarriers();
  const fixture = prepareService('service-release-evidence-refusals', bytes, { journal });
  const source = fixture.sourceProvider.metadata;
  const recordFor = (suffix, overrides = {}) => journalAttempt(fixture, {
    attemptId: `00000000-0000-4000-8000-${suffix}`,
    idempotencyKey: `00000000-0000-4000-8000-${(Number.parseInt(suffix, 16) + 1).toString(16).padStart(12, '0')}`,
    ...overrides
  });
  const writeArchive = (attemptId, content = bytes) => {
    const target = deliveryPath(fixture.destination, attemptId, 'zip');
    fs.writeFileSync(target, content, { flag: 'wx', mode: 0o600 });
    return identityFromStat(fs.lstatSync(target));
  };
  const missingReceipt = recordFor('000000000491', { status: 'verified', phase: 'complete', resumePhase: 'complete',
    sourceHold: false, verifiedAt: 1_800_000_000_000, copiedBytes: bytes.length,
    outputSha256: source.sha256, outputBytes: bytes.length,
    publishedIdentity: writeArchive('00000000-0000-4000-8000-000000000491'),
    receiptIdentity: { dev: 1, ino: 2, uid: process.getuid(), mode: 0o600, nlink: 1, size: 128 } });
  const tempAttemptId = '00000000-0000-4000-8000-000000000493';
  const tempRecord = seedVerifiedDestination(fixture, journal, tempAttemptId, '2026-04-05T06:07:08.000Z', bytes,
    '00000000-0000-4000-8000-000000000494');
  fs.writeFileSync(deliveryPath(fixture.destination, tempAttemptId, 'tmp'), 'unexpected temp', { flag: 'wx', mode: 0o600 });
  const unownedTempId = '00000000-0000-4000-8000-000000000495';
  const unownedTempPath = deliveryPath(fixture.destination, unownedTempId, 'tmp');
  fs.writeFileSync(unownedTempPath, 'foreign temp', { flag: 'wx', mode: 0o600 });
  const actualTempIdentity = identityFromStat(fs.lstatSync(unownedTempPath));
  const unownedTemp = recordFor('000000000495', { status: 'failed', phase: 'failed', resumePhase: 'failed',
    sourceHold: false, tempIdentity: { ...actualTempIdentity, ino: actualTempIdentity.ino + 1 } });
  const finalArchiveId = '00000000-0000-4000-8000-000000000497';
  const finalArchive = writeArchive(finalArchiveId, Buffer.from('foreign final archive'));
  const finalPresent = recordFor('000000000497', { status: 'cancelled', phase: 'cancelled', resumePhase: 'cancelled',
    sourceHold: false, publishedIdentity: null, receiptIdentity: null, tempIdentity: null });
  const records = [missingReceipt, tempRecord, unownedTemp, finalPresent];
  for (const record of records) { journal.seedAttempt(record); journal.markSourceReleaseBarrier(record.attemptId); }
  let releaseCalls = 0;
  const provider = Object.freeze({ acquire: args => fixture.sourceProvider.provider.acquire(args),
    async reconcileSourceRelease() { releaseCalls++; return SOURCE_RELEASE_SUCCESS; } });
  const service = createService(fixture, journal, provider);
  try {
    expect(() => assertVerifiedDestinationEvidence()).toThrow(expect.objectContaining({
      code: 'BACKUP_DELIVERY_RECONCILIATION_REQUIRED'
    }));
    expect(() => cleanupUnpublishedDestination()).toThrow(expect.objectContaining({
      code: 'BACKUP_DELIVERY_RECONCILIATION_REQUIRED'
    }));
    for (const record of records) {
      const result = await service.create(fixture.req, fixture.request({ idempotency_key: record.idempotencyKey }));
      expect(result).toMatchObject({ attempt_id: record.attemptId, reconciliation_required: true,
        source_release_reconciliation_required: true,
        error: { code: 'BACKUP_DELIVERY_RECONCILIATION_REQUIRED' } });
    }
    expect(releaseCalls).toBe(0);
    expect(journal.needsSourceReleaseReconciliation(missingReceipt.attemptId)).toBe(true);
    expect(fs.readFileSync(unownedTempPath, 'utf8')).toBe('foreign temp');
    expect(fs.readFileSync(deliveryPath(fixture.destination, finalArchiveId, 'zip')))
      .toEqual(Buffer.from('foreign final archive'));
    expect(fixture.sourceProvider.acquisitions).toBe(0);
    expect(finalArchive).toBeDefined();
  } finally {
    try { await service.close(); } catch (_) {}
    await fixture.service.close(); fixture.sourceProvider.close(); removeFixtureRoot(fixture.root);
    bytes.fill(0);
  }
});

test('a failed source-release barrier with no temp can close only after final absence and provider cleanup', async () => {
  const journal = journalWithReleaseBarriers();
  const fixture = prepareService('service-release-no-temp', Buffer.from('no temp restart'), { journal });
  const record = journalAttempt(fixture, { attemptId: '00000000-0000-4000-8000-000000000499',
    idempotencyKey: '00000000-0000-4000-8000-000000000498', status: 'failed', phase: 'failed',
    resumePhase: 'failed', sourceHold: false, copiedBytes: 11 });
  journal.seedAttempt(record); journal.markSourceReleaseBarrier(record.attemptId);
  const provider = Object.freeze({ acquire: args => fixture.sourceProvider.provider.acquire(args),
    async reconcileSourceRelease(id) {
      expect(id).toBe(record.attemptId);
      expect(fs.existsSync(deliveryPath(fixture.destination, id, 'zip'))).toBe(false);
      fs.unlinkSync(fixture.sourceProvider.sourcePath);
      journal.clearSourceReleaseBarrier(id);
      return SOURCE_RELEASE_SUCCESS;
    } });
  const service = createService(fixture, journal, provider);
  try {
    expect(await service.create(fixture.req, fixture.request({ idempotency_key: record.idempotencyKey })))
      .toMatchObject({ attempt_id: record.attemptId, status: 'failed', reconciliation_required: false,
        source_release_reconciliation_required: false });
    expect(fs.existsSync(fixture.sourceProvider.sourcePath)).toBe(false);
  } finally {
    try { await service.close(); } catch (_) {}
    await fixture.service.close(); fixture.sourceProvider.close(); removeFixtureRoot(fixture.root);
  }
});

test('a provider cleanup rejection keeps the local barrier visible and fails the runtime drain', async () => {
  const bytes = Buffer.from('source release provider rejects');
  const journal = journalWithReleaseBarriers();
  const fixture = prepareService('service-release-provider-error', bytes, { journal });
  const attemptId = '00000000-0000-4000-8000-000000000495';
  const record = seedVerifiedDestination(fixture, journal, attemptId, '2026-04-05T06:07:08.000Z', bytes,
    '00000000-0000-4000-8000-000000000496');
  journal.seedAttempt({ ...record, sourceHold: false }); journal.markSourceReleaseBarrier(attemptId);
  const provider = Object.freeze({ acquire: args => fixture.sourceProvider.provider.acquire(args),
    async reconcileSourceRelease() { throw new Error('/private source cleanup path'); } });
  const service = createService(fixture, journal, provider);
  try {
    const result = await service.create(fixture.req, fixture.request({ idempotency_key: record.idempotencyKey }));
    expect(result).toMatchObject({ attempt_id: attemptId, status: 'verified',
      reconciliation_required: true, source_release_reconciliation_required: true,
      error: { code: 'BACKUP_DELIVERY_RECONCILIATION_REQUIRED' } });
    expect(JSON.stringify(result)).not.toContain('/private source cleanup path');
    expect(await service.status(fixture.req)).toMatchObject({ state: 'reconciliation-required',
      attempts: [{ attempt_id: attemptId, source_release_reconciliation_required: true }] });
    expect(fs.existsSync(fixture.sourceProvider.sourcePath)).toBe(true);
    await expect(service.close()).rejects.toMatchObject({ code: 'BACKUP_DELIVERY_CLOSE_UNCERTAIN' });
  } finally {
    try { await service.close(); } catch (_) {}
    await fixture.service.close(); fixture.sourceProvider.close(); removeFixtureRoot(fixture.root);
    bytes.fill(0);
  }
});

test('a provider cannot clear the service barrier after changing the pinned journal outcome', async () => {
  const bytes = Buffer.from('pinned terminal outcome');
  const journal = journalWithReleaseBarriers();
  const fixture = prepareService('service-release-outcome-change', bytes, { journal });
  const attemptId = '00000000-0000-4000-8000-000000000501';
  const record = seedVerifiedDestination(fixture, journal, attemptId, '2026-04-05T06:07:08.000Z', bytes,
    '00000000-0000-4000-8000-000000000502');
  journal.seedAttempt({ ...record, sourceHold: false }); journal.markSourceReleaseBarrier(attemptId);
  let releaseCalls = 0;
  const provider = Object.freeze({ acquire: args => fixture.sourceProvider.provider.acquire(args),
    async reconcileSourceRelease(id) {
      releaseCalls++;
      journal.updateAttempt(id, { status: 'copying', phase: 'copying' });
      journal.clearSourceReleaseBarrier(id);
      return SOURCE_RELEASE_SUCCESS;
    } });
  const service = createService(fixture, journal, provider);
  try {
    const result = await service.create(fixture.req, fixture.request({ idempotency_key: record.idempotencyKey }));
    expect(result).toMatchObject({ attempt_id: attemptId, status: 'verified',
      reconciliation_required: true, source_release_reconciliation_required: true });
    expect(await service.status(fixture.req)).toMatchObject({ state: 'reconciliation-required',
      attempts: [{ attempt_id: attemptId, status: 'verified', source_release_reconciliation_required: true }] });
    const retry = await service.create(fixture.req, fixture.request({ idempotency_key: record.idempotencyKey }));
    expect(retry).toMatchObject({ attempt_id: attemptId, status: 'verified', source_release_reconciliation_required: true });
    expect(releaseCalls).toBe(1);
    expect(fs.existsSync(fixture.sourceProvider.sourcePath)).toBe(true);
  } finally {
    try { await service.close(); } catch (_) {}
    await fixture.service.close(); fixture.sourceProvider.close(); removeFixtureRoot(fixture.root);
    bytes.fill(0);
  }
});

test('a journal outcome that changes before source cleanup is refused without calling the provider', async () => {
  const bytes = Buffer.from('journal changed before cleanup');
  const memory = journalWithReleaseBarriers();
  let firstRead = true, releaseCalls = 0;
  const journal = { ...memory, getAttempt(id) {
    const record = memory.getAttempt(id);
    if (firstRead) {
      firstRead = false;
      return { ...record, outputSha256: 'f'.repeat(64) };
    }
    return record;
  } };
  const fixture = prepareService('service-release-precondition-change', bytes, { journal });
  const attemptId = '00000000-0000-4000-8000-000000000507';
  const record = seedVerifiedDestination(fixture, journal, attemptId, '2026-04-05T06:07:08.000Z', bytes,
    '00000000-0000-4000-8000-000000000508');
  memory.seedAttempt({ ...record, sourceHold: false }); memory.markSourceReleaseBarrier(attemptId);
  const provider = Object.freeze({ acquire: args => fixture.sourceProvider.provider.acquire(args),
    async reconcileSourceRelease() { releaseCalls++; return SOURCE_RELEASE_SUCCESS; } });
  const service = createService(fixture, journal, provider);
  try {
    const result = await service.create(fixture.req, fixture.request({ idempotency_key: record.idempotencyKey }));
    expect(result).toMatchObject({ attempt_id: attemptId, status: 'verified',
      reconciliation_required: true, source_release_reconciliation_required: true });
    expect(releaseCalls).toBe(0);
    expect(fs.existsSync(fixture.sourceProvider.sourcePath)).toBe(true);
    expect(await service.status(fixture.req)).toMatchObject({ state: 'reconciliation-required',
      attempts: [{ attempt_id: attemptId, source_release_reconciliation_required: true }] });
  } finally {
    try { await service.close(); } catch (_) {}
    await fixture.service.close(); fixture.sourceProvider.close(); removeFixtureRoot(fixture.root);
    bytes.fill(0);
  }
});

test('a failed source-release root close is attempted once and remains an unsafe service drain', async () => {
  const bytes = Buffer.from('source release root close fails');
  const journal = journalWithReleaseBarriers();
  const fixture = prepareService('service-release-root-close-failure', bytes, { journal });
  const attemptId = '00000000-0000-4000-8000-000000000509';
  const record = seedVerifiedDestination(fixture, journal, attemptId, '2026-04-05T06:07:08.000Z', bytes,
    '00000000-0000-4000-8000-000000000510');
  journal.seedAttempt({ ...record, sourceHold: false }); journal.markSourceReleaseBarrier(attemptId);
  const opened = [];
  let closeCalls = 0, releaseCalls = 0;
  const provider = Object.freeze({ acquire: args => fixture.sourceProvider.provider.acquire(args),
    async reconcileSourceRelease() { releaseCalls++; return SOURCE_RELEASE_SUCCESS; } });
  const service = createBackupDestinationService({ fs, path, crypto, now: () => 1_800_000_000_000,
    getOwner: req => req?.actor || null, isOwnerLive: () => true,
    artifactProvider: provider, journal, assessFutureAllocations,
    config: { snapshot: () => fixture.configured.snapshot, openDestination(destination) {
      const session = fixture.configured.config.openDestination(destination);
      opened.push(...session.nodes.map(node => node.fd));
      return { ...session, close() { closeCalls++; throw new Error('generated source-release root close'); } };
    } } });
  try {
    const result = await service.create(fixture.req, fixture.request({ idempotency_key: record.idempotencyKey }));
    expect(result).toMatchObject({ attempt_id: attemptId, status: 'verified',
      reconciliation_required: true, source_release_reconciliation_required: true,
      error: { code: 'BACKUP_DELIVERY_CLOSE_UNCERTAIN' } });
    expect(closeCalls).toBe(1);
    expect(opened.length).toBeGreaterThan(0);
    expect(opened.every(fd => fs.fstatSync(fd).isDirectory())).toBe(true);
    expect(releaseCalls).toBe(0);
    expect(journal.needsSourceReleaseReconciliation(attemptId)).toBe(true);
    expect(fs.existsSync(fixture.sourceProvider.sourcePath)).toBe(true);
    await expect(service.close()).rejects.toMatchObject({ code: 'BACKUP_DELIVERY_CLOSE_UNCERTAIN' });
  } finally {
    for (const fd of opened) { try { fs.closeSync(fd); } catch (_) {} }
    try { await service.close(); } catch (_) {}
    await fixture.service.close(); fixture.sourceProvider.close(); removeFixtureRoot(fixture.root);
    bytes.fill(0);
  }
});

test('a lost post-cleanup journal read keeps the in-memory barrier visible until validation succeeds', async () => {
  const bytes = Buffer.from('journal postcondition lost');
  const memory = journalWithReleaseBarriers();
  let failReads = false;
  const journal = { ...memory, getAttempt(id) {
    if (failReads) throw new Error('generated post-cleanup journal read fault');
    return memory.getAttempt(id);
  } };
  const fixture = prepareService('service-release-postcondition-read', bytes, { journal });
  const attemptId = '00000000-0000-4000-8000-000000000505';
  const record = seedVerifiedDestination(fixture, journal, attemptId, '2026-04-05T06:07:08.000Z', bytes,
    '00000000-0000-4000-8000-000000000506');
  memory.seedAttempt({ ...record, sourceHold: false }); memory.markSourceReleaseBarrier(attemptId);
  let calls = 0;
  const provider = Object.freeze({ acquire: args => fixture.sourceProvider.provider.acquire(args),
    async reconcileSourceRelease(id) {
      calls++;
      fs.unlinkSync(fixture.sourceProvider.sourcePath);
      memory.updateAttempt(id, { sourceHold: false });
      memory.clearSourceReleaseBarrier(id);
      failReads = true;
      return SOURCE_RELEASE_SUCCESS;
    } });
  const service = createService(fixture, journal, provider);
  try {
    const result = await service.create(fixture.req, fixture.request({ idempotency_key: record.idempotencyKey }));
    expect(result).toMatchObject({ attempt_id: attemptId, status: 'verified',
      reconciliation_required: true, source_release_reconciliation_required: true });
    expect(await service.status(fixture.req)).toMatchObject({ state: 'reconciliation-required',
      attempts: [{ attempt_id: attemptId, status: 'verified', source_release_reconciliation_required: true }] });
    expect(fs.existsSync(fixture.sourceProvider.sourcePath)).toBe(false);
    expect(calls).toBe(1);
    expect(await service.close()).toEqual({ closed: true, pending: 0 });
  } finally {
    try { await service.close(); } catch (_) {}
    await fixture.service.close(); fixture.sourceProvider.close(); removeFixtureRoot(fixture.root);
    bytes.fill(0);
  }
});

test('a removed or revised destination preserves its terminal source-release barrier without provider cleanup', async () => {
  const bytes = Buffer.from('removed destination barrier');
  const journal = journalWithReleaseBarriers();
  const fixture = prepareService('service-release-stale-registry', bytes, { journal });
  const attemptId = '00000000-0000-4000-8000-000000000503';
  const record = seedVerifiedDestination(fixture, journal, attemptId, '2026-04-05T06:07:08.000Z', bytes,
    '00000000-0000-4000-8000-000000000504');
  journal.seedAttempt({ ...record, sourceHold: false }); journal.markSourceReleaseBarrier(attemptId);
  let releaseCalls = 0;
  const provider = Object.freeze({ acquire: args => fixture.sourceProvider.provider.acquire(args),
    async reconcileSourceRelease() { releaseCalls++; return SOURCE_RELEASE_SUCCESS; } });
  const service = createBackupDestinationService({ fs, path, crypto, now: () => 1_800_000_000_000,
    getOwner: req => req?.actor || null, isOwnerLive: () => true,
    artifactProvider: provider, journal, assessFutureAllocations,
    config: { snapshot: () => ({ ...fixture.configured.snapshot, revision: 'f'.repeat(64), destinations: [] }) } });
  try {
    const result = await service.create(fixture.req, fixture.request({ idempotency_key: record.idempotencyKey }));
    expect(result).toMatchObject({ attempt_id: attemptId, status: 'verified',
      reconciliation_required: true, source_release_reconciliation_required: true });
    expect(releaseCalls).toBe(0);
    expect(fs.existsSync(fixture.sourceProvider.sourcePath)).toBe(true);
    expect(fs.existsSync(deliveryPath(fixture.destination, attemptId, 'zip'))).toBe(true);
  } finally {
    try { await service.close(); } catch (_) {}
    await fixture.service.close(); fixture.sourceProvider.close(); removeFixtureRoot(fixture.root);
    bytes.fill(0);
  }
});

test('unpublished cleanup detects a final archive that appears during owned-temp removal', () => {
  const fixture = prepareService('source-release-final-race', Buffer.from('final race sentinel'));
  const attempt = journalAttempt(fixture, { attemptId: '00000000-0000-4000-8000-000000000493',
    status: 'failed', phase: 'failed', resumePhase: 'failed', sourceHold: false });
  const tempPath = deliveryPath(fixture.destination, attempt.attemptId, 'tmp');
  const finalPath = deliveryPath(fixture.destination, attempt.attemptId, 'zip');
  fs.writeFileSync(tempPath, 'owned temp', { flag: 'wx', mode: 0o600 });
  const finalAttempt = { ...attempt, tempIdentity: identityFromStat(fs.lstatSync(tempPath)) };
  const session = fixture.configured.config.openDestination(fixture.configured.snapshot.destinations[0]);
  const racingFs = new Proxy(fs, { get(target, key) {
    if (key === 'unlinkSync') return candidate => {
      const result = fs.unlinkSync(candidate);
      if (String(candidate).endsWith(`backup-delivery-${attempt.attemptId}.tmp`)) {
        fs.writeFileSync(finalPath, 'foreign final', { flag: 'wx', mode: 0o600 });
      }
      return result;
    };
    const value = target[key];
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  try {
    expect(() => cleanupUnpublishedDestination({ fs: racingFs, session, attempt: finalAttempt }))
      .toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_RECONCILIATION_REQUIRED' }));
    expect(fs.readFileSync(finalPath, 'utf8')).toBe('foreign final');
    expect(fs.existsSync(tempPath)).toBe(false);
  } finally {
    session.close(); fixture.sourceProvider.close(); removeFixtureRoot(fixture.root);
  }
});
