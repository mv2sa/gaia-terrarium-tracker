'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const { performance } = require('node:perf_hooks');
const { trustedDirectory, writeExclusivePrivateFile } = require('../../delivery/admin-store-private');
const { acquireHeavyRunLease, assertHeavyRunAdmission, observeQualificationAdmission,
  candidateInodeEstimate } = require('../resource-readiness');
const { git, observeCommittedCandidate } = require('../candidate-inputs');
const { validateScratchParent } = require('../candidate-snapshot');
const { ensureFullGate } = require('../full-gate');
const { gateStatus } = require('../gate-status');
const { readOnlyReceiptStore, reusableReceipt } = require('../gate-receipt');
const { ALL_STAGE_COMMANDS, commandIdentity } = require('../command-manifest');
const { projectPin } = require('../ae03/runner');
const { assertPortsAvailable } = require('./ports');
const { createSlotRegistry } = require('./slot-binding');
const { createSlotContainment, containmentIdentity, assertSlotEmpty, removeSlotContainment } = require('./slot-containment');
const { identity } = require('../delivery-supervision');
const { assertCoordinatorHost } = require('./host-custody');

const NOT_STARTED = Object.freeze({ outcome: 'not-started', cleanup: 'confirmed', nativeRunId: null });
const UNKNOWN = Object.freeze({ outcome: 'unknown', cleanup: 'unknown', nativeRunId: null });
const FINAL_BASE_PROOF_MS = 15000;
const manifest = ALL_STAGE_COMMANDS.map(commandIdentity);

function sameDirectory(expected, actual) {
  return actual.dev === expected.dev && actual.ino === expected.ino;
}

function checkoutIdentity(cwd, expectedCommon) {
  const checkout = trustedDirectory(cwd, { privateMode: true });
  const read = args => git(cwd, args, { noLazyFetch: true }).trim();
  const common = read(['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const directory = read(['rev-parse', '--absolute-git-dir']);
  if (common !== expectedCommon || directory === common || read(['rev-parse', '--show-toplevel']) !== cwd) {
    throw new Error('AE05_REQUIRES_LINKED_WORKTREE');
  }
  return { checkout, directory, gitDir: trustedDirectory(directory) };
}

function reservationFits(candidate, cwd, requiredBytes, requiredInodes) {
  const dependencyBytes = candidate.accounting?.depBytes ??
    candidate.accounting?.dependencies?.bytes ?? candidate.accounting?.bytes;
  if (!Number.isSafeInteger(dependencyBytes) || dependencyBytes < 0 || !Number.isSafeInteger(requiredBytes) ||
      !Number.isSafeInteger(requiredInodes) || requiredInodes < candidateInodeEstimate(candidate).requiredInodes) return false;
  const bytes = candidate.entries.reduce((total, entry) => total + fs.lstatSync(path.join(cwd, entry.path)).size, dependencyBytes);
  return Number.isSafeInteger(bytes) && requiredBytes >= bytes;
}

async function confirmPinnedBase(request, confirmCandidate) {
  return await confirmCandidate() === true &&
    git(request.cwd, ['rev-parse', '--verify', 'origin/master^{commit}'], { noLazyFetch: true }).trim() ===
      request.candidate.comparisonBase;
}

function detectRun(cwd, result, priorRunId, boot) {
  const gate = gateStatus({ cwd });
  if (gate.ownerLiveness !== 'none' || gate.cleanupUnknown !== false || gate.terminal !== true ||
      !gate.run?.runId || gate.run.runId === priorRunId) return UNKNOWN;
  const nativeRunId = gate.run.runId;
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(nativeRunId)) return UNKNOWN;
  const receipt = readOnlyReceiptStore(cwd).read();
  if (result.success && !result.reused && result.runId === gate.run.runId && receipt?.runId === gate.run.runId &&
      reusableReceipt(receipt, result.verifiedCandidate, { now: Date.now(), boot, commands: manifest })) {
    return { outcome: 'passed', cleanup: 'confirmed', nativeRunId };
  }
  if (!result.success && !receipt && gate.failureSummary?.runId === gate.run.runId &&
      gate.failureSummary.cleanupCertain && ['failed', 'aborted'].includes(gate.run.status)) {
    return { outcome: gate.run.status === 'aborted' ? 'cancelled' : 'failed', cleanup: 'confirmed', nativeRunId };
  }
  return UNKNOWN;
}

// The caller is the trusted local coordinator, not the Dagu transport. It must
// consume exact grants and provide fresh live-base and pressure checks first.
function openLeaseWindow({ directory, cgroupParent, commonDirectory, hostView, boot, verifyDispatcher, capacity = 1 }) {
  assertCoordinatorHost(hostView, boot);
  if (typeof verifyDispatcher !== 'function') throw new Error('AE05_DAGU_OWNER_UNKNOWN');
  verifyDispatcher();
  trustedDirectory(commonDirectory);
  const anchor = trustedDirectory(directory, { privateMode: true });
  if (![1, 2].includes(capacity) || fs.readdirSync(directory).length !== 0) throw new Error('AE05_WINDOW_NOT_PRISTINE');
  assertCoordinatorHost(hostView, boot);
  const release = acquireHeavyRunLease();
  try {
    writeExclusivePrivateFile(path.join(directory, 'window.json'), JSON.stringify({ boot, hostView, owner: identity(process.pid), capacity }));
  } catch (error) {
    // No registry, ingress or worker can exist until this function returns.
    // Release only through the same stock lease capability; never clear a path.
    assertCoordinatorHost(hostView, boot);
    release();
    throw error;
  }
  const registry = createSlotRegistry(release.admission);
  const active = new Map();
  let blocked = false;
  let closed = false;
  function assertWindow() {
    assertCoordinatorHost(hostView, boot);
    assertHeavyRunAdmission(release.admission);
    if (!sameDirectory(anchor, trustedDirectory(directory, { privateMode: true }))) {
      throw new Error('AE05_WINDOW_IDENTITY_CHANGED');
    }
  }
  async function run(request, slot, { signal, confirmCandidate, requiredBytes, requiredInodes,
    beforeHeavyWork, onExecution } = {}) {
    if (blocked || closed || active.has(slot) || !Number.isInteger(slot) || slot < 1 || slot > capacity) return UNKNOWN;
    if (!/^[a-f0-9]{32}$/.test(request?.id || '') || !Number.isSafeInteger(request.expiresAt) ||
        !Number.isSafeInteger(request.runtimeMs) || request.runtimeMs < 3600000 || request.runtimeMs > 86400000) return NOT_STARTED;
    const owner = checkoutIdentity(request.cwd, commonDirectory);
    const scratch = trustedDirectory(request.scratchParent, { privateMode: true });
    for (const current of active.values()) {
      if (sameDirectory(owner.gitDir, current.gitDir) || sameDirectory(scratch, current.scratch)) return NOT_STARTED;
    }
    active.set(slot, { ...owner, scratch });
    let timer, binding, containment, scratchParent, scratchIdentity;
    try {
      try { await assertPortsAvailable(slot); } catch (_) { return NOT_STARTED; }
      assertWindow();
      if (blocked || signal?.aborted || Date.now() >= request.expiresAt) return NOT_STARTED;
      const observed = observeCommittedCandidate({ cwd: request.cwd, env: {} });
      if (!isDeepStrictEqual(projectPin(observed), request.candidate) ||
          !reservationFits(observed, request.cwd, requiredBytes, requiredInodes) ||
          typeof confirmCandidate !== 'function' || typeof beforeHeavyWork !== 'function') return NOT_STARTED;
      validateScratchParent(request.scratchParent, { cwd: request.cwd, candidate: observed });
      if (!sameDirectory(scratch, trustedDirectory(request.scratchParent, { privateMode: true }))) {
        throw new Error('AE05_SCRATCH_CHANGED');
      }
      scratchParent = fs.mkdtempSync(path.join(request.scratchParent, 'ae05-slot-'));
      scratchIdentity = trustedDirectory(scratchParent, { privateMode: true });
      containment = createSlotContainment(cgroupParent, slot);
      const leasePath = path.join(directory, `slot-${slot}.lease`);
      binding = registry.bind({ slot, cwd: request.cwd, scratchParent,
        leasePath, containment });
      writeExclusivePrivateFile(path.join(directory, `claim-${request.id}.json`), JSON.stringify({
        boot, id: request.id, slot, leasePath, gitDir: owner.directory,
        scratch: { directory: scratchParent, dev: scratchIdentity.dev, ino: scratchIdentity.ino },
        containment: containmentIdentity(containment), candidate: request.candidate,
      }));
      const prior = gateStatus({ cwd: request.cwd });
      if (prior.ownerLiveness !== 'none' || prior.cleanupUnknown !== false) throw new Error('AE05_NATIVE_NOT_READY');
      const controller = new AbortController();
      timer = setTimeout(() => controller.abort(), request.runtimeMs);
      const runSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
      const assertLaunchCustody = () => {
        assertWindow();
        verifyDispatcher();
        assertSlotEmpty(containment);
        if (blocked || observeQualificationAdmission(binding).lease !== 'owned-by-this-run') {
          throw new Error('AE05_SLOT_ADMISSION_CHANGED');
        }
      };
      const result = await ensureFullGate({ cwd: request.cwd, scratchParent, force: true, qualificationSlot: binding,
        signal: runSignal, env: {},
        onExecution,
        async beforeHeavyWork(stage) {
          assertLaunchCustody();
          let confirmedSince = null;
          const confirmLaunch = async () => {
            const started = performance.now();
            if (!await confirmPinnedBase(request, confirmCandidate)) return false;
            assertLaunchCustody();
            confirmedSince = started;
            return true;
          };
          await beforeHeavyWork(stage, stage === 'run' ? { signal: runSignal, confirmLaunch } : { signal: runSignal });
          assertWindow();
          verifyDispatcher();
          if (stage === 'run' && (confirmedSince === null || performance.now() - confirmedSince >= FINAL_BASE_PROOF_MS ||
              runSignal.aborted || Date.now() >= request.expiresAt)) {
            throw new Error('AE05_LAUNCH_BASE_PROOF_STALE');
          }
        },
        async validateCandidate(candidate) {
          assertWindow();
          const current = checkoutIdentity(request.cwd, commonDirectory);
          if (!candidate.ordinary ||
              !sameDirectory(owner.checkout, current.checkout) || !sameDirectory(owner.gitDir, current.gitDir) ||
              !isDeepStrictEqual(projectPin({ ...candidate, ...candidate.ordinary }), request.candidate) ||
              !await confirmPinnedBase(request, confirmCandidate) || Date.now() >= request.expiresAt) {
            throw new Error('AE05_EXACT_CANDIDATE_CHANGED');
          }
          assertWindow();
        },
      });
      assertWindow();
      assertSlotEmpty(containment);
      if (result.cleanupUnknown || observeQualificationAdmission(binding).lease !== 'none') {
        throw new Error('AE05_NATIVE_CLEANUP_UNCONFIRMED');
      }
      let terminal = detectRun(request.cwd, result, prior.run?.runId, boot);
      if (terminal.cleanup !== 'confirmed' || !sameDirectory(scratchIdentity, trustedDirectory(scratchParent, { privateMode: true }))) {
        throw new Error('AE05_NATIVE_EVIDENCE_UNCONFIRMED');
      }
      const current = checkoutIdentity(request.cwd, commonDirectory);
      if (!sameDirectory(owner.checkout, current.checkout) || !sameDirectory(owner.gitDir, current.gitDir)) {
        throw new Error('AE05_CANDIDATE_CUSTODY_CHANGED');
      }
      let pinDrift = false;
      if (terminal.outcome === 'passed') {
        try {
          const settledPin = projectPin(observeCommittedCandidate({ cwd: request.cwd, env: {} }));
          pinDrift = !isDeepStrictEqual(settledPin, request.candidate);
        } catch (_) { pinDrift = true; }
        if (pinDrift) terminal = { ...terminal, outcome: 'failed' };
      }
      assertWindow();
      fs.rmdirSync(scratchParent);
      removeSlotContainment(containment);
      registry.settled(binding);
      writeExclusivePrivateFile(path.join(directory, `settled-${request.id}.json`), JSON.stringify({ ...terminal, pinDrift }));
      return terminal;
    } catch {
      // No absence-based recovery. Even a failed removal can strand custody.
      blocked = true;
      return UNKNOWN;
    } finally {
      clearTimeout(timer);
      if (!blocked) active.delete(slot);
    }
  }
  function close() {
    if (blocked || active.size || closed) throw new Error('AE05_WINDOW_RETAINED');
    assertWindow();
    release();
    closed = true;
  }
  return { run, close };
}

module.exports = { openLeaseWindow };
