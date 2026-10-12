'use strict';

const path = require('path');
const { parseStrict } = require('./core-artifacts');
const { canonicalJson } = require('./db-projection');
const { sha256Hex } = require('./pilot-component-cut');
const { readPrivateFile } = require('./pilot-file-security');
const { currentProcessIdentity } = require('./pilot-component-authority-process');

function recordProcessOwner() {
  const proc = currentProcessIdentity();
  return {
    pid: proc.pid,
    owner_boot_id: proc.bootId,
    owner_start_ticks: proc.startTicks
  };
}

const PENDING = 'continuity-reserved-pending-v1';
const TICKET = 'continuity-reserved-ticket-v1';
const STATE = 'continuity-reservation-state-v1';
const COMPLETIONS = 'continuity-reserved-completions-v1';
function read(db, key) {
  const row = db.prepare('SELECT value FROM authority_meta WHERE key=?').get(key);
  return row ? parseStrict(Buffer.from(row.value)) : null;
}
function put(db, key, value) {
  db.prepare('INSERT INTO authority_meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, canonicalJson(value));
}
function drop(db, key) { db.prepare('DELETE FROM authority_meta WHERE key=?').run(key); }
function pendingError() { throw Object.assign(new Error('Protected continuity reservation operation is pending'), { code: 'PROTECTED_RESERVATION_PENDING' }); }
function getPendingReservation(inst) { return read(inst.db, PENDING); }
function getActiveTicket(inst) { return read(inst.db, TICKET); }
function validateReservationCustody(inst, expected = null) {
  if (getPendingReservation(inst) || read(inst.db, TICKET)) pendingError();
  const row = inst.db.prepare('SELECT signed_enrollment_json FROM authority_enrollments LIMIT 1').get();
  const enrollment = row && parseStrict(Buffer.from(row.signed_enrollment_json)).payload;
  if (!enrollment?.enabledCohorts.includes('continuity_reserved_publish')) return null;
  const state = read(inst.db, STATE), completions = read(inst.db, COMPLETIONS);
  if (!state || !completions) throw new Error('Protected reservation custody is missing');
  const actual = require('./pilot-file-continuity-reserved').readSidecar(enrollment.roots);
  if (actual.reservations.length) throw new Error('Continuity merge blocked: pending reservation(s) must be resolved out of band');
  if (canonicalJson(state) !== canonicalJson(actual)) throw new Error('Reservation sidecar differs from protected custody');

  const digest = sha256Hex(canonicalJson({ state, completions }));
  if (expected !== null && (!/^[0-9a-f]{64}$/.test(expected || '') || expected !== digest)) {
    throw new Error('Reservation completion inventory differs from the signed head');
  }
  return digest;
}

function createReservedAuthorityProtocol({ assertAuthority, assertSession, assertEnrollment, createTicket, assertTicket, assertAuthOperation }) {
  const owners = new WeakMap(), installations = new Map(), journals = new Map();
  function bind(cohort, owner) {
    const inst = assertAuthority(owner.authority);
    const enrichedOwner = { ...owner, inst };
    owners.set(cohort, enrichedOwner);
    const binding = require('./pilot-file-cohort').validateEnrolledPilotCohort(cohort);
    installations.set(binding.roots.N, enrichedOwner); journals.set(binding.journalRoot, enrichedOwner);
  }
  function ownerFor(cohort) {
    const binding = require('./pilot-file-cohort').validateEnrolledPilotCohort(cohort);
    const owner = owners.get(cohort);
    if (!owner) {
      if (installations.has(binding.roots.N) || journals.has(binding.journalRoot)) throw new Error('Reservation cohort cannot borrow protected installation');
      return null;
    }
    const inst = assertAuthority(owner.authority), payload = assertEnrollment(owner.enrollment).payload;
    if (!payload.enabledCohorts.includes('continuity_reserved_publish')) throw new Error('Reservation writer is not in the signed contract');
    require('./pilot-component-authority').validateSourceAllocations({ authority: owner.authority, enrollmentOrState: owner.enrollment });
    if (payload.enabledCohorts.includes('observation_birth')) require('./pilot-component-authority-birth').validateBirthCustody(inst);
    if (owner.session) assertSession(owner);
    else if (owner.authority.readHead() || inst.db.prepare('SELECT 1 FROM authority_fences LIMIT 1').get()) {
      throw Object.assign(new Error('Genesis reservation owner is stale'), { code: 'STALE_SESSION_FENCE' });
    }
    return { ...owner, inst, payload };
  }
  function initialize(inst, roots) {
    if (read(inst.db, STATE) || read(inst.db, COMPLETIONS)) throw new Error('Reservation state already provisioned');
    const state = require('./pilot-file-continuity-reserved').readSidecar(roots);
    if (state.reservations.length) throw new Error('Unowned reservations cannot be enrolled');
    put(inst.db, STATE, state); put(inst.db, COMPLETIONS, []);
  }
  function inspect({ cohort, ticket }) {
    const record = assertTicket(ticket), owner = ownerFor(cohort);
    if (!owner || record.authorityId !== owner.inst.authorityId || record.cohort !== cohort ||
        record.enrollment !== owner.enrollment || record.session !== owner.session) throw new Error('Reservation ticket belongs to another source or session');
    return Object.freeze({ transactionId: record.transactionId, event: record.event });
  }
  function verifyCompletedReceipt(owner, receipt) {
    require('./pilot-component-authority-continuity').validateContinuityCustody(owner.inst);
    const parsed = require('./pilot-file-journal').parsePilotPublicationsLogStrict(path.join(owner.payload.journalRoot, 'publications/publications.jsonl'));
    const publication = parsed.publicationsMap.get(receipt.publication.sequence);
    if (!publication || canonicalJson(publication) !== canonicalJson(receipt.publication) ||
        publication.transactionId !== receipt.result.transactionId || publication.requestDigest !== receipt.requestDigest) {
      throw new Error('Protected reservation replay lacks exact retained publication history');
    }
  }
  function ticketFor(owner, transactionId, event, requestDigest, completed) {
    return createTicket({ format: 'bw-c20-continuity-reservation-ticket', version: 1,
      transactionId, authorityId: owner.inst.authorityId, eventId: event.event_id },
    { authorityId: owner.inst.authorityId, cohort: owner.source.fileCohort, enrollment: owner.enrollment,
      session: owner.session, transactionId, event, requestDigest, completed });
  }
  function assertIdAvailable(cohort, transactionId) {
    const owner = owners.get(cohort);
    if (!owner) return;
    const inst = assertAuthority(owner.authority);
    const completed = read(inst.db, COMPLETIONS);
    const active = read(inst.db, TICKET) || read(inst.db, PENDING);
    if (completed?.some(entry => entry.transactionId === transactionId) || active?.transactionId === transactionId) throw new Error('Operation ID is reserved by continuity publication');
  }
  function readiness(cohort) {
    const binding = require('./pilot-file-cohort').validateEnrolledPilotCohort(cohort);
    const owner = owners.get(cohort);
    if (!owner) {
      if (installations.has(binding.roots.N) || journals.has(binding.journalRoot)) throw new Error('Unregistered reservation source cannot borrow custody');
      return;
    }
    const inst = assertAuthority(owner.authority);
    require('./pilot-component-authority').validateSourceAllocations({ authority: owner.authority, enrollmentOrState: owner.enrollment });
    validateReservationCustody(inst);
  }
  function validateTicketState(owner, proof) {
    inspect({ cohort: proof.cohort, ticket: proof.ticket });
    const ticket = read(owner.inst.db, TICKET);
    if (!ticket || ticket.transactionId !== proof.transactionId || ticket.requestDigest !== proof.requestDigest ||
        canonicalJson(ticket.event) !== canonicalJson(proof.event)) throw new Error('Protected reservation ticket does not match the operation');
    return ticket;
  }
  function advance(operation) {
    const proof = require('./pilot-file-continuity-reserved').getNativeReservationPhase(operation);
    const owner = ownerFor(proof.cohort);
    if (!owner) throw new Error('Reserved operation has no independently provisioned authority');
    const { inst } = owner;
    if (assertAuthOperation) assertAuthOperation(owner.enrollment, proof);
    const expectedScope = require('./pilot-file-continuity').installationScopeSha256({ roots: owner.payload.roots,
      terrariumId: owner.payload.terrariumId, incarnation: owner.payload.rootIncarnations.N });
    if (proof.installationScopeSha256 !== expectedScope) throw new Error('Reserved operation scope differs from protected enrollment');
    const intents = require('./pilot-file-journal').listPreparedIntents(path.join(owner.payload.journalRoot, 'intents'));
    const mayHaveOwnedIntent = ['NATIVE_VERIFIED', 'COMPLETE'].includes(proof.phase);
    if (intents.some(entry => !mayHaveOwnedIntent || entry.intent.transactionId !== proof.transactionId)) {
      throw new Error('Unrelated pending intent requires explicit recovery');
    }
    const completions = read(inst.db, COMPLETIONS);
    if (!completions) throw new Error('Protected reserved completion store is missing');
    if (!Array.isArray(completions)) throw new Error('Protected completion inventory shape is invalid');
    const prior = completions.find(entry => entry.transactionId === proof.transactionId);
    if (proof.phase === 'RESERVE_REPLAY') {
      if (prior) {
        if (prior.requestDigest !== proof.requestDigest) throw new Error('Reservation transaction ID conflicts with completed input');
        validateReservationCustody(inst);
        verifyCompletedReceipt(owner, prior);
        return ticketFor(owner, proof.transactionId, proof.event, proof.requestDigest, true);
      }
      const active = read(inst.db, TICKET);
      if (active) {
        if (active.transactionId === proof.transactionId && active.requestDigest !== proof.requestDigest) throw new Error('Reservation transaction ID conflict');
        if (active.transactionId !== proof.transactionId || read(inst.db, PENDING)) pendingError();
        if (canonicalJson(require('./pilot-file-continuity-reserved').readSidecar(owner.payload.roots)) !== canonicalJson(active.sidecar)) throw new Error('Owned reservation state changed');
        return ticketFor(owner, proof.transactionId, proof.event, proof.requestDigest, false);
      }
      require('./pilot-component-authority').assertContinuityOperationIdAvailable(proof.cohort, proof.transactionId);
      validateReservationCustody(inst);
      require('./pilot-component-authority-continuity').validateContinuityCustody(inst);
      return null;
    }
    if (proof.phase === 'RESERVE_PREPARED') {
      validateReservationCustody(inst);
      require('./pilot-component-authority-continuity').validateContinuityCustody(inst);
      if (canonicalJson(read(inst.db, STATE)) !== canonicalJson(proof.sidecar)) throw new Error('Reservation preimage differs from protected state');
      const enrollmentRow = inst.db.prepare('SELECT enrollment_sha256 FROM authority_enrollments WHERE terrarium_id=?').get(owner.payload.terrariumId);
      const binding = {
        transactionId: proof.transactionId,
        requestDigest: proof.requestDigest,
        event: proof.event,
        installationScopeSha256: proof.installationScopeSha256,
        enrollmentSha256: enrollmentRow.enrollment_sha256,
        epoch: owner.payload.epoch,
        head: owner.authority.readHead()?.headSha256 || null,
        predecessorHead: owner.authority.readHead()?.headSha256 || null,
        ownerProcess: recordProcessOwner(),
        rootIncarnations: owner.payload.rootIncarnations,
        roots: owner.payload.roots,
        journalRoot: owner.payload.journalRoot,
        sessionId: owner.session?.sessionId || null,
        plannedSidecar: proof.planned.toString('base64'),
        predecessorCustody: read(inst.db, 'continuity-current-v1'),
        eventsPreimage: proof.before.bytes?.toString('base64') || null,
        presenceBefore: proof.before.present,
        sidecarPreimage: proof.sidecar,
        recoveryEnabled: [5, 6].includes(owner.payload.contractVersion),
        dbFloor: owner.source.dbLedger.cursor(),
        fileFloor: require('./pilot-recovery-source').journalPrefix(owner.payload.journalRoot, owner.source.fileCohort.cursor()),
        sourceFileState: owner.payload.initialFileState,
        databaseStateHash: require('./pilot-recovery-source').databaseStateHash(owner.source.dbLedger.db),
        originalFence: owner.session ? owner.inst.db.prepare('SELECT * FROM authority_fences WHERE id=1').get() : null
      };
      put(inst.db, PENDING, { phase: 'RESERVE_PREPARED', ...binding }); return null;
    }
    const pending = read(inst.db, PENDING);
    if (proof.phase === 'RESERVED') {
      if (!pending || pending.phase !== 'RESERVE_PREPARED' || pending.transactionId !== proof.transactionId ||
          pending.requestDigest !== proof.requestDigest || proof.sidecar.bytes !== pending.plannedSidecar) throw new Error('Reserve completion is not the planned owned sidecar');
      if (pending.recoveryEnabled) require('./pilot-recovery-source').assertSidecarAllocation(owner.payload.roots, pending, proof.sidecar.bytes);
      inst.db.transaction(() => { put(inst.db, TICKET, { ...pending, sidecar: proof.sidecar, phase: 'RESERVED' }); drop(inst.db, PENDING); }).immediate();
      return ticketFor(owner, proof.transactionId, proof.event, proof.requestDigest, false);
    }
    if (proof.phase === 'PUBLISH_REPLAY') {
      inspect({ cohort: proof.cohort, ticket: proof.ticket });
      if (!prior) return null;
      if (prior.requestDigest !== proof.requestDigest) throw new Error('Publish replay request differs from protected completion');
      validateReservationCustody(inst);
      verifyCompletedReceipt(owner, prior);
      return prior.result;
    }
    const ticket = validateTicketState(owner, proof);
    if (proof.phase === 'PUBLISH_PREPARED') {
      if (pending) pendingError();
      require('./pilot-component-authority-continuity').validateContinuityCustody(inst);
      if (canonicalJson(ticket.sidecar) !== canonicalJson(proof.sidecar)) throw new Error('Owned reservation preimage changed');
      put(inst.db, PENDING, {
        ...ticket,
        reservedSidecarWitness: ticket.sidecarWitness || null,
        phase: 'PUBLISH_PREPARED',
        plannedEvents: proof.planned.toString('base64'),
        clearedSidecar: proof.cleared.toString('base64'),
        immutablePublication: proof.immutablePublication || null,
        eventsPreimage: proof.eventsPreimage,
        presenceBefore: proof.presenceBefore,
        plannedVersion: String(BigInt(ticket.predecessorCustody.version) + 1n),
        ownerProcess: recordProcessOwner()
      }); return null;
    }
    if (!pending || pending.transactionId !== proof.transactionId || pending.requestDigest !== proof.requestDigest) throw new Error('Publication phase lacks protected ownership');
    if (proof.phase === 'NATIVE_VERIFIED') {
      if (pending.phase !== 'PUBLISH_PREPARED' || proof.bytes.toString('base64') !== pending.plannedEvents ||
          proof.sidecar.bytes !== pending.clearedSidecar) throw new Error('Native publication did not establish its protected plan');
      const state = read(inst.db, 'continuity-current-v1');
      const version = String(BigInt(state.version) + 1n);
      const allocation = pending.recoveryEnabled
        ? require('./pilot-recovery-source').assertOriginalAllocation(pending.witness, state.sourcePath, proof.bytes)
        : require('./pilot-component-authority-continuity').anchor(inst, state.sourcePath, version);
      if (allocation.sha256 !== sha256Hex(proof.bytes)) throw new Error('Native reserved allocation bytes differ');
      inst.db.transaction(() => {
        put(inst.db, 'continuity-current-v1', { ...state, version, present: true, allocation, operationId: proof.transactionId,
          publicationDigest: proof.publication.digest });
        put(inst.db, PENDING, { ...pending, phase: 'NATIVE_VERIFIED', publication: proof.publication, sidecar: proof.sidecar });
      }).immediate();
      return null;
    }
    if (proof.phase !== 'COMPLETE' || pending.phase !== 'NATIVE_VERIFIED') throw new Error('Unknown reserved native phase');
    const { publication, sidecar } = require('./pilot-reserved-completion').verifyReservedCompletion(inst, owner.payload, pending);
    inst.db.transaction(() => {
      put(inst.db, STATE, sidecar);
      put(inst.db, COMPLETIONS, [...completions, { transactionId: proof.transactionId, requestDigest: proof.requestDigest,
        event: proof.event, publication, result: proof.result, ...(pending.recoveryEnabled ? { recoveryPlan: pending } : {}) }]);
      drop(inst.db, PENDING); drop(inst.db, TICKET);
    }).immediate();
    require('./pilot-component-authority-continuity').validateContinuityCustody(inst);
    return proof.result;
  }

  function createOperationWriter(operation) {
    const active = require('./pilot-file-cohort').getActiveReservationOperation(operation);
    const owner = ownerFor(active.cohort);
    if (!owner || ![5, 6].includes(owner.payload.contractVersion)) return null;
    return (nativeFs, target, bytes, options) => {
      const current = ownerFor(active.cohort);
      require('./pilot-file-cohort').getActiveReservationOperation(operation);
      const pending = read(current.inst.db, PENDING);
      if (!pending || pending.transactionId !== active.transactionId) throw new Error('Native writer lacks its protected operation');
      const plans = { events: pending.plannedEvents ? Buffer.from(pending.plannedEvents, 'base64') : null,
        sidecar: Buffer.from(pending.phase === 'RESERVE_PREPARED' ? pending.plannedSidecar : pending.clearedSidecar, 'base64') };
      const writer = require('./pilot-file-continuity-writer').createWitnessedDurableWriter({
        authorityRoot: current.inst.authorityRoot, roots: current.payload.roots, transactionId: active.transactionId,
        version: pending.plannedVersion || String(BigInt(pending.predecessorCustody.version) + 1n), plans,
        assertOperation: () => { ownerFor(active.cohort); require('./pilot-file-cohort').getActiveReservationOperation(operation); },
        retain: witness => {
          const latest = read(current.inst.db, PENDING);
          if (!latest || latest.transactionId !== active.transactionId) throw new Error('Witness has no active protected operation');
          const field = witness.role === 'continuity' ? 'witness' : 'sidecarWitness';
          put(current.inst.db, PENDING, { ...latest, [field]: witness });
          put(current.inst.db, witness.role === 'continuity' ? 'continuity-reserved-witness-v1' : 'continuity-reserved-sidecar-witness-v1', witness);
        }
      });
      return writer(nativeFs, target, bytes, options);
    };
  }

  function operationPlan(operation) {
    const active = require('./pilot-file-cohort').getActiveReservationOperation(operation);
    const owner = ownerFor(active.cohort);
    return read(owner.inst.db, PENDING);
  }

  return Object.freeze({ initialize, bind, inspect, advance, readiness, assertIdAvailable, createOperationWriter, operationPlan });
}

function readWitnessAllocation(inst, filePath) {
  const fs = require('fs');
  const isReservations = path.basename(filePath) === 'reservations.json';
  const witness = isReservations
    ? (read(inst.db, 'continuity-reserved-sidecar-witness-v1') || read(inst.db, PENDING)?.sidecarWitness)
    : (read(inst.db, 'continuity-reserved-witness-v1') || read(inst.db, PENDING)?.witness);
  if (!witness || !witness.targetPath || path.resolve(filePath) !== path.resolve(witness.targetPath)) return null;
  if (!witness.linkPath || !fs.existsSync(witness.linkPath) || !fs.existsSync(witness.targetPath)) return null;
  const source = fs.lstatSync(witness.targetPath, { bigint: true });
  const retained = fs.lstatSync(witness.linkPath, { bigint: true });
  if (!source.isFile() || source.nlink < 2n || retained.nlink < 2n ||
      String(source.dev) !== witness.dev || String(source.ino) !== witness.ino ||
      source.dev !== retained.dev || source.ino !== retained.ino) return null;
  const currentHash = require('./pilot-recovery-source').pinnedBytes(witness.targetPath, 2).sha256;
  const operation = read(inst.db, PENDING) || read(inst.db, TICKET);
  if (currentHash !== witness.sha256) return null;
  if (operation) {
    if (witness.transactionId !== operation.transactionId) return null;
  } else {
    const protectedSidecar = isReservations && read(inst.db, STATE);
    if (!protectedSidecar || protectedSidecar.sha256 !== currentHash || !protectedSidecar.present) return null;
  }
  return Object.freeze({ authenticated: true, role: 'continuity-witness', filePath: witness.targetPath, linkPath: witness.linkPath });
}

module.exports = {
  getPendingReservation,
  getActiveTicket,
  validateReservationCustody,
  createReservedAuthorityProtocol,
  readWitnessAllocation
};
