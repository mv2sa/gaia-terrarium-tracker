'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');
const { createBackupDestinationService } = require('../lib/services/backup-destinations');
const { assessFutureAllocations } = require('../lib/backup-capacity-preflight');
const { identityFromStat } = require('../lib/backup-destination-publication');
const { INDEX_FILE } = require('../lib/backup-destination-journal');
const { createMemoryBackupDestinationJournal, prepareService, waitForAttempt, waitForJournalAttempt,
  independentFileHash, journalStatus, deliveryPath, journalAttempt, removeFixtureRoot } =
  require('./helpers/backup-destinations-backend-fixture');

test('one settled portable archive is copied, read back, create-only published and receipted with independent expected hash', async () => {
  const content = Buffer.alloc(260 * 1024 + 19);
  for (let index = 0; index < content.length; index++) content[index] = (index * 17) % 253;
  const fixture = prepareService('service-happy-managed', content, { kind: 'managed' });
  try {
    const catalog = await fixture.service.status(fixture.req, {});
    expect(catalog).toMatchObject({ enabled: true, state: 'available', destinations: [{ state: 'available', independence: 'unverified' }] });
    const request = fixture.request();
    const accepted = await fixture.service.create(fixture.req, request);
    expect(accepted).toMatchObject({ status: expect.stringMatching(/^(accepted|copying|verifying|verified)$/),
      source: { encryption: 'managed' }, risk: { condition: 'same-filesystem', independence: 'unverified', acknowledged: true } });
    const complete = await waitForAttempt(fixture.service, fixture.req, accepted.attempt_id);
    expect(complete).toMatchObject({ status: 'verified', phase: 'complete', reconciliation_required: false,
      source: { encryption: 'managed', bytes: content.length }, receipt: { version: 1, attempt_id: accepted.attempt_id } });
    const archive = independentFileHash(deliveryPath(fixture.destination, accepted.attempt_id, 'zip'));
    const expected = { bytes: content.length, sha256: crypto.createHash('sha256').update(content).digest('hex') };
    expect({ bytes: archive.bytes, sha256: archive.sha256 }).toEqual(expected);
    expect(complete.receipt).toMatchObject({ sha256: expected.sha256, bytes: expected.bytes });
    const receiptBytes = fs.readFileSync(deliveryPath(fixture.destination, accepted.attempt_id, 'receipt.json'));
    const receipt = JSON.parse(receiptBytes.toString('utf8'));
    expect(receipt).toMatchObject({ version: 1, attempt_id: accepted.attempt_id,
      source: { job_id: fixture.sourceProvider.metadata.jobId, sha256: expected.sha256, bytes: expected.bytes, kind: 'managed' },
      destination: { id: 'local-primary', config_revision: fixture.configured.snapshot.revision },
      verification: { outcome: 'verified', verified_at: complete.receipt.verified_at } });
    expect(receiptBytes.length).toBeLessThan(8 * 1024);
    expect(receiptBytes.toString('utf8')).not.toMatch(/passphrase|sessionId|cookie|recovery/i);
    expect(fixture.journal.holdsSourceJob(fixture.sourceProvider.metadata.jobId)).toBe(false);
    const persistedJournal = JSON.parse(fs.readFileSync(path.join(fixture.stagingDir, INDEX_FILE), 'utf8'));
    expect(persistedJournal.attempts).toEqual(expect.arrayContaining([
      expect.objectContaining({ attemptId: accepted.attempt_id, status: 'verified', sourceHold: false })
    ]));
    await expect(fixture.service.get(fixture.req, accepted.attempt_id)).resolves.toMatchObject({ status: 'verified' });
    expect(await fixture.service.cancel(fixture.req, accepted.attempt_id, {})).toMatchObject({ status: 'verified', cancel_available: false });
    expect(JSON.stringify(complete)).not.toContain(fixture.destination);
    archive.content.fill(0); content.fill(0);
  } finally {
    await fixture.service.close();
    fixture.sourceProvider.close();
    removeFixtureRoot(fixture.root);
  }
});

test('same idempotency binding returns one attempt, conflicting binding refuses, and retry never creates another filename', async () => {
  const fixture = prepareService('service-idempotency', Buffer.from('same generated archive'));
  try {
    const request = fixture.request();
    const first = await fixture.service.create(fixture.req, request);
    const replay = await fixture.service.create(fixture.req, request);
    expect(replay.attempt_id).toBe(first.attempt_id);
    const complete = await waitForAttempt(fixture.service, fixture.req, first.attempt_id);
    expect(complete.status).toBe('verified');
    const replayAfterComplete = await fixture.service.create(fixture.req, request);
    expect(replayAfterComplete).toMatchObject({ attempt_id: first.attempt_id, status: 'verified' });
    await expect(fixture.service.create(fixture.req, { ...request,
      risk_acknowledgement: { accepted: true, condition: 'unknown' } }))
      .rejects.toMatchObject({ code: 'BACKUP_DELIVERY_CONFLICT', status: 409 });
    expect(fixture.sourceProvider.acquisitions).toBe(1);
    expect(fs.readdirSync(fixture.destination).filter(name => name.endsWith('.zip')))
      .toEqual([`backup-delivery-${first.attempt_id}.zip`]);
  } finally {
    await fixture.service.close(); fixture.sourceProvider.close(); removeFixtureRoot(fixture.root);
  }
});

test('GET risk preview holds and closes a brief source lease and exposes no paths; query shape is exact', async () => {
  const fixture = prepareService('service-preview', Buffer.from('preview only'));
  try {
    const source = fixture.sourceProvider.metadata;
    const preview = await fixture.service.status(fixture.req, { source_job_id: source.jobId,
      sha256: source.sha256, bytes: String(source.bytes) });
    expect(preview.destinations[0]).toMatchObject({ risk_condition: 'same-filesystem', independence: 'unverified' });
    expect(preview.attempts).toEqual([]);
    expect(fs.readdirSync(fixture.destination)).toEqual([]);
    expect(fixture.sourceProvider.acquisitions).toBe(1);
    expect(JSON.stringify(preview)).not.toContain(fixture.destination);
    await expect(fixture.service.status(fixture.req, { source_job_id: source.jobId }))
      .rejects.toMatchObject({ code: 'BACKUP_DELIVERY_INVALID_INPUT', status: 400 });
    await expect(fixture.service.status(fixture.req, { source_job_id: source.jobId, sha256: source.sha256,
      bytes: String(source.bytes), unexpected: 'x' })).rejects.toMatchObject({ code: 'BACKUP_DELIVERY_INVALID_INPUT' });
    expect(fixture.sourceProvider.acquisitions).toBe(1);
  } finally {
    await fixture.service.close(); fixture.sourceProvider.close(); removeFixtureRoot(fixture.root);
  }
});

test('unknown capacity is advisory while only a demonstrated lower-bound insufficiency blocks before attempt creation', async () => {
  const unknownFixture = prepareService('service-capacity-unknown', Buffer.from('advisory archive'), {
    assessFutureAllocations: () => ({ status: 'unknown', checked_at: 'not-an-instant', process_identity: 'unverified',
      members: [{ id: 'backup-delivery', status: 'unknown', available_bytes: null, targetPath: '/private/path' }], pools: [] })
  });
  const insufficientFixture = prepareService('service-capacity-insufficient', Buffer.from('do not write'), {
    assessFutureAllocations: () => ({ status: 'insufficient', checked_at: '2026-01-01T00:00:00.000Z',
      process_identity: 'non_root', members: [], pools: [] })
  });
  try {
    const accepted = await unknownFixture.service.create(unknownFixture.req, unknownFixture.request());
    const finished = await waitForAttempt(unknownFixture.service, unknownFixture.req, accepted.attempt_id);
    expect(finished.status).toBe('verified');
    expect(JSON.stringify(finished.capacity)).not.toContain('/private/path');
    const before = insufficientFixture.sourceProvider.acquisitions;
    await expect(insufficientFixture.service.create(insufficientFixture.req, insufficientFixture.request()))
      .rejects.toMatchObject({ code: 'BACKUP_DELIVERY_CAPACITY_INSUFFICIENT', status: 507 });
    expect(insufficientFixture.sourceProvider.acquisitions).toBe(before + 1);
    expect(insufficientFixture.journal.status().attempts).toBe(0);
    expect(insufficientFixture.journal.holdsSourceJob(insufficientFixture.sourceProvider.metadata.jobId)).toBe(false);
    expect(fs.readdirSync(insufficientFixture.destination)).toEqual([]);
  } finally {
    await unknownFixture.service.close(); await insufficientFixture.service.close();
    unknownFixture.sourceProvider.close(); insufficientFixture.sourceProvider.close();
    removeFixtureRoot(unknownFixture.root); removeFixtureRoot(insufficientFixture.root);
  }
});

test('known settled-copy bytes feed C08 and a real insufficient pool blocks before destination mutation', async () => {
  const content = Buffer.alloc(4096, 0x5a);
  let observedAllocations, observedCapacity;
  const constrainedFs = new Proxy(fs, { get(target, key) {
    if (key === 'statfsSync') return () => ({ bsize: 1n, bavail: 100n, blocks: 10_000n });
    const value = target[key];
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  const assess = (allocations, options) => {
    observedAllocations = allocations;
    observedCapacity = assessFutureAllocations(allocations, { ...options, fs: constrainedFs });
    return observedCapacity;
  };
  const fixture = prepareService('service-known-capacity', content, {
    fs: constrainedFs, assessFutureAllocations: assess
  });
  try {
    await expect(fixture.service.create(fixture.req, fixture.request()))
      .rejects.toMatchObject({ code: 'BACKUP_DELIVERY_CAPACITY_INSUFFICIENT', status: 507 });
    expect(observedAllocations).toHaveLength(1);
    expect(observedAllocations[0].phases).toEqual({
      copy: { kind: 'exact', bytes: content.length },
      receipt: { kind: 'estimate', bytes: 8 * 1024 }
    });
    expect(observedCapacity.status).toBe('insufficient');
    expect(observedCapacity.pools.some(pool => pool.status === 'insufficient')).toBe(true);
    expect(fixture.journal.status().attempts).toBe(0);
    expect(fixture.sourceProvider.acquisitions).toBe(1);
    expect(fs.readdirSync(fixture.destination)).toEqual([]);
  } finally {
    await fixture.service.close(); fixture.sourceProvider.close(); removeFixtureRoot(fixture.root);
    content.fill(0);
  }
});

test('source digest mismatch is a terminal failed attempt only after owned temp cleanup and source closure', async () => {
  const fixture = prepareService('service-source-mismatch', Buffer.from('verified metadata bytes'), {
    streamBytes: Buffer.from('different body bytes!!')
  });
  try {
    const accepted = await fixture.service.create(fixture.req, fixture.request());
    const failed = await waitForAttempt(fixture.service, fixture.req, accepted.attempt_id);
    expect(failed).toMatchObject({ status: 'failed', reconciliation_required: false,
      error: { code: 'BACKUP_DELIVERY_SOURCE_MISMATCH' } });
    expect(fixture.journal.holdsSourceJob(fixture.sourceProvider.metadata.jobId)).toBe(false);
    expect(fs.readdirSync(fixture.destination)).toEqual([]);
  } finally {
    await fixture.service.close(); fixture.sourceProvider.close(); removeFixtureRoot(fixture.root);
  }
});

test('invalid receipt time after publication retains the same published attempt and source HOLD', async () => {
  const fixture = prepareService('service-invalid-receipt-time', Buffer.from('published before bad time'), {
    now: Number.MAX_SAFE_INTEGER, journal: createMemoryBackupDestinationJournal()
  });
  try {
    const accepted = await fixture.service.create(fixture.req, fixture.request());
    const uncertain = await waitForAttempt(fixture.service, fixture.req, accepted.attempt_id);
    expect(uncertain).toMatchObject({ status: 'completion-uncertain', reconciliation_required: true,
      error: { code: 'BACKUP_DELIVERY_COMPLETION_UNCERTAIN' }, receipt: null });
    expect(fs.existsSync(deliveryPath(fixture.destination, accepted.attempt_id, 'zip'))).toBe(true);
    expect(fs.existsSync(deliveryPath(fixture.destination, accepted.attempt_id, 'receipt.json'))).toBe(false);
    expect(fixture.journal.holdsSourceJob(fixture.sourceProvider.metadata.jobId)).toBe(true);
  } finally {
    await fixture.service.close(); fixture.sourceProvider.close(); removeFixtureRoot(fixture.root);
  }
});

test('live Owner authority is rechecked after acquisition and before streaming effects', async () => {
  const fixture = prepareService('service-auth-loss', Buffer.from('auth fence'), {
    isOwnerLive: state => {
      state.ownerChecks++;
      return state.ownerChecks < 9;
    }
  });
  try {
    const accepted = await fixture.service.create(fixture.req, fixture.request());
    const failed = await waitForJournalAttempt(fixture.journal, accepted.attempt_id, record => record.status === 'failed');
    expect(failed).toMatchObject({ status: 'failed', errorCode: 'BACKUP_DELIVERY_AUTHORITY_REQUIRED' });
    expect(fixture.journal.holdsSourceJob(fixture.sourceProvider.metadata.jobId)).toBe(false);
    expect(fs.readdirSync(fixture.destination)).toEqual([]);
  } finally {
    await fixture.service.close(); fixture.sourceProvider.close(); removeFixtureRoot(fixture.root);
  }
});

test('same-attempt replay from a durable accepted source hold starts the existing attempt without creating another record', async () => {
  const journal = createMemoryBackupDestinationJournal();
  const fixture = prepareService('service-replay-accepted', Buffer.from('same accepted attempt'), { journal });
  try {
    const record = journalAttempt(fixture);
    journal.seedAttempt(record);
    const replay = await fixture.service.create(fixture.req, fixture.request());
    expect(replay.attempt_id).toBe(record.attemptId);
    const finished = await waitForAttempt(fixture.service, fixture.req, record.attemptId);
    expect(finished.status).toBe('verified');
    expect(fixture.sourceProvider.acquisitions).toBe(1);
    expect(journal.status().attempts).toBe(1);
  } finally {
    await fixture.service.close(); fixture.sourceProvider.close(); removeFixtureRoot(fixture.root);
  }
});

test('a durable source-hold checkpoint failure returns the same accepted attempt for explicit safe replay', async () => {
  const memory = createMemoryBackupDestinationJournal();
  let failOnce = true;
  const journal = { ...memory, updateAttempt(id, patch) {
    if (failOnce) { failOnce = false; throw new Error('generated journal checkpoint fault'); }
    return memory.updateAttempt(id, patch);
  } };
  const fixture = prepareService('service-hold-checkpoint-retry', Buffer.from('same attempt after hold'), { journal });
  try {
    const request = fixture.request();
    const first = await fixture.service.create(fixture.req, request);
    expect(first).toMatchObject({ status: 'accepted', phase: 'accepted' });
    expect(journal.holdsSourceJob(fixture.sourceProvider.metadata.jobId)).toBe(true);
    expect(fs.readdirSync(fixture.destination)).toEqual([]);
    const replay = await fixture.service.create(fixture.req, request);
    expect(replay.attempt_id).toBe(first.attempt_id);
    const complete = await waitForAttempt(fixture.service, fixture.req, first.attempt_id);
    expect(complete.status).toBe('verified');
    expect(journal.status().attempts).toBe(1);
  } finally {
    await fixture.service.close(); fixture.sourceProvider.close(); removeFixtureRoot(fixture.root);
  }
});

test('install catalog projects bounded pending records and truthfully reports a missing list port', async () => {
  const journal = createMemoryBackupDestinationJournal();
  const fixture = prepareService('service-pending-catalog', Buffer.from('pending only'), { journal });
  try {
    const pending = journalAttempt(fixture, { status: 'completion-uncertain', phase: 'copying', copiedBytes: 2 });
    journal.seedAttempt(pending);
    const response = await fixture.service.status(fixture.req, {});
    expect(response).toMatchObject({ state: 'reconciliation-required', attempts: [{ attempt_id: pending.attemptId,
      status: 'completion-uncertain', source: { encryption: 'plain' } }] });
    expect(JSON.stringify(response)).not.toContain(fixture.destination);

    const { listPending: _listPending, ...withoutList } = journal;
    const noListService = createBackupDestinationService({ fs, path, crypto, now: () => 1_800_000_000_000,
      getOwner: req => req?.actor || null, isOwnerLive: () => true,
      artifactProvider: fixture.sourceProvider.provider, journal: withoutList,
      assessFutureAllocations, config: fixture.configured.config });
    const missingList = await noListService.status(fixture.req, {});
    expect(missingList).toMatchObject({ state: 'reconciliation-required', attempts: [] });
    await noListService.close();
  } finally {
    await fixture.service.close(); fixture.sourceProvider.close(); removeFixtureRoot(fixture.root);
  }
});

test('pending catalog caps its projection and fails toward reconciliation when journal listing is malformed', async () => {
  const journal = createMemoryBackupDestinationJournal();
  const fixture = prepareService('service-pending-bounds', Buffer.from('pending bounded output'), { journal });
  try {
    const seed = journalAttempt(fixture);
    for (let index = 0; index < 130; index++) {
      const suffix = (0x1000 + index).toString(16).padStart(12, '0');
      journal.seedAttempt({ ...seed, attemptId: `00000000-0000-4000-8000-${suffix}`,
        idempotencyKey: `00000000-0000-4000-8000-${(0x2000 + index).toString(16).padStart(12, '0')}`,
        status: 'accepted', phase: 'accepted', resumePhase: 'accepted', sourceHold: true });
    }
    const bounded = await fixture.service.status(fixture.req, {});
    expect(bounded.attempts).toHaveLength(128);
    expect(bounded.state).toBe('available');

    const malformedJournal = { ...journal, listPending() { return null; } };
    const malformedService = createBackupDestinationService({ fs, path, crypto, now: () => 1_000,
      getOwner: req => req?.actor || null, isOwnerLive: () => true,
      artifactProvider: fixture.sourceProvider.provider, journal: malformedJournal,
      assessFutureAllocations, config: fixture.configured.config });
    expect(await malformedService.status(fixture.req, {})).toMatchObject({ state: 'reconciliation-required', attempts: [] });
    await malformedService.close();

    const failingJournal = { ...journal, listPending() { throw new Error('raw journal path'); } };
    const failingService = createBackupDestinationService({ fs, path, crypto, now: () => 1_000,
      getOwner: req => req?.actor || null, isOwnerLive: () => true,
      artifactProvider: fixture.sourceProvider.provider, journal: failingJournal,
      assessFutureAllocations, config: fixture.configured.config });
    expect(await failingService.status(fixture.req, {})).toMatchObject({ state: 'reconciliation-required', attempts: [] });
    await failingService.close();

    const disabledService = createBackupDestinationService({ fs, path, crypto, now: () => 1_000,
      getOwner: req => req?.actor || null, isOwnerLive: () => true,
      artifactProvider: fixture.sourceProvider.provider, journal,
      assessFutureAllocations, config: { snapshot: () => ({ enabled: false, state: 'disabled', revision: null, destinations: [] }) } });
    expect(await disabledService.status(fixture.req, {})).toMatchObject({ state: 'reconciliation-required', enabled: false });
    await disabledService.close();
    const statusFailureJournal = { ...journal, status() { throw new Error('redacted journal fault'); } };
    const statusFailure = createBackupDestinationService({ fs, path, crypto, now: () => 1_000,
      getOwner: req => req?.actor || null, isOwnerLive: () => true,
      artifactProvider: fixture.sourceProvider.provider, journal: statusFailureJournal,
      assessFutureAllocations, config: fixture.configured.config });
    expect(await statusFailure.status(fixture.req, {})).toMatchObject({ state: 'reconciliation-required', attempts: [] });
    await statusFailure.close();
  } finally {
    await fixture.service.close(); fixture.sourceProvider.close(); removeFixtureRoot(fixture.root);
  }
});

test('catalog maps internal destination failures to fixed public codes beside healthy and pending entries', async () => {
  const journal = createMemoryBackupDestinationJournal();
  const fixture = prepareService('service-public-destination-codes', Buffer.from('public code projection'), { journal });
  const snapshot = fixture.configured.snapshot;
  const unavailable = { ...snapshot.destinations[0], id: 'mounted-unavailable', label: 'Generated unavailable target',
    state: 'unavailable', code: 'root_unavailable' };
  const service = createBackupDestinationService({ fs, path, crypto, now: () => 1_800_000_000_000,
    getOwner: req => req?.actor || null, isOwnerLive: () => true,
    artifactProvider: fixture.sourceProvider.provider, journal, assessFutureAllocations,
    config: { snapshot: () => ({ ...snapshot, destinations: [...snapshot.destinations, unavailable] }) } });
  const pending = journalAttempt(fixture, { attemptId: '00000000-0000-4000-8000-000000000311',
    idempotencyKey: '00000000-0000-4000-8000-000000000312', status: 'completion-uncertain',
    phase: 'copying', resumePhase: 'copying', copiedBytes: 3 });
  journal.seedAttempt(pending);
  try {
    const catalog = await service.status(fixture.req);
    expect(catalog).toMatchObject({ state: 'reconciliation-required', destinations: [
      { id: 'local-primary', state: 'available', code: null },
      { id: 'mounted-unavailable', state: 'unavailable', code: 'BACKUP_DELIVERY_DESTINATION_UNAVAILABLE' }
    ], attempts: [{ attempt_id: pending.attemptId, status: 'completion-uncertain' }] });
    const safePublicCodes = new Set(['BACKUP_DELIVERY_DESTINATION_UNAVAILABLE', 'BACKUP_DELIVERY_FILESYSTEM_UNSUPPORTED']);
    expect(catalog.destinations.every(item => item.code === null || safePublicCodes.has(item.code))).toBe(true);
    expect(JSON.stringify(catalog)).not.toContain(fixture.destination);
  } finally {
    await service.close(); await fixture.service.close(); fixture.sourceProvider.close(); removeFixtureRoot(fixture.root);
  }
});

test('an accepted held attempt can be explicitly cancelled after restart without opening its source', async () => {
  const journal = createMemoryBackupDestinationJournal();
  const fixture = prepareService('service-restart-cancel', Buffer.from('held source'), { journal });
  try {
    const record = journalAttempt(fixture);
    journal.seedAttempt(record);
    const result = await fixture.service.cancel(fixture.req, record.attemptId, {});
    expect(result).toMatchObject({ status: 'cancelled', phase: 'cancelled', cancel_available: false });
    expect(fixture.sourceProvider.acquisitions).toBe(0);
    expect(journal.holdsSourceJob(record.sourceJobId)).toBe(false);
  } finally {
    await fixture.service.close(); fixture.sourceProvider.close(); removeFixtureRoot(fixture.root);
  }
});

test('a failed destination-root close cannot persist cancellation or report a drained resource', async () => {
  const journal = createMemoryBackupDestinationJournal();
  const fixture = prepareService('service-cancel-root-close-fault', Buffer.from('root close hold'), { journal });
  const record = journalAttempt(fixture, { attemptId: '00000000-0000-4000-8000-000000000221',
    idempotencyKey: '00000000-0000-4000-8000-000000000222', status: 'accepted',
    phase: 'source-acquired', resumePhase: 'source-acquired' });
  journal.seedAttempt(record);
  const snapshot = fixture.configured.snapshot;
  const opened = [];
  let closeCalls = 0;
  const service = createBackupDestinationService({ fs, path, crypto, now: () => 1_800_000_000_000,
    getOwner: req => req?.actor || null, isOwnerLive: () => true,
    artifactProvider: fixture.sourceProvider.provider, journal, assessFutureAllocations,
    config: { snapshot: () => snapshot, openDestination(destination) {
      const session = fixture.configured.config.openDestination(destination);
      opened.push(...session.nodes.map(node => node.fd));
      return { ...session, close() { closeCalls++; throw new Error('generated root close uncertainty'); } };
    } } });
  try {
    const result = await service.cancel(fixture.req, record.attemptId, {});
    expect(result).toMatchObject({ status: 'reconciliation-required', reconciliation_required: true,
      error: { code: 'BACKUP_DELIVERY_CLOSE_UNCERTAIN' } });
    expect(journal.getAttempt(record.attemptId)).toMatchObject({ status: 'reconciliation-required', sourceHold: true });
    expect(journal.getAttempt(record.attemptId).phase).toBe('reconciliation-required');
    await expect(service.close()).rejects.toMatchObject({ code: 'BACKUP_DELIVERY_CLOSE_UNCERTAIN' });
    expect(closeCalls).toBe(1);
    expect(fixture.sourceProvider.acquisitions).toBe(0);
    expect(fs.readdirSync(fixture.destination)).toEqual([]);
  } finally {
    for (const fd of opened) { try { fs.closeSync(fd); } catch (_) {} }
    try { await service.close(); } catch (_) {}
    await fixture.service.close(); fixture.sourceProvider.close(); removeFixtureRoot(fixture.root);
  }
});

test('same-attempt reconciliation removes only a journal-owned unpublished temp; foreign temp remains held', async () => {
  const journal = createMemoryBackupDestinationJournal();
  const fixture = prepareService('service-reconcile-temp', Buffer.from('temporary copy evidence'), { journal });
  try {
    const base = journalAttempt(fixture, { status: 'completion-uncertain', phase: 'copying', copiedBytes: 4 });
    const names = `backup-delivery-${base.attemptId}.tmp`;
    const ownedTemp = path.join(fixture.destination, names);
    fs.writeFileSync(ownedTemp, 'part', { flag: 'wx', mode: 0o600 });
    const identity = identityFromStat(fs.lstatSync(ownedTemp));
    journal.seedAttempt({ ...base, tempIdentity: identity });
    const result = await fixture.service.create(fixture.req, fixture.request());
    expect(result).toMatchObject({ attempt_id: base.attemptId, status: 'failed', phase: 'failed',
      reconciliation_required: true, source_release_reconciliation_required: true });
    expect(fs.existsSync(ownedTemp)).toBe(false);
    // This unit provider has no source-cleanup port; destination cleanup alone cannot release HOLD.
    expect(journal.holdsSourceJob(base.sourceJobId)).toBe(true);
    expect(fs.existsSync(fixture.sourceProvider.sourcePath)).toBe(true);

    const foreignRecord = journalAttempt(fixture, { attemptId: '00000000-0000-4000-8000-000000000222',
      idempotencyKey: '00000000-0000-4000-8000-000000000302', status: 'completion-uncertain',
      phase: 'copying', copiedBytes: 4 });
    const foreignPath = path.join(fixture.destination, `backup-delivery-${foreignRecord.attemptId}.tmp`);
    fs.writeFileSync(foreignPath, 'foreign', { flag: 'wx', mode: 0o600 });
    const foreignFinalPath = path.join(fixture.destination, `backup-delivery-${foreignRecord.attemptId}.zip`);
    fs.writeFileSync(foreignFinalPath, 'foreign-final', { flag: 'wx', mode: 0o600 });
    const foreignIdentity = identityFromStat(fs.lstatSync(foreignPath));
    const notOwned = { ...foreignIdentity, ino: foreignIdentity.ino + 1 };
    journal.seedAttempt({ ...foreignRecord, tempIdentity: notOwned });
    const foreign = await fixture.service.create(fixture.req, fixture.request({ idempotency_key: foreignRecord.idempotencyKey }));
    expect(foreign).toMatchObject({ attempt_id: foreignRecord.attemptId,
      status: 'reconciliation-required', reconciliation_required: true });
    expect(fs.readFileSync(foreignPath, 'utf8')).toBe('foreign');
    expect(fs.readFileSync(foreignFinalPath, 'utf8')).toBe('foreign-final');
    expect(journal.holdsSourceJob(foreignRecord.sourceJobId)).toBe(true);
  } finally {
    await fixture.service.close(); fixture.sourceProvider.close(); removeFixtureRoot(fixture.root);
  }
});

test('publication-intent reconciliation links its owned temp once and completes the same attempt', async () => {
  const journal = createMemoryBackupDestinationJournal();
  const content = Buffer.from('same attempt no recopy');
  const fixture = prepareService('service-reconcile-link', content, { journal });
  try {
    const base = journalAttempt(fixture, { status: 'completion-uncertain', phase: 'publication-intent',
      copiedBytes: content.length, outputSha256: fixture.sourceProvider.metadata.sha256, outputBytes: content.length });
    const tempName = `backup-delivery-${base.attemptId}.tmp`;
    const tempPath = path.join(fixture.destination, tempName);
    fs.writeFileSync(tempPath, content, { flag: 'wx', mode: 0o600 });
    const tempIdentity = identityFromStat(fs.lstatSync(tempPath));
    journal.seedAttempt({ ...base, tempIdentity });
    const replay = await fixture.service.create(fixture.req, fixture.request());
    expect(replay.attempt_id).toBe(base.attemptId);
    const finished = await waitForAttempt(fixture.service, fixture.req, base.attemptId);
    expect(finished).toMatchObject({ status: 'verified', phase: 'complete' });
    expect(fixture.sourceProvider.acquisitions).toBe(0);
    expect(fs.readdirSync(fixture.destination).filter(name => name.endsWith('.zip')))
      .toEqual([`backup-delivery-${base.attemptId}.zip`]);
    expect(journal.holdsSourceJob(base.sourceJobId)).toBe(false);
  } finally {
    await fixture.service.close(); fixture.sourceProvider.close(); removeFixtureRoot(fixture.root);
  }
});

test('receipt-identity reconciliation verifies an owned archive and receipt after restart without reacquiring source', async () => {
  const firstJournal = createMemoryBackupDestinationJournal();
  const fixture = prepareService('service-reconcile-receipt', Buffer.from('receipt recovery binding'), { journal: firstJournal });
  let restartedService;
  try {
    const first = await fixture.service.create(fixture.req, fixture.request());
    const complete = await waitForAttempt(fixture.service, fixture.req, first.attempt_id);
    expect(complete.status).toBe('verified');
    const record = firstJournal.getAttempt(first.attempt_id);
    fs.linkSync(deliveryPath(fixture.destination, first.attempt_id, 'receipt.json'),
      path.join(fixture.destination, `backup-delivery-${first.attempt_id}.receipt.tmp`));
    const reopened = createMemoryBackupDestinationJournal();
    reopened.seedAttempt({ ...record, status: 'reconciliation-required', phase: 'reconciliation-required',
      resumePhase: 'receipt-published', sourceHold: true, verifiedAt: null });
    restartedService = createBackupDestinationService({ fs, path, crypto, now: () => 1_800_000_000_000,
      getOwner: req => req?.actor || null, isOwnerLive: () => true,
      artifactProvider: fixture.sourceProvider.provider, journal: reopened,
      assessFutureAllocations, config: fixture.configured.config });
    const recovered = await restartedService.create(fixture.req, fixture.request());
    expect(recovered).toMatchObject({ attempt_id: first.attempt_id, status: 'verified',
      receipt: { attempt_id: first.attempt_id, sha256: fixture.sourceProvider.metadata.sha256 } });
    expect(fixture.sourceProvider.acquisitions).toBe(1);
    expect(reopened.holdsSourceJob(record.sourceJobId)).toBe(false);
  } finally {
    await fixture.service.close(); if (restartedService) await restartedService.close();
    fixture.sourceProvider.close(); removeFixtureRoot(fixture.root);
  }
});

test('receipt-temp reconciliation publishes only the journal-owned receipt inode to its absent final name', async () => {
  const firstJournal = createMemoryBackupDestinationJournal();
  const fixture = prepareService('service-reconcile-receipt-temp', Buffer.from('receipt temp checkpoint'), { journal: firstJournal });
  let restartedService;
  try {
    const first = await fixture.service.create(fixture.req, fixture.request());
    expect((await waitForAttempt(fixture.service, fixture.req, first.attempt_id)).status).toBe('verified');
    const record = firstJournal.getAttempt(first.attempt_id);
    const finalReceipt = deliveryPath(fixture.destination, first.attempt_id, 'receipt.json');
    const receiptTemp = path.join(fixture.destination, `backup-delivery-${first.attempt_id}.receipt.tmp`);
    fs.renameSync(finalReceipt, receiptTemp);
    const reopened = createMemoryBackupDestinationJournal();
    reopened.seedAttempt({ ...record, status: 'reconciliation-required', phase: 'reconciliation-required',
      resumePhase: 'receipt-published', sourceHold: true, verifiedAt: null });
    restartedService = createBackupDestinationService({ fs, path, crypto, now: () => 1_800_000_000_000,
      getOwner: req => req?.actor || null, isOwnerLive: () => true,
      artifactProvider: fixture.sourceProvider.provider, journal: reopened,
      assessFutureAllocations, config: fixture.configured.config });
    const recovered = await restartedService.create(fixture.req, fixture.request());
    expect(recovered).toMatchObject({ attempt_id: first.attempt_id, status: 'verified',
      receipt: { attempt_id: first.attempt_id, sha256: fixture.sourceProvider.metadata.sha256 } });
    expect(fs.existsSync(finalReceipt)).toBe(true);
    expect(fs.existsSync(receiptTemp)).toBe(false);
    expect(fixture.sourceProvider.acquisitions).toBe(1);
  } finally {
    await fixture.service.close(); if (restartedService) await restartedService.close();
    fixture.sourceProvider.close(); removeFixtureRoot(fixture.root);
  }
});

test('temp-create-intent reconciliation does not resume a copy after deterministic names are proven absent', async () => {
  const journal = createMemoryBackupDestinationJournal();
  const fixture = prepareService('service-reconcile-temp-intent', Buffer.from('retry same attempt'), { journal });
  try {
    const record = journalAttempt(fixture, { status: 'completion-uncertain', phase: 'temp-create-intent',
      resumePhase: 'temp-create-intent' });
    journal.seedAttempt(record);
    const result = await fixture.service.create(fixture.req, fixture.request());
    expect(result).toMatchObject({ attempt_id: record.attemptId, status: 'failed', phase: 'failed' });
    expect(journal.status().attempts).toBe(1);
    expect(fixture.sourceProvider.acquisitions).toBe(0);
    expect(fs.readdirSync(fixture.destination)).toEqual([]);
  } finally {
    await fixture.service.close(); fixture.sourceProvider.close(); removeFixtureRoot(fixture.root);
  }
});

test('pre-publication cancellation waits for stream closure, removes only the owned temp, and does not report published data cancelled', async () => {
  const fixture = prepareService('service-cancel', Buffer.from('stalled source bytes'), {
    streamFactory: () => {
      let sent = false;
      return new Readable({ read() { if (!sent) { sent = true; this.push(Buffer.from('sta')); } } });
    }
  });
  try {
    const accepted = await fixture.service.create(fixture.req, fixture.request());
    await waitForAttempt(fixture.service, fixture.req, accepted.attempt_id, result => result.phase === 'copying');
    const requested = await fixture.service.cancel(fixture.req, accepted.attempt_id, {});
    expect(requested.status).toBe('cancel-requested');
    const cancelled = await waitForAttempt(fixture.service, fixture.req, accepted.attempt_id);
    expect(cancelled).toMatchObject({ status: 'cancelled', phase: 'cancelled', cancel_available: false });
    expect(fixture.journal.holdsSourceJob(fixture.sourceProvider.metadata.jobId)).toBe(false);
    expect(fs.readdirSync(fixture.destination)).toEqual([]);
  } finally {
    await fixture.service.close(); fixture.sourceProvider.close(); removeFixtureRoot(fixture.root);
  }
});

test('cancellation arriving at EOF waits for a delayed source release before temp cleanup', async () => {
  const fixture = prepareService('service-cancel-at-eof', Buffer.alloc(96 * 1024, 0x4c));
  const baseProvider = fixture.sourceProvider.provider;
  let releaseStartedResolve, releaseGateResolve, releasePromise;
  const releaseStarted = new Promise(resolve => { releaseStartedResolve = resolve; });
  const releaseGate = new Promise(resolve => { releaseGateResolve = resolve; });
  const delayedRelease = Object.freeze({ acquire(args) {
    const handle = baseProvider.acquire(args);
    return Object.freeze({ metadata: handle.metadata, stream: handle.stream, closed: handle.closed,
      release() {
        if (!releasePromise) {
          releasePromise = (async () => {
            await handle.release();
            releaseStartedResolve();
            await releaseGate;
            return { closed: true, released: true };
          })();
        }
        return releasePromise;
      } });
  } });
  const service = createBackupDestinationService({ fs, path, crypto, now: () => 1_800_000_000_000,
    getOwner: req => req?.actor || null, isOwnerLive: () => true,
    artifactProvider: delayedRelease, journal: fixture.journal, assessFutureAllocations,
    config: fixture.configured.config });
  try {
    const accepted = await service.create(fixture.req, fixture.request());
    await releaseStarted;
    const requested = await service.cancel(fixture.req, accepted.attempt_id, {});
    expect(requested).toMatchObject({ status: 'cancel-requested', cancel_available: true });
    releaseGateResolve();
    const cancelled = await waitForAttempt(service, fixture.req, accepted.attempt_id);
    expect(cancelled).toMatchObject({ status: 'cancelled', phase: 'cancelled', cancel_available: false });
    expect(fs.readdirSync(fixture.destination)).toEqual([]);
    expect(fixture.journal.holdsSourceJob(fixture.sourceProvider.metadata.jobId)).toBe(false);
  } finally {
    releaseGateResolve(); await service.close(); await fixture.service.close();
    fixture.sourceProvider.close(); removeFixtureRoot(fixture.root);
  }
});

test('cancellation and shutdown keep HOLD when the provider release port denies closure', async () => {
  const fixture = prepareService('service-release-denied', Buffer.from('source stays held'), {
    streamFactory: () => {
      let sent = false;
      return new Readable({ read() { if (!sent) { sent = true; this.push(Buffer.from('held')); } } });
    }
  });
  const baseProvider = fixture.sourceProvider.provider;
  const deniedRelease = Object.freeze({ acquire(args) {
    const handle = baseProvider.acquire(args);
    return Object.freeze({ metadata: handle.metadata, stream: handle.stream, closed: handle.closed,
      async release() { await handle.release(); return { closed: false, released: false }; } });
  } });
  const service = createBackupDestinationService({ fs, path, crypto, now: () => 1_800_000_000_000,
    getOwner: req => req?.actor || null, isOwnerLive: () => true,
    artifactProvider: deniedRelease, journal: fixture.journal, assessFutureAllocations,
    config: fixture.configured.config });
  try {
    const accepted = await service.create(fixture.req, fixture.request());
    await waitForAttempt(service, fixture.req, accepted.attempt_id, result => result.phase === 'copying');
    expect(await service.cancel(fixture.req, accepted.attempt_id, {})).toMatchObject({ status: 'cancel-requested' });
    await expect(service.close()).rejects.toMatchObject({ code: 'BACKUP_DELIVERY_CLOSE_UNCERTAIN' });
    const record = fixture.journal.getAttempt(accepted.attempt_id);
    expect(record.sourceHold).toBe(true);
    expect(['completion-uncertain', 'reconciliation-required']).toContain(record.status);
    expect(fs.readdirSync(fixture.destination).some(name => name.endsWith('.zip'))).toBe(false);
  } finally {
    await fixture.service.close();
    try { await service.close(); } catch (_) {}
    fixture.sourceProvider.close(); removeFixtureRoot(fixture.root);
  }
});

test('shutdown lifecycle hooks stop admission, cancel active consumers, and close only after they settle', async () => {
  const hooks = {};
  const lifecycle = {
    registerProducer(label, fn) { hooks.producer = { label, fn }; },
    registerCancellation(label, fn) { hooks.cancellation = { label, fn }; },
    registerResource(label, fn) { hooks.resource = { label, fn }; }
  };
  const fixture = prepareService('service-shutdown', Buffer.from('shutdown with an active read'), {
    runtimeLifecycle: lifecycle,
    streamFactory: () => {
      let sent = false;
      return new Readable({ read() { if (!sent) { sent = true; this.push(Buffer.from('hold')); } } });
    }
  });
  try {
    expect(hooks.producer?.label).toBe('backup:destinations');
    expect(hooks.cancellation?.label).toBe('backup:destinations');
    expect(hooks.resource?.label).toBe('backup:destinations');
    const accepted = await fixture.service.create(fixture.req, fixture.request());
    await waitForAttempt(fixture.service, fixture.req, accepted.attempt_id, result => result.phase === 'copying');
    const producerDrain = hooks.producer.fn();
    await hooks.cancellation.fn();
    await producerDrain;
    const closed = await hooks.resource.fn();
    expect(closed).toMatchObject({ closed: true, pending: 0 });
    expect(journalStatus(fixture.journal, accepted.attempt_id)).toMatchObject({ status: 'cancelled', phase: 'cancelled' });
    await expect(fixture.service.create(fixture.req, fixture.request({
      idempotency_key: '00000000-0000-4000-8000-000000000399'
    }))).rejects.toMatchObject({ code: 'BACKUP_DELIVERY_COMPLETION_UNCERTAIN', status: 503 });
  } finally {
    await fixture.service.close(); fixture.sourceProvider.close(); removeFixtureRoot(fixture.root);
  }
});

test('post-publication directory-sync uncertainty retains source HOLD and same-attempt reconciliation never copies again', async () => {
  const fixture = prepareService('service-published-uncertain', Buffer.from('published but not yet receipted'));
  const nativeFsync = fs.fsyncSync.bind(fs);
  let directorySyncCount = 0;
  const fsWithDirectoryFault = new Proxy(fs, { get(target, key) {
    if (key === 'fsyncSync') return fd => {
      const stat = fs.fstatSync(fd);
      if (stat.isDirectory()) {
        directorySyncCount++;
        if (directorySyncCount === 1) throw Object.assign(new Error('generated dirsync fault'), { code: 'EIO' });
      }
      return nativeFsync(fd);
    };
    const value = target[key];
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  const original = fixture.service;
  const alternate = createBackupDestinationService({ fs: fsWithDirectoryFault, path, crypto,
    now: () => 1_800_000_000_000, getOwner: req => req?.actor || null, isOwnerLive: () => true,
    artifactProvider: fixture.sourceProvider.provider, journal: fixture.journal,
    assessFutureAllocations: assessFutureAllocations, config: fixture.configured.config });
  try {
    const accepted = await alternate.create(fixture.req, fixture.request());
    const uncertain = await waitForAttempt(alternate, fixture.req, accepted.attempt_id);
    expect(uncertain).toMatchObject({ status: 'completion-uncertain', reconciliation_required: true });
    expect(fs.existsSync(deliveryPath(fixture.destination, accepted.attempt_id, 'zip'))).toBe(true);
    expect(fixture.journal.holdsSourceJob(fixture.sourceProvider.metadata.jobId)).toBe(true);
    const acquiredBeforeReplay = fixture.sourceProvider.acquisitions;
    const replay = await alternate.create(fixture.req, fixture.request());
    expect(replay.attempt_id).toBe(accepted.attempt_id);
    expect(fixture.sourceProvider.acquisitions).toBe(acquiredBeforeReplay);
    const reconciled = await waitForAttempt(alternate, fixture.req, accepted.attempt_id);
    expect(reconciled).toMatchObject({ status: 'verified', receipt: { attempt_id: accepted.attempt_id } });
    expect(fixture.journal.holdsSourceJob(fixture.sourceProvider.metadata.jobId)).toBe(false);
  } finally {
    await original.close(); await alternate.close(); fixture.sourceProvider.close(); removeFixtureRoot(fixture.root);
  }
});

test('disabled and invalid registry states remain explicit and never fall back to a real target', async () => {
  const fixture = prepareService('service-invalid-config', Buffer.from('no destination fallback'));
  const invalid = createBackupDestinationService({ fs, path, crypto, now: () => 1000,
    getOwner: req => req?.actor || null, isOwnerLive: () => true,
    artifactProvider: fixture.sourceProvider.provider, journal: fixture.journal,
    assessFutureAllocations, config: { snapshot: () => ({ enabled: true, state: 'invalid-configuration', revision: null, destinations: [] }) } });
  try {
    expect(await invalid.status(fixture.req, {})).toMatchObject({ state: 'invalid-configuration', destinations: [] });
    await expect(invalid.create(fixture.req, fixture.request()))
      .rejects.toMatchObject({ code: 'BACKUP_DELIVERY_CONFIG_UNAVAILABLE' });
    expect(fixture.sourceProvider.acquisitions).toBe(0);
    expect(fs.readdirSync(fixture.destination)).toEqual([]);
  } finally {
    await invalid.close(); await fixture.service.close(); fixture.sourceProvider.close(); removeFixtureRoot(fixture.root);
  }
});

test('static validated config uses the fallback root opener and explicit unknown or stale bindings never adopt a target', async () => {
  const journal = createMemoryBackupDestinationJournal();
  const fixture = prepareService('service-config-bindings', Buffer.from('registered only'), {
    journal, now: new Date(1_800_000_000_000)
  });
  const staticConfigService = createBackupDestinationService({ fs, path, crypto,
    now: () => new Date(1_800_000_000_000), getOwner: req => req?.actor || null, isOwnerLive: () => true,
    artifactProvider: fixture.sourceProvider.provider, journal, assessFutureAllocations,
    config: fixture.configured.snapshot });
  try {
    const accepted = await staticConfigService.create(fixture.req, fixture.request());
    const complete = await waitForAttempt(staticConfigService, fixture.req, accepted.attempt_id);
    expect(complete.status).toBe('verified');
    await expect(staticConfigService.create(fixture.req, fixture.request({
      destination_id: 'unknown-explicit', idempotency_key: '00000000-0000-4000-8000-000000000398'
    }))).rejects.toMatchObject({ code: 'BACKUP_DELIVERY_CONFIG_UNAVAILABLE' });
    await expect(staticConfigService.create(fixture.req, fixture.request({
      config_revision: 'c'.repeat(64), idempotency_key: '00000000-0000-4000-8000-000000000397'
    }))).rejects.toMatchObject({ code: 'BACKUP_DELIVERY_CONFIG_STALE', status: 409 });
    expect(fixture.sourceProvider.acquisitions).toBe(1);
  } finally {
    await staticConfigService.close(); await fixture.service.close();
    fixture.sourceProvider.close(); removeFixtureRoot(fixture.root);
  }
});
