'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { canonicalJson } = require('./db-projection');
const { parseStrict } = require('./core-artifacts');
const { currentProcessIdentity, isKnownDeadOwner } = require('./pilot-component-authority-process');
const { readRecoveryBasis, meta } = require('./pilot-component-recovery-basis');
const sourceProof = require('./pilot-recovery-source');
const { createAuthorityCapabilityRegistry } = require('./pilot-component-authority-caps');
const { executeReservedContinuityPublish, planPublication } = require('./pilot-file-continuity-reserved-execution');
const { createKeeperContinuityService } = require('../../../lib/services/keeper-continuity');
const { createWitnessedDurableWriter } = require('./pilot-file-continuity-writer');
const { executeRecoverySeal } = require('./pilot-component-authority-recovery-seal');
const { listPreparedIntents, writePreparedIntent } = require('./pilot-file-journal');
const PENDING = 'continuity-reserved-pending-v1', TICKET = 'continuity-reserved-ticket-v1';
const COMPLETIONS = 'continuity-reserved-completions-v1', FENCE = 'continuity-recovery-fence-v1';
const STATE = 'continuity-reservation-state-v1';

function put(db, key, value) {
  db.prepare('INSERT INTO authority_meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, canonicalJson(value));
}
function drop(db, key) { db.prepare('DELETE FROM authority_meta WHERE key=?').run(key); }
function ownerIdentity() {
  const owner = currentProcessIdentity();
  return { pid: owner.pid, owner_boot_id: owner.bootId, owner_start_ticks: owner.startTicks };
}

function createRecoveryAuthorityProtocol({ assertAuthorityInstance, createAuthenticatedStateCap,
  acquireComponentSession, rebindComponentEnrollment, releaseComponentSession, openPinnedFixtureAuthority, assertAuthAuthorization }) {
  const scopes = new WeakMap();
  const lock = require('./pilot-component-bootstrap-continuity').createRecoveryLockController();
  const observationLocks = require('./pilot-file-observation-cadence').createRecoveryObservationController();
  function assertScope(scope, expected) {
    const privateScope = scopes.get(scope);
    if (!privateScope || !privateScope.active) throw new Error('Authentic private recovery scope is required');
    privateScope.check();
    for (const key of ['authority', 'session', 'source', 'state', 'authorityRoot']) {
      if (privateScope[key] !== expected[key]) throw new Error('Recovery bootstrap scope binding mismatch');
    }
    return true;
  }

  function openReservedContinuityRecovery(input = {}) {
    const { authorityRoot, trustedPin, expectedTerrariumId, transactionId, expectedHeadSha256, fault = () => {}, authz = null } = input;
    if (typeof authorityRoot !== 'string' || typeof expectedTerrariumId !== 'string' || !trustedPin ||
        !/^[a-zA-Z0-9_-]{1,128}$/.test(transactionId || '') || typeof expectedHeadSha256 !== 'string') {
      throw new Error('Valid pinned authority, transaction and expected C1 head are required');
    }
    const options = Object.freeze({ authorityRoot: path.resolve(authorityRoot), trustedPin: Object.freeze({ ...trustedPin }),
      expectedTerrariumId, transactionId, expectedHeadSha256 });
    const opened = readRecoveryBasis(options);
    const enrollmentIdentity = canonicalJson(opened.enrollRow);
    const tickets = createAuthorityCapabilityRegistry();
    let closed = false;
    // The public generic v5 path must never admit a signed v6 auth reservation. V6 requires a live
    // main-private authenticated auth-recovery authorization scope.
    function assertV6Authorized(basis, action) {
      const v6 = basis.enrollment.contractVersion === 6 ||
        (Array.isArray(basis.enrollment.enabledCohorts) && basis.enrollment.enabledCohorts.includes('auth_outbox'));
      if (v6 && !assertAuthAuthorization) {
        throw Object.assign(new Error('Generic v5 reserved recovery cannot admit a signed v6 auth reservation'), {
          code: 'REFUSED_V6_REQUIRES_AUTH_RECOVERY'
        });
      }
      if (v6) assertAuthAuthorization(authz, basis, action);
    }
    function readBasis() {
      if (closed) throw new Error('Recovery handle is closed');
      const basis = readRecoveryBasis(options);
      if (canonicalJson(basis.enrollRow) !== enrollmentIdentity) throw new Error('Recovery enrollment changed since opening');
      return basis;
    }
    function originalOwner(plan) {
      if (!plan?.ownerProcess || !isKnownDeadOwner(plan.ownerProcess)) {
        throw Object.assign(new Error('Original owner is still alive or unverifiable'), { code: 'OWNER_STILL_ALIVE' });
      }
    }
    function preview() {
      const basis = readBasis();
      const pending = basis.pending?.transactionId === transactionId ? basis.pending : null;
      const ticket = basis.ticket?.transactionId === transactionId ? basis.ticket : null;
      const phase = basis.sealed ? 'COMPLETE' : pending?.phase || (ticket ? 'RESERVED' : basis.completion ? 'COMPLETE' : 'UNKNOWN');
      const dead = Boolean(basis.plan && isKnownDeadOwner(basis.plan.ownerProcess));
      return Object.freeze({ transactionId, status: phase === 'UNKNOWN' ? 'UNKNOWN' : basis.sealed ? 'COMPLETE' : 'RECOVERABLE',
        phase, actionable: dead && phase !== 'UNKNOWN' && !basis.sealed, deadOwner: dead, predecessorHead: expectedHeadSha256,
        headOrdinal: basis.headRow.ordinal, isSealedC2: basis.sealed });
    }
    function assertPlan(basis) {
      if (!basis.plan) throw new Error('No active or planned reservation found to resume for transactionId ' + transactionId);
      originalOwner(basis.plan);
      if ((basis.pending && basis.pending.transactionId !== transactionId) ||
          (basis.ticket && basis.ticket.transactionId !== transactionId)) throw new Error('Unrelated protected operation blocks recovery');
      sourceProof.assertReservedIntents(basis.enrollment.journalRoot, basis.plan);
      sourceProof.validateRecoverySource(basis, basis.plan);
      if (basis.plan.plannedEvents) {
        require('./pilot-file-continuity-reserved-execution').classifyPublication(basis.enrollment.roots, basis.plan);
      } else {
        const sidecar = sourceProof.sidecarState(basis.enrollment.roots);
        if (sidecar.bytes !== basis.plan.plannedSidecar && canonicalJson(sidecar) !== canonicalJson(basis.plan.sidecarPreimage)) {
          throw new Error('Unrelated reservation or sidecar mismatch before recovery ownership');
        }
        if (sidecar.bytes === basis.plan.plannedSidecar) sourceProof.assertSidecarAllocation(basis.enrollment.roots, basis.plan, sidecar.bytes);
        const predecessor = basis.plan.predecessorCustody;
        if (predecessor.present) {
          const allocation = sourceProof.assertOriginalAllocation({ ...predecessor.allocation,
            targetPath: predecessor.sourcePath }, predecessor.sourcePath, Buffer.from(basis.plan.eventsPreimage, 'base64'));
          if (allocation.sha256 !== predecessor.allocation.sha256) throw new Error('Source integrity: reserve predecessor differs');
        } else {
          try { sourceProof.pinnedBytes(predecessor.sourcePath); throw new Error('Source integrity: absent predecessor appeared'); }
          catch (error) { if (error.code !== 'ENOENT') throw error; }
        }
      }
      if (basis.enrollment.enabledCohorts.includes('observation_birth')) {
        const db = new (require('better-sqlite3'))(basis.dbPath, { readonly: true });
        try { require('./pilot-component-authority-birth').validateBirthCustody({ db }, basis.c1Head.birthInventoryDigest); }
        finally { db.close(); }
      }
    }
    async function apply(work, action = 'publish') {
      const before = readBasis();
      assertV6Authorized(before, action);
      assertPlan(before);
      return lock(before.enrollment.roots, async cadence => {
        const publisher = require('./file-journal').acquirePublisherLock(before.enrollment.journalRoot, { requireKnownDeadOwner: true });
        try {
          const files = before.c1Head.sealedFileState.filter(entry => entry.category === 'observations').map(entry => entry.path);
          return await observationLocks({ roots: before.enrollment.roots,
            terrariumId: expectedTerrariumId, observationRelPaths: files, fn: async observationCadence => {
              const basis = readBasis();
              assertV6Authorized(basis, action);
              if (basis.headRow.head_sha256 !== before.headRow.head_sha256) throw new Error('Recovery head changed during ownership acquisition');
              assertPlan(basis);
              const db = require('./pilot-schema').openPilotDatabase({ dbPath: basis.enrollment.dbPath, readonly: true });
              try { sourceProof.assertDatabaseFloor(db, basis); } finally { db.close(); }
              const authority = openPinnedFixtureAuthority({ authorityRoot: options.authorityRoot, trustedPin: options.trustedPin });
              const inst = assertAuthorityInstance(authority);
              if (basis.sealed) {
                try {
                  require('./pilot-reserved-completion').verifyReservedCompletion(inst, basis.enrollment, basis.completion.recoveryPlan);
                  inst.db.transaction(() => {
                    const previous = meta(inst.db, FENCE);
                    if (previous) {
                      if (previous.transactionId !== transactionId || !isKnownDeadOwner(previous)) throw new Error('Unrelated recovery claim blocks C2 cleanup');
                      drop(inst.db, FENCE);
                    }
                  }).immediate();
                  return { head: { headSha256: basis.headRow.head_sha256, ordinal: '2', cutSha256: basis.headRow.cut_sha256 }, ordinal: '2' };
                } finally { authority.close(); }
              }
              const admissionState = createAuthenticatedStateCap({ authorityId: options.trustedPin.authorityId,
                headSha256: basis.headRow.head_sha256, terrariumId: expectedTerrariumId },
              { authorityId: options.trustedPin.authorityId, allocationRecord: basis.allocationRecord });
              const allocationScope = require('./pilot-file-security').admitAuthorityAllocationScope({ authority, enrollmentOrState: admissionState });
              const claim = { ...ownerIdentity(), transactionId, token: crypto.randomUUID() };
              function check() {
                const current = meta(inst.db, FENCE);
                if (!current || canonicalJson(current) !== canonicalJson(claim)) throw new Error('Recovery fence token changed');
                const head = inst.db.prepare('SELECT head_sha256 FROM authority_head WHERE id=1').get();
                if (head.head_sha256 !== basis.headRow.head_sha256) throw new Error('Recovery predecessor head changed');
                if (basis.enrollment.contractVersion === 6) assertV6Authorized(readBasis(), action);
              }
              let claimed = false;
              try {
                inst.db.transaction(() => {
                  const prior = meta(inst.db, FENCE);
                  if (prior && !isKnownDeadOwner(prior)) throw new Error('Concurrent live or unverifiable recovery claimant');
                  put(inst.db, FENCE, claim);
                }).immediate();
                claimed = true;
                check();
                fault('recovery-fence-acquired');
                return await work({ basis, authority, inst, check, cadence, observationCadence, publisher });
              } finally {
                if (claimed) inst.db.transaction(() => {
                  const current = meta(inst.db, FENCE);
                  if (current?.token === claim.token) drop(inst.db, FENCE);
                }).immediate();
                allocationScope.release();
                authority.close();
              }
            } });
        } finally { publisher.release(); }
      });
    }

    function ticketFor(plan) {
      return tickets.createReservationTicketCap({ transactionId, authorityId: options.trustedPin.authorityId }, {
        transactionId, authorityId: options.trustedPin.authorityId, requestDigest: plan.requestDigest });
    }
    function nativeService(ctx, plan, action) {
      const { basis, inst, check } = ctx;
      const writer = createWitnessedDurableWriter({ authorityRoot: basis.resolved, roots: basis.enrollment.roots,
        transactionId, version: plan.plannedVersion || String(BigInt(plan.predecessorCustody.version) + 1n),
        plans: { events: plan.plannedEvents ? Buffer.from(plan.plannedEvents, 'base64') : null,
          sidecar: Buffer.from(action === 'reserve' ? plan.plannedSidecar : plan.clearedSidecar, 'base64') },
        assertOperation: check, retain: witness => {
          check();
          const current = meta(inst.db, PENDING);
          if (!current || current.transactionId !== transactionId) throw new Error('Recovery writer lacks its protected phase');
          const field = witness.role === 'continuity' ? 'witness' : 'sidecarWitness';
          put(inst.db, PENDING, { ...current, [field]: witness });
          put(inst.db, witness.role === 'continuity' ? 'continuity-reserved-witness-v1' : 'continuity-reserved-sidecar-witness-v1', witness);
        } });
      return createKeeperContinuityService({ notesDir: basis.enrollment.roots.N, writeDurable: writer,
        withLock: (requested, work) => {
          check();
          if (requested !== require('./pilot-file-continuity').continuityLockPath(basis.enrollment.roots)) throw new Error('Native recovery lock scope mismatch');
          return work();
        } });
    }
    async function finish(ctx) {
      const { basis, inst, check } = ctx;
      let plan = meta(inst.db, PENDING) || meta(inst.db, TICKET);
      if (!plan) {
        const completed = meta(inst.db, COMPLETIONS).find(entry => entry.transactionId === transactionId);
        require('./pilot-reserved-completion').verifyReservedCompletion(inst, basis.enrollment, completed.recoveryPlan);
        return { status: 'COMPLETE', result: completed.result };
      }
      if (plan.phase === 'RESERVE_PREPARED' || plan.phase === 'RESERVED') {
        const current = sourceProof.sidecarState(basis.enrollment.roots);
        const events = plan.predecessorCustody.present ? sourceProof.pinnedBytes(plan.predecessorCustody.sourcePath, 2) : null;
        if (events && events.sha256 !== plan.predecessorCustody.allocation.sha256 ||
            !events && require('./pilot-file-continuity').readAuthorityPresence(basis.enrollment.roots).present) throw new Error('Source integrity: reserve predecessor events changed');
        const own = current.bytes === plan.plannedSidecar;
        if (own) sourceProof.assertSidecarAllocation(basis.enrollment.roots, plan, current.bytes);
        if (!own && canonicalJson(current) !== canonicalJson(plan.sidecarPreimage)) throw new Error('Unrelated reservation or sidecar mismatch');
        if (plan.phase === 'RESERVED' && !own) throw new Error('Owned reservation was lost');
        if (!own) await nativeService(ctx, plan, 'reserve').reserveEvent(parseStrict(Buffer.from(plan.plannedSidecar, 'base64')).reservations[0]);
        check();
        const verified = sourceProof.sidecarState(basis.enrollment.roots);
        if (verified.bytes !== plan.plannedSidecar) throw new Error('Native reserve did not establish its exact planned sidecar');
        const latest = meta(inst.db, PENDING) || plan;
        sourceProof.assertSidecarAllocation(basis.enrollment.roots, latest, verified.bytes);
        inst.db.transaction(() => { put(inst.db, TICKET, { ...latest, sidecar: verified, phase: 'RESERVED' }); drop(inst.db, PENDING); }).immediate();
        fault('recovery-reserved');
        return { status: 'RESERVED', ticket: ticketFor(latest) };
      }
      const result = await executeReservedContinuityPublish({ roots: basis.enrollment.roots, journalRoot: basis.enrollment.journalRoot,
        incarnations: basis.enrollment.rootIncarnations, event: plan.event, activePlan: plan,
        identity: { transactionId, requestDigest: plan.requestDigest, installationScopeSha256: plan.installationScopeSha256 },
        getPlan: () => { check(); return meta(inst.db, PENDING); },
        nativePublish: async current => {
          check();
          const nativeEvent = parseStrict(Buffer.from(current.plannedEvents, 'base64')).events.find(event => event.event_id === current.event.event_id);
          return nativeService(ctx, current, 'publish').publishReservedEvent(nativeEvent);
        },
        fault: point => { check(); fault(`recovery-${point}`); },
        advance: (phase, proof) => {
          check();
          plan = meta(inst.db, PENDING);
          if (phase === 'NATIVE_VERIFIED') {
            const allocation = sourceProof.assertOriginalAllocation(plan.witness, plan.predecessorCustody.sourcePath, Buffer.from(plan.plannedEvents, 'base64'));
            inst.db.transaction(() => {
              put(inst.db, 'continuity-current-v1', { ...plan.predecessorCustody, present: true,
                version: plan.plannedVersion, allocation, operationId: transactionId, publicationDigest: plan.immutablePublication.digest });
              put(inst.db, PENDING, { ...plan, phase, publication: plan.immutablePublication, sidecar: proof.sidecar });
            }).immediate();
            fault('recovery-native-verified');
          } else if (phase === 'COMPLETE') {
            const verified = require('./pilot-reserved-completion').verifyReservedCompletion(inst, basis.enrollment, plan);
            inst.db.transaction(() => {
              put(inst.db, STATE, verified.sidecar);
              const receipts = meta(inst.db, COMPLETIONS);
              if (receipts.some(entry => entry.transactionId === transactionId)) throw new Error('Recovery completion already exists');
              put(inst.db, COMPLETIONS, [...receipts, { transactionId, requestDigest: plan.requestDigest, event: plan.event,
                publication: verified.publication, result: proof.result, recoveryPlan: plan }]);
              drop(inst.db, PENDING); drop(inst.db, TICKET);
            }).immediate();
          } else throw new Error('Recovery may not invent a native preparation phase');
        } });
      return { status: 'COMPLETE', result };
    }
    async function resume({ apply: write = false } = {}) {
      if (!write) return preview();
      return apply(finish);
    }
    async function publish({ ticket, apply: write = false } = {}) {
      if (!write) return preview();
      const record = tickets.assertReservationTicketCap(ticket);
      if (record.transactionId !== transactionId || record.authorityId !== options.trustedPin.authorityId) throw new Error('Foreign restricted ticket');
      return apply(async ctx => {
        const active = meta(ctx.inst.db, TICKET);
        if (!active || active.requestDigest !== record.requestDigest || active.phase !== 'RESERVED') throw new Error('Restricted ticket is stale');
        const sidecar = sourceProof.sidecarState(ctx.basis.enrollment.roots);
        if (sidecar.bytes !== active.plannedSidecar) throw new Error('Unrelated reservation or sidecar mismatch');
        sourceProof.assertSidecarAllocation(ctx.basis.enrollment.roots, active, sidecar.bytes);
        const before = require('./pilot-file-continuity').readAuthorityPresence(ctx.basis.enrollment.roots);
        const fields = planPublication({ roots: ctx.basis.enrollment.roots, journalRoot: ctx.basis.enrollment.journalRoot,
          incarnations: ctx.basis.enrollment.rootIncarnations, event: active.event,
          identity: { transactionId, requestDigest: active.requestDigest, installationScopeSha256: active.installationScopeSha256 }, before, sidecar });
        ctx.check();
        put(ctx.inst.db, PENDING, { ...active, ...fields, reservedSidecarWitness: active.sidecarWitness,
          phase: 'PUBLISH_PREPARED', plannedVersion: String(BigInt(active.predecessorCustody.version) + 1n) });
        drop(ctx.inst.db, TICKET);
        writePreparedIntent(path.join(active.journalRoot, 'intents'), transactionId, { transactionId, kind: 'continuity_reserved_publish', root: 'N',
          path: 'keeper-continuity/events.json', state: 'PREPARED', requestDigest: active.requestDigest });
        return finish(ctx);
      });
    }
    async function seal({ ownedStagingRoot, apply: write = false } = {}) {
      const basis = readBasis();
      if (!basis.completion || basis.pending || basis.ticket) throw new Error('Cannot seal C2: operation is not COMPLETE');
      if (basis.sealed) return write ? apply(() => { throw new Error('Sealed cleanup must not create a successor'); }, 'seal') :
        { head: { headSha256: basis.headRow.head_sha256, ordinal: '2', cutSha256: basis.headRow.cut_sha256 }, ordinal: '2' };
      if (!write) return { readyToSeal: true };
      return apply(ctx => executeRecoverySeal({ ctx, ownedStagingRoot, createAuthenticatedStateCap,
        acquireComponentSession, rebindComponentEnrollment, releaseComponentSession,
        authorize: expected => {
          const scope = Object.freeze({ kind: 'restricted-owned-tail' });
          scopes.set(scope, { ...expected, active: true, check: ctx.check });
          return { scope, release: () => scopes.delete(scope) };
        }, fault }), 'seal');
    }
    return Object.freeze({ preview, resume, publish, seal, close: () => { closed = true; } });
  }
  return Object.freeze({ openReservedContinuityRecovery, assertScope });
}

module.exports = { createRecoveryAuthorityProtocol };
