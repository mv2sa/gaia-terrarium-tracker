'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');
const { createBackupDestinationService, handleTaskRejection } = require('../../lib/services/backup-destinations');
const { createBackupDestinationExecution } = require('../../lib/backup-destination-execution');
const { createOwnedTemp } = require('../../lib/backup-destination-publication');
const { createBackupDestinationJournal } = require('../../lib/backup-destination-journal');
const { assessFutureAllocations } = require('../../lib/backup-capacity-preflight');
const { destinationJournalIdentity, parseCreationRequest, requestFingerprint } =
  require('../../lib/backup-destination-contract');

const REPO_ROOT = fs.realpathSync(path.resolve(__dirname, '../..'));

function isOutsideRepository(candidate) {
  const relative = path.relative(REPO_ROOT, candidate);
  return relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
}

function createFixtureRoot(label = 'case') {
  const parent = fs.realpathSync('/tmp');
  if (!isOutsideRepository(parent)) throw new Error('Generated C09 fixtures require a private external root.');
  const root = fs.mkdtempSync(path.join(parent, `blue-whale-c09-backend-${String(label).replace(/[^a-zA-Z0-9_-]/g, '-')}-`));
  fs.chmodSync(root, 0o700);
  return root;
}

function createDirectory(root, name) {
  const directory = path.join(root, name);
  fs.mkdirSync(directory, { mode: 0o700 });
  return directory;
}

function expectedRoot(directory) {
  const stat = fs.lstatSync(directory);
  return { dev: String(stat.dev), ino: String(stat.ino), uid: String(stat.uid), mode: 0o700 };
}

function createRegistry(destination, { id = 'local-primary', label = 'Generated local target' } = {}) {
  return { version: 1, destinations: [{ id, label, kind: 'local', root: destination,
    expectedRoot: expectedRoot(destination), mount: null }] };
}

function createConfig(root, destination, overrides = {}) {
  const { createBackupDestinationConfig } = require('../../lib/backup-destination-config');
  const registry = createRegistry(destination, overrides);
  const env = { BACKUP_DESTINATIONS_ENABLED: '1', BACKUP_DESTINATIONS_JSON: JSON.stringify(registry) };
  const config = createBackupDestinationConfig({ env, fs, path, excludedRoots: [path.join(root, 'notes'), path.join(root, 'source')],
    effectiveUid: () => process.getuid(), ...overrides.configOptions });
  return { config, registry, snapshot: config.snapshot() };
}

function sourceIdentity(sourcePath) {
  const stat = fs.lstatSync(sourcePath);
  return { dev: stat.dev, ino: stat.ino, uid: stat.uid, mode: stat.mode & 0o7777,
    nlink: stat.nlink, size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs };
}

function createSourceProvider(bytes, { jobId = '00000000-0000-4000-8000-000000000101', kind = 'plain',
  sourcePath, chunkBytes = 64 * 1024, onAcquire = () => {}, streamBytes = bytes, streamFactory = null,
  selection = null } = {}) {
  const content = Buffer.from(bytes);
  if (typeof sourcePath !== 'string' || !isOutsideRepository(path.resolve(sourcePath))) {
    throw new Error('Generated C09 source archives require an explicit external private path.');
  }
  const file = sourcePath;
  fs.writeFileSync(file, content, { flag: 'wx', mode: 0o600 });
  const statIdentity = sourceIdentity(file);
  const managedSelection = kind === 'managed' ? (selection || { mode: 'managed-key',
    modelId: '00000000-0000-4000-8000-000000000401', keyId: '00000000-0000-4000-8000-000000000402',
    fingerprint: 'a'.repeat(64), expectedRevision: 3 }) : null;
  const metadata = Object.freeze({ jobId, sha256: crypto.createHash('sha256').update(content).digest('hex'),
    bytes: content.length, kind, selection: managedSelection ? Object.freeze({ ...managedSelection }) : null,
    archiveVersion: 2, identity: Object.freeze(statIdentity) });
  let acquisitions = 0;
  const provider = Object.freeze({ acquire({ jobId: requestedJob, expectedSha256, expectedBytes, consumerId }) {
    acquisitions++;
    onAcquire({ jobId: requestedJob, expectedSha256, expectedBytes, consumerId });
    if (requestedJob !== metadata.jobId || expectedSha256 !== metadata.sha256 || expectedBytes !== metadata.bytes) {
      throw Object.assign(new Error('Source is unavailable.'), { code: 'BACKUP_DELIVERY_SOURCE_UNAVAILABLE' });
    }
    const streamSource = Buffer.from(streamBytes);
    const chunks = [];
    for (let offset = 0; offset < streamSource.length; offset += chunkBytes) chunks.push(streamSource.subarray(offset, offset + chunkBytes));
    const stream = streamFactory ? streamFactory(streamSource, chunks) : Readable.from(chunks);
    let resolveClosed;
    const closed = new Promise(resolve => { resolveClosed = resolve; });
    stream.once('close', () => resolveClosed(Object.freeze({ closed: true })));
    let releasePromise;
    function release() {
      if (releasePromise) return releasePromise;
      if (!stream.destroyed) stream.destroy();
      releasePromise = closed.then(() => Object.freeze({ closed: true, released: true }));
      return releasePromise;
    }
    return Object.freeze({ metadata, stream, closed, release });
  } });
  return { provider, metadata, sourcePath: file, get acquisitions() { return acquisitions; }, close() { content.fill(0); } };
}

// Only service contract and fault-injection unit cases should opt into this lightweight seam.
// prepareService deliberately defaults to the real disk journal for ordinary backend coverage.
function createMemoryBackupDestinationJournal() {
  const records = new Map();
  function copy(record) { return record ? { ...record,
    sourceIdentity: { ...record.sourceIdentity }, destinationIdentity: { ...record.destinationIdentity },
    sourceSelection: record.sourceSelection ? { ...record.sourceSelection } : null,
    tempIdentity: record.tempIdentity ? { ...record.tempIdentity } : null,
    publishedIdentity: record.publishedIdentity ? { ...record.publishedIdentity } : null,
    receiptIdentity: record.receiptIdentity ? { ...record.receiptIdentity } : null } : null; }
  function apply(attemptId, patch) {
    const current = records.get(attemptId);
    if (!current) throw Object.assign(new Error('No generated attempt.'), { code: 'BACKUP_DELIVERY_JOURNAL_UNAVAILABLE' });
    const next = { ...current, ...patch };
    records.set(attemptId, next);
    return copy(next);
  }
  return Object.freeze({
    status() { return Object.freeze({ loaded: true, blocked: false, preserveAll: false, attempts: records.size }); },
    getAttempt(id) { return copy(records.get(id)); },
    findByIdempotencyKey(key) { return copy([...records.values()].find(record => record.idempotencyKey === key)); },
    listPending() { return [...records.values()].filter(record => record.sourceHold).map(copy); },
    holdsSourceJob(jobId) { return [...records.values()].some(record => record.sourceJobId === jobId && record.sourceHold); },
    createAttempt(record) {
      if (records.has(record.attemptId) || [...records.values()].some(item => item.idempotencyKey === record.idempotencyKey)) {
        throw Object.assign(new Error('Duplicate generated attempt.'), { code: 'BACKUP_DELIVERY_JOURNAL_UNAVAILABLE' });
      }
      records.set(record.attemptId, copy(record));
      return copy(records.get(record.attemptId));
    },
    seedAttempt(record) { records.set(record.attemptId, copy(record)); return copy(records.get(record.attemptId)); },
    updateAttempt(id, patch) { return apply(id, patch); },
    reconcileAttempt(id, patch) { return apply(id, patch); }
  });
}

const TEST_OWNER = Object.freeze({ userId: 'owner-generated', sessionId: 'session-generated', authorityRevision: 7 });

function prepareService(label, bytes, options = {}) {
  const root = createFixtureRoot(label);
  const destination = createDirectory(root, 'destination');
  const notes = createDirectory(root, 'notes');
  const source = createDirectory(root, 'source');
  const stagingDir = createDirectory(root, 'staging');
  const configured = createConfig(root, destination, options.destinationOptions);
  const journalFs = options.fs || fs;
  let journal = options.journal;
  if (!journal) {
    journal = createBackupDestinationJournal({ stagingDir, fs: journalFs, path,
      nowFn: () => options.now || 1_800_000_000_000 });
    journal.loadBeforeCleanup();
    const stagingStat = journalFs.lstatSync(stagingDir);
    journal.bindStagingIdentity({ dev: stagingStat.dev, ino: stagingStat.ino, uid: stagingStat.uid,
      mode: stagingStat.mode & 0o7777 });
  }
  const sourceProvider = createSourceProvider(bytes, { jobId: options.jobId, kind: options.kind || 'plain',
    sourcePath: path.join(source, 'settled-export.zip'), chunkBytes: options.chunkBytes,
    streamBytes: options.streamBytes, streamFactory: options.streamFactory, onAcquire: options.onAcquire,
    selection: options.selection });
  const state = { live: true, ownerChecks: 0 };
  const service = createBackupDestinationService({ fs: options.fs || fs, path, crypto: options.crypto || crypto,
    now: () => options.now || 1_800_000_000_000,
    getOwner(req) { return req?.actor || null; },
    isOwnerLive() { state.ownerChecks++; return state.live && (typeof options.isOwnerLive !== 'function' || options.isOwnerLive(state)); },
    artifactProvider: options.artifactProvider || sourceProvider.provider, journal,
    assessFutureAllocations: options.assessFutureAllocations || assessFutureAllocations,
    runtimeLifecycle: options.runtimeLifecycle || null, config: configured.config });
  const req = { actor: TEST_OWNER };
  function request(overrides = {}) {
    return { destination_id: configured.snapshot.destinations[0].id,
      config_revision: configured.snapshot.revision, source_job_id: sourceProvider.metadata.jobId,
      sha256: sourceProvider.metadata.sha256, bytes: sourceProvider.metadata.bytes,
      idempotency_key: '00000000-0000-4000-8000-000000000301',
      risk_acknowledgement: { accepted: true, condition: 'same-filesystem' }, ...overrides };
  }
  return { root, destination, notes, source, stagingDir, configured, journal, sourceProvider, service, state, req, request };
}

async function waitForAttempt(service, req, attemptId, predicate = result =>
  ['verified', 'failed', 'cancelled', 'completion-uncertain', 'reconciliation-required'].includes(result.status)) {
  for (let count = 0; count < 300; count++) {
    const result = await service.get(req, attemptId);
    if (predicate(result)) return result;
    await new Promise(resolve => setImmediate(resolve));
  }
  throw new Error('Generated destination attempt did not settle.');
}

async function waitForJournalAttempt(journal, attemptId, predicate) {
  for (let count = 0; count < 300; count++) {
    const result = journal.getAttempt(attemptId);
    if (result && predicate(result)) return result;
    await new Promise(resolve => setImmediate(resolve));
  }
  throw new Error('Generated destination journal attempt did not settle.');
}

function independentFileHash(filePath) {
  const bytes = fs.readFileSync(filePath);
  return { bytes: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex'), content: bytes };
}

function journalStatus(journal, attemptId) { return journal.getAttempt(attemptId); }
function deliveryPath(root, attemptId, suffix) { return path.join(root, `backup-delivery-${attemptId}.${suffix}`); }

function journalAttempt(fixture, overrides = {}) {
  const request = parseCreationRequest(fixture.request(overrides.idempotencyKey
    ? { idempotency_key: overrides.idempotencyKey } : {}));
  const destination = fixture.configured.snapshot.destinations[0];
  const source = fixture.sourceProvider.metadata;
  return { attemptId: '00000000-0000-4000-8000-000000000221',
    idempotencyKey: request.idempotencyKey, requestFingerprint: requestFingerprint(request, crypto),
    destinationId: destination.id, destinationLabel: destination.label, destinationKind: destination.kind,
    configRevision: fixture.configured.snapshot.revision, sourceJobId: source.jobId,
    sourceSha256: source.sha256, sourceBytes: source.bytes, sourceFormatVersion: 2,
    sourceKind: source.kind, sourceSelection: source.selection ? { ...source.selection } : null,
    sourceIdentity: { ...source.identity }, destinationIdentity: destinationJournalIdentity(destination, crypto),
    riskAcknowledged: true, riskCondition: 'same-filesystem', status: 'accepted', phase: 'source-acquired',
    resumePhase: 'source-acquired', sourceHold: true, createdAt: 1_800_000_000_000,
    updatedAt: 1_800_000_000_000, verifiedAt: null, tempIdentity: null, publishedIdentity: null,
    receiptIdentity: null, copiedBytes: 0, outputSha256: null, outputBytes: null,
    errorCode: null, ...overrides };
}

function assertWorkerRejectionContract() {
  const activeInfo = { attempt: { attemptId: '00000000-0000-4000-8000-000000000291' } };
  const active = new Map([[activeInfo.attempt.attemptId, activeInfo]]);
  const markUncertain = jest.fn(() => 'held');
  expect(handleTaskRejection(activeInfo, active, markUncertain)).toBe('held');
  expect(active.size).toBe(0);
  expect(markUncertain).toHaveBeenCalledWith(activeInfo, expect.objectContaining({
    code: 'BACKUP_DELIVERY_COMPLETION_UNCERTAIN', status: 503
  }));
  const replacement = { attempt: { attemptId: activeInfo.attempt.attemptId } };
  const mapWithReplacement = new Map([[activeInfo.attempt.attemptId, replacement]]);
  handleTaskRejection(activeInfo, mapWithReplacement, markUncertain);
  expect(mapWithReplacement.get(activeInfo.attempt.attemptId)).toBe(replacement);
}

function assertServiceFactoryGuards(fixture) {
  expect(() => createBackupDestinationService({})).toThrow('Backup destination service dependencies are incomplete.');
  const validDependencies = { fs, path, crypto, now: () => 1, getOwner() { return null; }, isOwnerLive() { return false; },
    artifactProvider: { acquire() {} }, journal: { status() {}, getAttempt() {}, findByIdempotencyKey() {},
      createAttempt() {}, updateAttempt() {} }, assessFutureAllocations() {}, config: {} };
  const invalidDependencies = [
    { now: 'not-a-function' }, { getOwner: null }, { isOwnerLive: null }, { artifactProvider: null },
    { artifactProvider: {} }, { journal: null }, { journal: { status() {} } },
    { journal: { status() {}, getAttempt() {} } }, { assessFutureAllocations: null }, { config: null }, { crypto: {} }
  ];
  for (const invalid of invalidDependencies) {
    expect(() => createBackupDestinationService({ ...validDependencies, ...invalid }))
      .toThrow('Backup destination service dependencies are incomplete.');
  }
  return Promise.all([
    expect(fixture.service.get(fixture.req, 'invalid')).rejects.toMatchObject({ code: 'BACKUP_DELIVERY_INVALID_INPUT' }),
    expect(fixture.service.get(fixture.req, '00000000-0000-4000-8000-000000000251'))
      .rejects.toMatchObject({ code: 'BACKUP_DELIVERY_NOT_FOUND', status: 404 }),
    expect(fixture.service.cancel(fixture.req, 'invalid', {})).rejects.toMatchObject({ code: 'BACKUP_DELIVERY_INVALID_INPUT' }),
    expect(fixture.service.cancel(fixture.req, '00000000-0000-4000-8000-000000000251', { extra: true }))
      .rejects.toMatchObject({ code: 'BACKUP_DELIVERY_INVALID_INPUT' })
  ]);
}

async function assertExecutionReleaseContract() {
  expect(createBackupDestinationExecution()).toEqual(expect.objectContaining({ sourceLease: expect.any(Function) }));
  const execution = createBackupDestinationExecution({});
  await expect(execution.releaseLease(null)).rejects.toMatchObject({ code: 'BACKUP_DELIVERY_CLOSE_UNCERTAIN' });
  await expect(execution.releaseLease({ release() { throw new Error('release failure'); } }))
    .rejects.toMatchObject({ code: 'BACKUP_DELIVERY_CLOSE_UNCERTAIN' });
  await expect(execution.releaseLease({ release: async () => ({ closed: true, released: true }),
    closed: Promise.reject(new Error('closure unknown')) })).rejects.toMatchObject({ code: 'BACKUP_DELIVERY_CLOSE_UNCERTAIN' });
  await expect(execution.releaseLease({ release: async () => ({ closed: false, released: false }),
    closed: Promise.resolve({ closed: true }) })).rejects.toMatchObject({ code: 'BACKUP_DELIVERY_CLOSE_UNCERTAIN' });
}

async function assertExecutionOwnershipHelpers(fixture) {
  let session;
  try {
    const unsafe = new Set(), updates = [];
    const execution = createBackupDestinationExecution({ fs, crypto, artifactProvider: fixture.sourceProvider.provider,
      unsafeRuntime: unsafe, updateAttempt: (...args) => { updates.push(args); },
      assertOwner() {}, currentRecord() { return null; }, dto(value) { return value; },
      currentTime: () => 1_800_000_000_000, capacityByAttempt: new Map(), receiptTimeByAttempt: new Map(),
      assertCurrentDestination() {}, markUncertain() {}, fixedErrorCode() { return 'BACKUP_DELIVERY_IO_FAILED'; } });
    expect(await execution.settleSource({ sourceReleased: true })).toBe(true);
    const handle = fixture.sourceProvider.provider.acquire({ jobId: fixture.sourceProvider.metadata.jobId,
      expectedSha256: fixture.sourceProvider.metadata.sha256, expectedBytes: fixture.sourceProvider.metadata.bytes,
      consumerId: '00000000-0000-4000-8000-000000000261' });
    const settled = { attempt: { attemptId: '00000000-0000-4000-8000-000000000261' },
      handle, sourceReleased: false, sourceClosed: false, quiescent: true };
    expect(await execution.settleSource(settled)).toBe(true);
    expect(settled).toMatchObject({ sourceReleased: true, sourceClosed: true, quiescent: true });

    const writerPath = path.join(fixture.root, 'source', 'writer-close-check');
    const writerFd = fs.openSync(writerPath, 'wx', 0o600);
    const writerInfo = { attempt: settled.attempt, writerFd, quiescent: true };
    execution.closeWriter(writerInfo);
    expect(writerInfo.writerFd).toBeNull();
    execution.closeWriter(writerInfo);
    const closeFaultSet = new Set(), realClose = fs.closeSync.bind(fs);
    const closeFaultFs = new Proxy(fs, { get(target, key) {
      if (key === 'closeSync') return fd => { realClose(fd); throw new Error('writer close fault'); };
      const value = target[key];
      return typeof value === 'function' ? value.bind(target) : value;
    } });
    const closeExecution = createBackupDestinationExecution({ fs: closeFaultFs, unsafeRuntime: closeFaultSet });
    const badWriterInfo = { attempt: settled.attempt, writerFd: fs.openSync(writerPath, 'r+'), quiescent: true };
    expect(() => closeExecution.closeWriter(badWriterInfo))
      .toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_CLOSE_UNCERTAIN' }));
    expect(badWriterInfo.quiescent).toBe(false);
    expect(closeFaultSet.has(settled.attempt.attemptId)).toBe(true);

    const source = fixture.sourceProvider.provider.acquire({ jobId: fixture.sourceProvider.metadata.jobId,
      expectedSha256: fixture.sourceProvider.metadata.sha256, expectedBytes: fixture.sourceProvider.metadata.bytes,
      consumerId: '00000000-0000-4000-8000-000000000262' });
    const copyPath = path.join(fixture.root, 'source', 'copy-through-executor');
    const copyFd = fs.openSync(copyPath, 'wx', 0o600);
    const copyInfo = { handle: source, attempt: { attemptId: '00000000-0000-4000-8000-000000000262',
      sourceBytes: source.metadata.bytes, sourceSha256: source.metadata.sha256 }, req: fixture.req,
      actor: fixture.req.actor, writerFd: copyFd, cancelRequested: false, copiedBytes: 0,
      lastProgressCheckpoint: 0, sourceReleased: false, sourceClosed: false };
    const copied = await execution.copySource(copyInfo);
    fs.closeSync(copyFd);
    expect(copied).toMatchObject({ bytes: source.metadata.bytes, sha256: source.metadata.sha256 });
    expect(fs.readFileSync(copyPath)).toEqual(fs.readFileSync(fixture.sourceProvider.sourcePath));
    expect(updates.length).toBeGreaterThan(0);

    const cancelledSource = fixture.sourceProvider.provider.acquire({ jobId: fixture.sourceProvider.metadata.jobId,
      expectedSha256: fixture.sourceProvider.metadata.sha256, expectedBytes: fixture.sourceProvider.metadata.bytes,
      consumerId: '00000000-0000-4000-8000-000000000264' });
    const cancelledPath = path.join(fixture.root, 'source', 'cancelled-copy');
    const cancelledFd = fs.openSync(cancelledPath, 'wx', 0o600);
    await expect(execution.copySource({ handle: cancelledSource,
      attempt: { attemptId: '00000000-0000-4000-8000-000000000264', sourceBytes: cancelledSource.metadata.bytes,
        sourceSha256: cancelledSource.metadata.sha256 }, req: fixture.req, actor: fixture.req.actor,
      writerFd: cancelledFd, cancelRequested: true, sourceReleased: false, sourceClosed: false }))
      .rejects.toMatchObject({ code: 'BACKUP_DELIVERY_CANCELLED' });
    fs.closeSync(cancelledFd);
    expect(fs.readFileSync(cancelledPath)).toHaveLength(0);

    session = fixture.configured.config.openDestination(fixture.configured.snapshot.destinations[0]);
    const temp = createOwnedTemp({ fs, rootFd: session.fd, attemptId: '00000000-0000-4000-8000-000000000263' });
    const identity = execution.tempIdentityAtRoot({ rootSession: session }, temp.leaf, temp.identity);
    expect(identity).toMatchObject({ mode: 0o600, nlink: 1 });
    expect(() => execution.tempIdentityAtRoot({ rootSession: session }, temp.leaf,
      { ...temp.identity, ino: temp.identity.ino + 1 })).toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_OWNERSHIP_UNCERTAIN' }));
    fs.closeSync(temp.fd);
    fs.unlinkSync(path.join(fixture.destination, temp.leaf));
  } finally { if (session) session.close(); }
}

async function assertExecutionCancellationPhases() {
  const fixture = prepareService('service-execution-cancel-phases', Buffer.from('cancel before writer and after temp'));
  const records = new Map();
  let activeInfo;
  let cancelAfterTemp = false;
  const execution = createBackupDestinationExecution({ fs, crypto,
    updateAttempt(id, patch) {
      const current = records.get(id);
      const next = { ...current, ...patch, updatedAt: Math.max(current.updatedAt, 1_800_000_000_000) };
      records.set(id, next);
      if (cancelAfterTemp && patch.phase === 'temp-owned') activeInfo.cancelRequested = true;
      return next;
    },
    assertOwner() {}, assertCurrentDestination() {}, currentRecord: id => records.get(id),
    dto: attempt => attempt, markUncertain() {}, fixedErrorCode: () => 'BACKUP_DELIVERY_IO_FAILED',
    currentTime: () => 1_800_000_000_000, unsafeRuntime: new Set() });
  function makeInfo(attemptId, cancelRequested) {
    const record = journalAttempt(fixture, { attemptId, idempotencyKey: `00000000-0000-4000-8000-${attemptId.slice(-12)}` });
    records.set(attemptId, record);
    const handle = fixture.sourceProvider.provider.acquire({ jobId: record.sourceJobId,
      expectedSha256: record.sourceSha256, expectedBytes: record.sourceBytes, consumerId: attemptId });
    const rootSession = fixture.configured.config.openDestination(fixture.configured.snapshot.destinations[0]);
    return { req: fixture.req, actor: fixture.req.actor, attempt: record,
      request: { sourceJobId: record.sourceJobId, sourceSha256: record.sourceSha256, sourceBytes: record.sourceBytes },
      handle, rootSession, sourceReleased: false, sourceClosed: false, writerFd: null,
      rootClosed: false, quiescent: true, copiedBytes: 0, published: false, cancelRequested };
  }
  try {
    activeInfo = makeInfo('00000000-0000-4000-8000-000000000351', true);
    const beforeTemp = await execution.runAttempt(activeInfo);
    expect(beforeTemp).toMatchObject({ status: 'cancelled', phase: 'cancelled', tempIdentity: null });
    expect(fs.readdirSync(fixture.destination)).toEqual([]);

    cancelAfterTemp = true;
    activeInfo = makeInfo('00000000-0000-4000-8000-000000000352', false);
    const afterTemp = await execution.runAttempt(activeInfo);
    expect(afterTemp).toMatchObject({ status: 'cancelled', phase: 'cancelled', tempIdentity: null });
    expect(fs.readdirSync(fixture.destination)).toEqual([]);
  } finally {
    await fixture.service.close(); fixture.sourceProvider.close(); removeFixtureRoot(fixture.root);
  }
}

async function assertConfigurationAndCapacityFaults() {
  const fixture = prepareService('service-fault-advisory', Buffer.from('fault boundaries'));
  const throwingCapacity = createBackupDestinationService({ fs, path, crypto, now: () => 1_800_000_000_000,
    getOwner: req => req?.actor || null, isOwnerLive: () => true,
    artifactProvider: fixture.sourceProvider.provider, journal: fixture.journal,
    assessFutureAllocations() { throw new Error('/private/capacity/path'); }, config: fixture.configured.config });
  const failingRootConfig = { snapshot: () => fixture.configured.snapshot,
    openDestination() { throw Object.assign(new Error('/raw/root/path'), { code: 'BACKUP_DELIVERY_DESTINATION_UNAVAILABLE' }); } };
  const failingPreview = createBackupDestinationService({ fs, path, crypto, now: () => 1_800_000_000_000,
    getOwner: req => req?.actor || null, isOwnerLive: () => true,
    artifactProvider: fixture.sourceProvider.provider, journal: fixture.journal,
    assessFutureAllocations, config: failingRootConfig });
  const malformedCapacity = createBackupDestinationService({ fs, path, crypto, now: () => 1_800_000_000_000,
    getOwner: req => req?.actor || null, isOwnerLive: () => true,
    artifactProvider: fixture.sourceProvider.provider, journal: fixture.journal,
    assessFutureAllocations: () => new Proxy({}, { get() { throw new Error('invalid capacity result'); } }),
    config: fixture.configured.config });
  try {
    const accepted = await throwingCapacity.create(fixture.req, fixture.request());
    const result = await waitForAttempt(throwingCapacity, fixture.req, accepted.attempt_id);
    expect(result.status).toBe('verified');
    expect(result.capacity.status).toBe('unknown');
    expect(JSON.stringify(result.capacity)).not.toContain('/private/capacity/path');
    const source = fixture.sourceProvider.metadata;
    const preview = await failingPreview.status(fixture.req, { source_job_id: source.jobId,
      sha256: source.sha256, bytes: String(source.bytes) });
    expect(preview.destinations[0].risk_condition).toBe('unknown');
    expect(JSON.stringify(preview)).not.toContain('/raw/root/path');
    const malformed = await malformedCapacity.create(fixture.req, fixture.request({
      idempotency_key: '00000000-0000-4000-8000-000000000398' }));
    expect(await waitForAttempt(malformedCapacity, fixture.req, malformed.attempt_id))
      .toMatchObject({ status: 'verified', capacity: { status: 'unknown' } });
  } finally {
    await throwingCapacity.close(); await failingPreview.close(); await malformedCapacity.close(); await fixture.service.close();
    fixture.sourceProvider.close(); removeFixtureRoot(fixture.root);
  }
}

async function assertInvalidClock() {
  const fixture = prepareService('service-invalid-clock', Buffer.from('clock fault'));
  const badClock = createBackupDestinationService({ fs, path, crypto, now: () => Number.NaN,
    getOwner: req => req?.actor || null, isOwnerLive: () => true,
    artifactProvider: fixture.sourceProvider.provider, journal: fixture.journal,
    assessFutureAllocations, config: fixture.configured.config });
  const throwingClock = createBackupDestinationService({ fs, path, crypto, now() { throw new Error('clock failed'); },
    getOwner: req => req?.actor || null, isOwnerLive: () => true,
    artifactProvider: fixture.sourceProvider.provider, journal: fixture.journal,
    assessFutureAllocations, config: fixture.configured.config });
  try {
    await expect(badClock.create(fixture.req, fixture.request()))
      .rejects.toMatchObject({ code: 'BACKUP_DELIVERY_IO_FAILED', status: 503 });
    await expect(throwingClock.create(fixture.req, fixture.request({ idempotency_key: '00000000-0000-4000-8000-000000000398' })))
      .rejects.toMatchObject({ code: 'BACKUP_DELIVERY_IO_FAILED', status: 503 });
    expect(fixture.journal.status().attempts).toBe(0);
    expect(fixture.journal.holdsSourceJob(fixture.sourceProvider.metadata.jobId)).toBe(false);
    expect(fs.readdirSync(fixture.destination)).toEqual([]);
  } finally {
    await badClock.close(); await throwingClock.close(); await fixture.service.close(); fixture.sourceProvider.close(); removeFixtureRoot(fixture.root);
  }
}

async function assertProviderRefusalAndClosureFaults() {
  const refusal = prepareService('service-provider-refusal', Buffer.from('not acquired'), {
    artifactProvider: { acquire() { throw Object.assign(new Error('private source failure'), { code: 'RAW_SOURCE_ERROR' }); } }
  });
  const closure = prepareService('service-provider-close', Buffer.from('source close uncertainty'), {
    journal: createMemoryBackupDestinationJournal()
  });
  const baseProvider = closure.sourceProvider.provider;
  const falseClosureProvider = Object.freeze({ acquire(args) {
    const handle = baseProvider.acquire(args);
    return Object.freeze({ metadata: handle.metadata, stream: handle.stream, closed: handle.closed,
      async release() { await handle.release(); return { closed: false, released: false }; } });
  } });
  const realClose = fs.closeSync.bind(fs);
  let faultOnce = true;
  const closeFaultFs = new Proxy(fs, { get(target, key) {
    if (key === 'closeSync') return fd => {
      if (faultOnce) { faultOnce = false; realClose(fd); throw Object.assign(new Error('generated close'), { code: 'EIO' }); }
      return realClose(fd);
    };
    const value = target[key];
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  const writerClose = prepareService('service-writer-close', Buffer.from('writer closure uncertainty'), {
    fs: closeFaultFs, journal: createMemoryBackupDestinationJournal(),
    assessFutureAllocations: () => ({ status: 'unknown', members: [], pools: [] })
  });
  const closureService = createBackupDestinationService({ fs, path, crypto, now: () => 1_800_000_000_000,
    getOwner: req => req?.actor || null, isOwnerLive: () => true,
    artifactProvider: falseClosureProvider, journal: closure.journal,
    assessFutureAllocations, config: closure.configured.config });
  try {
    await expect(refusal.service.create(refusal.req, refusal.request()))
      .rejects.toMatchObject({ code: 'BACKUP_DELIVERY_SOURCE_UNAVAILABLE', status: 409 });
    expect(refusal.journal.status().attempts).toBe(0);
    const accepted = await closureService.create(closure.req, closure.request());
    const uncertain = await waitForAttempt(closureService, closure.req, accepted.attempt_id);
    expect(uncertain).toMatchObject({ status: 'reconciliation-required', error: { code: 'BACKUP_DELIVERY_CLOSE_UNCERTAIN' } });
    expect(closure.journal.holdsSourceJob(closure.sourceProvider.metadata.jobId)).toBe(true);
    const acquisitions = closure.sourceProvider.acquisitions;
    expect(await closureService.create(closure.req, closure.request())).toMatchObject({
      status: 'reconciliation-required', reconciliation_required: true });
    expect(closure.sourceProvider.acquisitions).toBe(acquisitions);

    const writerAttempt = await writerClose.service.create(writerClose.req, writerClose.request());
    const writerUncertain = await waitForAttempt(writerClose.service, writerClose.req, writerAttempt.attempt_id);
    expect(writerUncertain).toMatchObject({ status: 'reconciliation-required',
      error: { code: 'BACKUP_DELIVERY_CLOSE_UNCERTAIN' } });
    expect(writerClose.journal.holdsSourceJob(writerClose.sourceProvider.metadata.jobId)).toBe(true);
    expect(fs.readdirSync(writerClose.destination).some(name => name.endsWith('.zip'))).toBe(false);
    await expect(closureService.close()).rejects.toMatchObject({ code: 'BACKUP_DELIVERY_CLOSE_UNCERTAIN' });
    await expect(writerClose.service.close()).rejects.toMatchObject({ code: 'BACKUP_DELIVERY_CLOSE_UNCERTAIN' });
  } finally {
    await refusal.service.close(); await closure.service.close();
    try { await closureService.close(); } catch (_) {}
    try { await writerClose.service.close(); } catch (_) {}
    refusal.sourceProvider.close(); closure.sourceProvider.close(); writerClose.sourceProvider.close();
    removeFixtureRoot(refusal.root); removeFixtureRoot(closure.root); removeFixtureRoot(writerClose.root);
  }
}

function corruptReadFs(leaf) {
  const realRead = fs.readSync.bind(fs);
  return new Proxy(fs, { get(target, key) {
    if (key === 'readSync') return (fd, buffer, offset, length, position) => {
      const current = fs.realpathSync(`/proc/self/fd/${fd}`);
      const read = realRead(fd, buffer, offset, length, position);
      if (current.endsWith(leaf) && position === 0 && read > 0) buffer[offset] ^= 0xff;
      return read;
    };
    const value = target[key];
    return typeof value === 'function' ? value.bind(target) : value;
  } });
}

async function assertTempIdentitySizeFault() {
  const attemptId = '00000000-0000-4000-8000-000000000296';
  const customCrypto = { ...crypto, randomUUID: () => attemptId, createHash: crypto.createHash.bind(crypto) };
  const fixture = prepareService('service-temp-size-fault', Buffer.from('temp size disagrees'), {
    crypto: customCrypto, journal: createMemoryBackupDestinationJournal()
  });
  const realLstat = fs.lstatSync.bind(fs);
  let tempStats = 0;
  const statFaultFs = new Proxy(fs, { get(target, key) {
    if (key === 'lstatSync') return (candidate, ...args) => {
      const stat = realLstat(candidate, ...args);
      if (String(candidate).endsWith(`backup-delivery-${attemptId}.tmp`) && ++tempStats === 2) {
        return { ...stat, isFile: () => true, size: stat.size + 1 };
      }
      return stat;
    };
    const value = target[key];
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  const service = createBackupDestinationService({ fs: statFaultFs, path, crypto: customCrypto,
    now: () => 1_800_000_000_000, getOwner: req => req?.actor || null, isOwnerLive: () => true,
    artifactProvider: fixture.sourceProvider.provider, journal: fixture.journal,
    assessFutureAllocations: () => ({ status: 'unknown', members: [], pools: [] }), config: fixture.configured.config });
  try {
    const accepted = await service.create(fixture.req, fixture.request());
    const failed = await waitForAttempt(service, fixture.req, accepted.attempt_id);
    expect(failed).toMatchObject({ status: 'failed', error: { code: 'BACKUP_DELIVERY_SOURCE_MISMATCH' } });
    expect(fs.readdirSync(fixture.destination)).toEqual([]);
  } finally { await fixture.service.close(); await service.close(); fixture.sourceProvider.close(); removeFixtureRoot(fixture.root); }
}

async function assertArchiveTempReadbackFault() {
  const attemptId = '00000000-0000-4000-8000-000000000297';
  const customCrypto = { ...crypto, randomUUID: () => attemptId, createHash: crypto.createHash.bind(crypto) };
  const fixture = prepareService('service-temp-readback-fault', Buffer.from('temp readback expected'), {
    crypto: customCrypto, journal: createMemoryBackupDestinationJournal()
  });
  const service = createBackupDestinationService({ fs: corruptReadFs(`backup-delivery-${attemptId}.tmp`), path,
    crypto: customCrypto, now: () => 1_800_000_000_000,
    getOwner: req => req?.actor || null, isOwnerLive: () => true,
    artifactProvider: fixture.sourceProvider.provider, journal: fixture.journal,
    assessFutureAllocations: () => ({ status: 'unknown', members: [], pools: [] }), config: fixture.configured.config });
  try {
    const accepted = await service.create(fixture.req, fixture.request());
    const uncertain = await waitForAttempt(service, fixture.req, accepted.attempt_id);
    expect(uncertain).toMatchObject({ status: 'reconciliation-required',
      error: { code: 'BACKUP_DELIVERY_READBACK_UNCERTAIN' } });
    expect(fixture.journal.holdsSourceJob(fixture.sourceProvider.metadata.jobId)).toBe(true);
    expect(fs.existsSync(deliveryPath(fixture.destination, attemptId, 'zip'))).toBe(false);
  } finally { await fixture.service.close(); await service.close(); fixture.sourceProvider.close(); removeFixtureRoot(fixture.root); }
}

async function assertReceiptReadbackFaults() {
  const outcomes = [];
  for (const [label, attemptId, leaf] of [
    ['service-receipt-temp-readback', '00000000-0000-4000-8000-000000000298', 'backup-delivery-00000000-0000-4000-8000-000000000298.receipt.tmp'],
    ['service-receipt-final-readback', '00000000-0000-4000-8000-000000000299', 'backup-delivery-00000000-0000-4000-8000-000000000299.receipt.json']
  ]) {
    const customCrypto = { ...crypto, randomUUID: () => attemptId, createHash: crypto.createHash.bind(crypto) };
    const fixture = prepareService(label, Buffer.from('receipt readback expected'), {
      crypto: customCrypto, journal: createMemoryBackupDestinationJournal()
    });
    const service = createBackupDestinationService({ fs: corruptReadFs(leaf), path, crypto: customCrypto,
      now: () => 1_800_000_000_000, getOwner: req => req?.actor || null, isOwnerLive: () => true,
      artifactProvider: fixture.sourceProvider.provider, journal: fixture.journal,
      assessFutureAllocations: () => ({ status: 'unknown', members: [], pools: [] }), config: fixture.configured.config });
    try {
      const accepted = await service.create(fixture.req, fixture.request());
      const uncertain = await waitForAttempt(service, fixture.req, accepted.attempt_id);
      expect(uncertain).toMatchObject({ status: 'completion-uncertain',
        error: { code: 'BACKUP_DELIVERY_READBACK_UNCERTAIN' } });
      expect(fixture.journal.holdsSourceJob(fixture.sourceProvider.metadata.jobId)).toBe(true);
      expect(fs.existsSync(deliveryPath(fixture.destination, attemptId, 'zip'))).toBe(true);
      outcomes.push(uncertain.status);
    } finally { await fixture.service.close(); await service.close(); fixture.sourceProvider.close(); removeFixtureRoot(fixture.root); }
  }
  expect(outcomes).toEqual(['completion-uncertain', 'completion-uncertain']);
}

async function assertReceiptTempIdentityFault() {
  const attemptId = '00000000-0000-4000-8000-000000000300';
  const customCrypto = { ...crypto, randomUUID: () => attemptId, createHash: crypto.createHash.bind(crypto) };
  const fixture = prepareService('service-receipt-temp-identity', Buffer.from('receipt temp identity'), {
    crypto: customCrypto, journal: createMemoryBackupDestinationJournal()
  });
  const realLstat = fs.lstatSync.bind(fs);
  let receiptTempStats = 0;
  const changedFs = new Proxy(fs, { get(target, key) {
    if (key === 'lstatSync') return (candidate, ...args) => {
      const stat = realLstat(candidate, ...args);
      if (String(candidate).endsWith(`backup-delivery-${attemptId}.receipt.tmp`) && ++receiptTempStats === 2) {
        return { ...stat, isFile: () => true, size: stat.size + 1 };
      }
      return stat;
    };
    const value = target[key];
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  const service = createBackupDestinationService({ fs: changedFs, path, crypto: customCrypto,
    now: () => 1_800_000_000_000, getOwner: req => req?.actor || null, isOwnerLive: () => true,
    artifactProvider: fixture.sourceProvider.provider, journal: fixture.journal,
    assessFutureAllocations: () => ({ status: 'unknown', members: [], pools: [] }), config: fixture.configured.config });
  try {
    const accepted = await service.create(fixture.req, fixture.request());
    const uncertain = await waitForAttempt(service, fixture.req, accepted.attempt_id);
    expect(uncertain).toMatchObject({ status: 'completion-uncertain',
      error: { code: 'BACKUP_DELIVERY_READBACK_UNCERTAIN' }, receipt: null });
    expect(fs.existsSync(deliveryPath(fixture.destination, attemptId, 'zip'))).toBe(true);
    expect(fs.existsSync(path.join(fixture.destination, `backup-delivery-${attemptId}.receipt.tmp`))).toBe(true);
    expect(fixture.journal.holdsSourceJob(fixture.sourceProvider.metadata.jobId)).toBe(true);
  } finally { await fixture.service.close(); await service.close(); fixture.sourceProvider.close(); removeFixtureRoot(fixture.root); }
}

async function assertDestinationRootCloseFault() {
  const journal = createMemoryBackupDestinationJournal();
  const fixture = prepareService('service-root-close-fault', Buffer.from('root descriptor close'), { journal });
  const realClose = fs.closeSync.bind(fs);
  const closeRootFs = new Proxy(fs, { get(target, key) {
    if (key === 'closeSync') return fd => {
      const directory = fs.fstatSync(fd).isDirectory();
      realClose(fd);
      if (directory) throw Object.assign(new Error('root directory close uncertain'), { code: 'EIO' });
    };
    const value = target[key];
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  const service = createBackupDestinationService({ fs: closeRootFs, path, crypto,
    now: () => 1_800_000_000_000, getOwner: req => req?.actor || null, isOwnerLive: () => true,
    artifactProvider: fixture.sourceProvider.provider, journal, assessFutureAllocations,
    config: fixture.configured.snapshot });
  try {
    const accepted = await service.create(fixture.req, fixture.request());
    const uncertain = await waitForAttempt(service, fixture.req, accepted.attempt_id);
    expect(uncertain).toMatchObject({ status: 'completion-uncertain',
      error: { code: 'BACKUP_DELIVERY_CLOSE_UNCERTAIN' } });
    expect(fs.existsSync(deliveryPath(fixture.destination, accepted.attempt_id, 'zip'))).toBe(true);
    expect(fs.existsSync(deliveryPath(fixture.destination, accepted.attempt_id, 'receipt.json'))).toBe(true);
    expect(journal.holdsSourceJob(fixture.sourceProvider.metadata.jobId)).toBe(true);
    await expect(service.close()).rejects.toMatchObject({ code: 'BACKUP_DELIVERY_CLOSE_UNCERTAIN' });
  } finally {
    await fixture.service.close();
    try { await service.close(); } catch (_) {}
    fixture.sourceProvider.close(); removeFixtureRoot(fixture.root);
  }
}

function removeFixtureRoot(root) {
  const resolved = fs.realpathSync(root);
  if (!isOutsideRepository(resolved) || !path.basename(resolved).startsWith('blue-whale-c09-backend-')) return false;
  fs.rmSync(resolved, { recursive: true });
  return true;
}

module.exports = { createFixtureRoot, createDirectory, expectedRoot, createRegistry, createConfig,
  createMemoryBackupDestinationJournal,
  prepareService, waitForAttempt, waitForJournalAttempt, independentFileHash, journalStatus,
  deliveryPath, journalAttempt, assertWorkerRejectionContract,
  assertServiceFactoryGuards, assertExecutionReleaseContract, assertExecutionOwnershipHelpers,
  assertExecutionCancellationPhases,
  assertConfigurationAndCapacityFaults, assertInvalidClock, assertProviderRefusalAndClosureFaults,
  assertTempIdentitySizeFault, assertArchiveTempReadbackFault, assertReceiptReadbackFaults,
  assertReceiptTempIdentityFault, assertDestinationRootCloseFault,
  removeFixtureRoot };
