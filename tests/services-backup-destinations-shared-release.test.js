'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { createBackupDestinationService } = require('../lib/services/backup-destinations');
const { assessFutureAllocations } = require('../lib/backup-capacity-preflight');
const { identityFromStat } = require('../lib/backup-destination-publication');
const { receiptBytes, parseCreationRequest, requestFingerprint } = require('../lib/backup-destination-contract');
const { createBackupDestinationSourceReleaseCoordinator } = require('../lib/backup-destination-source-release');
const {
  createMemoryBackupDestinationJournal, prepareService, journalAttempt, deliveryPath, removeFixtureRoot
} = require('./helpers/backup-destinations-backend-fixture');

const DEFERRED_RELEASE = Object.freeze({ sourceReleased: false, cleanupComplete: false, reconciliationRequired: true });
const SUCCESSFUL_RELEASE = Object.freeze({ sourceReleased: true, cleanupComplete: true, reconciliationRequired: false });

test('a missing attempt has no local release projection', () => {
  expect(createBackupDestinationSourceReleaseCoordinator().required(null)).toBe(false);
});

function journalWithBarriers() {
  const memory = createMemoryBackupDestinationJournal();
  const barriers = new Set();
  return Object.freeze({
    ...memory,
    status() {
      const state = memory.status();
      return Object.freeze({ ...state,
        hasSourceHolds: state.attempts > 0 && (memory.listPending().length > 0 || barriers.size > 0) });
    },
    listPending() {
      const attempts = new Map(memory.listPending().map(record => [record.attemptId, record]));
      for (const id of barriers) {
        const record = memory.getAttempt(id);
        if (record) attempts.set(id, record);
      }
      return [...attempts.values()];
    },
    needsSourceReleaseReconciliation(id) {
      const record = memory.getAttempt(id);
      return barriers.has(id) || Boolean(record && record.sourceHold === true &&
        ['verified', 'failed', 'cancelled'].includes(record.status));
    },
    holdsSourceJob(jobId) {
      return memory.holdsSourceJob(jobId) || [...barriers].some(id => memory.getAttempt(id)?.sourceJobId === jobId);
    },
    markBarrier(id) { barriers.add(id); },
    clearBarrier(id) { barriers.delete(id); }
  });
}

function serviceFor(fixture, journal, artifactProvider, fsImpl = fs, cryptoImpl = crypto) {
  return createBackupDestinationService({ fs: fsImpl, path, crypto: cryptoImpl, now: () => 1_800_000_000_000,
    getOwner: req => req?.actor || null, isOwnerLive: () => true, artifactProvider, journal,
    assessFutureAllocations, config: fixture.configured.config });
}

function seedVerifiedAttempt(fixture, journal, attemptId, idempotencyKey, bytes, overrides = {}) {
  const archivePath = deliveryPath(fixture.destination, attemptId, 'zip');
  fs.writeFileSync(archivePath, bytes, { flag: 'wx', mode: 0o600 });
  const verifiedAt = '2027-01-15T08:00:00.000Z';
  const record = journalAttempt(fixture, { attemptId, idempotencyKey, status: 'verified', phase: 'complete',
    resumePhase: 'complete', sourceHold: false, verifiedAt: Date.parse(verifiedAt), copiedBytes: bytes.length,
    outputSha256: fixture.sourceProvider.metadata.sha256, outputBytes: bytes.length,
    publishedIdentity: identityFromStat(fs.lstatSync(archivePath)), ...overrides });
  const receiptPath = deliveryPath(fixture.destination, attemptId, 'receipt.json');
  fs.writeFileSync(receiptPath, receiptBytes(record, verifiedAt), { flag: 'wx', mode: 0o600 });
  record.receiptIdentity = identityFromStat(fs.lstatSync(receiptPath));
  journal.seedAttempt(record);
  journal.markBarrier(attemptId);
  return record;
}

function requestFor(fixture, idempotencyKey) {
  return fixture.request({ idempotency_key: idempotencyKey });
}

function countingFs() {
  const counts = { openSync: 0, readSync: 0, lstatSync: 0, statSync: 0, unlinkSync: 0 };
  const fsImpl = new Proxy(fs, { get(target, key) {
    const value = target[key];
    if (!Object.hasOwn(counts, key) || typeof value !== 'function') {
      return typeof value === 'function' ? value.bind(target) : value;
    }
    return (...args) => { counts[key]++; return value.apply(target, args); };
  } });
  return { fsImpl, counts };
}

function countingCrypto() {
  const counts = { createHash: 0 };
  const cryptoImpl = new Proxy(crypto, { get(target, key) {
    const value = target[key];
    if (key === 'createHash') return (...args) => { counts.createHash++; return value.apply(target, args); };
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  return { cryptoImpl, counts };
}

function makePair(label, { kind = 'plain', secondOverrides = {}, firstOverrides = {} } = {}) {
  const bytes = Buffer.from(`shared source family ${label}`);
  const journal = journalWithBarriers();
  const fixture = prepareService(label, bytes, { journal, kind });
  const firstId = '00000000-0000-4000-8000-000000000811';
  const firstKey = '00000000-0000-4000-8000-000000000812';
  const secondId = '00000000-0000-4000-8000-000000000813';
  const secondKey = '00000000-0000-4000-8000-000000000814';
  const first = seedVerifiedAttempt(fixture, journal, firstId, firstKey, bytes,
    { sourceHold: true, ...firstOverrides });
  const resolvedSecondOverrides = typeof secondOverrides === 'function'
    ? secondOverrides(fixture) : secondOverrides;
  const second = seedVerifiedAttempt(fixture, journal, secondId, secondKey, bytes,
    { sourceHold: true, ...resolvedSecondOverrides });
  return { bytes, fixture, journal, first, firstId, firstKey, second, secondId, secondKey };
}

function makeFirstUnpublished(pair, status, sourceHold) {
  for (const suffix of ['zip', 'receipt.json']) {
    try { fs.unlinkSync(deliveryPath(pair.fixture.destination, pair.firstId, suffix)); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  const record = { ...pair.first, status, phase: status, resumePhase: status, sourceHold,
    tempIdentity: null, publishedIdentity: null, receiptIdentity: null,
    errorCode: status === 'failed' ? 'BACKUP_DELIVERY_RECONCILIATION_REQUIRED' : null };
  pair.journal.seedAttempt(record);
  pair.first = record;
  return record;
}

function releasePair(pair) {
  try { fs.unlinkSync(pair.fixture.sourceProvider.sourcePath); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  for (const id of [pair.firstId, pair.secondId]) {
    pair.journal.updateAttempt(id, { sourceHold: false });
    pair.journal.clearBarrier(id);
  }
}

function journalOverlay(pair, mode, state) {
  const base = pair.journal;
  return Object.freeze({ ...base,
    get status() {
      if (state.corrupt && mode === 'status-absent') return undefined;
      return () => {
        const current = base.status();
        if (!state.corrupt) return current;
        if (mode === 'status-throw') throw new Error('generated status failure');
        if (mode === 'status-missing') return null;
        if (mode === 'status-malformed') return { ...current, loaded: 'yes' };
        if (mode === 'status-blocked') return { ...current, blocked: true };
        return current;
      };
    },
    get listPending() {
      if (state.corrupt && mode === 'list-absent') return undefined;
      return () => {
        const current = base.listPending();
        if (!state.corrupt) return current;
        if (mode === 'list-missing') return undefined;
        if (mode === 'list-throw') throw new Error('generated pending list failure');
        if (mode === 'list-malformed') return { records: current };
        if (mode === 'list-bad-row') return [{ attemptId: pair.secondId }];
        if (mode === 'list-still-second') return [...current, base.getAttempt(pair.secondId)];
        if (mode === 'list-still-first') return [...current, base.getAttempt(pair.firstId)];
        if (mode === 'deferred-no-row') return current.filter(record => record.attemptId !== pair.firstId);
        return current;
      };
    },
    get needsSourceReleaseReconciliation() {
      if (state.corrupt && mode === 'release-query-absent') return undefined;
      return id => {
        if (state.corrupt && id === pair.secondId && mode === 'release-query-missing') return undefined;
        if (state.corrupt && id === pair.secondId && mode === 'release-query-malformed') return 'false';
        if (state.corrupt && id === pair.secondId && mode === 'release-query-throw') {
          throw new Error('generated source-release query failure');
        }
        return base.needsSourceReleaseReconciliation(id);
      };
    },
    holdsSourceJob: jobId => base.holdsSourceJob(jobId)
  });
}

function familyProvider(pair, { firstResult = DEFERRED_RELEASE, beforeFirst = null, beforeSecond = null } = {}) {
  const calls = [];
  return { calls, provider: Object.freeze({ acquire() { throw new Error('No source acquisition is expected.'); },
    async reconcileSourceRelease(id) {
      calls.push(id);
      if (id === pair.firstId) {
        if (beforeFirst) await beforeFirst(pair);
        if (firstResult instanceof Error) throw firstResult;
        return typeof firstResult === 'function' ? firstResult(pair, calls) : firstResult;
      }
      if (id !== pair.secondId) throw new Error('Unexpected shared-family release attempt.');
      if (beforeSecond) await beforeSecond(pair);
      releasePair(pair);
      return SUCCESSFUL_RELEASE;
    } }) };
}

function openService(pair, artifactProvider, journal = pair.journal, fsImpl = fs) {
  return serviceFor(pair.fixture, journal, artifactProvider, fsImpl);
}

test.each([['source-held A', true], ['released-barrier A', false]])(
  'a later exact family release clears only an earlier proven deferral (%s) and remains read-only on GET',
  async (_label, firstSourceHold) => {
  const bytes = Buffer.from('one source family, two verified destinations');
  const journal = journalWithBarriers();
  const fixture = prepareService(`shared-source-release-finalization-${_label.replace(/ /g, '-')}`, bytes, { journal });
  const firstId = '00000000-0000-4000-8000-000000000801';
  const firstKey = '00000000-0000-4000-8000-000000000802';
  const secondId = '00000000-0000-4000-8000-000000000803';
  const secondKey = '00000000-0000-4000-8000-000000000804';
  const first = seedVerifiedAttempt(fixture, journal, firstId, firstKey, bytes, { sourceHold: firstSourceHold });
  seedVerifiedAttempt(fixture, journal, secondId, secondKey, bytes, { sourceHold: true });
  const calls = [];
  const provider = Object.freeze({ acquire() { throw new Error('No source acquisition is expected.'); },
    async reconcileSourceRelease(id) {
      calls.push(id);
      if (id === firstId) return DEFERRED_RELEASE;
      expect(id).toBe(secondId);
      fs.unlinkSync(fixture.sourceProvider.sourcePath);
      journal.updateAttempt(firstId, { sourceHold: false });
      journal.updateAttempt(secondId, { sourceHold: false });
      journal.clearBarrier(firstId);
      journal.clearBarrier(secondId);
      return SUCCESSFUL_RELEASE;
    } });
  const { fsImpl, counts } = countingFs();
  const { cryptoImpl, counts: hashCounts } = countingCrypto();
  const service = serviceFor(fixture, journal, provider, fsImpl, cryptoImpl);
  try {
    const deferred = await service.create(fixture.req, requestFor(fixture, firstKey));
    expect(deferred).toMatchObject({ attempt_id: firstId, status: 'verified',
      reconciliation_required: true, source_release_reconciliation_required: true });
    expect(await service.status(fixture.req)).toMatchObject({ state: 'reconciliation-required', attempts: expect.arrayContaining([
      expect.objectContaining({ attempt_id: firstId, source_release_reconciliation_required: true }),
      expect.objectContaining({ attempt_id: secondId, source_release_reconciliation_required: true })
    ]) });
    expect(await service.get(fixture.req, firstId)).toMatchObject({
      reconciliation_required: true, source_release_reconciliation_required: true
    });
    expect(journal.needsSourceReleaseReconciliation(firstId)).toBe(true);
    expect(first.sourceJobId).toBe(fixture.sourceProvider.metadata.jobId);
    expect(fs.existsSync(fixture.sourceProvider.sourcePath)).toBe(true);

    const completed = await service.create(fixture.req, requestFor(fixture, secondKey));
    expect(completed).toMatchObject({ attempt_id: secondId, status: 'verified',
      reconciliation_required: false, source_release_reconciliation_required: false });
    expect(calls).toEqual([firstId, secondId]);
    expect(fs.existsSync(fixture.sourceProvider.sourcePath)).toBe(false);
    expect(journal.needsSourceReleaseReconciliation(firstId)).toBe(false);
    expect(journal.holdsSourceJob(first.sourceJobId)).toBe(false);

    const beforeReads = { ...counts }, beforeHashes = { ...hashCounts };
    const firstAfterFamilyRelease = await service.get(fixture.req, firstId);
    const secondAfterFamilyRelease = await service.get(fixture.req, secondId);
    const catalogAfterFamilyRelease = await service.status(fixture.req);
    expect(firstAfterFamilyRelease).toMatchObject({ status: 'verified',
      reconciliation_required: false, source_release_reconciliation_required: false });
    expect(secondAfterFamilyRelease).toMatchObject({ status: 'verified',
      reconciliation_required: false, source_release_reconciliation_required: false });
    expect(catalogAfterFamilyRelease).toMatchObject({ state: 'available', attempts: [] });
    expect(counts).toEqual(beforeReads);
    expect(hashCounts).toEqual(beforeHashes);
    expect(calls).toEqual([firstId, secondId]);
  } finally {
    try { await service.close(); } catch (_) {}
    await fixture.service.close(); fixture.sourceProvider.close(); removeFixtureRoot(fixture.root);
    bytes.fill(0);
  }
});

test.each([['failed', true], ['failed', false], ['cancelled', true], ['cancelled', false]])(
  'same-family success can finalize an unpublished %s attempt with sourceHold=%s', async (status, sourceHold) => {
    const pair = makePair(`shared-release-unpublished-${status}-${sourceHold}`);
    makeFirstUnpublished(pair, status, sourceHold);
    const family = familyProvider(pair);
    const service = openService(pair, family.provider);
    try {
      const deferred = await service.create(pair.fixture.req, requestFor(pair.fixture, pair.firstKey));
      expect(deferred).toMatchObject({ attempt_id: pair.firstId, status,
        reconciliation_required: true, source_release_reconciliation_required: true });
      await service.create(pair.fixture.req, requestFor(pair.fixture, pair.secondKey));
      expect(await service.get(pair.fixture.req, pair.firstId)).toMatchObject({ status,
        reconciliation_required: false, source_release_reconciliation_required: false });
      expect(await service.get(pair.fixture.req, pair.secondId)).toMatchObject({ status: 'verified',
        reconciliation_required: false, source_release_reconciliation_required: false });
      expect(await service.status(pair.fixture.req)).toMatchObject({ state: 'available', attempts: [] });
      expect(family.calls).toEqual([pair.firstId, pair.secondId]);
    } finally {
      try { await service.close(); } catch (_) {}
      await pair.fixture.service.close(); pair.fixture.sourceProvider.close(); removeFixtureRoot(pair.fixture.root);
      pair.bytes.fill(0);
    }
  });

test('A can finish from its own positive absence while a different managed namespace remains held for the same job', async () => {
  const managedSelection = { mode: 'managed-key', modelId: '00000000-0000-4000-8000-000000000831',
    keyId: '00000000-0000-4000-8000-000000000832', fingerprint: 'a'.repeat(64), expectedRevision: 3 };
  const pair = makePair('shared-release-independent-namespace', { firstOverrides: { sourceHold: false },
    secondOverrides: { sourceKind: 'managed', sourceSelection: managedSelection } });
  let firstCalls = 0;
  const calls = [];
  const provider = Object.freeze({ acquire() { throw new Error('No source acquisition is expected.'); },
    async reconcileSourceRelease(id) {
      calls.push(id);
      expect(id).toBe(pair.firstId);
      firstCalls++;
      if (firstCalls === 1) return DEFERRED_RELEASE;
      fs.unlinkSync(pair.fixture.sourceProvider.sourcePath);
      pair.journal.updateAttempt(pair.firstId, { sourceHold: false });
      pair.journal.clearBarrier(pair.firstId);
      return SUCCESSFUL_RELEASE;
    } });
  const service = openService(pair, provider);
  try {
    const deferred = await service.create(pair.fixture.req, requestFor(pair.fixture, pair.firstKey));
    expect(deferred).toMatchObject({ attempt_id: pair.firstId,
      reconciliation_required: true, source_release_reconciliation_required: true });
    expect(pair.journal.needsSourceReleaseReconciliation(pair.firstId)).toBe(true);
    expect(pair.journal.holdsSourceJob(pair.first.sourceJobId)).toBe(true);

    const completed = await service.create(pair.fixture.req, requestFor(pair.fixture, pair.firstKey));
    expect(completed).toMatchObject({ attempt_id: pair.firstId, status: 'verified',
      reconciliation_required: false, source_release_reconciliation_required: false });
    expect(pair.journal.needsSourceReleaseReconciliation(pair.firstId)).toBe(false);
    expect(pair.journal.holdsSourceJob(pair.first.sourceJobId)).toBe(true);
    expect(await service.get(pair.fixture.req, pair.firstId)).toMatchObject({
      reconciliation_required: false, source_release_reconciliation_required: false
    });
    expect(await service.get(pair.fixture.req, pair.secondId)).toMatchObject({
      status: 'verified', reconciliation_required: true, source_release_reconciliation_required: true
    });
    expect(await service.status(pair.fixture.req)).toMatchObject({ state: 'reconciliation-required',
      attempts: [expect.objectContaining({ attempt_id: pair.secondId, source_release_reconciliation_required: true })] });
    expect(fs.existsSync(pair.fixture.sourceProvider.sourcePath)).toBe(false);
    expect(calls).toEqual([pair.firstId, pair.firstId]);
  } finally {
    try { await service.close(); } catch (_) {}
    await pair.fixture.service.close(); pair.fixture.sourceProvider.close(); removeFixtureRoot(pair.fixture.root);
    pair.bytes.fill(0);
  }
});

test('bounded overflow keeps unknown terminal barriers while an exact tracked success clears its own projection', async () => {
  const bytes = Buffer.from('bounded source-release projection');
  const journal = journalWithBarriers();
  const fixture = prepareService('shared-release-overflow-cleared-entry', bytes, { journal });
  const attempts = [];
  for (let index = 0; index < 129; index++) {
    const suffix = index.toString(16).padStart(12, '0');
    const record = journalAttempt(fixture, { attemptId: `00000000-0000-4000-8000-${suffix}`,
      idempotencyKey: `00000000-0000-4000-8000-${(0x900 + index).toString(16).padStart(12, '0')}`,
      status: index === 0 ? 'failed' : 'cancelled', phase: index === 0 ? 'failed' : 'cancelled',
      resumePhase: index === 0 ? 'failed' : 'cancelled', sourceHold: true });
    journal.seedAttempt(record); journal.markBarrier(record.attemptId);
    attempts.push(record);
  }
  const verifiedFirst = { ...attempts[0], idempotencyKey: attempts[0].idempotencyKey };
  const clearAttempts = async () => {
    for (const record of attempts) {
      journal.updateAttempt(record.attemptId, { sourceHold: false });
      journal.clearBarrier(record.attemptId);
    }
  };
  let allowRoot = false, rootOpens = 0, releaseCalls = 0;
  let coordinator;
  const unsafeRuntime = new Set();
  coordinator = createBackupDestinationSourceReleaseCoordinator({ fs, crypto, journal,
    artifactProvider: { async reconcileSourceRelease() { releaseCalls++; await clearAttempts(); return SUCCESSFUL_RELEASE; } },
    unsafeRuntime, journalPendingAttempts() {
      return { attempts: journal.listPending(), blocked: false, missingList: false };
    }, isActive: () => false, rememberAttempt() {},
    rootForAttempt(attempt) {
      rootOpens++;
      if (!allowRoot || attempt.attemptId !== attempts[0].attemptId) throw new Error('generated root refusal');
      return { session: fixture.configured.config.openDestination(fixture.configured.snapshot.destinations[0]),
        closeAttempted: false };
    },
    snapshot: () => fixture.configured.snapshot,
    closeDestinationSession(destinationSession) {
      destinationSession.closeAttempted = true;
      destinationSession.session.close();
      return true;
    }, assertOwner() {}, assertCurrentDestination() {},
    sourceReleaseDto: attempt => ({ attemptId: attempt.attemptId, sourceReleaseRequired: true }),
    dto: attempt => ({ attemptId: attempt.attemptId, sourceReleaseRequired: coordinator.required(attempt) })
  });
  function requestForRecord(record) {
    const request = parseCreationRequest(fixture.request({ idempotency_key: record.idempotencyKey }));
    return { request, fingerprint: requestFingerprint(request, crypto) };
  }
  try {
    for (const record of attempts) {
      const { request, fingerprint } = requestForRecord(record);
      await expect(coordinator.reconcile(fixture.req, fixture.req.actor, record, request, fingerprint))
        .resolves.toMatchObject({ attemptId: record.attemptId, sourceReleaseRequired: true });
    }
    expect(rootOpens).toBe(128);
    expect(coordinator.projectPending({ attempts: journal.listPending(), blocked: false, missingList: false }))
      .toMatchObject({ blocked: true, attempts: expect.arrayContaining([expect.objectContaining({ attemptId: attempts[0].attemptId })]) });

    allowRoot = true;
    const { request, fingerprint } = requestForRecord(verifiedFirst);
    await expect(coordinator.reconcile(fixture.req, fixture.req.actor, verifiedFirst, request, fingerprint))
      .resolves.toEqual({ attemptId: attempts[0].attemptId, sourceReleaseRequired: false });
    expect(releaseCalls).toBe(1);
    expect(coordinator.required(attempts[0])).toBe(false);
    const after = coordinator.projectPending({ attempts: [], blocked: false, missingList: false });
    expect(after.blocked).toBe(true);
    expect(after.attempts.some(record => record.attemptId === attempts[0].attemptId)).toBe(false);
    expect(after.attempts).toHaveLength(127);
  } finally {
    await fixture.service.close(); fixture.sourceProvider.close(); removeFixtureRoot(fixture.root);
    bytes.fill(0);
  }
});

test.each([
  ['bare boolean', true, true],
  ['missing result', undefined, true],
  ['deferred result with a contradictory cleared journal', DEFERRED_RELEASE, true],
  ['provider exception', new Error('generated provider refusal'), false]
])('%s A projection cannot be cleared by a later family success', async (_label, firstResult, clearAFirst) => {
  const pair = makePair(`shared-release-invalid-a-${String(_label).replace(/[^a-z0-9]+/gi, '-')}`);
  const family = familyProvider(pair, { firstResult, beforeFirst: clearAFirst ? async ({ journal, firstId }) => {
    journal.updateAttempt(firstId, { sourceHold: false });
    journal.clearBarrier(firstId);
  } : null });
  const service = await openService(pair, family.provider);
  try {
    const first = await service.create(pair.fixture.req, requestFor(pair.fixture, pair.firstKey));
    expect(first).toMatchObject({ attempt_id: pair.firstId, status: 'verified',
      reconciliation_required: true, source_release_reconciliation_required: true });
    expect(await service.create(pair.fixture.req, requestFor(pair.fixture, pair.secondKey)))
      .toMatchObject({ attempt_id: pair.secondId, status: 'verified',
        reconciliation_required: false, source_release_reconciliation_required: false });
    expect(await service.get(pair.fixture.req, pair.firstId)).toMatchObject({ status: 'verified',
      reconciliation_required: true, source_release_reconciliation_required: true });
    expect(await service.get(pair.fixture.req, pair.secondId)).toMatchObject({ status: 'verified',
      reconciliation_required: false, source_release_reconciliation_required: false });
    expect(await service.status(pair.fixture.req)).toMatchObject({ state: 'reconciliation-required',
      attempts: [expect.objectContaining({ attempt_id: pair.firstId,
        source_release_reconciliation_required: true })] });
    expect(family.calls).toEqual([pair.firstId, pair.secondId]);
  } finally {
    try { await service.close(); } catch (_) {}
    await pair.fixture.service.close(); pair.fixture.sourceProvider.close(); removeFixtureRoot(pair.fixture.root);
    pair.bytes.fill(0);
  }
});

test.each([
  ['blocked journal', { kind: 'blocked' }],
  ['throwing A release query', { kind: 'throwing-query' }],
  ['missing A record', { kind: 'missing-record' }]
])('%s prevents a sibling from finalizing A without usable fresh journal evidence', async (_label, mode) => {
  const pair = makePair(`shared-release-journal-${String(_label).replace(/[^a-z0-9]+/gi, '-')}`);
  const blocked = { value: false }, throwingQueries = new Set(), missingRecords = new Set();
  const journal = Object.freeze({ ...pair.journal,
    status() {
      const current = pair.journal.status();
      return blocked.value ? Object.freeze({ ...current, blocked: true }) : current;
    },
    needsSourceReleaseReconciliation(id) {
      if (throwingQueries.has(id)) throw new Error('generated query failure');
      return pair.journal.needsSourceReleaseReconciliation(id);
    },
    getAttempt(id) { return missingRecords.has(id) ? null : pair.journal.getAttempt(id); }
  });
  const family = familyProvider(pair);
  const service = await openService(pair, family.provider, journal);
  try {
    await service.create(pair.fixture.req, requestFor(pair.fixture, pair.firstKey));
    if (mode.kind === 'blocked') blocked.value = true;
    if (mode.kind === 'throwing-query') throwingQueries.add(pair.firstId);
    if (mode.kind === 'missing-record') missingRecords.add(pair.firstId);
    await service.create(pair.fixture.req, requestFor(pair.fixture, pair.secondKey));
    expect(await service.get(pair.fixture.req, pair.firstId)).toMatchObject({
      reconciliation_required: true, source_release_reconciliation_required: true
    });
    if (mode.kind === 'blocked') {
      expect(await service.get(pair.fixture.req, pair.secondId)).toMatchObject({
        reconciliation_required: true, source_release_reconciliation_required: true
      });
    } else {
      expect(await service.get(pair.fixture.req, pair.secondId)).toMatchObject({
        reconciliation_required: false, source_release_reconciliation_required: false
      });
    }
    expect(await service.status(pair.fixture.req)).toMatchObject({ state: 'reconciliation-required',
      attempts: expect.arrayContaining([expect.objectContaining({ attempt_id: pair.firstId,
        source_release_reconciliation_required: true })]) });
    expect(family.calls).toEqual([pair.firstId, pair.secondId]);
  } finally {
    try { await service.close(); } catch (_) {}
    await pair.fixture.service.close(); pair.fixture.sourceProvider.close(); removeFixtureRoot(pair.fixture.root);
    pair.bytes.fill(0);
  }
});

test.each([
  'status-missing', 'status-throw', 'status-malformed', 'status-blocked',
  'status-absent', 'list-missing', 'list-absent', 'list-throw', 'list-malformed', 'list-bad-row', 'list-still-second',
  'release-query-absent', 'release-query-missing', 'release-query-malformed', 'release-query-throw'
])('%s journal evidence cannot finalize either local projection', async mode => {
  const pair = makePair(`shared-release-invalid-port-${mode}`);
  const state = { corrupt: false };
  const journal = journalOverlay(pair, mode, state);
  const family = familyProvider(pair, { beforeSecond() { state.corrupt = true; } });
  const service = openService(pair, family.provider, journal);
  try {
    await service.create(pair.fixture.req, requestFor(pair.fixture, pair.firstKey));
    if (mode === 'release-query-absent') state.corrupt = true;
    await service.create(pair.fixture.req, requestFor(pair.fixture, pair.secondKey));
    expect(await service.get(pair.fixture.req, pair.firstId)).toMatchObject({
      reconciliation_required: true, source_release_reconciliation_required: true
    });
    expect(await service.get(pair.fixture.req, pair.secondId)).toMatchObject({
      reconciliation_required: true, source_release_reconciliation_required: true
    });
    expect(await service.status(pair.fixture.req)).toMatchObject({ state: 'reconciliation-required',
      attempts: expect.arrayContaining([expect.objectContaining({ attempt_id: pair.firstId,
        source_release_reconciliation_required: true }), expect.objectContaining({ attempt_id: pair.secondId,
        source_release_reconciliation_required: true })]) });
    expect(family.calls).toEqual(mode === 'release-query-absent'
      ? [pair.firstId] : [pair.firstId, pair.secondId]);
  } finally {
    try { await service.close(); } catch (_) {}
    await pair.fixture.service.close(); pair.fixture.sourceProvider.close(); removeFixtureRoot(pair.fixture.root);
    pair.bytes.fill(0);
  }
});

test('a stale pending-list row blocks A finalization while B clears from its own exact proof', async () => {
  const pair = makePair('shared-release-stale-family-row');
  const state = { corrupt: false };
  const journal = journalOverlay(pair, 'list-still-first', state);
  const family = familyProvider(pair, { beforeSecond() { state.corrupt = true; } });
  const service = openService(pair, family.provider, journal);
  try {
    await service.create(pair.fixture.req, requestFor(pair.fixture, pair.firstKey));
    await service.create(pair.fixture.req, requestFor(pair.fixture, pair.secondKey));
    expect(await service.get(pair.fixture.req, pair.firstId)).toMatchObject({
      reconciliation_required: true, source_release_reconciliation_required: true
    });
    expect(await service.get(pair.fixture.req, pair.secondId)).toMatchObject({
      reconciliation_required: false, source_release_reconciliation_required: false
    });
    expect(await service.status(pair.fixture.req)).toMatchObject({ state: 'reconciliation-required',
      attempts: [expect.objectContaining({ attempt_id: pair.firstId,
        source_release_reconciliation_required: true })] });
  } finally {
    try { await service.close(); } catch (_) {}
    await pair.fixture.service.close(); pair.fixture.sourceProvider.close(); removeFixtureRoot(pair.fixture.root);
    pair.bytes.fill(0);
  }
});

test('a deferred result without a corresponding held pending record is not eligible for family clearing', async () => {
  const pair = makePair('shared-release-deferred-without-pending-record');
  const state = { corrupt: false };
  const journal = journalOverlay(pair, 'deferred-no-row', state);
  const family = familyProvider(pair, { beforeFirst() { state.corrupt = true; } });
  const service = openService(pair, family.provider, journal);
  try {
    expect(await service.create(pair.fixture.req, requestFor(pair.fixture, pair.firstKey)))
      .toMatchObject({ attempt_id: pair.firstId, reconciliation_required: true,
        source_release_reconciliation_required: true });
    await service.create(pair.fixture.req, requestFor(pair.fixture, pair.secondKey));
    expect(await service.get(pair.fixture.req, pair.firstId)).toMatchObject({
      reconciliation_required: true, source_release_reconciliation_required: true
    });
    expect(await service.get(pair.fixture.req, pair.secondId)).toMatchObject({
      reconciliation_required: false, source_release_reconciliation_required: false
    });
    expect(family.calls).toEqual([pair.firstId, pair.secondId]);
  } finally {
    try { await service.close(); } catch (_) {}
    await pair.fixture.service.close(); pair.fixture.sourceProvider.close(); removeFixtureRoot(pair.fixture.root);
    pair.bytes.fill(0);
  }
});

test('a deferred result under a blocked journal snapshot is not eligible for family clearing', async () => {
  const pair = makePair('shared-release-deferred-journal-blocked');
  const state = { corrupt: false };
  const journal = journalOverlay(pair, 'status-blocked', state);
  const family = familyProvider(pair, { beforeFirst() { state.corrupt = true; },
    beforeSecond() { state.corrupt = false; } });
  const service = openService(pair, family.provider, journal);
  try {
    await service.create(pair.fixture.req, requestFor(pair.fixture, pair.firstKey));
    await service.create(pair.fixture.req, requestFor(pair.fixture, pair.secondKey));
    expect(await service.get(pair.fixture.req, pair.firstId)).toMatchObject({
      reconciliation_required: true, source_release_reconciliation_required: true
    });
    expect(await service.get(pair.fixture.req, pair.secondId)).toMatchObject({
      reconciliation_required: false, source_release_reconciliation_required: false
    });
  } finally {
    try { await service.close(); } catch (_) {}
    await pair.fixture.service.close(); pair.fixture.sourceProvider.close(); removeFixtureRoot(pair.fixture.root);
    pair.bytes.fill(0);
  }
});

test('attempt-specific deferred and clear evidence can finalize without a job-wide hold query', async () => {
  const pair = makePair('shared-release-deferred-missing-hold-query');
  const state = { corrupt: false };
  const journal = journalOverlay(pair, 'hold-query-absent', state);
  const family = familyProvider(pair, { beforeFirst() { state.corrupt = true; },
    beforeSecond() { state.corrupt = false; } });
  const service = openService(pair, family.provider, journal);
  try {
    await service.create(pair.fixture.req, requestFor(pair.fixture, pair.firstKey));
    await service.create(pair.fixture.req, requestFor(pair.fixture, pair.secondKey));
    expect(await service.get(pair.fixture.req, pair.firstId)).toMatchObject({
      reconciliation_required: false, source_release_reconciliation_required: false
    });
    expect(await service.get(pair.fixture.req, pair.secondId)).toMatchObject({
      reconciliation_required: false, source_release_reconciliation_required: false
    });
  } finally {
    try { await service.close(); } catch (_) {}
    await pair.fixture.service.close(); pair.fixture.sourceProvider.close(); removeFixtureRoot(pair.fixture.root);
    pair.bytes.fill(0);
  }
});

test.each(['missing-record', 'throwing-record'])('%s getAttempt evidence cannot clear a sibling projection', async mode => {
  const pair = makePair('shared-release-get-port-disappears');
  let hideAfterFirstRead = false, readsAfterRelease = 0;
  const journal = Object.freeze({ ...pair.journal,
    get getAttempt() {
      if (hideAfterFirstRead) {
        const read = readsAfterRelease++;
        if (read > 0 && mode === 'throwing-record') return () => { throw new Error('generated getAttempt failure'); };
        if (read > 0) return undefined;
      }
      return pair.journal.getAttempt;
    } });
  const family = familyProvider(pair, { beforeSecond() { hideAfterFirstRead = true; readsAfterRelease = 0; } });
  const service = openService(pair, family.provider, journal);
  try {
    await service.create(pair.fixture.req, requestFor(pair.fixture, pair.firstKey));
    await service.create(pair.fixture.req, requestFor(pair.fixture, pair.secondKey));
    expect(readsAfterRelease).toBeGreaterThan(1);
    expect(await service.get(pair.fixture.req, pair.firstId)).toMatchObject({
      reconciliation_required: true, source_release_reconciliation_required: true
    });
    expect(await service.get(pair.fixture.req, pair.secondId)).toMatchObject({
      reconciliation_required: true, source_release_reconciliation_required: true
    });
    expect(await service.status(pair.fixture.req)).toMatchObject({ state: 'reconciliation-required' });
  } finally {
    try { await service.close(); } catch (_) {}
    await pair.fixture.service.close(); pair.fixture.sourceProvider.close(); removeFixtureRoot(pair.fixture.root);
    pair.bytes.fill(0);
  }
});

test('a later exact explicit retry resolves A after an earlier contradictory deferral and sibling success', async () => {
  const pair = makePair('shared-release-later-explicit-retry');
  let firstCalls = 0;
  const calls = [];
  const provider = Object.freeze({ acquire() { throw new Error('No source acquisition is expected.'); },
    async reconcileSourceRelease(id) {
      calls.push(id);
      if (id === pair.firstId) {
        firstCalls++;
        if (firstCalls === 1) {
          pair.journal.updateAttempt(pair.firstId, { sourceHold: false });
          pair.journal.clearBarrier(pair.firstId);
          return DEFERRED_RELEASE;
        }
        return SUCCESSFUL_RELEASE;
      }
      releasePair(pair);
      return SUCCESSFUL_RELEASE;
    } });
  const service = await openService(pair, provider);
  try {
    const deferred = await service.create(pair.fixture.req, requestFor(pair.fixture, pair.firstKey));
    expect(deferred).toMatchObject({ attempt_id: pair.firstId, reconciliation_required: true,
      source_release_reconciliation_required: true });
    await service.create(pair.fixture.req, requestFor(pair.fixture, pair.secondKey));
    expect(await service.get(pair.fixture.req, pair.firstId)).toMatchObject({
      reconciliation_required: true, source_release_reconciliation_required: true
    });

    const recovered = await service.create(pair.fixture.req, requestFor(pair.fixture, pair.firstKey));
    expect(recovered).toMatchObject({ attempt_id: pair.firstId, status: 'verified',
      reconciliation_required: false, source_release_reconciliation_required: false });
    expect(await service.get(pair.fixture.req, pair.firstId)).toMatchObject({
      reconciliation_required: false, source_release_reconciliation_required: false
    });
    expect(await service.get(pair.fixture.req, pair.secondId)).toMatchObject({
      reconciliation_required: false, source_release_reconciliation_required: false
    });
    expect(await service.status(pair.fixture.req)).toMatchObject({ state: 'available', attempts: [] });
    expect(calls).toEqual([pair.firstId, pair.secondId, pair.firstId]);
  } finally {
    try { await service.close(); } catch (_) {}
    await pair.fixture.service.close(); pair.fixture.sourceProvider.close(); removeFixtureRoot(pair.fixture.root);
    pair.bytes.fill(0);
  }
});

test('a failed destination proof never makes its projection eligible for a sibling release', async () => {
  const pair = makePair('shared-release-invalid-proof');
  pair.journal.updateAttempt(pair.firstId, { receiptIdentity: {
    ...pair.first.receiptIdentity, ino: pair.first.receiptIdentity.ino + 1
  } });
  const family = familyProvider(pair);
  const service = await openService(pair, family.provider);
  try {
    const rejected = await service.create(pair.fixture.req, requestFor(pair.fixture, pair.firstKey));
    expect(rejected).toMatchObject({ attempt_id: pair.firstId, status: 'verified',
      reconciliation_required: true, source_release_reconciliation_required: true });
    expect(family.calls).toEqual([]);
    await service.create(pair.fixture.req, requestFor(pair.fixture, pair.secondKey));
    expect(await service.get(pair.fixture.req, pair.firstId)).toMatchObject({ status: 'verified',
      reconciliation_required: true, source_release_reconciliation_required: true });
    expect(await service.get(pair.fixture.req, pair.secondId)).toMatchObject({ status: 'verified',
      reconciliation_required: false, source_release_reconciliation_required: false });
    expect(family.calls).toEqual([pair.secondId]);
  } finally {
    try { await service.close(); } catch (_) {}
    await pair.fixture.service.close(); pair.fixture.sourceProvider.close(); removeFixtureRoot(pair.fixture.root);
    pair.bytes.fill(0);
  }
});

test.each([
  ['request binding', pair => ({ idempotencyKey: '00000000-0000-4000-8000-000000000815' })],
  ['terminal outcome', () => ({ status: 'failed', phase: 'failed', resumePhase: 'failed' })],
  ['temporary proof identity', pair => ({ tempIdentity: { ...pair.first.publishedIdentity } })],
  ['receipt proof identity', pair => ({ receiptIdentity: {
    ...pair.first.receiptIdentity, ino: pair.first.receiptIdentity.ino + 1
  } })]
])('family success does not clear an A with changed %s', async (_label, changedFields) => {
  const pair = makePair(`shared-release-changed-a-${String(_label).replace(/[^a-z0-9]+/gi, '-')}`);
  const family = familyProvider(pair);
  const service = await openService(pair, family.provider);
  try {
    await service.create(pair.fixture.req, requestFor(pair.fixture, pair.firstKey));
    pair.journal.updateAttempt(pair.firstId, changedFields(pair));
    await service.create(pair.fixture.req, requestFor(pair.fixture, pair.secondKey));
    expect(await service.get(pair.fixture.req, pair.firstId)).toMatchObject({
      reconciliation_required: true, source_release_reconciliation_required: true
    });
    expect(await service.get(pair.fixture.req, pair.secondId)).toMatchObject({
      reconciliation_required: false, source_release_reconciliation_required: false
    });
    expect(await service.status(pair.fixture.req)).toMatchObject({ state: 'reconciliation-required',
      attempts: expect.arrayContaining([expect.objectContaining({ attempt_id: pair.firstId,
        source_release_reconciliation_required: true })]) });
  } finally {
    try { await service.close(); } catch (_) {}
    await pair.fixture.service.close(); pair.fixture.sourceProvider.close(); removeFixtureRoot(pair.fixture.root);
    pair.bytes.fill(0);
  }
});

test.each([
  ['different kind', { kind: 'managed', secondOverrides: { sourceKind: 'plain', sourceSelection: null } }],
  ['different complete source identity', { secondOverrides: fixture => ({
    sourceIdentity: { ...fixture.sourceProvider.metadata.identity,
      ino: fixture.sourceProvider.metadata.identity.ino + 1 }
  }) }],
  ['different managed selection', { kind: 'managed', secondOverrides: fixture => ({
    sourceSelection: { ...fixture.sourceProvider.metadata.selection,
      modelId: '00000000-0000-4000-8000-000000000821', expectedRevision: 9 }
  }) }]
])('a sibling with %s is not in A\'s source family', async (_label, options) => {
  const pair = makePair(`shared-release-family-${String(_label).replace(/[^a-z0-9]+/gi, '-')}`, options);
  const family = familyProvider(pair);
  const service = await openService(pair, family.provider);
  try {
    await service.create(pair.fixture.req, requestFor(pair.fixture, pair.firstKey));
    await service.create(pair.fixture.req, requestFor(pair.fixture, pair.secondKey));
    expect(await service.get(pair.fixture.req, pair.firstId)).toMatchObject({
      reconciliation_required: true, source_release_reconciliation_required: true
    });
    expect(await service.get(pair.fixture.req, pair.secondId)).toMatchObject({
      reconciliation_required: false, source_release_reconciliation_required: false
    });
  } finally {
    try { await service.close(); } catch (_) {}
    await pair.fixture.service.close(); pair.fixture.sourceProvider.close(); removeFixtureRoot(pair.fixture.root);
    pair.bytes.fill(0);
  }
});
