'use strict';

// BW-C20:F keeper-continuity vertical slice.
//
// Bounded adapter that admits the REAL native keeper-continuity merge against the
// genuine installation-scoped N authority via createKeeperContinuityService, using
// the actual <N>/keeper-continuity/events.json.mutation-lock through the service's
// injected withLock. The injected withLock wraps the WHOLE native critical section:
// private custody guard + strict reservation/preimage check happen BEFORE the native
// validations, and the exact flushed poststate verification + COMMITTED publication
// happen INSIDE the same real lock. PREPARE stays the native applyMergeAtBoundary
// persist callback inside the critical section. No second mutex; no caller lock flag.
//
// Scope:
//   * Opt-in continuity-enabled research cohort only.
//   * Installation-scoped (global history) — not selected by terrarium id.
//   * Only the normal unreserved merge path; reserve/publish/auth-outbox stay blocked.
//   * Reservations are read strictly; nonempty blocks PREPARE. Initial absence means
//     empty and is never created/deleted/reconciled here.

const fs = require('fs');
const path = require('path');
const { withFileMutationLock } = require('../../../lib/fs-mutation-lock');
const { createKeeperContinuityService } = require('../../../lib/services/keeper-continuity');
const {
  validateEvent,
  validateAuthorityDocument,
  emptyAuthority,
  mergeEvents,
  serializeDocument,
  MAX_EVENTS,
  AUTHORITY_FORMAT,
  AUTHORITY_VERSION
} = require('../../../lib/keeper-continuity-schema');
const { RESERVATIONS_FORMAT, RESERVATIONS_VERSION } = require('./file-native-contracts');
const {
  canonicalJson,
  sha256,
  savePrivateJsonlState,
  writePreparedIntent,
  removePreparedIntent,
  appendPublicationRecord,
  buildPublicationRecord
} = require('./pilot-file-journal');
const { BlockedStateError, IntegrityViolationError } = require('./file-errors');
const { privateDirectory, privateFile, readPrivateFile } = require('./pilot-file-security');
const { detectContinuityEncoding } = require('./file-continuity');

const CONTINUITY_REL_PATH = 'keeper-continuity/events.json';
const RESERVATIONS_REL_PATH = 'keeper-continuity/reservations.json';
const AUTHORITY_REL_ROOT = 'N';
const CONTINUITY_KIND = 'continuity_merge';
const RESERVATION_TOP_KEYS = ['format', 'version', 'reservations'];
const INSTALLATION_CONTEXTS = new WeakMap();
const OPERATION_PHASES = new WeakMap();
const NOOP_REQUESTS = new WeakMap();
const NATIVE_CONTINUITY_INVOCATIONS = new WeakMap();
const NATIVE_UNRESERVED_TEST_INVOCATIONS = new WeakMap();
let nativeCareCadenceChannel = null;

function nativeCareContinuityChannel() {
  if (!nativeCareCadenceChannel) nativeCareCadenceChannel =
    require('./pilot-component-bootstrap-continuity').createCareContinuityInvocationChannel();
  return nativeCareCadenceChannel;
}

function refuse(message, code = 'UNSUPPORTED_NATIVE_SOURCE', reason = 'FORGED_SOURCE_CONTEXT') {
  const err = new Error(message);
  err.code = code;
  err.reason = reason;
  throw err;
}

function canonicalN(roots) {
  if (!roots || typeof roots !== 'object' || typeof roots.N !== 'string') {
    refuse('Installation root N path is required', 'INVALID_ROOTS');
  }
  return path.resolve(roots.N);
}

function continuityAuthorityPath(roots) {
  return path.join(canonicalN(roots), CONTINUITY_REL_PATH);
}

function continuityLockPath(roots) {
  return path.join(canonicalN(roots), 'keeper-continuity', 'events.json.mutation-lock');
}

function reservationsPath(roots) {
  return path.join(canonicalN(roots), RESERVATIONS_REL_PATH);
}

// Pinned private read: strict owner/type/mode + descriptor-stable bytes.
function readPinnedBytesStrict(file) {
  if (privateFile(file, true) === null) return null;
  return readPrivateFile(file);
}

function parseStrictBytes(bytes, label) {
  let doc;
  try {
    doc = require('./core-artifacts').parseStrict(bytes);
  } catch (err) {
    throw new BlockedStateError(`${label} failed strict JSON parsing: ${err.message}`);
  }
  return doc;
}

function hasExactKeys(obj, keys) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
  const actual = Object.keys(obj);
  return actual.length === keys.length && actual.every(k => keys.includes(k));
}

// ---------------------------------------------------------------------------
// Installation context (opaque, private issuer)
// ---------------------------------------------------------------------------

function createInstallationContext({ fileContext, cohort, roots, registry, terrariumId, incarnation } = {}) {
  const { getEnrolledPilotCohort } = require('./pilot-file-cohort');
  const cohortBinding = getEnrolledPilotCohort(cohort);
  if (!cohortBinding) refuse('Genuine enrolled continuity cohort required');
  if (!isContinuityEnabledCohort(cohort)) refuse('Cohort is not continuity-enabled');

  const { isPilotContext, validatePilotContext } = require('./pilot-context');
  if (!fileContext || !isPilotContext(fileContext) || fileContext.kind !== 'file') {
    refuse('Genuine enrolled file context required for installation scope');
  }
  validatePilotContext(fileContext, 'file', cohort);

  if (typeof terrariumId !== 'string' || !terrariumId || cohortBinding.terrariumId !== terrariumId ||
      fileContext.terrariumId !== terrariumId) {
    refuse('Installation context terrarium scope mismatch');
  }
  if (!registry || canonicalJson(registry) !== canonicalJson(cohortBinding.registry)) {
    refuse('Installation context registry mismatch');
  }

  const derivedRoots = cohortBinding.roots;
  const canonical = canonicalN(derivedRoots);
  if (roots && path.resolve(roots.N) !== canonical) refuse('Installation context N root mismatch');
  const expectedIncarnation = cohortBinding.incarnations.N;
  if (incarnation !== expectedIncarnation) refuse('Installation context N incarnation mismatch');

  const token = Object.freeze({
    kind: 'pilot-installation-context',
    terrariumId,
    installationPath: canonical,
    incarnation: expectedIncarnation,
    createdAtMs: Date.now()
  });
  INSTALLATION_CONTEXTS.set(token, Object.freeze({
    kind: 'pilot-installation-context',
    terrariumId,
    installationPath: canonical,
    incarnation: expectedIncarnation,
    cohort,
    roots: Object.freeze({ ...derivedRoots }),
    registry
  }));
  return token;
}

function assertInstallationContext(token, { cohort } = {}) {
  const binding = token && INSTALLATION_CONTEXTS.get(token);
  if (!binding) refuse('Valid installation context required', 'INVALID_INSTALLATION_CONTEXT');
  if (binding.cohort !== cohort) refuse('Installation context belongs to another cohort');
  const { validateEnrolledPilotCohort } = require('./pilot-file-cohort');
  const cohortBinding = validateEnrolledPilotCohort(cohort);
  if (!cohortBinding || path.resolve(cohortBinding.roots.N) !== binding.installationPath ||
      cohortBinding.incarnations.N !== binding.incarnation) {
    refuse('Installation context custody changed', 'UNSUPPORTED_NATIVE_SOURCE', 'INSTALLATION_CONTEXT_DRIFT');
  }
  return binding;
}

function isContinuityEnabledCohort(cohort) {
  return Boolean(cohort && typeof cohort === 'object' &&
    cohort.contextEvidence?.supportedPositiveCohorts?.includes('continuity_merge'));
}

function runNativeContinuityInvocation(operation, ticket) {
  const active = require('./pilot-file-cohort').getActiveContinuityOperation(operation);
  const invocation = NATIVE_CONTINUITY_INVOCATIONS.get(operation);
  if (!invocation || invocation.used || invocation.cohort !== active.cohort || invocation.ticket !== ticket) {
    refuse('Native continuity invocation is absent, stale or already consumed');
  }
  require('./pilot-care-continuity-authority').assertCohortTicket(active.cohort, ticket, 'writer');
  invocation.used = true;
  return invocation.run();
}

function createNativeUnreservedContinuityTestInvocation({ cohort, request, point, onFault } = {}) {
  if (process.env.NODE_ENV !== 'test' || !cohort || typeof cohort !== 'object' ||
      !request || typeof request.transactionId !== 'string' || !Array.isArray(request.events) ||
      !['held-before-native', 'after-flush-before-committed'].includes(point) || typeof onFault !== 'function') {
    refuse('Native unreserved continuity test invocation is invalid', 'UNSUPPORTED_NATIVE_SOURCE', 'INVALID_TEST_INVOCATION');
  }
  const binding = require('./pilot-file-cohort').validateEnrolledPilotCohort(cohort);
  require('./pilot-file-cohort').validateTransactionId(request.transactionId);
  if (binding.careContinuityEnabled !== true || NATIVE_UNRESERVED_TEST_INVOCATIONS.has(cohort)) {
    refuse('Test invocation requires an unarmed v10 cohort', 'UNSUPPORTED_NATIVE_SOURCE', 'TEST_INVOCATION_SCOPE_INVALID');
  }
  NATIVE_UNRESERVED_TEST_INVOCATIONS.set(cohort, Object.freeze({
    transactionId: request.transactionId,
    events: require('./pilot-component-cut').deepCloneAndFreeze(request.events), point, onFault
  }));
  return true;
}

function bindNativeUnreservedTestInvocation(operation, cohort, active) {
  const pending = NATIVE_UNRESERVED_TEST_INVOCATIONS.get(cohort);
  if (!pending) return null;
  NATIVE_UNRESERVED_TEST_INVOCATIONS.delete(cohort);
  if (active.cohort !== cohort || active.transactionId !== pending.transactionId ||
      canonicalJson(active.events) !== canonicalJson(pending.events)) {
    refuse('Native unreserved test invocation does not match the active genuine operation',
      'UNSUPPORTED_NATIVE_SOURCE', 'TEST_INVOCATION_REQUEST_MISMATCH');
  }
  return { pending, used: false };
}

async function withNativeCareContinuityInvocation({ operation, cohort, ticket, roots, replay = false, run } = {}) {
  if (!operation || !cohort || !ticket || typeof run !== 'function' || NATIVE_CONTINUITY_INVOCATIONS.has(operation)) {
    refuse('Native continuity invocation state is invalid');
  }
  const channel = nativeCareContinuityChannel();
  const nativeInvocation = { cohort, ticket, used: false, run };
  NATIVE_CONTINUITY_INVOCATIONS.set(operation, nativeInvocation);
  const authority = require('./pilot-component-authority');
  try {
    const cadenceInvocation = channel.createInvocation({ roots, cohort, ticket,
      operation: cadence => replay
        ? authority.executeNativeContinuityReplay(operation, ticket, cadence)
        : authority.executeNativeUnreservedContinuity(operation, ticket, cadence) });
    const result = await channel.executeInvocation(cadenceInvocation);
    if (!nativeInvocation.used) refuse('Native continuity invocation was not consumed');
    return result;
  } finally { NATIVE_CONTINUITY_INVOCATIONS.delete(operation); }
}

function installationScopeSha256({ roots, terrariumId, incarnation }) {
  return sha256(canonicalJson({
    kind: 'pilot-installation-scope-v1',
    installationPath: canonicalN(roots),
    terrariumId,
    incarnation
  }));
}

function assertInstallationScopeBound({ roots, terrariumId, incarnation, scopeSha256 }) {
  if (typeof scopeSha256 !== 'string' ||
      scopeSha256 !== installationScopeSha256({ roots, terrariumId, incarnation })) {
    throw new IntegrityViolationError('Continuity record is not bound to this installation scope');
  }
}

// ---------------------------------------------------------------------------
// Strict reservations read (never created/deleted/reconciled here)
// ---------------------------------------------------------------------------

function readReservationsStrict(roots) {
  const file = reservationsPath(roots);
  const bytes = readPinnedBytesStrict(file);
  if (bytes === null) return { present: false, reservations: [] };
  const doc = parseStrictBytes(bytes, 'Continuity reservations');
  if (!hasExactKeys(doc, RESERVATION_TOP_KEYS) || doc.format !== RESERVATIONS_FORMAT ||
      doc.version !== RESERVATIONS_VERSION || !Array.isArray(doc.reservations)) {
    throw new BlockedStateError('Invalid continuity reservations document');
  }
  if (doc.reservations.length > MAX_EVENTS) throw new BlockedStateError('Continuity reservations exceed cap');
  const ids = new Set();
  for (const reservation of doc.reservations) {
    validateEvent(reservation, 'reservation');
    if (ids.has(reservation.event_id)) throw new BlockedStateError('Duplicate continuity reservation event_id');
    ids.add(reservation.event_id);
  }
  return { present: true, reservations: doc.reservations };
}

function assertNoPendingReservations(roots) {
  const { present, reservations } = readReservationsStrict(roots);
  if (present && reservations.length > 0) {
    throw new BlockedStateError(
      `Continuity merge blocked: ${reservations.length} pending reservation(s) must be resolved out of band`
    );
  }
  return { present, count: reservations.length, reservations };
}

// ---------------------------------------------------------------------------
// Authority read (presence-aware, strict)
// ---------------------------------------------------------------------------

function readAuthorityPresence(roots) {
  const file = continuityAuthorityPath(roots);
  const bytes = readPinnedBytesStrict(file);
  if (bytes === null) return { present: false, bytes: null, document: emptyAuthority(), encoding: null };
  const document = parseStrictBytes(bytes, 'Continuity authority');
  validateAuthorityDocument(document);
  const encoding = detectContinuityEncoding(bytes, document);
  if (!encoding) throw new BlockedStateError('Unsupported continuity serialization requires explicit resynchronization');
  return { present: true, bytes, document, encoding };
}

// ---------------------------------------------------------------------------
// Publication record builder (strict, no credentials/reservations/candidate bytes)
// ---------------------------------------------------------------------------

function buildContinuityPublicationRecord({
  sequence,
  parentDigest,
  transactionId,
  sourceIncarnation,
  installationScopeSha256,
  beforeVersion,
  afterVersion,
  presenceBefore,
  encoding,
  deltaEvents,
  mergedBytes,
  requestDigest
}) {
  return buildPublicationRecord({
    sequence,
    parentDigest,
    transactionId,
    kind: CONTINUITY_KIND,
    root: AUTHORITY_REL_ROOT,
    path: CONTINUITY_REL_PATH,
    sourceIncarnation,
    sourceRange: null,
    projectedOperation: {
      kind: 'continuity-merge',
      installationScopeSha256,
      beforeVersion,
      afterVersion,
      presenceBefore,
      encoding,
      deltaEvents,
      deltaEventsSha256: sha256(canonicalJson(deltaEvents))
    },
    requestDigest,
    projectedBytes: mergedBytes.toString('base64'),
    hash: sha256(mergedBytes),
    postimage: null,
    tombstone: false
  });
}

// ---------------------------------------------------------------------------
// Locked handler
// ---------------------------------------------------------------------------

async function handleContinuityMergeLocked({
  operation,
  ctx,
  roots,
  incarnations,
  intentsDir,
  pubsDir,
  stateDir,
  publicationsMap,
  processedTransactions,
  seqState,
  installationScopeSha256,
  costs,
  careContinuityEnabled = false,
  writerTicket = null,
  fault = () => {},
  nativeTestInvocation = null
}) {
  const { transactionId, events } = ctx;
  const reqHash = sha256(canonicalJson({ kind: CONTINUITY_KIND, installationScopeSha256, events }));
  const noops = NOOP_REQUESTS.get(ctx.cohort) || new Map();
  NOOP_REQUESTS.set(ctx.cohort, noops);
  const authority = require('./pilot-component-authority');
  const previousNoop = noops.get(transactionId);
  if (previousNoop && previousNoop.requestDigest !== reqHash) throw new BlockedStateError('Continuity NOOP transaction identity conflicts');
  const prior = processedTransactions.get(transactionId);
  if (prior && (prior.kind !== CONTINUITY_KIND || (prior.requestDigest || prior.hash) !== reqHash)) {
    throw new BlockedStateError(`Transaction ID "${transactionId}" conflict: duplicate ID with conflicting input`);
  }
  const durableNoop = authority.readNativeContinuityNoop(operation, reqHash);
  if (prior?.disposition === 'NOOP' && !previousNoop && !durableNoop) {
    throw new BlockedStateError('Source NOOP receipt alone cannot establish prior completion');
  }
  const replayCandidate = Boolean(previousNoop || durableNoop || prior);
  const replay = () => {
    const currentNoop = noops.get(transactionId);
    if (currentNoop) {
      if (currentNoop.requestDigest !== reqHash) throw new BlockedStateError('Continuity NOOP transaction identity conflicts');
      return { ...currentNoop.result, replayed: true };
    }
    const protectedNoop = authority.readNativeContinuityNoop(operation, reqHash);
    if (protectedNoop) return { ...protectedNoop, replayed: true };
    const current = processedTransactions.get(transactionId);
    if (!current || current.kind !== CONTINUITY_KIND || (current.requestDigest || current.hash) !== reqHash || current.disposition === 'NOOP') {
      throw new BlockedStateError('Continuity replay receipt changed before protected validation');
    }
    const original = publicationsMap.get(current.sequence) || current;
    const delta = original.projectedOperation?.deltaEvents || [];
    return { transactionId, sequence: current.sequence, digest: current.digest, status: 'COMMITTED',
      replayed: true, added: delta.length, noOps: events.length - delta.length };
  };
  if (replayCandidate && careContinuityEnabled) {
    return withNativeCareContinuityInvocation({ operation, cohort: ctx.cohort, ticket: writerTicket,
      roots, replay: true, run: replay });
  }
  if (replayCandidate) return replay();

  if (!Array.isArray(events)) throw new TypeError('mergeContinuity events must be an array');
  for (const event of events) validateEvent(event, 'mergeContinuity');

  privateDirectory(path.join(canonicalN(roots), 'keeper-continuity'), true);

  let preimage = null;
  let plannedBytes = null;
  let plannedDelta = null;
  let plannedEncoding = null;
  let committedSeq = null;
  let committedDigest = null;

  const persistBoundary = async () => {
    if (careContinuityEnabled) require('./pilot-component-authority')
      .assertHeldNativeContinuityScope(operation);
    require('./pilot-component-bootstrap').assertAuthenticatedFileWriter(ctx.cohort);
    assertNoPendingReservations(roots);
    // Inside the real native lock, after native validations, before the write.
    const underLock = readAuthorityPresence(roots);
    if (underLock.present !== preimage.present ||
        (underLock.bytes && !underLock.bytes.equals(preimage.bytes))) {
      throw new BlockedStateError('Continuity authority changed between capture and boundary');
    }
    const merged = mergeEvents(underLock.document.events, events);
    const known = new Set(underLock.document.events.map(event => event.event_id));
    plannedDelta = events.filter(event => !known.has(event.event_id));
    plannedEncoding = underLock.encoding;
    plannedBytes = serializeDocument({ format: AUTHORITY_FORMAT, version: AUTHORITY_VERSION, events: merged });
    OPERATION_PHASES.set(operation, Object.freeze({ transactionId, requestDigest: reqHash,
      plannedHash: sha256(plannedBytes), phase: 'PREPARE' }));
    require('./pilot-component-authority').advanceNativeContinuityCustody(operation);
    writePreparedIntent(intentsDir, transactionId, {
      transactionId,
      kind: CONTINUITY_KIND,
      state: 'PREPARED',
      root: AUTHORITY_REL_ROOT,
      path: CONTINUITY_REL_PATH,
      installationScopeSha256,
      beforeVersion: String(underLock.document.events.length),
      afterVersion: String(merged.length),
      presenceBefore: underLock.present,
      encoding: plannedEncoding,
      plannedBytesHash: sha256(plannedBytes),
      deltaEventsSha256: sha256(canonicalJson(plannedDelta)),
      requestDigest: reqHash
    });
    costs.journal.count += 1;
    costs.journal.bytes += Buffer.byteLength(canonicalJson(plannedDelta));
  };

  const fireNativeTestFault = async point => {
    if (!nativeTestInvocation || nativeTestInvocation.used || nativeTestInvocation.pending.point !== point) return;
    const native = NATIVE_CONTINUITY_INVOCATIONS.get(operation);
    if (!native || native.cohort !== ctx.cohort || !native.ticket) {
      refuse('Native unreserved test invocation lacks the owner channel',
        'UNSUPPORTED_NATIVE_SOURCE', 'TEST_INVOCATION_OWNER_MISSING');
    }
    require('./pilot-component-authority').assertHeldNativeContinuityScope(operation);
    require('./pilot-care-continuity-authority').assertCohortTicket(ctx.cohort,
      native.ticket, 'writer');
    nativeTestInvocation.used = true;
    await nativeTestInvocation.pending.onFault(point, Object.freeze({ transactionId, path: CONTINUITY_REL_PATH }));
  };

  // Injected lock: wraps the ENTIRE native critical section.
  const runLockedNative = async work => {
    if (careContinuityEnabled) require('./pilot-component-authority').assertHeldNativeContinuityScope(operation);
    require('./pilot-component-bootstrap').assertAuthenticatedFileWriter(ctx.cohort);
    require('./pilot-component-authority').assertNativeContinuityPreimage(operation);
    assertNoPendingReservations(roots);
    preimage = readAuthorityPresence(roots);
    await fireNativeTestFault('held-before-native');

    const outcome = await work();
    if (careContinuityEnabled) require('./pilot-component-authority')
      .assertHeldNativeContinuityScope(operation);

    if (outcome.added > 0) {
      require('./pilot-component-bootstrap').assertAuthenticatedFileWriter(ctx.cohort);
      const flushed = readAuthorityPresence(roots);
      if (!flushed.present || !flushed.bytes.equals(plannedBytes)) {
        throw new BlockedStateError('Flushed continuity bytes do not match the planned postimage');
      }
      const poststateEncoding = flushed.encoding;
      if (!poststateEncoding) {
        throw new BlockedStateError('Flushed continuity encoding is unsupported');
      }
      fault('after-flush-before-committed', { transactionId, path: CONTINUITY_REL_PATH });
      await fireNativeTestFault('after-flush-before-committed');
      if (careContinuityEnabled) require('./pilot-component-authority')
        .assertHeldNativeContinuityScope(operation);
      const nextSeq = String(BigInt(seqState.lastSequence) + 1n);
      const record = buildContinuityPublicationRecord({
        sequence: nextSeq,
        parentDigest: seqState.lastDigest,
        transactionId,
        sourceIncarnation: incarnations.N,
        installationScopeSha256,
        beforeVersion: String(flushed.document.events.length - plannedDelta.length),
        afterVersion: String(flushed.document.events.length),
        presenceBefore: preimage.present,
        encoding: poststateEncoding,
        deltaEvents: plannedDelta,
        mergedBytes: flushed.bytes,
        requestDigest: reqHash
      });
      OPERATION_PHASES.set(operation, Object.freeze({ transactionId, requestDigest: reqHash,
        bytes: Buffer.from(flushed.bytes), publication: record, phase: 'NATIVE_COMMITTED' }));
      require('./pilot-component-authority').advanceNativeContinuityCustody(operation);
      if (careContinuityEnabled) require('./pilot-component-authority')
        .assertHeldNativeContinuityScope(operation);
      appendPublicationRecord(pubsDir, record);
      costs.journal.count += 1;
      costs.journal.bytes += Buffer.byteLength(canonicalJson(record));

      seqState.lastSequence = nextSeq;
      seqState.lastDigest = record.digest;
      publicationsMap.set(nextSeq, record);
      committedSeq = nextSeq;
      committedDigest = record.digest;

      savePrivateJsonlState(stateDir, AUTHORITY_REL_ROOT, CONTINUITY_REL_PATH, {
        category: 'continuity',
        path: CONTINUITY_REL_PATH,
        root: AUTHORITY_REL_ROOT,
        eventsHash: sha256(canonicalJson(flushed.document.events)),
        eventCount: flushed.document.events.length,
        postimageHash: sha256(flushed.bytes),
        encoding: flushed.encoding,
        sourceIdentity: (() => {
          const stat = fs.lstatSync(continuityAuthorityPath(roots), { bigint: true });
          return { dev: String(stat.dev), ino: String(stat.ino) };
        })(),
        presence: true,
        publicationSequence: nextSeq,
        publicationDigest: record.digest
      });
      if (careContinuityEnabled) require('./pilot-component-authority')
        .assertHeldNativeContinuityScope(operation);
      processedTransactions.set(transactionId, record);
      removePreparedIntent(intentsDir, transactionId);
      OPERATION_PHASES.set(operation, Object.freeze({ transactionId, publication: record, phase: 'CHECKPOINTED' }));
      require('./pilot-component-authority').advanceNativeContinuityCustody(operation);
    } else {
      const result = Object.freeze({ transactionId, sequence: seqState.lastSequence,
        digest: seqState.lastDigest, status: 'NOOP', replayed: false, added: 0, noOps: outcome.noOps });
      OPERATION_PHASES.set(operation, Object.freeze({ transactionId, requestDigest: reqHash, result, phase: 'NOOP' }));
      require('./pilot-component-authority').recordNativeContinuityNoop(operation);
      noops.set(transactionId, { requestDigest: reqHash, result });
      const receipt = { transactionId, kind: CONTINUITY_KIND, disposition: 'NOOP', requestDigest: reqHash, result };
      require('./pilot-file-continuity-noops').persistContinuityNoop(path.dirname(stateDir), receipt);
      processedTransactions.set(transactionId, receipt);
    }
    return outcome;
  };

  const injectedWithLock = (lockPath, work, options) => {
    if (!careContinuityEnabled) return withFileMutationLock(lockPath, () => runLockedNative(work), options);
    return withNativeCareContinuityInvocation({ operation, cohort: ctx.cohort, ticket: writerTicket,
      roots, run: () => runLockedNative(work) });
  };

  const continuityService = createKeeperContinuityService({
    notesDir: canonicalN(roots),
    withLock: injectedWithLock
  });

  fault('before-native', { transactionId, path: CONTINUITY_REL_PATH });
  const outcome = await continuityService.applyMergeAtBoundary(events, persistBoundary);

  if (outcome.added > 0) {
    return {
      transactionId,
      sequence: committedSeq,
      digest: committedDigest,
      status: 'COMMITTED',
      replayed: false,
      added: outcome.added,
      noOps: outcome.noOps
    };
  }

  const result = {
    transactionId,
    sequence: seqState.lastSequence,
    digest: seqState.lastDigest,
    status: 'NOOP',
    replayed: false,
    added: 0,
    noOps: outcome.noOps
  };
  return result;
}

// Entry point used by the opt-in cohort method.
async function runCohortContinuityMerge({
  operation,
  cohort,
  continuityEnabled,
  installationContext,
  transactionId,
  events,
  roots,
  incarnations,
  intentsDir,
  pubsDir,
  stateDir,
  publicationsMap,
  processedTransactions,
  seqState,
  costs,
  writerTicket = null,
  fault = () => {}
}) {
  const active = require('./pilot-file-cohort').getActiveContinuityOperation(operation);
  if (active.cohort !== cohort || active.transactionId !== transactionId || canonicalJson(active.events) !== canonicalJson(events)) {
    throw new BlockedStateError('Continuity operation input does not match private cohort provenance');
  }
  if (!continuityEnabled) {
    throw new BlockedStateError('continuity_merge is blocked in a non-continuity-enabled cohort');
  }
  const installBinding = assertInstallationContext(installationContext, { cohort });
  const careContinuityEnabled = require('./pilot-file-cohort').getEnrolledPilotCohort(cohort)?.careContinuityEnabled === true;
  if (careContinuityEnabled) require('./pilot-component-authority').assertCareContinuityWriterReady(cohort, writerTicket);
  require('./pilot-component-bootstrap').assertAuthenticatedFileWriter(cohort);
  const scopeSha = installationScopeSha256({
    roots: installBinding.roots, terrariumId: installBinding.terrariumId, incarnation: installBinding.incarnation
  });
  const nativeTestInvocation = bindNativeUnreservedTestInvocation(operation, cohort, active);
  return handleContinuityMergeLocked({
    operation,
    ctx: Object.freeze({ transactionId, events: active.events, installationContext, installationScopeSha256: scopeSha, cohort }),
    roots,
    incarnations,
    intentsDir,
    pubsDir,
    stateDir,
    publicationsMap,
    processedTransactions,
    seqState,
    installationScopeSha256: scopeSha,
    costs,
    careContinuityEnabled,
    writerTicket,
    fault,
    nativeTestInvocation
  });
}

function getNativeContinuityOperationProof(operation) {
  const active = require('./pilot-file-cohort').getActiveContinuityOperation(operation);
  const phase = OPERATION_PHASES.get(operation);
  if (!phase) throw new BlockedStateError('Continuity native phase has not been established');
  return Object.freeze({ ...active, ...phase });
}

module.exports = {
  CONTINUITY_REL_PATH,
  RESERVATIONS_REL_PATH,
  AUTHORITY_REL_ROOT,
  CONTINUITY_KIND,
  createInstallationContext,
  assertInstallationContext,
  isContinuityEnabledCohort,
  installationScopeSha256,
  assertInstallationScopeBound,
  continuityAuthorityPath,
  continuityLockPath,
  reservationsPath,
  readReservationsStrict,
  assertNoPendingReservations,
  readAuthorityPresence,
  buildContinuityPublicationRecord,
  getNativeContinuityOperationProof,
  runNativeContinuityInvocation,
  createNativeUnreservedContinuityTestInvocation,
  runCohortContinuityMerge,
  MAX_EVENTS
};
