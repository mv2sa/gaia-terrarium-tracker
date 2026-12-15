'use strict';

const fs = require('fs');
const path = require('path');
const { canonicalBytes, parsePlan } = require('../scripts/delivery/source-push-recovery-policy');
const { privateFileIdentity } = require('../scripts/delivery/cli-inputs');
const { verifyInstalledRepositoryHook } = require('../scripts/delivery/source-hook');
const { createSourcePushRecoveryOrchestrationFixture } = require('./helpers/source-push-recovery-orchestration-fixture');

let fixtures = [];
function fixture(options) {
  const value = createSourcePushRecoveryOrchestrationFixture(options);
  fixtures.push(value);
  return value;
}
const APPROVAL_DELAY_MS = 2 * 60 * 60 * 1000;
const CAPTURE_COST_MS = 30 * 1000;
function remoteFenceCounts(requests, repo, branch) {
  const prefix = `repos/${repo}`;
  const base = `${prefix}/git/ref/heads/master`;
  const destination = `${prefix}/git/ref/heads/${encodeURIComponent(branch)}`;
  return { user: requests.filter(endpoint => endpoint === 'user').length,
    repository: requests.filter(endpoint => endpoint === prefix).length,
    base: requests.filter(endpoint => endpoint === base).length,
    destination: requests.filter(endpoint => endpoint === destination).length };
}
function assertRecoveryCaptureBudget(summary) {
  const passes = summary.approvalExpiredAtStop === false && summary.intentReached === true &&
    summary.capturesAtMostOnePerPrecheck === true && summary.asyncFencesPreserved === true;
  if (passes) return;
  const cause = summary.approvalExpiredAtStop && !summary.intentReached
    ? 'approval-expired-before-intent' : 'capture-budget-contract';
  const diagnostic = { cause, approvalExpiredAtStop: summary.approvalExpiredAtStop,
    fakeNowAtStop: summary.fakeNowAtStop, planExpiresAt: summary.planExpiresAt,
    intentReached: summary.intentReached, fullCaptures: summary.fullCaptures,
    prechecks: summary.prechecks, capturesAtMostOnePerPrecheck: summary.capturesAtMostOnePerPrecheck,
    asyncFencesPreserved: summary.asyncFencesPreserved, fences: summary.fences,
    beginPushRecoveryCalls: summary.beginPushRecoveryCalls, operationBindingCalls: summary.operationBindingCalls,
    pushCommands: summary.pushCommands, resultCategory: summary.resultCategory,
    recoveryState: summary.recoveryState, claimExists: summary.claimExists,
    journalPhases: summary.journalPhases, reservationOperationId: summary.reservationOperationId };
  throw new Error(`F1 recovery capture-budget regression: ${JSON.stringify(diagnostic)}`);
}
async function runRealRecoveryWithClock(value, plan, approvalFiles, { captureCostMs, approvalIssuedAt,
  onCapture = () => {}, verifyRepositoryHook } = {}) {
  const clock = { now: approvalIssuedAt }, remoteStart = value.remoteRequests.length;
  let fullCaptures = 0, pushCommands = 0;
  const hookChecksBefore = value.getHookChecks();
  // These tests are not test.concurrent; this process-local clock is restored before returning.
  const dateNow = jest.spyOn(Date, 'now').mockImplementation(() => clock.now);
  try {
    const adapter = value.createRealLifecycleRecovery({ now: () => clock.now, verifyRepositoryHook,
      capture() {
        fullCaptures++;
        onCapture({ captureIndex: fullCaptures, clock, value });
        const candidate = { ...value.candidate };
        clock.now += captureCostMs;
        return candidate;
      },
      effect() {
        pushCommands++;
        throw Object.assign(new Error('Synthetic stop before external push.'), { sourceCategory: 'push' });
      }
    });
    const result = await adapter.recoverPush({ planPath: value.outputPath,
      planInput: privateFileIdentity(value.outputPath, 262144), ...(approvalFiles || {}) });
    const fences = remoteFenceCounts(value.remoteRequests.slice(remoteStart), value.pin.repo, value.pin.branch);
    const prechecks = fences.user;
    let history;
    try { history = value.journal.readPushRecovery(plan.intentId); } catch (_) { history = null; }
    const phases = history?.successor?.phases?.map(item => item.phase) || [];
    const reservationPath = path.join(value.predecessor.journal.registry.path,
      `${value.predecessor.journal.scopeId}.lock`, 'owner.json');
    const reservation = JSON.parse(fs.readFileSync(reservationPath, 'utf8'));
    const asyncFencesPreserved = fences.repository === prechecks && fences.base === prechecks &&
      fences.destination === prechecks;
    const counters = adapter.counters();
    return { approvalIssuedAt, planExpiresAt: plan.expiresAt,
      fakeNowAtStop: clock.now, approvalExpiredAtStop: plan.expiresAt !== null && clock.now >= plan.expiresAt,
      intentReached: phases.includes('intent'), fullCaptures, prechecks,
      capturesAtMostOnePerPrecheck: fullCaptures <= prechecks,
      asyncFencesPreserved, fences,
      beginPushRecoveryCalls: counters.beginPushRecoveryCalls, operationBindingCalls: counters.operationBindingCalls,
      pushCommands, hookChecks: value.getHookChecks() - hookChecksBefore,
      resultCategory: result.error?.category || null, recoveryState: result.recovery?.recoveryState || null,
      journalPhases: phases, journalOutcome: history?.successor?.outcome || null,
      claimExists: fs.existsSync(path.join(value.predecessor.journal.registry.path,
        'push-recovery-v1', plan.intentId, 'claim.json')),
      reservationOperationId: reservation.operationId, successorId: history?.successor?.operationId || null };
  } finally { dateNow.mockRestore(); }
}
function expectBlockedAtGate(value, summary, gate, captureIndex) {
  expect(summary.fullCaptures).toBe(captureIndex);
  expect(summary.prechecks).toBe(captureIndex);
  expect(summary.intentReached).toBe(false);
  expect(summary.pushCommands).toBe(0);
  expect(summary.claimExists).toBe(gate !== 'claim');
  expect(summary.reservationOperationId).toBe(gate === 'intent' ? summary.successorId : value.predecessorId);
  expect(summary.operationBindingCalls).toBe(gate === 'intent' ? 1 : 0);
}
async function prepareLateApproval(value) {
  value.enter();
  const plannedResult = await value.orchestration().recoveryPlan(value.planOptions());
  const plan = parsePlan(fs.readFileSync(value.outputPath));
  const approvalIssuedAt = plan.createdAt + APPROVAL_DELAY_MS;
  expect(plannedResult.expiresAt).toBeNull();
  expect(plan.expiresAt).toBeNull();
  expect(plannedResult.approvalRequired).toBe(false);
  expect(approvalIssuedAt - plan.createdAt).toBe(APPROVAL_DELAY_MS);
  return { plan, approvalIssuedAt, approvalFiles: null };
}
afterEach(() => { for (const value of fixtures.splice(0)) value.cleanup(); });

describe('source push recovery public-operation components', () => {
  test.each(['base-moved', 'owner-revoked', 'evidence-expired', 'wrong-class'])('typed planning refuses %s before retaining a plan', async variant => {
    const value = fixture({ closeout: variant !== 'wrong-class' }); value.enter();
    const base = `repos/${value.pin.repo}/git/ref/heads/master`, destination = `repos/${value.pin.repo}/git/ref/heads/feature`;
    const fullAcceptance = jest.fn(() => { throw new Error('Must not fall back to full acceptance.'); });
    const start = Date.now();
    if (variant === 'owner-revoked') value.remoteState.admin = false;
    let destinations = 0;
    if (variant === 'base-moved') value.setRemoteRequestHook(({ endpoint }) => {
      if (endpoint === destination && ++destinations === 2) value.remoteState.baseOid = '9'.repeat(40);
    });
    const closeoutEvidence = jest.fn(() => ({ candidate: value.candidate, accepted: value.accepted,
      expiresAt: start + 60000 }));
    const expected = { 'base-moved': { sourceCategory: 'base' }, 'owner-revoked': { sourceCategory: 'protection' },
      'evidence-expired': { closeoutRecoveryReason: 'insufficient-evidence-window' }, 'wrong-class': { sourceCategory: 'receipt' } };
    await expect(value.orchestration(undefined, { acceptance: fullAcceptance,
      ...(variant === 'evidence-expired' ? { now: () => start, closeoutEvidence } : {}) }).recoveryPlan({
      ...value.planOptions(), adminEvidence: value.accepted.receiptId || '8'.repeat(64)
    })).rejects.toMatchObject(expected[variant]);
    expect(fullAcceptance).not.toHaveBeenCalled();
    expect(fs.existsSync(value.outputPath)).toBe(false);
    expect(value.journal.inspectCurrentPush(value.predecessorId).operation.outcome).toBe('unknown');
    expect(variant === 'base-moved' ? value.remoteRequests.slice(-2) : []).toEqual(variant === 'base-moved' ? [destination, base] : []);
  });

  test('typed recovery checks live base after destination observation and before any claim or transfer', async () => {
    const value = fixture({ closeout: true }); value.enter();
    await value.orchestration().recoveryPlan(value.planOptions());
    const plan = parsePlan(fs.readFileSync(value.outputPath));
    const approval = value.writeApproval(plan);
    value.setRemoteRequestHook(({ endpoint }) => {
      if (endpoint.endsWith('/heads/feature')) value.remoteState.baseOid = '9'.repeat(40);
    });
    const effect = jest.fn();
    await expect(value.orchestration(effect).recoverPush({ planPath: value.outputPath,
      planInput: privateFileIdentity(value.outputPath, 262144), ...approval })).rejects.toMatchObject({
      sourceCategory: 'base', recovery: { approvalConsumed: false }
    });
    expect(effect).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(value.predecessor.journal.registry.path, 'push-recovery-v1'))).toBe(false);
    expect(value.journal.inspectCurrentPush(value.predecessorId).operation.outcome).toBe('unknown');
  });
  test('plans canonical private output without journal, socket, or predecessor changes', async () => {
    const value = fixture(); value.enter();
    const commonEntries = fs.readdirSync(value.common).sort();
    const registryEntries = fs.readdirSync(value.predecessor.journal.registry.path).sort();
    const before = { operation: fs.readFileSync(path.join(value.predecessor.journal.store.path,
      `${value.predecessorId}.json`)),
    locator: fs.readFileSync(path.join(value.predecessor.journal.registry.path,
      `${value.predecessorId}.locator`, 'binding.json')),
    reservation: fs.readFileSync(path.join(value.predecessor.journal.registry.path,
      `${value.predecessor.journal.scopeId}.lock`, 'owner.json')) };

    const result = await value.orchestration().recoveryPlan(value.planOptions());
    const bytes = fs.readFileSync(value.outputPath);
    const plan = parsePlan(bytes);
    expect(result).toEqual({ ok: true, planId: plan.planId, intentId: plan.intentId, expiresAt: null,
      authority: false, approvalRequired: false, journalReadOnly: true });
    expect(canonicalBytes(plan)).toEqual(bytes);
    expect(fs.statSync(value.outputPath).mode & 0o7777).toBe(0o600);
    expect(fs.readdirSync(value.common).sort()).toEqual(commonEntries);
    expect(fs.readdirSync(value.predecessor.journal.registry.path).sort()).toEqual(registryEntries);
    expect(fs.existsSync(path.join(value.predecessor.journal.registry.path, 'push-recovery-v1'))).toBe(false);
    expect(fs.readFileSync(path.join(value.predecessor.journal.store.path, `${value.predecessorId}.json`))).toEqual(before.operation);
    expect(fs.readFileSync(path.join(value.predecessor.journal.registry.path,
      `${value.predecessorId}.locator`, 'binding.json'))).toEqual(before.locator);
    expect(fs.readFileSync(path.join(value.predecessor.journal.registry.path,
      `${value.predecessor.journal.scopeId}.lock`, 'owner.json'))).toEqual(before.reservation);
    expect(value.remoteRequests.some(endpoint => endpoint.includes('/commits/'))).toBe(false);
    expect(value.remoteRequests.every(endpoint => endpoint === 'user' || endpoint === 'repos/example/recovery' ||
      endpoint.includes('/git/ref/heads/'))).toBe(true);
  });

  test('ignores fractional observational capture metrics while preserving other candidate fields', async () => {
    const value = fixture(); value.enter();
    const captures = [];
    const candidateFields = {
      ...value.candidate,
      execution: { path: '/usr/bin/node', entries: [{ path: 'source.js', digest: 'stable-source-entry' }] },
      accounting: { sourceFiles: 3, inputBytes: 127 },
      environment: { runtime: 'node', platform: 'linux' }
    };
    const capture = () => {
      const captureIndex = captures.length + 1;
      const captureMetrics = { durationMs: captureIndex + 0.125,
        phases: { inventoryMs: captureIndex / 5, hashingMs: captureIndex / 7 }, reportId: `capture-${captureIndex}` };
      captures.push(captureMetrics);
      return { ...candidateFields, captureMetrics };
    };
    const commonEntries = fs.readdirSync(value.common).sort();
    const registryEntries = fs.readdirSync(value.predecessor.journal.registry.path).sort();

    const result = await value.orchestration(undefined, { capture }).recoveryPlan(value.planOptions());

    expect(captures).toHaveLength(11);
    expect(new Set(captures.map(metrics => metrics.reportId)).size).toBeGreaterThan(1);
    expect(captures.every(metrics => !Number.isInteger(metrics.durationMs))).toBe(true);
    expect(result).toMatchObject({ ok: true, authority: false, approvalRequired: false, journalReadOnly: true });
    expect(fs.existsSync(value.outputPath)).toBe(true);
    expect(fs.readdirSync(value.common).sort()).toEqual(commonEntries);
    expect(fs.readdirSync(value.predecessor.journal.registry.path).sort()).toEqual(registryEntries);
    expect(fs.existsSync(path.join(value.predecessor.journal.registry.path, 'push-recovery-v1'))).toBe(false);
    expect(fs.readFileSync(path.join(value.predecessor.journal.store.path, `${value.predecessorId}.json`)))
      .toEqual(value.oldFiles.operation);
    expect(fs.readFileSync(path.join(value.predecessor.journal.registry.path,
      `${value.predecessorId}.locator`, 'binding.json'))).toEqual(value.oldFiles.locator);
    expect(fs.readFileSync(path.join(value.predecessor.journal.registry.path,
      `${value.predecessor.journal.scopeId}.lock`, 'owner.json'))).toEqual(value.oldFiles.reservation);
    expect(() => canonicalBytes({ authoritativeDurationMs: 1.25 })).toThrow('Invalid recovery encoding.');
  });

  test.each([
    ['execution path', candidate => { candidate.execution.path = '/opt/other-node'; }],
    ['execution entries', candidate => { candidate.execution.entries[0].path = 'other-source.js'; }],
    ['accounting', candidate => { candidate.accounting.inputBytes += 1; }]
  ])('refuses %s drift on the final candidate capture without writing a plan', async (_field, drift) => {
    const value = fixture(); value.enter();
    let captureCount = 0;
    const capture = () => {
      captureCount++;
      const candidate = { ...value.candidate,
        execution: { path: '/usr/bin/node', entries: [{ path: 'source.js', digest: 'stable-source-entry' }] },
        accounting: { sourceFiles: 3, inputBytes: 127 },
        environment: { runtime: 'node', platform: 'linux' } };
      // Capture 11 is the planner's final candidate comparison, after the last remote/native fences.
      if (captureCount === 11) drift(candidate);
      return { ...candidate, captureMetrics: { durationMs: captureCount + 0.125,
        phases: { inventoryMs: captureCount / 5, hashingMs: captureCount / 7 } } };
    };

    await expect(value.orchestration(undefined, { capture }).recoveryPlan(value.planOptions()))
      .rejects.toMatchObject({ sourceCategory: 'receipt' });

    expect(captureCount).toBe(11);
    expect(fs.existsSync(value.outputPath)).toBe(false);
    expect(fs.existsSync(path.join(value.predecessor.journal.registry.path, 'push-recovery-v1'))).toBe(false);
    expect(fs.readFileSync(path.join(value.predecessor.journal.store.path, `${value.predecessorId}.json`)))
      .toEqual(value.oldFiles.operation);
    expect(fs.readFileSync(path.join(value.predecessor.journal.registry.path,
      `${value.predecessorId}.locator`, 'binding.json'))).toEqual(value.oldFiles.locator);
    expect(fs.readFileSync(path.join(value.predecessor.journal.registry.path,
      `${value.predecessor.journal.scopeId}.lock`, 'owner.json'))).toEqual(value.oldFiles.reservation);
  });

  test('passes original private Bounds and fixed auth phases through the recovery operation seam', async () => {
    const value = fixture(); value.enter();
    const planner = value.orchestration();
    await planner.recoveryPlan(value.planOptions());
    const plan = JSON.parse(fs.readFileSync(value.outputPath, 'utf8'));
    const approvalFiles = value.writeApproval(plan);
    const phases = [];
    const operationId = 'a'.repeat(32);
    const api = value.orchestration(async options => {
      expect(Buffer.isBuffer(options.recovery.plan.bytes)).toBe(true);
      expect(Buffer.isBuffer(options.recovery.approval.bytes)).toBe(true);
      expect(options.recovery.plan.file.path).toBe(value.outputPath);
      const before = await options.precheck('before-guard', { operationId });
      const under = await options.precheck('under-guard', { operationId });
      const intent = await options.precheck('before-intent', { operationId });
      phases.push('before-guard', 'under-guard', 'before-intent');
      expect(before.acceptanceIdentity).toEqual(plan.successor.acceptance);
      expect(under.reviewIdentity).toEqual(intent.reviewIdentity);
      expect(options.recovery.verifyCurrent().proof).toEqual(value.proof);
      expect(options.recovery.verifyTransferred({ intentId: plan.intentId, successorOperationId: operationId }).proof)
        .toEqual(value.proof);
      await expect(options.precheck('skip', { operationId })).rejects.toMatchObject({ sourceCategory: 'local-state' });
      return { ok: true, pushed: true, mutated: true, operationId, outcome: 'verified', lockState: 'released',
        cleanupUncertain: false, recovery: { intentId: plan.intentId, planId: plan.planId,
          predecessorId: value.predecessorId, successorId: operationId, approvalConsumed: true,
          recoveryState: 'verified-released', lockState: 'released', cleanupUncertain: false } };
    });
    const result = await api.recoverPush({ planPath: value.outputPath,
      planInput: privateFileIdentity(value.outputPath, 262144), ...approvalFiles });
    expect(result.ok).toBe(true);
    expect(phases).toEqual(['before-guard', 'under-guard', 'before-intent']);
  });

  test('a no-op destination is refused before a plan file is written', async () => {
    const value = fixture(); value.enter();
    value.remoteState.expectedRemoteOid = value.pin.head;
    await expect(value.orchestration().recoveryPlan(value.planOptions()))
      .rejects.toMatchObject({ sourceCategory: 'push' });
    expect(fs.existsSync(value.outputPath)).toBe(false);
    expect(fs.existsSync(path.join(value.predecessor.journal.registry.path, 'push-recovery-v1'))).toBe(false);
  });

  test.each(['toolroot', 'browsers', 'launchers', 'venv'])('refuses planner output inside prepared toolset %s siblings', async location => {
    const value = fixture();
    const toolRoot = path.join(value.parent, 'prepared-toolset');
    for (const directory of ['dependencies/node_modules', 'browsers', 'launchers', 'venv']) {
      fs.mkdirSync(path.join(toolRoot, directory), { recursive: true, mode: 0o700 });
    }
    fs.chmodSync(toolRoot, 0o700);
    value.candidate.dependencyRoot = path.join(toolRoot, 'dependencies/node_modules');
    const outputDirectory = location === 'toolroot' ? toolRoot : path.join(toolRoot, location);
    const output = path.join(outputDirectory, 'recovery-plan.json');
    value.enter();
    await expect(value.orchestration().recoveryPlan({ ...value.planOptions(), output })).rejects.toBeDefined();
    expect(fs.existsSync(output)).toBe(false);
    expect(fs.existsSync(path.join(value.predecessor.journal.registry.path, 'push-recovery-v1'))).toBe(false);
    expect(fs.readFileSync(path.join(value.predecessor.journal.store.path, `${value.predecessorId}.json`)))
      .toEqual(value.oldFiles.operation);
    expect(fs.readFileSync(path.join(value.predecessor.journal.registry.path,
      `${value.predecessorId}.locator`, 'binding.json'))).toEqual(value.oldFiles.locator);
    expect(fs.readFileSync(path.join(value.predecessor.journal.registry.path,
      `${value.predecessor.journal.scopeId}.lock`, 'owner.json'))).toEqual(value.oldFiles.reservation);
  });

  test.each(['owner', 'base', 'destination', 'receipt', 'review', 'hook'])('refuses %s drift before lifecycle handoff', async drift => {
    const value = fixture(); value.enter();
    await value.orchestration().recoveryPlan(value.planOptions());
    const plan = JSON.parse(fs.readFileSync(value.outputPath, 'utf8'));
    const approvalFiles = value.writeApproval(plan);
    let handoffCalls = 0;
    const api = value.orchestration(async () => { handoffCalls += 1; return { ok: true }; });
    if (drift === 'owner') value.remoteState.operatorIdentity = 'different-owner';
    if (drift === 'base') value.remoteState.baseOid = '8'.repeat(40);
    if (drift === 'destination') value.remoteState.expectedRemoteOid = '9'.repeat(40);
    if (drift === 'receipt') {
      value.candidate.fingerprint = 'e'.repeat(64);
      value.accepted.fingerprint = 'e'.repeat(64);
    }
    if (drift === 'review') {
      const bytes = Buffer.from('substituted review artifact');
      fs.writeFileSync(value.descriptor.artifactPath, bytes, { mode: 0o600 });
    }
    if (drift === 'hook') value.setHookAvailable(false);
    await expect(api.recoverPush({ planPath: value.outputPath,
      planInput: privateFileIdentity(value.outputPath, 262144), ...approvalFiles })).rejects.toBeDefined();
    expect(handoffCalls).toBe(0);
    expect(value.getHookChecks() > 0).toBe(drift !== 'review');
    expect(fs.existsSync(path.join(value.predecessor.journal.registry.path, 'push-recovery-v1'))).toBe(false);
    expect(value.journal.inspectCurrentPush(value.predecessorId).operation.operationId).toBe(value.predecessorId);
  });

  test('the real installed-hook check blocks a recovery claim when repository hooks are absent', async () => {
    const value = fixture(); value.enter();
    await value.orchestration().recoveryPlan(value.planOptions());
    const plan = JSON.parse(fs.readFileSync(value.outputPath, 'utf8'));
    const approvalFiles = value.writeApproval(plan);
    let lifecycleCalls = 0;
    const executor = value.orchestration(async () => { lifecycleCalls++; return { ok: true }; }, {
      verifyRepositoryHook: () => verifyInstalledRepositoryHook({ cwd: value.cwd, fsImpl: fs })
    });
    await expect(executor.recoverPush({ planPath: value.outputPath,
      planInput: privateFileIdentity(value.outputPath, 262144), ...approvalFiles })).rejects.toBeDefined();
    expect(lifecycleCalls).toBe(0);
    expect(fs.existsSync(path.join(value.predecessor.journal.registry.path, 'push-recovery-v1'))).toBe(false);
    expect(value.journal.inspectCurrentPush(value.predecessorId).operation.operationId).toBe(value.predecessorId);
    expect(fs.readFileSync(path.join(value.predecessor.journal.store.path, `${value.predecessorId}.json`)))
      .toEqual(value.oldFiles.operation);
  });

  test('synthetic native/auth seams exercise a real one-use transfer and preserve the successor reservation on close', async () => {
    const value = fixture(); value.enter();
    await value.orchestration().recoveryPlan(value.planOptions());
    const plan = JSON.parse(fs.readFileSync(value.outputPath, 'utf8'));
    const approvalFiles = value.writeApproval(plan);
    let handoffs = 0, successorId;
    const api = value.orchestration(async options => {
      handoffs += 1;
      const operationId = 'b'.repeat(32), requestId = 'c'.repeat(32);
      const requestIdentity = `recovery-execution-${operationId}`;
      const handle = await value.journal.beginPushRecovery({
        plan: options.recovery.plan,
        approval: options.recovery.approval,
        execution: { operationId, requestId, requestIdentity },
        authorize: async phase => {
          const current = await options.precheck(phase, { operationId });
          return { authorized: true, operationId, requestIdentity, runId: current.acceptanceIdentity.runId,
            fingerprint: current.acceptanceIdentity.fingerprint };
        },
        verifyCurrent: options.recovery.verifyCurrent,
        verifyTransferred: options.recovery.verifyTransferred
      });
      successorId = operationId;
      expect(handle.close()).toEqual({ released: false });
      return { ok: false, operationId, lockState: handle.recovery.lockState,
        recovery: handle.recovery, cleanupUncertain: handle.recovery.cleanupUncertain };
    });
    const first = await api.recoverPush({ planPath: value.outputPath,
      planInput: privateFileIdentity(value.outputPath, 262144), ...approvalFiles });
    expect(first).toMatchObject({ ok: false, lockState: 'successor-current', recovery: {
      approvalConsumed: true, recoveryState: 'transferred-before-intent', lockState: 'successor-current' } });
    expect(handoffs).toBe(1);
    const history = value.journal.readPushRecovery(plan.intentId);
    expect(Object.keys(history)).toEqual(['plan', 'approval', 'claim', 'handoff', 'successor', 'reservation']);
    expect(history.reservation.operationId).toBe(successorId);
    await expect(api.recoverPush({ planPath: value.outputPath,
      planInput: privateFileIdentity(value.outputPath, 262144), ...approvalFiles })).rejects.toMatchObject({ sourceCategory: 'local-state' });
    expect(handoffs).toBe(1);
    expect(value.journal.readPushRecovery(plan.intentId).reservation.operationId).toBe(successorId);
  });

  test('real recovery lifecycle reaches journal intent when the late-issued approval has no capture cost', async () => {
    const value = fixture();
    const { plan, approvalIssuedAt, approvalFiles } = await prepareLateApproval(value);
    const summary = await runRealRecoveryWithClock(value, plan, approvalFiles,
      { captureCostMs: 0, approvalIssuedAt });
    expect(summary.fences).toEqual({ user: 6, repository: 6, base: 6, destination: 6 });
    expect(summary).toMatchObject({ approvalExpiredAtStop: false, intentReached: true,
      asyncFencesPreserved: true, prechecks: 6, beginPushRecoveryCalls: 1,
      operationBindingCalls: 1, pushCommands: 1, resultCategory: 'push', journalOutcome: 'unknown' });
    expect(summary.fullCaptures).toBe(6);
    expect(summary.claimExists).toBe(true);
    expect(summary.reservationOperationId).toBe(summary.successorId);
    expect(summary.journalPhases).toContain('intent');
  });

  test('late-approved real recovery reaches intent with exactly one full capture per precheck', async () => {
    const value = fixture();
    const { plan, approvalIssuedAt, approvalFiles } = await prepareLateApproval(value);
    const summary = await runRealRecoveryWithClock(value, plan, approvalFiles,
      { captureCostMs: CAPTURE_COST_MS, approvalIssuedAt });

    // Keep the intended pre-fix failure readable: the real journal entry was attempted and
    // its prior asynchronous authorization fences completed before the approval expired.
    expect(summary.beginPushRecoveryCalls).toBe(1);
    expect(summary.asyncFencesPreserved).toBe(true);
    assertRecoveryCaptureBudget(summary);
    expect(summary).toMatchObject({ fullCaptures: 6, prechecks: 6, approvalExpiredAtStop: false,
      intentReached: true, capturesAtMostOnePerPrecheck: true, asyncFencesPreserved: true,
      beginPushRecoveryCalls: 1, operationBindingCalls: 1, pushCommands: 1, journalOutcome: 'unknown' });
    expect(summary.fences).toEqual({ user: 6, repository: 6, base: 6, destination: 6 });
    expect(summary.claimExists).toBe(true);
    expect(summary.reservationOperationId).toBe(summary.successorId);
    expect(summary.journalPhases).toContain('intent');
  });

  test.each([
    ['claim', 3], ['transfer', 4], ['intent', 6]
  ])('clock rollback at the %s fence refuses before journal authority advances', async (gate, captureIndex) => {
    const value = fixture();
    const { plan, approvalIssuedAt, approvalFiles } = await prepareLateApproval(value);
    const summary = await runRealRecoveryWithClock(value, plan, approvalFiles, { captureCostMs: 0, approvalIssuedAt,
      onCapture({ captureIndex: current, clock }) { if (current === captureIndex) clock.now = plan.createdAt - 1; } });
    expectBlockedAtGate(value, summary, gate, captureIndex);
    expect(summary.resultCategory).toBe('local-state');
  });

  test.each([
    ['claim', 3], ['transfer', 4], ['intent', 6]
  ])('bound input metadata drift during the %s capture is refused before its transition', async (gate, captureIndex) => {
    const value = fixture();
    const { plan, approvalIssuedAt, approvalFiles } = await prepareLateApproval(value);
    const summary = await runRealRecoveryWithClock(value, plan, approvalFiles, { captureCostMs: 0, approvalIssuedAt,
      onCapture({ captureIndex: current }) { if (current === captureIndex) fs.chmodSync(value.outputPath, 0o400); } });
    expectBlockedAtGate(value, summary, gate, captureIndex);
    expect(summary.resultCategory).toBe('local-state');
  });

  test.each([
    ['claim', 3], ['transfer', 4], ['intent', 6]
  ])('hook drift during the %s capture is checked before its transition', async (gate, captureIndex) => {
    const value = fixture();
    const { plan, approvalIssuedAt, approvalFiles } = await prepareLateApproval(value);
    const summary = await runRealRecoveryWithClock(value, plan, approvalFiles, { captureCostMs: 0, approvalIssuedAt,
      onCapture({ captureIndex: current }) { if (current === captureIndex) value.setHookAvailable(false); } });
    expectBlockedAtGate(value, summary, gate, captureIndex);
    expect(summary.resultCategory).toBe('local-state');
    expect(summary.hookChecks).toBeGreaterThan(0);
  });

  test.each([
    ['claim', 3], ['transfer', 4], ['intent', 6]
  ])('native proof drift during the %s capture is checked before its transition', async (gate, captureIndex) => {
    const value = fixture();
    const { plan, approvalIssuedAt, approvalFiles } = await prepareLateApproval(value);
    const summary = await runRealRecoveryWithClock(value, plan, approvalFiles, { captureCostMs: 0, approvalIssuedAt,
      onCapture({ captureIndex: current }) {
        if (current === captureIndex) value.setNativeProof({ ...value.proof, registryId: 'd'.repeat(32) });
      } });
    expectBlockedAtGate(value, summary, gate, captureIndex);
    expect(summary.resultCategory).toBe('local-state');
  });

  test.each([
    ['receipt', 'claim', 3], ['receipt', 'transfer', 4], ['receipt', 'intent', 6],
    ['toolchain', 'claim', 3], ['toolchain', 'transfer', 4], ['toolchain', 'intent', 6]
  ])('%s drift during the %s phase capture refuses before its transition', async (drift, gate, captureIndex) => {
    const value = fixture();
    const { plan, approvalIssuedAt, approvalFiles } = await prepareLateApproval(value);
    const summary = await runRealRecoveryWithClock(value, plan, approvalFiles, { captureCostMs: 0, approvalIssuedAt,
      onCapture({ captureIndex: current }) {
        if (current !== captureIndex) return;
        if (drift === 'receipt') value.accepted.runId = 'drifted-receipt-run';
        else {
          value.candidate.toolchainDigest = 'drifted-toolchain';
          value.candidate.fingerprint = 'e'.repeat(64);
          value.accepted.fingerprint = value.candidate.fingerprint;
        }
      } });
    expectBlockedAtGate(value, summary, gate, captureIndex);
    expect(summary.resultCategory).toBe('local-state');
  });

  test('bound plan metadata drift on the first owner GET stops before the next GET', async () => {
    const value = fixture();
    const { plan, approvalIssuedAt, approvalFiles } = await prepareLateApproval(value);
    const remoteStart = value.remoteRequests.length;
    value.setRemoteRequestHook(({ endpoint }) => {
      if (endpoint === 'user') fs.chmodSync(value.outputPath, 0o400);
    });
    const clock = { now: approvalIssuedAt };
    const dateNow = jest.spyOn(Date, 'now').mockImplementation(() => clock.now);
    try {
      const adapter = value.createRealLifecycleRecovery({ now: () => clock.now, effect() {
        throw new Error('The effect must not run when a bound input drifts.');
      } });
      await expect(adapter.recoverPush({ planPath: value.outputPath,
        planInput: privateFileIdentity(value.outputPath, 262144), ...approvalFiles })).rejects.toBeDefined();
      expect(value.remoteRequests.slice(remoteStart)).toEqual(['user']);
      expect(fs.existsSync(path.join(value.predecessor.journal.registry.path,
        'push-recovery-v1', plan.intentId, 'claim.json'))).toBe(false);
      expect(value.journal.inspectCurrentPush(value.predecessorId).operation.operationId).toBe(value.predecessorId);
    } finally { dateNow.mockRestore(); }
  });

  test('direct autonomous recoverPush with --pin alone discovers predecessor, checks ls-remote, and persists 3-file v2 claim', async () => {
    const value = fixture(); value.enter();
    const lsRemoteCalls = [];
    const networkGit = async args => {
      lsRemoteCalls.push(args);
      expect(args).toEqual(['ls-remote', '--refs', 'origin', `refs/heads/${value.pin.branch}`]);
      return `${value.pin.baseOid}\trefs/heads/${value.pin.branch}`;
    };
    let effectCalls = 0;
    const adapter = value.createRealLifecycleRecovery({
      networkGit,
      effect() {
        effectCalls++;
        throw Object.assign(new Error('Synthetic stop before external push.'), { sourceCategory: 'push' });
      }
    });
    const result = await adapter.recoverPush({
      pinPath: value.pinPath,
      pinInput: privateFileIdentity(value.pinPath, 65536)
    });
    expect(effectCalls).toBe(1);
    expect(lsRemoteCalls.length).toBeGreaterThanOrEqual(8);
    expect(result).toMatchObject({
      ok: false, outcome: 'unknown',
      recovery: { mode: 'autonomous', predecessorId: value.predecessorId, approvalConsumed: true }
    });
    const intentDir = path.join(value.predecessor.journal.registry.path, 'push-recovery-v1', result.recovery.intentId);
    expect(fs.readdirSync(intentDir).sort()).toEqual(['claim.json', 'handoff.json', 'plan.json']);
    const history = value.journal.readPushRecovery(result.recovery.intentId);
    expect(history.approval).toBeNull();
    expect(history.plan.expiresAt).toBeNull();
    expect(history.plan.successor.review).toBeNull();
    expect(history.claim).toMatchObject({ version: 2, mode: 'autonomous' });
    expect(history.successor.reviewIdentity).toEqual({});
  });

  test('direct autonomous closeout-v2 recoverPush works across a 45-minute evidence window without 15-minute PLAN_TTL_MS', async () => {
    const value = fixture({ closeout: true }); value.enter();
    const start = Date.now();
    const evidenceExpiresAt = start + 45 * 60 * 1000;
    const clock = { now: start + 25 * 60 * 1000 }; // 25 minutes elapsed, 20 minutes left (> old 15m TTL)
    let effectCalls = 0;
    const adapter = value.createRealLifecycleRecovery({
      now: () => clock.now,
      closeoutEvidence: () => ({ candidate: { ...value.candidate }, accepted: { ...value.accepted }, expiresAt: evidenceExpiresAt }),
      networkGit: async () => '',
      effect() {
        effectCalls++;
        throw Object.assign(new Error('Synthetic stop before external push.'), { sourceCategory: 'push' });
      }
    });
    const result = await adapter.recoverPush({
      pinPath: value.pinPath,
      pinInput: privateFileIdentity(value.pinPath, 65536),
      adminEvidence: value.accepted.receiptId
    });
    expect(effectCalls).toBe(1);
    expect(result.recovery).toMatchObject({ mode: 'autonomous', approvalConsumed: true });
    const history = value.journal.readPushRecovery(result.recovery.intentId);
    expect(history.plan.version).toBe(2);
    expect(history.plan.expiresAt).toBe(evidenceExpiresAt);
    expect(history.approval).toBeNull();
  });

  test.each([
    ['divergent remote commit', () => `${'9'.repeat(40)}\trefs/heads/feature`, 'head'],
    ['malformed ls-remote output', () => 'not-a-valid-ls-remote-line\nextra', 'remote'],
    ['already-at-head remote ref', value => `${value.pin.head}\trefs/heads/feature`, 'push']
  ])('autonomous recoverPush fails closed on %s before allocating journal claim', async (_label, makeOutput, expectedCategory) => {
    const value = fixture(); value.enter();
    const effect = jest.fn();
    const adapter = value.createRealLifecycleRecovery({
      networkGit: async () => makeOutput(value),
      effect
    });
    await expect(adapter.recoverPush({
      pinPath: value.pinPath,
      pinInput: privateFileIdentity(value.pinPath, 65536)
    })).rejects.toMatchObject({
      sourceCategory: expectedCategory,
      recovery: { mode: 'autonomous', approvalConsumed: false }
    });
    expect(effect).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(value.predecessor.journal.registry.path, 'push-recovery-v1'))).toBe(false);
    expect(value.journal.inspectCurrentPush(value.predecessorId).operation.operationId).toBe(value.predecessorId);
  });

  test('autonomous recoverPush fails closed when predecessor termination is unverified or live', async () => {
    const value = fixture(); value.enter();
    const effect = jest.fn();
    const adapter = value.createRealLifecycleRecovery({
      verifyCurrentPushTerminationImpl() { throw new Error('prior push still alive'); },
      effect
    });
    await expect(adapter.recoverPush({
      pinPath: value.pinPath,
      pinInput: privateFileIdentity(value.pinPath, 65536)
    })).rejects.toMatchObject({
      sourceCategory: 'local-state',
      recovery: { mode: 'autonomous', approvalConsumed: false }
    });
    expect(effect).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(value.predecessor.journal.registry.path, 'push-recovery-v1'))).toBe(false);
  });

  test('autonomous recoverPush without --local-review still requires live Owner/admin authorization before claim', async () => {
    const value = fixture(); value.enter();
    value.remoteState.admin = false;
    const effect = jest.fn();
    const adapter = value.createRealLifecycleRecovery({
      networkGit: async () => `${value.pin.baseOid}\trefs/heads/${value.pin.branch}`,
      effect
    });
    await expect(adapter.recoverPush({
      pinPath: value.pinPath,
      pinInput: privateFileIdentity(value.pinPath, 65536)
    })).rejects.toMatchObject({
      sourceCategory: 'protection',
      recovery: { mode: 'autonomous', approvalConsumed: false }
    });
    expect(effect).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(value.predecessor.journal.registry.path, 'push-recovery-v1'))).toBe(false);
    expect(value.journal.inspectCurrentPush(value.predecessorId).operation.operationId).toBe(value.predecessorId);
  });

  test('autonomous recoverPush without --local-review refuses owner revocation at execution fence', async () => {
    const value = fixture(); value.enter();
    const effect = jest.fn();
    let userChecks = 0;
    value.setRemoteRequestHook(({ endpoint }) => {
      if (endpoint === 'user' && ++userChecks === 3) value.remoteState.admin = false;
    });
    const adapter = value.createRealLifecycleRecovery({
      networkGit: async () => `${value.pin.baseOid}\trefs/heads/${value.pin.branch}`,
      effect
    });
    await expect(adapter.recoverPush({
      pinPath: value.pinPath,
      pinInput: privateFileIdentity(value.pinPath, 65536)
    })).rejects.toMatchObject({
      sourceCategory: 'protection',
      recovery: { mode: 'autonomous', approvalConsumed: false }
    });
    expect(userChecks).toBe(3);
    expect(effect).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(value.predecessor.journal.registry.path, 'push-recovery-v1'))).toBe(false);
  });

  test('findRecoverablePushOperationId discovers terminated push on distinct branch and refuses same-branch or closeout mismatch', () => {
    const value = fixture(); value.enter();
    const api = value.orchestration();
    expect(api.findRecoverablePushOperationId(value.pin)).toBe(value.predecessorId);
    expect(api.findRecoverablePushOperationId({ ...value.pin, branch: 'stranded' })).toBeNull();
    expect(api.findRecoverablePushOperationId(value.pin, '8'.repeat(64))).toBeNull();
  });
});
