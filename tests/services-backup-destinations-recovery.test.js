'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');
const { createBackupDestinationService } = require('../lib/services/backup-destinations');
const { assessFutureAllocations } = require('../lib/backup-capacity-preflight');
const { identityFromStat } = require('../lib/backup-destination-publication');
const { receiptBytes } = require('../lib/backup-destination-contract');
const { createMemoryBackupDestinationJournal, prepareService, waitForAttempt,
  journalStatus, deliveryPath, journalAttempt,
  assertWorkerRejectionContract, assertServiceFactoryGuards, assertExecutionReleaseContract,
  assertExecutionOwnershipHelpers, assertExecutionCancellationPhases,
  assertConfigurationAndCapacityFaults, assertInvalidClock,
  assertProviderRefusalAndClosureFaults, assertTempIdentitySizeFault, assertArchiveTempReadbackFault,
  assertReceiptReadbackFaults, removeFixtureRoot } =
  require('./helpers/backup-destinations-backend-fixture');
const { assertServiceContracts } = require('./helpers/backup-destinations-backend-contract-assertions');

test('frozen request, source, risk, capacity and receipt contracts reject malformed shapes and redact paths', async () => {
  const fixture = prepareService('service-contracts', Buffer.from('contract source bytes'));
  try { await assertServiceContracts(fixture); }
  finally { await fixture.service.close(); fixture.sourceProvider.close(); removeFixtureRoot(fixture.root); }
});

test('Owner loss denies catalog metadata before registry access and stale risk acknowledgements do not create attempts', async () => {
  const fixture = prepareService('service-authority-and-risk', Buffer.from('risk evidence'));
  let snapshots = 0;
  const invalidActorService = createBackupDestinationService({ fs, path, crypto, now: () => 1000,
    getOwner: () => null, isOwnerLive: () => false, artifactProvider: fixture.sourceProvider.provider,
    journal: fixture.journal, assessFutureAllocations,
    config: { snapshot() { snapshots++; return fixture.configured.config.snapshot(); } } });
  try {
    await expect(invalidActorService.status(fixture.req, {}))
      .rejects.toMatchObject({ code: 'BACKUP_DELIVERY_AUTHORITY_REQUIRED', status: 403 });
    expect(snapshots).toBe(0);
    const request = fixture.request({ risk_acknowledgement: { accepted: true, condition: 'unknown' } });
    await expect(fixture.service.create(fixture.req, request))
      .rejects.toMatchObject({ code: 'BACKUP_DELIVERY_CONFIG_STALE', status: 409 });
    expect(fixture.journal.status().attempts).toBe(0);
    expect(fixture.sourceProvider.acquisitions).toBe(1);
    expect(fs.readdirSync(fixture.destination)).toEqual([]);
  } finally {
    await invalidActorService.close(); await fixture.service.close();
    fixture.sourceProvider.close(); removeFixtureRoot(fixture.root);
  }
});

test('Owner resolver exceptions fail closed and configuration functions or read faults retain explicit state', async () => {
  const fixture = prepareService('service-ports', Buffer.from('ports only'));
  let probeCount = 0;
  const makeService = overrides => createBackupDestinationService({ fs, path, crypto, now: () => 1_000,
    getOwner: () => fixture.req.actor, isOwnerLive: () => true, artifactProvider: fixture.sourceProvider.provider,
    journal: fixture.journal, assessFutureAllocations,
    config: fixture.configured.config, ...overrides });
  const badOwner = makeService({ getOwner() { throw new Error('session lookup failed'); },
    config: { snapshot() { probeCount++; return fixture.configured.snapshot; } } });
  const badLive = makeService({ isOwnerLive() { throw new Error('authority lookup failed'); },
    config: { snapshot() { probeCount++; return fixture.configured.snapshot; } } });
  const functionConfig = makeService({ config: () => fixture.configured.snapshot });
  const brokenConfig = makeService({ config: { snapshot() { throw new Error('filesystem detail'); } } });
  try {
    await expect(badOwner.status(fixture.req, {})).rejects.toMatchObject({ code: 'BACKUP_DELIVERY_AUTHORITY_REQUIRED' });
    await expect(badLive.status(fixture.req, {})).rejects.toMatchObject({ code: 'BACKUP_DELIVERY_AUTHORITY_REQUIRED' });
    expect(probeCount).toBe(0);
    expect(await functionConfig.status(fixture.req, {})).toMatchObject({ state: 'available' });
    expect(await brokenConfig.status(fixture.req, {})).toMatchObject({ state: 'invalid-configuration', destinations: [] });
    expect(fixture.sourceProvider.acquisitions).toBe(0);
  } finally {
    await badOwner.close(); await badLive.close(); await functionConfig.close(); await brokenConfig.close();
    await fixture.service.close(); fixture.sourceProvider.close(); removeFixtureRoot(fixture.root);
  }
});

test('Owner identity changes and mismatched opened roots fail closed without acquiring or exposing a source', async () => {
  const fixture = prepareService('service-authority-rebind', Buffer.from('authority binding'));
  let actorCalls = 0, closedRoots = 0;
  const changedActorService = createBackupDestinationService({ fs, path, crypto, now: () => 1_000,
    getOwner() { actorCalls++; return actorCalls === 1 ? fixture.req.actor : { ...fixture.req.actor, sessionId: 'other-session' }; },
    isOwnerLive: () => true, artifactProvider: fixture.sourceProvider.provider,
    journal: fixture.journal, assessFutureAllocations,
    config: fixture.configured.config });
  const snapshot = fixture.configured.snapshot;
  const wrongRootService = createBackupDestinationService({ fs, path, crypto, now: () => 1_000,
    getOwner: req => req?.actor || null, isOwnerLive: () => true,
    artifactProvider: fixture.sourceProvider.provider, journal: fixture.journal,
    assessFutureAllocations, config: { snapshot: () => snapshot,
      openDestination() { return { fd: 3, identity: { ...snapshot.destinations[0].identity, ino: snapshot.destinations[0].identity.ino + 1 },
        assertPlacement() { return true; }, close() { closedRoots++; } }; } } });
  const retryJournal = createMemoryBackupDestinationJournal();
  const retryAttempt = journalAttempt(fixture, { status: 'completion-uncertain', phase: 'source-acquired',
    resumePhase: 'source-acquired' });
  retryJournal.seedAttempt(retryAttempt);
  const retryRootService = createBackupDestinationService({ fs, path, crypto, now: () => 1_000,
    getOwner: req => req?.actor || null, isOwnerLive: () => true,
    artifactProvider: fixture.sourceProvider.provider, journal: retryJournal, assessFutureAllocations,
    config: { snapshot: () => snapshot,
      openDestination() { return { fd: 3, identity: { ...snapshot.destinations[0].identity, ino: snapshot.destinations[0].identity.ino + 1 },
        assertPlacement() { return true; }, close() { closedRoots++; } }; } } });
  try {
    await expect(changedActorService.create(fixture.req, fixture.request()))
      .rejects.toMatchObject({ code: 'BACKUP_DELIVERY_AUTHORITY_REQUIRED', status: 403 });
    expect(actorCalls).toBeGreaterThan(1);
    expect(fixture.sourceProvider.acquisitions).toBe(0);
    expect(fixture.journal.status().attempts).toBe(0);

    const source = fixture.sourceProvider.metadata;
    const preview = await wrongRootService.status(fixture.req, { source_job_id: source.jobId,
      sha256: source.sha256, bytes: String(source.bytes) });
    expect(preview.destinations[0].risk_condition).toBe('unknown');
    expect(closedRoots).toBe(1);
    const acquisitions = fixture.sourceProvider.acquisitions;
    const unresolved = await retryRootService.create(fixture.req, fixture.request());
    expect(unresolved).toMatchObject({ attempt_id: retryAttempt.attemptId, status: 'reconciliation-required' });
    expect(fixture.sourceProvider.acquisitions).toBe(acquisitions);
    expect(fs.readdirSync(fixture.destination)).toEqual([]);
  } finally {
    await changedActorService.close(); await wrongRootService.close(); await retryRootService.close();
    await fixture.service.close(); fixture.sourceProvider.close(); removeFixtureRoot(fixture.root);
  }
});

test('service rejects malformed IDs, absent attempts, invalid factories, and throws no metadata on an unusable journal', async () => {
  const fixture = prepareService('service-invalid-ids', Buffer.from('safe IDs'));
  try { await assertServiceFactoryGuards(fixture); }
  finally { await fixture.service.close(); fixture.sourceProvider.close(); removeFixtureRoot(fixture.root); }
});

test('unexpected detached worker rejection removes only its own active record and durably marks uncertainty', () => {
  assertWorkerRejectionContract();
});

test('execution source-release boundary rejects missing, failed and unobserved closures', async () => {
  await assertExecutionReleaseContract();
});

test('execution ownership helpers settle streams, writers and descriptor-bound temp identities', async () => {
  const fixture = prepareService('service-execution-helpers', Buffer.from('execution helper bytes'));
  try { await assertExecutionOwnershipHelpers(fixture); }
  finally { await fixture.service.close(); fixture.sourceProvider.close(); removeFixtureRoot(fixture.root); }
});

test('execution cancellation at source-acquired and temp-owned phases settles and removes only its own temp', async () => {
  await assertExecutionCancellationPhases();
});

test('configuration and capacity faults stay advisory or unavailable without raw details or source fallback', async () => {
  await assertConfigurationAndCapacityFaults();
});

test('invalid injected time fails before journal admission and releases the acquired source lease', async () => {
  await assertInvalidClock();
});

test('invalid streamed chunks and unsettled source closure retain only the source hold and never publish', async () => {
  const invalidChunk = prepareService('service-invalid-chunk', Buffer.from('typed bytes only'), {
    streamFactory: () => Readable.from(['not-bytes'])
  });
  const base = prepareService('service-source-close', Buffer.from('close must settle'));
  const closeProvider = Object.freeze({ acquire(args) {
    const handle = base.sourceProvider.provider.acquire(args);
    return Object.freeze({ metadata: handle.metadata, stream: handle.stream, closed: handle.closed,
      async release() { await handle.release(); return { closed: false, released: false }; } });
  } });
  const closeService = createBackupDestinationService({ fs, path, crypto, now: () => 1_800_000_000_000,
    getOwner: req => req?.actor || null, isOwnerLive: () => true,
    artifactProvider: closeProvider, journal: base.journal, assessFutureAllocations,
    config: base.configured.config });
  try {
    const typed = await invalidChunk.service.create(invalidChunk.req, invalidChunk.request());
    const failed = await waitForAttempt(invalidChunk.service, invalidChunk.req, typed.attempt_id);
    expect(failed).toMatchObject({ status: 'failed', error: { code: 'BACKUP_DELIVERY_SOURCE_MISMATCH' } });
    expect(fs.readdirSync(invalidChunk.destination)).toEqual([]);

    const accepted = await closeService.create(base.req, base.request());
    const uncertain = await waitForAttempt(closeService, base.req, accepted.attempt_id);
    expect(uncertain).toMatchObject({ status: 'reconciliation-required', reconciliation_required: true,
      error: { code: 'BACKUP_DELIVERY_CLOSE_UNCERTAIN' } });
    expect(base.journal.holdsSourceJob(base.sourceProvider.metadata.jobId)).toBe(true);
    expect(fs.readdirSync(base.destination).some(name => name.endsWith('.zip'))).toBe(false);
    await expect(closeService.close()).rejects.toMatchObject({ code: 'BACKUP_DELIVERY_CLOSE_UNCERTAIN' });
  } finally {
    await invalidChunk.service.close(); await base.service.close();
    try { await closeService.close(); } catch (_) {}
    invalidChunk.sourceProvider.close(); base.sourceProvider.close();
    removeFixtureRoot(invalidChunk.root); removeFixtureRoot(base.root);
  }
});

test('journal reads, catalog projections, destination sessions and UUID admission fail closed', async () => {
  const fixture = prepareService('service-port-boundaries', Buffer.from('service port boundaries'));
  const makeService = overrides => createBackupDestinationService({ fs, path, crypto,
    now: () => 1_800_000_000_000, getOwner: req => req?.actor || null, isOwnerLive: () => true,
    artifactProvider: fixture.sourceProvider.provider, journal: fixture.journal,
    assessFutureAllocations, config: fixture.configured.config, ...overrides });
  const blockedJournal = { ...fixture.journal, getAttempt() { throw new Error('redacted journal read'); },
    status() { return { blocked: true, attempts: 1 }; } };
  const blockedService = makeService({ journal: blockedJournal });
  const withoutList = { ...fixture.journal, listPending: undefined };
  const noListService = makeService({ journal: withoutList });
  const malformedCatalog = makeService({ config: { snapshot: () => ({ ...fixture.configured.snapshot,
    destinations: null }) } });
  const unavailableDestination = makeService({ config: { snapshot: () => ({ ...fixture.configured.snapshot,
    destinations: [{ ...fixture.configured.snapshot.destinations[0], state: 'unavailable', code: null }] }) } });
  const disabledCatalog = makeService({ config: { snapshot: () => ({ enabled: false, state: 'disabled',
    revision: null, destinations: [] }) } });
  const invalidState = makeService({ config: { snapshot: () => ({ ...fixture.configured.snapshot,
    state: 'unexpected-state' }) } });
  const emptyLifecycle = makeService({ runtimeLifecycle: {} });
  const lookupFailure = makeService({ journal: { ...fixture.journal,
    findByIdempotencyKey() { throw new Error('raw journal path'); } } });
  const createFailure = makeService({ journal: { ...fixture.journal,
    createAttempt() { throw new Error('journal create failed'); } } });
  const createMissing = makeService({ journal: { ...fixture.journal, createAttempt() { return null; } } });
  const updateMissing = makeService({ journal: { ...fixture.journal, updateAttempt() { return null; } } });
  const cacheFallback = makeService({ journal: { ...fixture.journal, getAttempt() { return null; } } });
  const invalidAttemptCrypto = { ...crypto, randomUUID: () => 'not-a-uuid',
    createHash: crypto.createHash.bind(crypto) };
  const invalidAttempt = makeService({ crypto: invalidAttemptCrypto });
  let closedInvalidRoot = 0;
  const invalidRoot = makeService({ config: { snapshot: () => fixture.configured.snapshot,
    openDestination() { return { fd: 'not-a-descriptor', identity: fixture.configured.snapshot.destinations[0].identity,
      assertPlacement() {}, close() { closedInvalidRoot++; } }; } } });
  let closedInvalidRootFailure = 0;
  const closeFailInvalidRoot = makeService({ config: { snapshot: () => fixture.configured.snapshot,
    openDestination() { return { fd: 'not-a-descriptor', identity: fixture.configured.snapshot.destinations[0].identity,
      assertPlacement() {}, close() { closedInvalidRootFailure++; throw new Error('unclosed invalid root'); } }; } } });
  const closeUncertainRoot = makeService({ config: { snapshot: () => fixture.configured.snapshot,
    openDestination() { throw Object.assign(new Error('root close uncertainty'), {
      code: 'BACKUP_DELIVERY_CLOSE_UNCERTAIN' }); } } });
  try {
    expect(() => createBackupDestinationService()).toThrow('Backup destination service dependencies are incomplete.');
    await expect(blockedService.get(fixture.req, '00000000-0000-4000-8000-000000000399'))
      .rejects.toMatchObject({ code: 'BACKUP_DELIVERY_JOURNAL_UNAVAILABLE' });
    await expect(blockedService.status(fixture.req)).resolves.toMatchObject({ state: 'reconciliation-required' });
    await expect(noListService.status(fixture.req)).resolves.toMatchObject({ state: 'available', attempts: [] });
    await expect(malformedCatalog.status(fixture.req)).resolves.toMatchObject({ state: 'available', destinations: [] });
    await expect(malformedCatalog.status(fixture.req, { source_job_id: fixture.sourceProvider.metadata.jobId,
      sha256: fixture.sourceProvider.metadata.sha256, bytes: String(fixture.sourceProvider.metadata.bytes) }))
      .resolves.toMatchObject({ destinations: [] });
    await expect(malformedCatalog.create(fixture.req, fixture.request({
      idempotency_key: '00000000-0000-4000-8000-000000000393'
    }))).rejects.toMatchObject({ code: 'BACKUP_DELIVERY_CONFIG_UNAVAILABLE' });
    await expect(unavailableDestination.status(fixture.req, { source_job_id: fixture.sourceProvider.metadata.jobId,
      sha256: fixture.sourceProvider.metadata.sha256, bytes: String(fixture.sourceProvider.metadata.bytes) }))
      .resolves.toMatchObject({ destinations: [{ state: 'unavailable',
        code: 'BACKUP_DELIVERY_DESTINATION_UNAVAILABLE', risk_condition: 'unknown' }] });
    await expect(disabledCatalog.status(fixture.req)).resolves.toMatchObject({ state: 'disabled', enabled: false });
    await expect(invalidState.status(fixture.req)).resolves.toMatchObject({ state: 'invalid-configuration' });
    await expect(invalidState.create(fixture.req, fixture.request({
      idempotency_key: '00000000-0000-4000-8000-000000000392'
    }))).rejects.toMatchObject({ code: 'BACKUP_DELIVERY_JOURNAL_UNAVAILABLE', status: 503 });
    await expect(lookupFailure.create(fixture.req, fixture.request({
      idempotency_key: '00000000-0000-4000-8000-000000000398'
    }))).rejects.toMatchObject({ code: 'BACKUP_DELIVERY_JOURNAL_UNAVAILABLE', status: 503 });
    await expect(createFailure.create(fixture.req, fixture.request({
      idempotency_key: '00000000-0000-4000-8000-000000000397'
    }))).rejects.toMatchObject({ code: 'BACKUP_DELIVERY_JOURNAL_UNAVAILABLE', status: 503 });
    await expect(createMissing.create(fixture.req, fixture.request({
      idempotency_key: '00000000-0000-4000-8000-000000000391'
    }))).rejects.toMatchObject({ code: 'BACKUP_DELIVERY_JOURNAL_UNAVAILABLE', status: 503 });
    const retained = await updateMissing.create(fixture.req, fixture.request({
      idempotency_key: '00000000-0000-4000-8000-000000000390'
    }));
    expect(retained).toMatchObject({ status: 'accepted', phase: 'accepted', reconciliation_required: false });
    const replayed = await cacheFallback.create(fixture.req, fixture.request({
      idempotency_key: '00000000-0000-4000-8000-000000000389'
    }));
    expect(await waitForAttempt(cacheFallback, fixture.req, replayed.attempt_id)).toMatchObject({ status: 'verified' });
    await expect(invalidAttempt.create(fixture.req, fixture.request({
      idempotency_key: '00000000-0000-4000-8000-000000000396'
    }))).rejects.toMatchObject({ code: 'BACKUP_DELIVERY_IO_FAILED', status: 503 });
    await expect(invalidRoot.create(fixture.req, fixture.request({
      idempotency_key: '00000000-0000-4000-8000-000000000395'
    }))).rejects.toMatchObject({ code: 'BACKUP_DELIVERY_DESTINATION_UNAVAILABLE', status: 503 });
    expect(closedInvalidRoot).toBe(1);
    await expect(closeFailInvalidRoot.create(fixture.req, fixture.request({
      idempotency_key: '00000000-0000-4000-8000-000000000388'
    }))).rejects.toMatchObject({ code: 'BACKUP_DELIVERY_CLOSE_UNCERTAIN', status: 503 });
    expect(closedInvalidRootFailure).toBe(1);
    await expect(closeFailInvalidRoot.close()).rejects.toMatchObject({ code: 'BACKUP_DELIVERY_CLOSE_UNCERTAIN' });
    await expect(closeUncertainRoot.create(fixture.req, fixture.request({
      idempotency_key: '00000000-0000-4000-8000-000000000394'
    }))).rejects.toMatchObject({ code: 'BACKUP_DELIVERY_CLOSE_UNCERTAIN' });
    await expect(closeUncertainRoot.close()).rejects.toMatchObject({ code: 'BACKUP_DELIVERY_CLOSE_UNCERTAIN' });
    await expect(fixture.service.get(fixture.req, '00000000-0000-4000-8000-000000000391'))
      .rejects.toMatchObject({ code: 'BACKUP_DELIVERY_NOT_FOUND', status: 404 });
    await expect(fixture.service.cancel(fixture.req, '00000000-0000-4000-8000-000000000391', {}))
      .rejects.toMatchObject({ code: 'BACKUP_DELIVERY_NOT_FOUND', status: 404 });
    expect(await emptyLifecycle.close()).toEqual({ closed: true, pending: 0 });
    expect(fixture.journal.status().attempts).toBe(2);
    expect(fixture.sourceProvider.acquisitions).toBe(6);
    expect(fs.readdirSync(fixture.destination).filter(name => name.endsWith('.zip')))
      .toEqual([`backup-delivery-${replayed.attempt_id}.zip`]);
  } finally {
    await blockedService.close(); await noListService.close(); await malformedCatalog.close();
    await unavailableDestination.close(); await disabledCatalog.close(); await invalidState.close();
    await emptyLifecycle.close();
    await lookupFailure.close(); await createFailure.close(); await createMissing.close();
    await updateMissing.close(); await cacheFallback.close(); await invalidAttempt.close();
    await invalidRoot.close();
    try { await closeFailInvalidRoot.close(); } catch (_) {}
    try { await closeUncertainRoot.close(); } catch (_) {}
    await fixture.service.close(); fixture.sourceProvider.close(); removeFixtureRoot(fixture.root);
  }
});

test('configuration and destination identity changes refuse both an active copy and a stale replay', async () => {
  const journal = createMemoryBackupDestinationJournal();
  const fixture = prepareService('service-stale-bindings', Buffer.from('stale destination binding'), { journal });
  const original = fixture.configured.snapshot;
  let activeSnapshotReads = 0;
  const changedRevision = createBackupDestinationService({ fs, path, crypto, now: () => 1_800_000_000_000,
    getOwner: req => req?.actor || null, isOwnerLive: () => true,
    artifactProvider: fixture.sourceProvider.provider, journal, assessFutureAllocations,
    config: { snapshot() { activeSnapshotReads++; return activeSnapshotReads === 1 ? original : {
      ...original, revision: 'f'.repeat(64) }; },
    openDestination: destination => fixture.configured.config.openDestination(destination) } });
  let identitySnapshotReads = 0;
  const changedIdentity = createBackupDestinationService({ fs, path, crypto, now: () => 1_800_000_000_000,
    getOwner: req => req?.actor || null, isOwnerLive: () => true,
    artifactProvider: fixture.sourceProvider.provider, journal, assessFutureAllocations,
    config: { snapshot: () => ++identitySnapshotReads === 1 ? original : ({ ...original, destinations: [{ ...original.destinations[0],
      identity: { ...original.destinations[0].identity,
        ino: String(BigInt(original.destinations[0].identity.ino) + 1n) } }] }),
    openDestination: destination => fixture.configured.config.openDestination(destination) } });
  const staleReplayJournal = createMemoryBackupDestinationJournal();
  const staleReplay = journalAttempt(fixture, { attemptId: '00000000-0000-4000-8000-000000000391',
    idempotencyKey: '00000000-0000-4000-8000-000000000392', status: 'completion-uncertain',
    phase: 'source-acquired', resumePhase: 'source-acquired' });
  staleReplayJournal.seedAttempt(staleReplay);
  const staleReplayService = createBackupDestinationService({ fs, path, crypto, now: () => 1_800_000_000_000,
    getOwner: req => req?.actor || null, isOwnerLive: () => true,
    artifactProvider: fixture.sourceProvider.provider, journal: staleReplayJournal, assessFutureAllocations,
    config: { snapshot: () => ({ ...original, revision: 'e'.repeat(64) }) } });
  const identityReplayJournal = createMemoryBackupDestinationJournal();
  const identityReplay = journalAttempt(fixture, { attemptId: '00000000-0000-4000-8000-000000000389',
    idempotencyKey: '00000000-0000-4000-8000-000000000390', status: 'completion-uncertain',
    phase: 'source-acquired', resumePhase: 'source-acquired' });
  identityReplayJournal.seedAttempt(identityReplay);
  const identityReplayService = createBackupDestinationService({ fs, path, crypto, now: () => 1_800_000_000_000,
    getOwner: req => req?.actor || null, isOwnerLive: () => true,
    artifactProvider: fixture.sourceProvider.provider, journal: identityReplayJournal, assessFutureAllocations,
    config: { snapshot: () => ({ ...original, destinations: [{ ...original.destinations[0],
      identity: { ...original.destinations[0].identity,
        ino: String(BigInt(original.destinations[0].identity.ino) + 1n) } }] }) } });
  try {
    const changed = await changedRevision.create(fixture.req, fixture.request({
      idempotency_key: '00000000-0000-4000-8000-000000000393'
    }));
    expect(await waitForAttempt(changedRevision, fixture.req, changed.attempt_id))
      .toMatchObject({ status: 'failed', error: { code: 'BACKUP_DELIVERY_CONFIG_STALE' } });
    const changedRoot = await changedIdentity.create(fixture.req, fixture.request({
      idempotency_key: '00000000-0000-4000-8000-000000000388'
    }));
    expect(await waitForAttempt(changedIdentity, fixture.req, changedRoot.attempt_id))
      .toMatchObject({ status: 'failed', error: { code: 'BACKUP_DELIVERY_CONFIG_STALE' } });
    const stale = await staleReplayService.create(fixture.req, fixture.request({
      idempotency_key: staleReplay.idempotencyKey
    }));
    expect(stale).toMatchObject({ attempt_id: staleReplay.attemptId, status: 'reconciliation-required' });
    const wrongIdentity = await identityReplayService.create(fixture.req, fixture.request({
      idempotency_key: identityReplay.idempotencyKey
    }));
    expect(wrongIdentity).toMatchObject({ attempt_id: identityReplay.attemptId, status: 'reconciliation-required' });
    expect(fixture.sourceProvider.acquisitions).toBe(2);
    expect(fs.readdirSync(fixture.destination).some(name => name.endsWith('.zip'))).toBe(false);
    expect(journal.holdsSourceJob(fixture.sourceProvider.metadata.jobId)).toBe(false);
    expect(staleReplayJournal.holdsSourceJob(staleReplay.sourceJobId)).toBe(true);
    expect(identityReplayJournal.holdsSourceJob(identityReplay.sourceJobId)).toBe(true);
  } finally {
    await changedRevision.close(); await changedIdentity.close();
    await staleReplayService.close(); await identityReplayService.close(); await fixture.service.close();
    fixture.sourceProvider.close(); removeFixtureRoot(fixture.root);
  }
});

test('unpublished reconciliation preserves foreign temp evidence and cancels only a journal-owned temp', async () => {
  const journal = createMemoryBackupDestinationJournal();
  const fixture = prepareService('service-unpublished-reconciliation-boundaries', Buffer.from('temp evidence'), { journal });
  const uncertain = journalAttempt(fixture, { attemptId: '00000000-0000-4000-8000-000000000381',
    idempotencyKey: '00000000-0000-4000-8000-000000000382', status: 'completion-uncertain',
    phase: 'temp-create-intent', resumePhase: 'temp-create-intent' });
  const unowned = journalAttempt(fixture, { attemptId: '00000000-0000-4000-8000-000000000383',
    idempotencyKey: '00000000-0000-4000-8000-000000000384', status: 'completion-uncertain',
    phase: 'copying', resumePhase: 'copying' });
  const cancellation = journalAttempt(fixture, { attemptId: '00000000-0000-4000-8000-000000000385',
    idempotencyKey: '00000000-0000-4000-8000-000000000386', status: 'cancel-requested',
    phase: 'copying', resumePhase: 'copying' });
  const cancelledBeforeTemp = journalAttempt(fixture, { attemptId: '00000000-0000-4000-8000-000000000387',
    idempotencyKey: '00000000-0000-4000-8000-000000000388', status: 'cancel-requested',
    phase: 'temp-create-intent', resumePhase: 'temp-create-intent' });
  const missingOwnedTemp = journalAttempt(fixture, { attemptId: '00000000-0000-4000-8000-000000000389',
    idempotencyKey: '00000000-0000-4000-8000-000000000390', status: 'cancel-requested',
    phase: 'copying', resumePhase: 'copying', tempIdentity: identityFromStat(fs.lstatSync(fixture.sourceProvider.sourcePath)) });
  const uncertainTemp = deliveryPath(fixture.destination, uncertain.attemptId, 'tmp');
  const unownedTemp = deliveryPath(fixture.destination, unowned.attemptId, 'tmp');
  const cancelledTemp = deliveryPath(fixture.destination, cancellation.attemptId, 'tmp');
  fs.writeFileSync(uncertainTemp, 'unknown temp', { flag: 'wx', mode: 0o600 });
  fs.writeFileSync(unownedTemp, 'unowned temp', { flag: 'wx', mode: 0o600 });
  fs.writeFileSync(cancelledTemp, 'owned temp', { flag: 'wx', mode: 0o600 });
  const unownedIdentity = identityFromStat(fs.lstatSync(unownedTemp));
  const ownedIdentity = identityFromStat(fs.lstatSync(cancelledTemp));
  journal.seedAttempt(uncertain);
  journal.seedAttempt({ ...unowned, tempIdentity: { ...unownedIdentity, ino: unownedIdentity.ino + 1 } });
  journal.seedAttempt({ ...cancellation, tempIdentity: ownedIdentity, copiedBytes: 9 });
  journal.seedAttempt(cancelledBeforeTemp); journal.seedAttempt(missingOwnedTemp);
  try {
    const unknown = await fixture.service.create(fixture.req, fixture.request({ idempotency_key: uncertain.idempotencyKey }));
    expect(unknown).toMatchObject({ attempt_id: uncertain.attemptId,
      status: 'reconciliation-required', reconciliation_required: true });
    expect(fs.readFileSync(uncertainTemp, 'utf8')).toBe('unknown temp');

    const foreign = await fixture.service.create(fixture.req, fixture.request({ idempotency_key: unowned.idempotencyKey }));
    expect(foreign).toMatchObject({ attempt_id: unowned.attemptId,
      status: 'reconciliation-required', reconciliation_required: true });
    expect(fs.readFileSync(unownedTemp, 'utf8')).toBe('unowned temp');

    const cancelled = await fixture.service.cancel(fixture.req, cancellation.attemptId, {});
    expect(cancelled).toMatchObject({ attempt_id: cancellation.attemptId, status: 'cancelled', phase: 'cancelled',
      reconciliation_required: true, source_release_reconciliation_required: true });
    expect(fs.existsSync(cancelledTemp)).toBe(false);
    expect(journal.getAttempt(cancellation.attemptId).sourceHold).toBe(true);
    expect(await fixture.service.cancel(fixture.req, cancelledBeforeTemp.attemptId, {}))
      .toMatchObject({ status: 'cancelled', phase: 'cancelled' });
    expect(await fixture.service.cancel(fixture.req, missingOwnedTemp.attemptId, {}))
      .toMatchObject({ status: 'cancelled', phase: 'cancelled' });
    expect(fixture.sourceProvider.acquisitions).toBe(0);
  } finally {
    await fixture.service.close(); fixture.sourceProvider.close(); removeFixtureRoot(fixture.root);
  }
});

test('published reconciliation refuses missing, foreign, mismatched and malformed archive or receipt evidence', async () => {
  const journal = createMemoryBackupDestinationJournal();
  const sourceBytes = Buffer.from('temp evidence');
  const fixture = prepareService('service-published-reconciliation-boundaries', sourceBytes, { journal });
  const sourceDigest = fixture.sourceProvider.metadata.sha256;
  const archive = (attemptId, bytes = sourceBytes) => {
    const target = deliveryPath(fixture.destination, attemptId, 'zip');
    fs.writeFileSync(target, bytes, { flag: 'wx', mode: 0o600 });
    return identityFromStat(fs.lstatSync(target));
  };
  const makeRecord = (suffix, overrides = {}) => {
    const attemptId = `00000000-0000-4000-8000-${suffix}`;
    const idempotencyKey = `00000000-0000-4000-8000-${(Number.parseInt(suffix, 16) + 1).toString(16).padStart(12, '0')}`;
    const record = journalAttempt(fixture, { attemptId, idempotencyKey,
      status: 'completion-uncertain', phase: 'published', resumePhase: 'published', ...overrides });
    journal.seedAttempt(record);
    return record;
  };
  const noProof = makeRecord('000000000371');
  const noTemp = makeRecord('000000000373', { phase: 'publication-intent', resumePhase: 'publication-intent',
    tempIdentity: { dev: 1, ino: 2, uid: process.getuid(), mode: 0o600, nlink: 1, size: sourceBytes.length } });
  const mismatchedArchive = makeRecord('000000000375', { publishedIdentity: archive('00000000-0000-4000-8000-000000000375',
    Buffer.from('Xemp evidence')) });
  const foreignArchiveId = '00000000-0000-4000-8000-000000000377';
  const foreignArchiveIdentity = archive(foreignArchiveId, Buffer.from('foreign bytes'));
  const foreignArchive = makeRecord('000000000377', { publishedIdentity: { ...foreignArchiveIdentity,
    ino: foreignArchiveIdentity.ino + 1 } });
  const foreignReceiptId = '00000000-0000-4000-8000-000000000379';
  const foreignReceiptArchive = archive(foreignReceiptId);
  fs.writeFileSync(deliveryPath(fixture.destination, foreignReceiptId, 'receipt.json'), 'foreign receipt', { flag: 'wx', mode: 0o600 });
  const foreignReceipt = makeRecord('000000000379', { publishedIdentity: foreignReceiptArchive });
  const missingReceiptId = '00000000-0000-4000-8000-000000000381';
  const missingReceiptArchive = archive(missingReceiptId);
  const missingReceipt = makeRecord('000000000381', { publishedIdentity: missingReceiptArchive,
    receiptIdentity: { dev: 1, ino: 2, uid: process.getuid(), mode: 0o600, nlink: 1, size: 128 } });
  const malformedReceiptId = '00000000-0000-4000-8000-000000000383';
  const malformedReceiptArchive = archive(malformedReceiptId);
  const malformedReceiptPath = deliveryPath(fixture.destination, malformedReceiptId, 'receipt.json');
  fs.writeFileSync(malformedReceiptPath, '{}', { flag: 'wx', mode: 0o600 });
  const malformedReceiptIdentity = identityFromStat(fs.lstatSync(malformedReceiptPath));
  const malformedReceipt = makeRecord('000000000383', { publishedIdentity: malformedReceiptArchive,
    receiptIdentity: malformedReceiptIdentity });
  const foreignTempId = '00000000-0000-4000-8000-000000000385';
  const foreignTempArchive = archive(foreignTempId);
  const foreignTempPath = deliveryPath(fixture.destination, foreignTempId, 'receipt.tmp');
  fs.writeFileSync(foreignTempPath, 'foreign temp receipt', { flag: 'wx', mode: 0o600 });
  const foreignTempIdentity = identityFromStat(fs.lstatSync(foreignTempPath));
  const foreignTempReceipt = makeRecord('000000000385', { publishedIdentity: foreignTempArchive,
    receiptIdentity: { ...foreignTempIdentity, ino: foreignTempIdentity.ino + 1 } });
  try {
    for (const record of [noProof, noTemp, mismatchedArchive, foreignArchive, foreignReceipt,
      missingReceipt, malformedReceipt, foreignTempReceipt]) {
      const result = await fixture.service.create(fixture.req, fixture.request({ idempotency_key: record.idempotencyKey }));
      expect(result).toMatchObject({ attempt_id: record.attemptId, status: 'completion-uncertain', reconciliation_required: true });
      expect(journal.getAttempt(record.attemptId).sourceHold).toBe(true);
    }
    expect(fs.readFileSync(deliveryPath(fixture.destination, foreignArchiveId, 'zip'))).toEqual(Buffer.from('foreign bytes'));
    expect(fs.readFileSync(deliveryPath(fixture.destination, foreignReceiptId, 'receipt.json'), 'utf8'))
      .toBe('foreign receipt');
    expect(fs.readFileSync(foreignTempPath, 'utf8')).toBe('foreign temp receipt');
    expect(fixture.sourceProvider.acquisitions).toBe(0);
    expect(sourceDigest).toBe(fixture.sourceProvider.metadata.sha256);
  } finally {
    await fixture.service.close(); fixture.sourceProvider.close(); removeFixtureRoot(fixture.root);
  }
});

test('accepted replay rechecks source identity, closes failed leases and preserves cancellation checkpoints', async () => {
  const journal = createMemoryBackupDestinationJournal();
  const fixture = prepareService('service-source-reconciliation-boundaries', Buffer.from('source identity fence'), { journal });
  const mismatchedProvider = Object.freeze({ acquire(args) {
    const handle = fixture.sourceProvider.provider.acquire(args);
    return Object.freeze({ ...handle, metadata: { ...handle.metadata,
      identity: { ...handle.metadata.identity, mtimeMs: handle.metadata.identity.mtimeMs + 1 } } });
  } });
  const service = createBackupDestinationService({ fs, path, crypto, now: () => 1_800_000_000_000,
    getOwner: req => req?.actor || null, isOwnerLive: () => true,
    artifactProvider: mismatchedProvider, journal, assessFutureAllocations,
    config: fixture.configured.config });
  const accepted = journalAttempt(fixture, { attemptId: '00000000-0000-4000-8000-000000000361',
    idempotencyKey: '00000000-0000-4000-8000-000000000362', status: 'completion-uncertain',
    phase: 'source-acquired', resumePhase: 'source-acquired' });
  const tempIntent = journalAttempt(fixture, { attemptId: '00000000-0000-4000-8000-000000000363',
    idempotencyKey: '00000000-0000-4000-8000-000000000364', status: 'completion-uncertain',
    phase: 'temp-create-intent', resumePhase: 'temp-create-intent' });
  const alreadyCancelled = journalAttempt(fixture, { attemptId: '00000000-0000-4000-8000-000000000365',
    idempotencyKey: '00000000-0000-4000-8000-000000000366', status: 'cancel-requested',
    phase: 'source-acquired', resumePhase: 'source-acquired' });
  journal.seedAttempt(accepted); journal.seedAttempt(tempIntent); journal.seedAttempt(alreadyCancelled);
  try {
    const mismatch = await service.create(fixture.req, fixture.request({ idempotency_key: accepted.idempotencyKey }));
    expect(mismatch).toMatchObject({ attempt_id: accepted.attemptId, status: 'reconciliation-required',
      error: { code: 'BACKUP_DELIVERY_SOURCE_UNAVAILABLE' } });
    const missingTemp = await service.create(fixture.req, fixture.request({ idempotency_key: tempIntent.idempotencyKey }));
    expect(missingTemp).toMatchObject({ attempt_id: tempIntent.attemptId, status: 'failed', phase: 'failed',
      error: { code: 'BACKUP_DELIVERY_RECONCILIATION_REQUIRED' } });
    const cancelled = await service.cancel(fixture.req, alreadyCancelled.attemptId, {});
    expect(cancelled).toMatchObject({ attempt_id: alreadyCancelled.attemptId, status: 'cancelled', phase: 'cancelled' });
    expect(journal.getAttempt(accepted.attemptId).sourceHold).toBe(true);
    expect(journal.getAttempt(tempIntent.attemptId).sourceHold).toBe(true);
    expect(missingTemp).toMatchObject({ reconciliation_required: true, source_release_reconciliation_required: true });
    expect(fs.existsSync(fixture.sourceProvider.sourcePath)).toBe(true);
    expect(journal.getAttempt(alreadyCancelled.attemptId).sourceHold).toBe(false);
    expect(fixture.sourceProvider.acquisitions).toBe(1);
    expect(fs.readdirSync(fixture.destination)).toEqual([]);
  } finally {
    await service.close(); await fixture.service.close(); fixture.sourceProvider.close(); removeFixtureRoot(fixture.root);
  }
});

test('final-only receipt reconciliation verifies bytes, while an invalid verification instant remains held', async () => {
  const journal = createMemoryBackupDestinationJournal();
  const bytes = Buffer.from('receipt-only restart');
  const fixture = prepareService('service-receipt-final-only', bytes, { journal });
  const attemptId = '00000000-0000-4000-8000-000000000351';
  const idempotencyKey = '00000000-0000-4000-8000-000000000352';
  const archivePath = deliveryPath(fixture.destination, attemptId, 'zip');
  fs.writeFileSync(archivePath, bytes, { flag: 'wx', mode: 0o600 });
  const archiveIdentity = identityFromStat(fs.lstatSync(archivePath));
  const base = journalAttempt(fixture, { attemptId, idempotencyKey, status: 'reconciliation-required',
    phase: 'reconciliation-required', resumePhase: 'receipt-published', publishedIdentity: archiveIdentity,
    copiedBytes: bytes.length, outputSha256: fixture.sourceProvider.metadata.sha256, outputBytes: bytes.length });
  const verifiedAt = '2026-01-02T03:04:05.000Z';
  const receiptPath = deliveryPath(fixture.destination, attemptId, 'receipt.json');
  fs.writeFileSync(receiptPath, receiptBytes(base, verifiedAt), { flag: 'wx', mode: 0o600 });
  const receiptIdentity = identityFromStat(fs.lstatSync(receiptPath));
  journal.seedAttempt({ ...base, receiptIdentity });

  const badTimeJournal = createMemoryBackupDestinationJournal();
  const badTimeAttemptId = '00000000-0000-4000-8000-000000000353';
  const badTimeKey = '00000000-0000-4000-8000-000000000354';
  const badArchivePath = deliveryPath(fixture.destination, badTimeAttemptId, 'zip');
  fs.writeFileSync(badArchivePath, bytes, { flag: 'wx', mode: 0o600 });
  const badArchiveIdentity = identityFromStat(fs.lstatSync(badArchivePath));
  const badTimeRecord = journalAttempt(fixture, { attemptId: badTimeAttemptId, idempotencyKey: badTimeKey,
    status: 'completion-uncertain', phase: 'published', resumePhase: 'published',
    publishedIdentity: badArchiveIdentity, copiedBytes: bytes.length,
    outputSha256: fixture.sourceProvider.metadata.sha256, outputBytes: bytes.length });
  badTimeJournal.seedAttempt(badTimeRecord);
  const badTimeService = createBackupDestinationService({ fs, path, crypto, now: () => Number.MAX_SAFE_INTEGER,
    getOwner: req => req?.actor || null, isOwnerLive: () => true,
    artifactProvider: fixture.sourceProvider.provider, journal: badTimeJournal, assessFutureAllocations,
    config: fixture.configured.config });
  try {
    const verified = await fixture.service.create(fixture.req, fixture.request({ idempotency_key: idempotencyKey }));
    expect(verified).toMatchObject({ attempt_id: attemptId, status: 'verified', phase: 'complete',
      receipt: { verified_at: verifiedAt } });
    expect(journal.getAttempt(attemptId).sourceHold).toBe(false);
    expect(fs.existsSync(deliveryPath(fixture.destination, attemptId, 'receipt.tmp'))).toBe(false);

    const uncertain = await badTimeService.create(fixture.req, fixture.request({ idempotency_key: badTimeKey }));
    expect(uncertain).toMatchObject({ attempt_id: badTimeAttemptId, status: 'completion-uncertain',
      reconciliation_required: true });
    expect(badTimeJournal.getAttempt(badTimeAttemptId).sourceHold).toBe(true);
    expect(fs.existsSync(deliveryPath(fixture.destination, badTimeAttemptId, 'receipt.json'))).toBe(false);
    expect(fixture.sourceProvider.acquisitions).toBe(0);
  } finally {
    await fixture.service.close(); await badTimeService.close();
    fixture.sourceProvider.close(); removeFixtureRoot(fixture.root);
  }
});

test('unreadable journal attempts remain held and produce a safe in-memory uncertainty projection', async () => {
  const memory = createMemoryBackupDestinationJournal();
  const journal = { ...memory, getAttempt() { return null; } };
  const fixture = prepareService('service-unreadable-attempt', Buffer.from('journal remains authoritative'), { journal });
  const record = journalAttempt(fixture, { attemptId: '00000000-0000-4000-8000-000000000341',
    idempotencyKey: '00000000-0000-4000-8000-000000000342', status: 'completion-uncertain',
    phase: 'published', resumePhase: 'published' });
  memory.seedAttempt(record);
  try {
    const result = await fixture.service.create(fixture.req, fixture.request({ idempotency_key: record.idempotencyKey }));
    expect(result).toMatchObject({ attempt_id: record.attemptId, status: 'completion-uncertain',
      reconciliation_required: true, error: { code: 'BACKUP_DELIVERY_RECONCILIATION_REQUIRED' } });
    expect(memory.getAttempt(record.attemptId).sourceHold).toBe(true);
    expect(fixture.sourceProvider.acquisitions).toBe(0);
    expect(fs.readdirSync(fixture.destination)).toEqual([]);
  } finally {
    await fixture.service.close(); fixture.sourceProvider.close(); removeFixtureRoot(fixture.root);
  }
});

test('a failed cancel checkpoint stays uncertain until the active writer actually closes', async () => {
  const fixture = prepareService('service-cancel-checkpoint-fault', Buffer.from('cancel checkpoint source'), {
    streamFactory: () => {
      let sent = false;
      return new Readable({ read() { if (!sent) { sent = true; this.push(Buffer.from('pending')); } } });
    }
  });
  const baseJournal = fixture.journal;
  const openedWriterDescriptors = new Map(), closedWriterDescriptors = [];
  const destinationPath = fs.realpathSync(fixture.destination);
  const trackedFs = new Proxy(fs, { get(target, key) {
    if (key === 'openSync') return (filePath, ...args) => {
      const fd = target.openSync(filePath, ...args);
      try {
        const actualPath = target.realpathSync(`/proc/self/fd/${fd}`);
        if (path.dirname(actualPath) === destinationPath &&
            /^backup-delivery-[0-9a-f-]+\.(?:receipt\.tmp|tmp)$/.test(path.basename(actualPath))) {
          openedWriterDescriptors.set(fd, actualPath);
        }
      } catch (_) { /* Non-file descriptors are outside this fixture's writer proof. */ }
      return fd;
    };
    if (key === 'closeSync') return fd => {
      const actualPath = openedWriterDescriptors.get(fd);
      const result = target.closeSync(fd);
      if (actualPath) {
        openedWriterDescriptors.delete(fd);
        let closed = false;
        try { target.fstatSync(fd); } catch (error) { closed = error?.code === 'EBADF'; }
        closedWriterDescriptors.push({ fd, path: actualPath, closed });
      }
      return result;
    };
    const value = target[key];
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  const acquiredLeases = [];
  const sourceProvider = Object.freeze({ acquire(args) {
    const lease = fixture.sourceProvider.provider.acquire(args);
    acquiredLeases.push(lease);
    return lease;
  } });
  const journal = { ...baseJournal, updateAttempt(id, patch) {
    if (patch.status === 'cancel-requested') throw new Error('generated cancel checkpoint fault');
    return baseJournal.updateAttempt(id, patch);
  } };
  const service = createBackupDestinationService({ fs: trackedFs, path, crypto, now: () => 1_800_000_000_000,
    getOwner: req => req?.actor || null, isOwnerLive: () => true,
    artifactProvider: sourceProvider, journal, assessFutureAllocations,
    config: fixture.configured.config });
  let sourceClosed = false;
  try {
    const accepted = await service.create(fixture.req, fixture.request());
    await waitForAttempt(service, fixture.req, accepted.attempt_id, result => result.phase === 'copying');
    const response = await service.cancel(fixture.req, accepted.attempt_id, {});
    expect(response).toMatchObject({ status: 'completion-uncertain', reconciliation_required: true,
      error: { code: 'BACKUP_DELIVERY_JOURNAL_UNAVAILABLE' } });
    await expect(service.waitForIdle()).rejects.toMatchObject({ code: 'BACKUP_DELIVERY_CLOSE_UNCERTAIN' });
    await expect(acquiredLeases[0].closed).resolves.toMatchObject({ closed: true });
    sourceClosed = true;
    expect(openedWriterDescriptors.size).toBe(0);
    expect(closedWriterDescriptors).toHaveLength(1);
    expect(closedWriterDescriptors[0]).toMatchObject({ closed: true });
    expect(path.dirname(closedWriterDescriptors[0].path)).toBe(destinationPath);
    expect(fs.existsSync(deliveryPath(fixture.destination, accepted.attempt_id, 'tmp'))).toBe(false);
    expect(baseJournal.getAttempt(accepted.attempt_id)).toMatchObject({
      status: 'reconciliation-required', phase: 'reconciliation-required', sourceHold: true
    });
    expect(await service.get(fixture.req, accepted.attempt_id)).toMatchObject({
      status: 'reconciliation-required', phase: 'reconciliation-required', reconciliation_required: true,
      error: { code: 'BACKUP_DELIVERY_JOURNAL_UNAVAILABLE' }
    });
    expect(baseJournal.holdsSourceJob(fixture.sourceProvider.metadata.jobId)).toBe(true);
    expect(fs.readdirSync(fixture.destination)).toEqual([]);
    await expect(service.close()).rejects.toMatchObject({ code: 'BACKUP_DELIVERY_CLOSE_UNCERTAIN' });
  } finally {
    try { await service.close(); } catch (_) {}
    try { await fixture.service.close(); } catch (_) {}
    if (!sourceClosed && acquiredLeases.length) {
      try { sourceClosed = (await acquiredLeases[0].closed)?.closed === true; } catch (_) {}
    }
    if (sourceClosed && openedWriterDescriptors.size === 0 && closedWriterDescriptors.every(item => item.closed)) {
      fixture.sourceProvider.close(); removeFixtureRoot(fixture.root);
    }
  }
});
