'use strict';

const fs = require('fs');
const path = require('path');
const { withFileMutationLock } = require('../../../lib/fs-mutation-lock');
const { createKeeperContinuityService } = require('../../../lib/services/keeper-continuity');
const { validateEvent, serializeDocument, mergeEvents, MAX_EVENTS, AUTHORITY_FORMAT, AUTHORITY_VERSION } = require('../../../lib/keeper-continuity-schema');
const { RESERVATIONS_FORMAT, RESERVATIONS_VERSION } = require('./file-native-contracts');
const { assertInstallationContext, installationScopeSha256, readReservationsStrict, readAuthorityPresence,
  buildContinuityPublicationRecord, CONTINUITY_REL_PATH } = require('./pilot-file-continuity');
const { canonicalJson, sha256, writePreparedIntent, appendPublicationRecord,
  savePrivateJsonlState, removePreparedIntent, listPreparedIntents } = require('./pilot-file-journal');
const { readPrivateFile } = require('./pilot-file-security');
const PHASES = new WeakMap();

function captureReservedEvent(event) {
  const snapshot = JSON.parse(JSON.stringify(event));
  validateEvent(snapshot, 'reservation');
  return Object.freeze(snapshot);
}

function readSidecar(roots) {
  let bytes;
  try { bytes = require('./pilot-recovery-source').pinnedBytes(path.join(roots.N, 'keeper-continuity/reservations.json')).bytes; }
  catch (error) { if (error.code !== 'ENOENT') throw error; bytes = null; }
  const parsed = bytes ? require('./core-artifacts').parseStrict(bytes) : { reservations: [] };
  if (bytes && (Object.keys(parsed).length !== 3 || parsed.format !== RESERVATIONS_FORMAT || parsed.version !== RESERVATIONS_VERSION ||
      !Array.isArray(parsed.reservations) || parsed.reservations.length > MAX_EVENTS ||
      new Set(parsed.reservations.map(event => event.event_id)).size !== parsed.reservations.length)) throw new Error('Invalid native reservation sidecar');
  for (const event of parsed.reservations) validateEvent(event, 'reservation');
  return Object.freeze({ present: Boolean(bytes), sha256: bytes ? sha256(bytes) : null,
    bytes: bytes ? bytes.toString('base64') : null, reservations: parsed.reservations });
}

function getNativeReservationPhase(operation) {
  const active = require('./pilot-file-cohort').getActiveReservationOperation(operation);
  const proof = PHASES.get(operation);
  if (!proof || proof.cohort !== active.cohort || proof.transactionId !== active.transactionId) {
    throw new Error('Reservation phase was not established by the native service');
  }
  return proof;
}

function createReservedContinuityRuntime(context, operations) {
  const { cohort, roots, journalRoot, incarnations, intentsDir, pubsDir, stateDir,
    publicationsMap, processedTransactions, seqState, costs, fault } = context;
  const auth = () => require('./pilot-component-authority');
  const lockPath = path.join(roots.N, 'keeper-continuity', 'events.json.mutation-lock');

  function checkIdentity(transactionId, event) {
    const scope = installationScopeSha256({ roots, terrariumId: cohort.contextEvidence.terrariumId, incarnation: incarnations.N });
    return { requestDigest: sha256(canonicalJson({ kind: 'continuity-reserved-operation-v1', installationScopeSha256: scope, event })),
      installationScopeSha256: scope, transactionId };
  }
  function advance(operation, phase, proof) {
    PHASES.set(operation, Object.freeze({ ...proof, phase, cohort }));
    return auth().advanceReservedOperation(operation);
  }
  function checkSharedId(transactionId, requestDigest) {
    const prior = processedTransactions.get(transactionId);
    if (prior && (!['continuity_reserved_publish', 'continuity_merge'].includes(prior.kind) || prior.requestDigest !== requestDigest)) {
      throw new Error('Reservation transaction ID conflicts with another operation');
    }
  }

  async function reserve({ installationContext, transactionId, event }) {
    assertInstallationContext(installationContext, { cohort });
    const identity = checkIdentity(transactionId, event);
    checkSharedId(transactionId, identity.requestDigest);
    let ticket;
    let activeWriter = null;
    const service = createKeeperContinuityService({ notesDir: roots.N,
      writeDurable: (nativeFs, file, bytes, options) => activeWriter
        ? activeWriter(nativeFs, file, bytes, options) : require('../../../lib/atomic-write').writeFileAtomicDurable(nativeFs, file, bytes, options),
      withLock: (requested, work, options) => {
        if (path.resolve(requested) !== lockPath) throw new Error('Native reservation lock path changed');
        return withFileMutationLock(lockPath, () => operations.execute({ cohort, transactionId, event }, async operation => {
          try {
            if (listPreparedIntents(intentsDir).length) throw new Error('Pending intent requires explicit recovery before reservation');
            const replay = advance(operation, 'RESERVE_REPLAY', { ...identity, event });
            if (replay) { ticket = replay; return event; }
            const sidecar = readSidecar(roots);
            const before = readAuthorityPresence(roots);
            if (sidecar.reservations.length || before.document.events.some(item => item.event_id === event.event_id)) {
              throw new Error('Unknown held or already published event cannot acquire reservation ownership');
            }
            if (new Set([...before.document.events, ...sidecar.reservations].map(item => item.event_id)).size >= MAX_EVENTS) {
              throw Object.assign(new Error('Keeper continuity capacity exceeded.'), { code: 'KEEPER_CONTINUITY_CAP_EXCEEDED' });
            }
            const planned = serializeDocument({ format: RESERVATIONS_FORMAT, version: RESERVATIONS_VERSION, reservations: [event] });
            advance(operation, 'RESERVE_PREPARED', { ...identity, event, before, sidecar, planned });
            activeWriter = auth().createReservedOperationWriter(operation);
            fault('reserveprepare', { transactionId });
            await work();
            fault('source-reserve-beforecheckpoint', { transactionId });
            const after = readSidecar(roots);
            const current = readAuthorityPresence(roots);
            if (!after.present || after.bytes !== planned.toString('base64') ||
                current.present !== before.present || (current.bytes && !current.bytes.equals(before.bytes))) {
              throw new Error('Native reservation poststate differs from its protected plan');
            }
            ticket = advance(operation, 'RESERVED', { ...identity, event, sidecar: after });
            return event;
          } finally { activeWriter = null; PHASES.delete(operation); }
        }), nativeLockOptions(options));
      } });
    await service.reserveEvent(event);
    return ticket;
  }

  async function publish({ installationContext, ticket }) {
    assertInstallationContext(installationContext, { cohort });
    const info = auth().inspectReservedTicket({ cohort, ticket });
    const { transactionId, event } = info;
    const identity = checkIdentity(transactionId, event);
    let result;

    let activeWriter = null;
    const service = createKeeperContinuityService({ notesDir: roots.N,
      writeDurable: (nativeFs, file, bytes, options) => activeWriter
        ? activeWriter(nativeFs, file, bytes, options) : require('../../../lib/atomic-write').writeFileAtomicDurable(nativeFs, file, bytes, options),
      crashInjector: point => fault(point === 'after_continuity_authority_write' ? 'nativeafter_continuity_authority_write' : point, { transactionId }),
      withLock: (requested, work, options) => {
        if (path.resolve(requested) !== lockPath) throw new Error('Native publication lock path changed');
        return withFileMutationLock(lockPath, () => operations.execute({ cohort, transactionId, event, ticket }, async operation => {
          try {
            if (listPreparedIntents(intentsDir).length) throw new Error('Pending intent requires explicit recovery before reserved publication');
            const replay = advance(operation, 'PUBLISH_REPLAY', { ...identity, ticket, event });
            if (replay) { result = { ...replay, replayed: true }; return event; }
            const sidecar = readSidecar(roots);
            if (sidecar.reservations.length !== 1 || canonicalJson(sidecar.reservations[0]) !== canonicalJson(event)) {
              throw new Error('Publication requires only its exact owned reservation');
            }

            const { executeReservedContinuityPublish } = require('./pilot-file-continuity-reserved-execution');
            result = await executeReservedContinuityPublish({
              roots,
              journalRoot,
              incarnations,
              transactionId,
              event,
              ticket,
              identity,
              nativePublish: async () => { activeWriter = auth().createReservedOperationWriter(operation); return work(); },
              getPlan: () => auth().readReservedOperationPlan(operation),
              advance: (phase, payload) => advance(operation, phase, payload),
              fault: (point, data) => fault(point, data),
              seqState,
              publicationsMap,
              costs
            });

            processedTransactions.set(transactionId, {
              transactionId,
              kind: 'continuity_reserved_publish',
              requestDigest: identity.requestDigest,
              result,
              sequence: result.sequence,
              digest: result.digest
            });
            return event;
          } finally { activeWriter = null; PHASES.delete(operation); }
        }), nativeLockOptions(options));
      } });
    await service.publishReservedEvent(event);
    return result;
  }
  return Object.freeze({ reserve, publish });
  function nativeLockOptions(options) {
    if (!context.recoveryEnabled && !context.authOutboxEnabled) return options;
    const owner = require('./pilot-component-authority-process').currentProcessIdentity();
    return { ...options, ownerPayload: { pid: owner.pid, start_ticks: owner.startTicks, boot_id: owner.bootId } };
  }
}

function createReservedCohortMethods({ getCohort, enabled, serialize, context, operations }) {
  let runtime;
  function requireRuntime() {
    if (!enabled) throw new Error('continuity_reserved_publish is blocked in this cohort contract');
    const cohort = getCohort();
    require('./pilot-file-cohort').validateEnrolledPilotCohort(cohort);
    runtime ||= createReservedContinuityRuntime({ ...context, cohort }, operations);
    return runtime;
  }
  async function reserveContinuity(args) {
    const { installationContext, transactionId, event: incoming } = args;
    const event = captureReservedEvent(incoming);
    require('./pilot-file-continuity-operation').validateTransactionId(transactionId);
    const request = Object.freeze({ installationContext, transactionId, event });
    return serialize(() => requireRuntime().reserve(request));
  }
  async function publishReservedContinuity(args) {
    const { installationContext, ticket } = args;
    const request = Object.freeze({ installationContext, ticket });
    return serialize(() => requireRuntime().publish(request));
  }
  return Object.freeze({ reserveContinuity, publishReservedContinuity });
}

module.exports = { captureReservedEvent, readSidecar, getNativeReservationPhase, createReservedCohortMethods };
