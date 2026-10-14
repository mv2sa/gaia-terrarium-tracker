'use strict';

// BW-C20:F continuity-enabled bootstrap/handoff cadence.
//
// The ordinary synchronous bootstrap/handoff paths must never process a
// continuity-enabled enrollment. This module provides the explicit async wrappers
// that first acquire the REAL installation mutation lock
// (<N>/keeper-continuity/events.json.mutation-lock) and then run the synchronous
// component core inside that guard. The cadence is an opaque private capability
// (WeakMap issuer) — there is no caller lock flag.

const fs = require('fs');
const { withFileMutationLock } = require('../../../lib/fs-mutation-lock');
const path = require('path');
const { getVerifiedCutSourceBinding } = require('./pilot-component-verify');
const { continuityLockPath } = require('./pilot-file-continuity');

const CADENCES = new WeakMap();
const ACTIVE_CADENCES = new WeakSet();
const ACTIVE_LOCKS = new Map();
const ACTIVE_SCOPES = new Map();

function refuse(message, code = 'UNSUPPORTED_NATIVE_SOURCE', reason = 'FORGED_SOURCE_CONTEXT') {
  const err = new Error(message);
  err.code = code;
  err.reason = reason;
  throw err;
}

function pinCareContinuityLock(lockPath) {
  const stat = fs.lstatSync(lockPath, { bigint: true });
  const ownerPath = path.join(lockPath, 'owner.json');
  const ownerStat = fs.lstatSync(ownerPath, { bigint: true });
  const ownerBytes = fs.readFileSync(ownerPath);
  const owner = require('./core-artifacts').parseStrict(ownerBytes);
  const identity = require('./pilot-component-authority-process').currentProcessIdentity();
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== BigInt(process.getuid()) ||
      (stat.mode & 0o077n) !== 0n || !ownerStat.isFile() || ownerStat.isSymbolicLink() ||
      ownerStat.uid !== BigInt(process.getuid()) || (ownerStat.mode & 0o077n) !== 0n || ownerStat.nlink !== 1n ||
      owner.pid !== process.pid || owner.boot_id !== identity.bootId || owner.start_ticks !== identity.startTicks) {
    refuse('Native care-continuity installation owner is not the current pinned owner');
  }
  return Object.freeze({ directory: { dev: String(stat.dev), ino: String(stat.ino) },
    owner: { dev: String(ownerStat.dev), ino: String(ownerStat.ino) }, bytes: Buffer.from(ownerBytes),
    identity: { pid: owner.pid, bootId: owner.boot_id, startTicks: owner.start_ticks } });
}

function assertCareContinuityLockPin(lockPath, pin) {
  try {
    const stat = fs.lstatSync(lockPath, { bigint: true });
    const ownerPath = path.join(lockPath, 'owner.json');
    const ownerStat = fs.lstatSync(ownerPath, { bigint: true });
    const ownerBytes = fs.readFileSync(ownerPath);
    const owner = require('./core-artifacts').parseStrict(ownerBytes);
    const identity = require('./pilot-component-authority-process').currentProcessIdentity();
    if (!stat.isDirectory() || stat.isSymbolicLink() || String(stat.dev) !== pin.directory.dev ||
        String(stat.ino) !== pin.directory.ino || !ownerStat.isFile() || ownerStat.isSymbolicLink() ||
        String(ownerStat.dev) !== pin.owner.dev || String(ownerStat.ino) !== pin.owner.ino ||
        !ownerBytes.equals(pin.bytes) || owner.pid !== pin.identity.pid || owner.boot_id !== pin.identity.bootId ||
        owner.start_ticks !== pin.identity.startTicks || identity.pid !== pin.identity.pid ||
        identity.bootId !== pin.identity.bootId || identity.startTicks !== pin.identity.startTicks) {
      refuse('Native care-continuity installation pin changed');
    }
  } catch (error) {
    if (error.code === 'UNSUPPORTED_NATIVE_SOURCE') throw error;
    refuse('Native care-continuity installation pin is unavailable');
  }
}

function assertContinuityCadence(cadence, roots = null) {
  if (!cadence || typeof cadence !== 'object' || !CADENCES.has(cadence) || !ACTIVE_CADENCES.has(cadence)) {
    refuse('Continuity operation requires an actual installation-lock cadence');
  }
  const binding = CADENCES.get(cadence);
  if (binding.assertTicket) binding.assertTicket();
  if (binding.installationPin) assertCareContinuityLockPin(binding.lockPath, binding.installationPin);
  if (roots && continuityLockPath(roots) !== binding.lockPath) refuse('Installation-lock cadence belongs to another source');
  return binding.cohort && binding.ticket ? true : binding;
}

async function withCareContinuityLockImpl(roots, operation, { cohort, ticket } = {}) {
  if (typeof operation !== 'function' || !cohort) {
    refuse('Native care-continuity cadence requires the exact cohort ticket');
  }
  const cohortBinding = require('./pilot-file-cohort').validateEnrolledPilotCohort(cohort);
  if (!cohortBinding.careContinuityEnabled || path.resolve(cohortBinding.roots.N) !== path.resolve(roots?.N || '')) {
    refuse('Native care-continuity cadence belongs to another signed cohort');
  }
  const ticketKind = ticket?.kind;
  if (!ticket || !['writer', 'read'].includes(ticketKind)) {
    refuse('Native care-continuity cadence requires a genuine FIFO ticket');
  }
  const assertTicket = () => require('./pilot-file-cohort').assertCohortTicket(cohort, ticket, ticketKind);
  assertTicket();
  const lockPath = continuityLockPath(cohortBinding.roots);
  const activeToken = ACTIVE_LOCKS.get(lockPath);
  const activeCadence = activeToken && ACTIVE_SCOPES.get(activeToken);
  if (activeCadence) {
    const active = CADENCES.get(activeCadence);
    assertContinuityCadence(activeCadence, cohortBinding.roots);
    if (active.cohort !== cohort || active.ticket !== ticket || active.ticketKind !== ticketKind) {
      refuse('Native care-continuity cadence ticket mismatch');
    }
    assertTicket();
    return operation(activeCadence);
  }
  const myToken = Symbol(`care-continuity-scope-${cohortBinding.roots.N}`);
  return require('./pilot-care-continuity-lock').createCareContinuityLock().withLock(lockPath, async () => {
    assertTicket();
    const installationPin = pinCareContinuityLock(lockPath);
    const cadence = Object.freeze({ kind: 'pilot-continuity-cadence', lockPath, scopeToken: myToken });
    CADENCES.set(cadence, Object.freeze({ lockPath, scopeToken: myToken, cohort, ticket, ticketKind,
      assertTicket, installationPin }));
    ACTIVE_CADENCES.add(cadence);
    ACTIVE_LOCKS.set(lockPath, myToken);
    ACTIVE_SCOPES.set(myToken, cadence);
    try {
      assertContinuityCadence(cadence, cohortBinding.roots);
      return await operation(cadence);
    } finally {
      ACTIVE_LOCKS.delete(lockPath);
      ACTIVE_SCOPES.delete(myToken);
      ACTIVE_CADENCES.delete(cadence);
    }
  });
}

function createCareContinuityInvocationChannel() {
  const invocations = new WeakMap();
  function createInvocation({ roots, cohort, ticket, operation } = {}) {
    if (!roots || !cohort || !ticket || typeof operation !== 'function') {
      refuse('Native care-continuity invocation channel requires an owned operation');
    }
    const invocation = Object.freeze({ kind: 'care-continuity-invocation' });
    invocations.set(invocation, Object.freeze({ roots, cohort, ticket, operation }));
    return invocation;
  }
  async function executeInvocation(invocation) {
    const record = invocation && invocations.get(invocation);
    if (!record) refuse('Care-continuity invocation is absent, foreign or consumed');
    invocations.delete(invocation);
    return withCareContinuityLockImpl(record.roots, cadence => record.operation(cadence), {
      cohort: record.cohort, ticket: record.ticket
    });
  }
  return Object.freeze({ createInvocation, executeInvocation });
}

async function lockedOperation(roots, operation, { scopeToken = null } = {}) {
  const lockPath = continuityLockPath(roots);
  if (scopeToken && ACTIVE_LOCKS.get(lockPath) === scopeToken && ACTIVE_SCOPES.has(scopeToken)) {
    return operation(ACTIVE_SCOPES.get(scopeToken));
  }
  const myToken = Symbol(`continuity-scope-${roots.N}`);
  return withFileMutationLock(lockPath, async () => {
    const cadence = Object.freeze({ kind: 'pilot-continuity-cadence', lockPath, scopeToken: myToken });
    CADENCES.set(cadence, Object.freeze({ lockPath, scopeToken: myToken }));
    ACTIVE_CADENCES.add(cadence);
    ACTIVE_LOCKS.set(lockPath, myToken);
    ACTIVE_SCOPES.set(myToken, cadence);
    try { return await operation(cadence); }
    finally {
      ACTIVE_LOCKS.delete(lockPath);
      ACTIVE_SCOPES.delete(myToken);
      ACTIVE_CADENCES.delete(cadence);
    }
  });
}

function createRecoveryLockController() {
 return async function withRecoveryLockScope(roots, operation) {
  const lockPath = continuityLockPath(roots);
  const { currentProcessIdentity, isKnownDeadOwner } = require('./pilot-component-authority-process');
  const current = currentProcessIdentity();
  const options = { startupRecovery: true,
    ownerPayload: { pid: current.pid, start_ticks: current.startTicks, boot_id: current.bootId },
    isOwnerAlive: owner => !isKnownDeadOwner({ pid: owner.pid,
      owner_start_ticks: owner.start_ticks, owner_boot_id: owner.boot_id }) };
  try {
    const raw = require('fs').readFileSync(require('path').join(lockPath, 'owner.json'));
    const owner = require('./core-artifacts').parseStrict(raw);
    if (options.isOwnerAlive(owner)) throw Object.assign(new Error('Live or unverifiable installation owner cannot be reclaimed'), { code: 'FILE_LOCK_BUSY' });
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const myToken = Symbol(`continuity-scope-${roots.N}`);
  return withFileMutationLock(lockPath, async () => {
    const cadence = Object.freeze({ kind: 'pilot-continuity-cadence', lockPath, scopeToken: myToken });
    CADENCES.set(cadence, Object.freeze({ lockPath, scopeToken: myToken }));
    ACTIVE_CADENCES.add(cadence);
    ACTIVE_LOCKS.set(lockPath, myToken);
    ACTIVE_SCOPES.set(myToken, cadence);
    try { return await operation(cadence); }
    finally {
      ACTIVE_LOCKS.delete(lockPath);
      ACTIVE_SCOPES.delete(myToken);
      ACTIVE_CADENCES.delete(cadence);
    }
  }, options);
 };
}

function assertContinuityLockHeld(roots) {
  const lockPath = continuityLockPath(roots);
  const token = ACTIVE_LOCKS.get(lockPath);
  const cadence = token && ACTIVE_SCOPES.get(token);
  assertContinuityCadence(cadence, roots);
}

function signedContinuityDeclared(payload) {
  return Boolean(payload && Array.isArray(payload.enabledCohorts) &&
    payload.enabledCohorts.includes('continuity_merge'));
}

function assertLegacyContinuityCohort(cohort) {
  const binding = cohort && require('./pilot-file-cohort').getEnrolledPilotCohort(cohort);
  if (binding?.careContinuityEnabled === true) {
    refuse('Care-continuity v10 requires the joint care bootstrap and operation channel',
      'CARE_AUTHORITY_REFUSED', 'JOINT_CARE_CONTINUITY_ENTRY_REQUIRED');
  }
}

async function bootstrapContinuityComponent({ authorityRoot, trustedPin, expectedTerrariumId, fault = () => {} } = {}) {
  const {
    openPinnedFixtureAuthority,
    readAuthenticatedComponentState,
    readAuthenticatedProof
  } = require('./pilot-component-authority');
  const authority = openPinnedFixtureAuthority({ authorityRoot, trustedPin });
  try {
    const state = readAuthenticatedComponentState({ authority, expectedTerrariumId });
    require('./pilot-component-authority').validateSourceAllocations({ authority, enrollmentOrState: state });
    const proof = readAuthenticatedProof({ authority, expectedTerrariumId });
    if (!signedContinuityDeclared(proof.signedEnrollment.payload)) {
      refuse('Signed enrollment does not declare continuity; ordinary bootstrap is not continuity-qualified');
    }
    if (proof.signedEnrollment.payload?.contractVersion === 10 &&
        require('./pilot-care-continuity-contract').isCareContinuityEnrollment(proof.signedEnrollment.payload)) {
      refuse('Care-continuity v10 requires the joint care bootstrap',
        'CARE_AUTHORITY_REFUSED', 'JOINT_CARE_CONTINUITY_ENTRY_REQUIRED');
    }
    // Real installation lock acquired BEFORE the synchronous internal SQL snapshot
    // and authority CAS. The core never awaits while holding that snapshot.
    return await lockedOperation(state.roots, cadence => {
      const { bootstrapColdComponent } = require('./pilot-component-bootstrap');
      return bootstrapColdComponent({ authorityRoot, trustedPin, expectedTerrariumId, continuity: cadence, fault });
    });
  } finally {
    try { authority.close(); } catch (_) {}
  }
}

async function commitContinuityHandoff(args = {}) {
  assertLegacyContinuityCohort(args.source?.fileCohort);
  const binding = getVerifiedCutSourceBinding(args.verifiedCut);
  assertLegacyContinuityCohort(binding?.fileCohort);
  if (!binding || !binding.roots) {
    refuse('Continuity handoff requires a verified cut with an installation source binding', 'UNSUPPORTED_NATIVE_SOURCE', 'MISSING_CONTINUITY_BINDING');
  }
  const scopeToken = args.continuity?.scopeToken || null;
  return lockedOperation(binding.roots, cadence => {
    const { commitComponentHandoff } = require('./pilot-component-authority');
    return commitComponentHandoff({ ...args, continuity: cadence });
  }, { scopeToken });
}

async function captureContinuitySeed(args) {
  assertLegacyContinuityCohort(args.source?.fileCohort);
  require('./pilot-context').validatePilotContext(args.fileContext, 'file', args.source?.fileCohort);
  const scopeToken = args.continuity?.scopeToken || null;
  return lockedOperation(args.fileContext.roots, cadence =>
    require('./pilot-component-seed').captureTrustedSeed({ ...args, continuity: cadence }),
    { scopeToken });
}

async function enrollContinuitySources(args) {
  assertLegacyContinuityCohort(args.source?.fileCohort);
  require('./pilot-context').validatePilotContext(args.fileContext, 'file', args.source?.fileCohort);
  const scopeToken = args.continuity?.scopeToken || null;
  return lockedOperation(args.fileContext.roots, cadence =>
    require('./pilot-component-authority').enrollComponentSources({ ...args, continuity: cadence }),
    { scopeToken });
}

async function stageContinuityDelta(args) {
  assertLegacyContinuityCohort(args.source?.fileCohort);
  require('./pilot-context').validatePilotContext(args.fileContext, 'file', args.source?.fileCohort);
  const scopeToken = args.continuity?.scopeToken || null;
  return lockedOperation(args.fileContext.roots, cadence =>
    require('./pilot-component-stage').stageComponentDelta({ ...args, continuity: cadence }),
    { scopeToken });
}

async function captureContinuityInventory({ fileContext, cohort }) {
  assertLegacyContinuityCohort(cohort);
  require('./pilot-component-authority').assertReservedWriterReady(cohort);
  const binding = require('./pilot-context').validatePilotContext(fileContext, 'file', cohort);
  return lockedOperation(binding.roots, () => require('./pilot-component-seed-files').captureSeedFiles(binding));
}

async function bridgeContinuityCut(args) {
  assertLegacyContinuityCohort(args.source?.fileCohort);
  require('./pilot-component-authority').assertReservedWriterReady(args.source?.fileCohort);
  const binding = getVerifiedCutSourceBinding(args.verifiedCut);
  if (!binding || binding.fileCohort !== args.source?.fileCohort || binding.dbLedger !== args.source?.dbLedger) {
    refuse('Continuity oracle requires genuine captured source instances');
  }
  return lockedOperation(binding.roots, () => {
    const result = require('./pilot-comparison-bridge').bridgeCutDeltaToControl(args);
    result.controlView.oracleSnapshot = require('./pilot-control-oracle').freezePilotControlSourceOracle({
      db: binding.dbLedger.db, dbPath: binding.dbPath, roots: binding.roots,
      registry: binding.fileCohort.registry, journalRoot: binding.journalRoot,
      seal: result.controlView.seal, materialize: false
    });
    result.controlView.cutOrdinal = Number(args.verifiedCut.ordinal);
    return result;
  });
}

module.exports = {
  bootstrapContinuityComponent,
  commitContinuityHandoff,
  captureContinuitySeed,
  enrollContinuitySources,
  stageContinuityDelta,
  captureContinuityInventory,
  bridgeContinuityCut,
  assertContinuityCadence,
  createCareContinuityInvocationChannel,
  assertContinuityLockHeld,
  signedContinuityDeclared,
  lockedOperation,
  createRecoveryLockController
};
