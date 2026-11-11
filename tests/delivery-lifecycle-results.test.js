'use strict';

const crypto = require('crypto');
const { safeResult } = require('../scripts/delivery/cli-results');
const { createFailureSummary, safeDiagnosticPayload } = require('../scripts/local-ci/failure-summary');
const { safeTestReport, diagnosticReproduction, SELECTED_NODE_INVENTORY_MODE,
  computeSelectedSourceIdentity } = require('../scripts/local-ci/diagnostic-report');
const { PREFLIGHT_TEST_FILES, PROFILE_COMMAND } = require('../scripts/local-ci/delivery-preflight-profile');

const diagnostic = { fullRun: false, receiptPublished: false, authority: false, selectedCoverageOnly: true,
  fullGateRequired: true, mode: 'preflight' };
const candidate = { fingerprint: 'a'.repeat(64), candidateTree: 'b'.repeat(40) };
const inspectedSource = computeSelectedSourceIdentity(process.cwd(), PREFLIGHT_TEST_FILES);
if (inspectedSource.error) throw new Error('LIFECYCLE_RESULTS_SOURCE_FIXTURE_INVALID');
const selectedDiagnosticReport = safeTestReport({
  parsed: { testCases: PREFLIGHT_TEST_FILES.map((file, index) => ({
    testId: `${file}::lifecycle-results-fixture-${index}`, status: 'passed', durationMs: index + 1,
    inventoryValid: true, inventoryId: crypto.createHash('sha256')
      .update(JSON.stringify([inspectedSource.sourceIdentity, file, index])).digest('hex')
  })) },
  files: PREFLIGHT_TEST_FILES, outcome: 'passed', exitCode: 0, signal: null,
  repro: diagnosticReproduction(PREFLIGHT_TEST_FILES, undefined, SELECTED_NODE_INVENTORY_MODE),
  diagnosticMode: SELECTED_NODE_INVENTORY_MODE, inventoryMode: SELECTED_NODE_INVENTORY_MODE,
  sourceIdentity: inspectedSource.sourceIdentity, sourceStable: true,
  execution: { coverageProvider: 'babel', maxWorkers: 4, observedWorkers: null, seed: 42,
    eligibleSources: 1, coverageEntries: 1,
    inventorySha256: crypto.createHash('sha256').update('lifecycle-results-policy-fixture').digest('hex') }
});
const projectedDiagnostic = safeDiagnosticPayload(selectedDiagnosticReport);
const summaryCandidate = { fingerprint: candidate.fingerprint, candidateTree: candidate.candidateTree };
const trustedSummary = createFailureSummary({ runId: 'lifecycle-results-success', candidate,
  commands: [PROFILE_COMMAND.id], trustedCommands: [PROFILE_COMMAND],
  results: [{ id: PROFILE_COMMAND.id, status: 'pass', exitCode: 0, signal: null, durationMs: 1 }],
  outcome: 'passed', artifacts: ['diagnostic-report-v1'], diagnosticReport: selectedDiagnosticReport });
const expectedProjectedFailureSummary = {
  version: 1,
  runId: trustedSummary.runId,
  candidate: summaryCandidate,
  outcome: 'passed',
  failedCount: 0,
  notStartedCount: 0,
  commands: [{ id: PROFILE_COMMAND.id, stage: PROFILE_COMMAND.stage, status: 'pass', exitCode: 0,
    signal: null, durationMs: 1 }],
  failed: [],
  notStarted: [],
  artifactIds: ['diagnostic-report-v1'],
  cleanupCertain: true,
  diagnostic: projectedDiagnostic
};
const report = (overrides = {}) => ({ success: true, ...diagnostic,
  timings: [{ phase: 'capture', durationMs: 1.25 }, { phase: 'cleanup', durationMs: 0 }],
  failureSummary: trustedSummary, ...overrides });
const id = '0123456789abcdef'.repeat(2);

describe('delivery lifecycle result boundary', () => {
  it('normalizes actual coordinator-shaped success without raw fields or authority', () => {
    const result = safeResult({ ...report(), stdout: 'SECRET', path: '/SECRET', nested: { secret: 'SECRET' } }, 'preflight');
    expect(result).toEqual({ ok: true, ...diagnostic,
      timings: [{ phase: 'capture', elapsedMs: 1.25 }, { phase: 'cleanup', elapsedMs: 0 }],
      failureSummary: expectedProjectedFailureSummary });
    expect(JSON.stringify(result)).not.toContain('SECRET');
  });
  it('accepts the normalized timing spelling', () => {
    expect(safeResult({ ...report(), timings: [{ phase: 'execute', elapsedMs: 12 }] }, 'preflight'))
      .toEqual({ ok: true, ...diagnostic, timings: [{ phase: 'execute', elapsedMs: 12 }],
        failureSummary: expectedProjectedFailureSummary });
  });
  it.each(['PREFLIGHT_CANCELLED', 'PREFLIGHT_FAILED', 'PREFLIGHT_SNAPSHOT_DRIFT', 'PREFLIGHT_ORIGIN_DRIFT', 'PREFLIGHT_CLEANUP_FAILED'])
  ('retains only fixed failure enum %s', error => {
    expect(safeResult({ ...report({ success: false, error, failureSummary: undefined }), stderr: 'SECRET' }, 'preflight'))
      .toEqual({ ok: false, code: error, ...diagnostic, timings: [{ phase: 'capture', elapsedMs: 1.25 }, { phase: 'cleanup', elapsedMs: 0 }] });
  });
  it.each(Object.keys(diagnostic))('missing or contradictory %s refuses and cannot inherit authority', key => {
    for (const value of [undefined, !diagnostic[key], 'SECRET']) {
      const raw = { ...report(), [key]: value, ok: true };
      if (value === undefined) delete raw[key];
      expect(safeResult(raw, 'preflight')).toMatchObject({ ok: false, code: 'DELIVERY_OPERATION_REFUSED', ...diagnostic });
    }
  });
  it.each([undefined, null, {}, { ok: true }, { ...report(), success: 1 }, { ...report(), success: false },
    { ...report(), error: 'SECRET' }, { ...report(), error: { message: 'SECRET' } }, { ...report(), error: 'PREFLIGHT_CANCELLED' }])
  ('never infers success from an invalid or contradictory report: %j', raw => {
    const result = safeResult(raw, 'preflight');
    expect(result).toMatchObject({ ok: false, ...diagnostic });
    expect(JSON.stringify(result)).not.toContain('SECRET');
  });
  it.each([
    undefined, {}, Array(8).fill({ phase: 'capture', durationMs: 1 }), [null],
    [{ phase: 'SECRET', durationMs: 1 }], [{ phase: 'execute', durationMs: -1 }],
    [{ phase: 'execute', durationMs: Infinity }], [{ phase: 'execute', durationMs: NaN }],
    [{ phase: 'execute', durationMs: 86400001 }], [{ phase: 'execute', durationMs: 'SECRET' }],
    [{ phase: 'execute', durationMs: 1, output: 'SECRET' }], [{ phase: 'execute', durationMs: 1, elapsedMs: 1 }],
    [{ phase: 'capture', durationMs: 1 }, { phase: 'capture', durationMs: 2 }]
  ])('refuses malformed/unbounded timings without retaining them: %j', timings => {
    expect(safeResult({ ...report(), timings }, 'preflight')).toEqual({ ok: false,
      code: 'DELIVERY_OPERATION_REFUSED', ...diagnostic, failureSummary: expectedProjectedFailureSummary });
  });
  it('accepts every bounded fixed phase', () => {
    const timings = ['capture', 'snapshot', 'verify-before', 'execute', 'verify-after', 'recapture', 'cleanup']
      .map(phase => ({ phase, durationMs: 86400000 }));
    expect(safeResult({ ...report(), timings }, 'preflight').ok).toBe(true);
  });

  it.each(['source push', 'source pr', 'source merge'])('retains validated lifecycle diagnostics on %s success and refusal', action => {
    for (const ok of [true, false]) {
      const raw = { ok, operationId: id, cleanupUncertain: true, outcome: 'unknown', lockState: 'retained',
        journal: { path: 'SECRET' }, owner: 'SECRET', group: 'SECRET', stdout: 'SECRET' };
      expect(safeResult(raw, action)).toEqual({ ok, ...(!ok ? { code: 'DELIVERY_OPERATION_REFUSED' } : {}),
        operationId: id, cleanupUncertain: true, outcome: 'unknown', lockState: 'retained' });
    }
  });
  it.each(['verified', 'rejected', 'unknown'])('allows outcome enum %s', outcome => {
    expect(safeResult({ ok: true, outcome }, 'source push')).toEqual({ ok: true, outcome });
  });
  it.each(['released', 'retained', 'uncertain'])('allows lock enum %s', lockState => {
    expect(safeResult({ ok: false, lockState }, 'source merge')).toEqual({ ok: false, code: 'DELIVERY_OPERATION_REFUSED', lockState });
  });
  it.each(['A'.repeat(32), 'a'.repeat(31), 'a'.repeat(33), `${id}\n`, 'g'.repeat(32), { secret: 'SECRET' }, null])
  ('drops malformed operation IDs and untrusted lifecycle values: %j', operationId => {
    for (const ok of [true, false]) expect(safeResult({ ok, operationId, cleanupUncertain: 'SECRET', outcome: 'SECRET', lockState: 'SECRET' }, 'source pr'))
      .toEqual({ ok, ...(!ok ? { code: 'DELIVERY_OPERATION_REFUSED' } : {}) });
  });
  it.each(['source inspect', 'setup', 'validate'])('does not introduce lifecycle schema on %s', action => {
    expect(safeResult({ ok: true, operationId: id, cleanupUncertain: true, outcome: 'verified', lockState: 'released' }, action)).toEqual({ ok: true });
  });
  it('projects truthful setup provisioning and readiness fields', () => {
    const raw = { ok: true, provisioned: true, hooksReady: 'ready', doctorReady: 'not-checked', secret: 'SECRET' };
    expect(safeResult(raw, 'setup')).toEqual({ ok: true, provisioned: true, hooksReady: 'ready', doctorReady: 'not-checked' });
    expect(JSON.stringify(safeResult(raw, 'setup'))).not.toContain('SECRET');
  });
  it('projects strict read-only release preview identity and omits health URLs and raw paths', () => {
    const revision = 'a'.repeat(40);
    const result = safeResult({ ok: true, version: '1.2.3', revision,
      remoteSource: { repository: 'owner/repo', branch: 'master', head: revision, containsRevision: true, raw: 'SECRET' },
      localTracking: { ref: 'refs/remotes/origin/master', head: revision, fresh: true, path: '/private/tracking' },
      liveTarget: { ok: false, status: 'unknown', healthUrl: 'https://private.example/api/version' },
      versionAvailability: { ledger: 'available', gitTag: { local: 'exists', remote: 'unassessed' },
        gitTagLocal: 'exists', gitTagRemote: 'unassessed', registry: 'unassessed' },
      observedActivity: 'none-observed', comprehensiveActivityAuthority: 'unknown', nextAction: 'inspect-blockers',
      healthUrl: 'https://private.example/api/version', rawPath: '/private/release.json' }, 'release preview');
    expect(result).toMatchObject({ ok: true, readOnly: true, authority: false, publicationAuthorization: false,
      deploymentAuthorization: false, version: '1.2.3', revision, liveTarget: { ok: false, status: 'unknown' },
      versionAvailability: { ledger: 'available', gitTag: { local: 'exists', remote: 'unassessed' }, registry: 'unassessed' },
      nextAction: 'inspect-blockers' });
    expect(JSON.stringify(result)).not.toContain('SECRET');
    expect(JSON.stringify(result)).not.toContain('private.example');
    expect(JSON.stringify(result)).not.toContain('/private/');
  });
  it('refuses release preview output with invalid revision or action enum without raw payload', () => {
    for (const [revision, nextAction] of [['not-a-commit', 'reserve'], ['b'.repeat(40), 'publish']]) {
      const output = safeResult({ ok: true, version: '1.2.3', revision,
        remoteSource: { repository: 'owner/repo', branch: 'master', head: 'a'.repeat(40), containsRevision: true },
        localTracking: { ref: 'refs/remotes/origin/master', head: 'a'.repeat(40), fresh: true }, liveTarget: null,
        versionAvailability: { ledger: 'available', gitTag: { local: 'available', remote: 'unassessed' },
          gitTagLocal: 'available', gitTagRemote: 'unassessed', registry: 'unassessed' },
        observedActivity: 'none-observed', nextAction, secret: 'SECRET' }, 'release preview');
      expect(output).toMatchObject({ ok: false, code: 'DELIVERY_OPERATION_REFUSED', readOnly: true,
        authority: false, publicationAuthorization: false, deploymentAuthorization: false });
      expect(JSON.stringify(output)).not.toContain('SECRET');
    }
  });
  it('projects canonical deployment identity fields on deploy verify', () => {
    const identity = {
      ok: true, verified: true, phase: 'verified',
      index: 'sha256:' + '1'.repeat(64),
      child: 'sha256:' + '2'.repeat(64),
      config: 'sha256:' + '3'.repeat(64),
      platform: 'linux/amd64',
      ref: 'ghcr.io/owner/repo@sha256:' + '1'.repeat(64),
      version: '1.2.3',
      revision: '4'.repeat(40),
      format: 2,
      secret: 'SECRET'
    };
    const result = safeResult(identity, 'deploy verify');
    expect(result).toMatchObject({
      ok: true, verified: true, phase: 'verified',
      index: 'sha256:' + '1'.repeat(64),
      child: 'sha256:' + '2'.repeat(64),
      config: 'sha256:' + '3'.repeat(64),
      platform: 'linux/amd64',
      ref: 'ghcr.io/owner/repo@sha256:' + '1'.repeat(64),
      version: '1.2.3',
      revision: '4'.repeat(40),
      format: 2
    });
    expect(JSON.stringify(result)).not.toContain('SECRET');
  });
});

describe('read-only source result boundary', () => {
  const flags = { readOnly: true, authority: false, releaseHandoffBlocked: true };
  const record = () => ({ operationId: id, kind: 'merge', outcome: null, ownerLiveness: 'unknown', cleanupState: 'not-recorded',
    cleanupUncertain: false, coordinationState: 'current', authority: false, phases: [{ phase: 'created', data: { token: 'SECRET' } }] });
  const status = () => ({ ok: true, ...flags, operations: [record()] });
  const observation = () => ({ ok: true, ...flags, operationId: id, kind: 'merge', effect: 'unknown', observation: 'inconclusive', attribution: 'unproven' });
  const historical = () => ({ ...observation(), effect: 'verified', observation: 'historical-verified', attribution: 'exact-merge-identity',
    number: 42, mergedCommit: 'a'.repeat(40), mergedTree: 'b'.repeat(64), parent: 'c'.repeat(40), currentBaseMatches: false });
  const refused = { ok: false, code: 'DELIVERY_OPERATION_REFUSED', ...flags };

  it('emits bounded status summaries without private identities or phase data', () => {
    const raw = status();
    Object.assign(raw.operations[0], { owner: { token: 'SECRET' }, path: '/SECRET', request: 'SECRET', groups: ['SECRET'], acceptance: 'SECRET', review: 'SECRET' });
    const { authority, phases, ...summary } = record();
    expect(safeResult(raw, 'source status')).toEqual({ ok: true, ...flags, operations: [{ ...summary, phases: ['created'] }] });
    expect(JSON.stringify(safeResult(raw, 'source status'))).not.toContain('SECRET');
  });
  it('accepts empty status without inferring rejection or authority', () => {
    expect(safeResult({ ...status(), operations: [] }, 'source status')).toEqual({ ok: true, ...flags, operations: [] });
  });
  it.each([
    { operationId: `${id}\n` }, { operationId: 'A'.repeat(32) }, { kind: 'SECRET' }, { outcome: 'absent' },
    { ownerLiveness: 'dead' }, { cleanupState: 'SECRET' }, { cleanupUncertain: 'false' }, { coordinationState: 'SECRET' },
    { authority: true }, { phases: null }, { phases: [{ phase: 'SECRET' }] },
    { phases: [{ phase: 'created' }, { phase: 'created' }] }, { phases: Array(7).fill({ phase: 'created' }) }
  ])('refuses entire status for malformed summary %j', override => {
    expect(safeResult({ ...status(), operations: [{ ...record(), ...override }] }, 'source status')).toEqual(refused);
  });
  it.each([null, {}, [null], [[]], Array(257).fill(record()), [record(), record()]])('refuses malformed/oversized/duplicate operations: %j', operations => {
    expect(safeResult({ ...status(), operations }, 'source status')).toEqual(refused);
  });
  it('allows all declared status phases and explicit enums', () => {
    const phases = ['created', 'authorized', 'intent', 'response', 'verification', 'terminal'].map(phase => ({ phase, data: 'SECRET' }));
    for (const outcome of [null, 'verified', 'rejected', 'unknown']) {
      expect(safeResult({ ...status(), operations: [{ ...record(), outcome, phases }] }, 'source status').ok).toBe(true);
    }
  });
  it('retains exact historical proof without granting handoff or mutation authority', () => {
    const raw = { ...historical(), owner: 'SECRET', acceptance: 'SECRET', stdout: 'SECRET', merged: true };
    expect(safeResult(raw, 'source reconcile')).toEqual(historical());
  });
  it.each(['inconclusive', 'desired-state-observed', 'conflicting'])('retains observational %s without inferring rejected effect', observationName => {
    const raw = { ...observation(), observation: observationName, number: 42 };
    expect(safeResult(raw, 'source reconcile')).toEqual(raw);
  });
  it.each([
    { operationId: 'SECRET' }, { kind: 'SECRET' }, { effect: 'rejected' }, { observation: 'SECRET' }, { attribution: 'SECRET' },
    { effect: 'verified' }, { attribution: 'exact-merge-identity' }, { observation: 'historical-verified' },
    { number: 0 }, { number: 1.5 }, { number: Number.MAX_SAFE_INTEGER + 1 }, { currentBaseMatches: 'SECRET' },
    { mergedCommit: 'A'.repeat(40) }, { mergedTree: `${'b'.repeat(40)}\n` }, { parent: 'SECRET' }
  ])('refuses malformed or contradictory reconciliation %j', override => {
    expect(safeResult({ ...observation(), ...override }, 'source reconcile')).toEqual(refused);
  });
  it.each(['number', 'mergedCommit', 'mergedTree', 'parent'])('requires historical proof field %s', field => {
    const raw = historical(); delete raw[field];
    expect(safeResult(raw, 'source reconcile')).toEqual(refused);
  });
  it.each(['push', 'pr'])('never accepts exact merge proof for %s', kind => {
    expect(safeResult({ ...historical(), kind }, 'source reconcile')).toEqual(refused);
  });
  it.each(['source status', 'source reconcile'])('forces observational flags even on %s refusal', action => {
    const base = action === 'source status' ? status() : observation();
    for (const override of [{ authority: true }, { readOnly: false }, { releaseHandoffBlocked: false }, { ok: false },
      { authority: undefined }, { readOnly: undefined }]) {
      expect(safeResult({ ...base, ...override, path: 'SECRET' }, action)).toEqual(refused);
    }
    expect(safeResult({ ok: false, error: { category: 'remote', message: 'SECRET' }, groups: ['SECRET'] }, action))
      .toEqual({ ...refused, error: { category: 'remote' } });
    expect(safeResult({ ok: false, error: { category: 'SECRET' } }, action)).toEqual(refused);
    expect(safeResult(null, action)).toEqual(refused);
  });
});

describe('new commands safe result boundaries', () => {
  it('gate status emits safe projection and suppresses ownerToken and private tokens', () => {
    const raw = {
      run: {
        runId: 'run-123',
        phase: 'terminal',
        status: 'passed',
        startedAt: 1000,
        endedAt: 2000,
        terminal: true,
        ownerToken: 'SECRET_TOKEN_DO_NOT_LEAK'
      },
      lastPhase: 'terminal',
      terminal: true,
      ownerLiveness: 'alive',
      cleanupUnknown: false,
      receipt: {
        runId: 'run-123',
        status: 'passed',
        startedAt: 1000,
        endedAt: 2000
      },
      ownerToken: 'SECRET_TOKEN_DO_NOT_LEAK',
      privatePath: '/home/keeper/private'
    };
    const res = safeResult(raw, 'gate status');
    expect(res).toEqual({
      ok: true,
      authority: false,
      readOnly: true,
      lastPhase: 'terminal',
      terminal: true,
      ownerLiveness: 'alive',
      cleanupUnknown: false,
      run: {
        runId: 'run-123',
        phase: 'terminal',
        status: 'passed',
        startedAt: 1000,
        endedAt: 2000,
        terminal: true
      },
      receipt: {
        runId: 'run-123',
        status: 'passed',
        startedAt: 1000,
        endedAt: 2000
      }
    });
    const serialized = JSON.stringify(res);
    expect(serialized).not.toContain('SECRET_TOKEN_DO_NOT_LEAK');
    expect(serialized).not.toContain('/home/keeper/private');
  });

  it('gate status returns safe refusal when status is refused or null', () => {
    const refused = safeResult({ status: 'refused' }, 'gate status');
    expect(refused).toEqual({
      ok: false,
      code: 'DELIVERY_OPERATION_REFUSED',
      authority: false,
      readOnly: true,
      status: 'refused',
      run: null,
      lastPhase: 'unknown',
      terminal: false,
      ownerLiveness: 'unknown',
      cleanupUnknown: true
    });
    expect(safeResult(null, 'gate status')).toMatchObject({ ok: false, code: 'DELIVERY_OPERATION_REFUSED' });
  });

  it('deploy readiness projects passive assessment with ready:false and blocker codes mapped', () => {
    const raw = {
      ready: true, // Attempted ready override in passive tier
      authority: true,
      blockers: [{ component: 'runtimeTzEnvelope', code: 'TZ_MISMATCH', action: 'SYNCHRONIZE_TIMEZONE_ENVELOPE', path: '/secret/path' }],
      unknown: [
        { component: 'mutableRoots', code: 'CONTAINER_ROOTS_UNASSESSED', detail: 'Secret details /private/container' },
        { component: 'selectedPluginMode', code: 'PLUGIN_METADATA_UNASSESSED', detail: 'Secret plugin info' }
      ],
      components: { runtimeTzEnvelope: { status: 'blocked' } },
      limitations: ['passive-tier-only'],
      secretData: 'DO_NOT_LEAK'
    };
    const res = safeResult(raw, 'deploy readiness');
    expect(res).toEqual({
      ok: true,
      assessmentComplete: true,
      ready: false, // strictly false
      authority: false,
      readOnly: true,
      blockerCount: 1,
      unknownCount: 2,
      blockers: [{ component: 'runtimeTzEnvelope', code: 'TZ_MISMATCH', reason: 'TZ_MISMATCH', action: 'SYNCHRONIZE_TIMEZONE_ENVELOPE' }],
      unknown: [
        { component: 'mutableRoots', code: 'CONTAINER_ROOTS_UNASSESSED', reason: 'CONTAINER_ROOTS_UNASSESSED' },
        { component: 'selectedPluginMode', code: 'PLUGIN_METADATA_UNASSESSED', reason: 'PLUGIN_METADATA_UNASSESSED' }
      ],
      components: { runtimeTzEnvelope: { status: 'blocked' } },
      limitations: ['passive-tier-only']
    });
    const serialized = JSON.stringify(res);
    expect(serialized).not.toContain('/secret/path');
    expect(serialized).not.toContain('/private/container');
    expect(serialized).not.toContain('DO_NOT_LEAK');
  });

  it('change impact projects commit OIDs, gate requirement flags, and sanitized preimage availability summary', () => {
    const raw = {
      base: 'a'.repeat(40),
      commit: 'b'.repeat(40),
      changedFiles: ['lib/resident-weight-ledger.js', 'new-care-file.js'],
      impactedCategories: ['care', 'contract'],
      requiresFullGate: true,
      waivesFullGate: false,
      needsReview: true,
      aggregateRequiredChecks: ['check-a', 'check-b'],
      affectedCareSelections: { weights: ['lib/resident-weight-ledger.js'] },
      bindingRefreshRequired: true,
      hasUnassessedImpact: false,
      priorPreimageComparisonRequired: true,
      preimageProofs: [
        {
          path: 'lib/resident-weight-ledger.js',
          priorPreimageAvailable: true,
          priorPreimageProof: 'verified',
          canProposeBinding: false,
          fileDigest: { algorithm: 'sha256', oldDigest: 'digest-old-value', newDigest: 'digest-new-value' },
          needsReview: true,
          requiredChecks: ['check-a']
        },
        {
          path: 'new-care-file.js',
          priorPreimageAvailable: false,
          priorPreimageProof: 'unavailable',
          canProposeBinding: false,
          fileDigest: { algorithm: 'sha256', oldDigest: null, newDigest: 'digest-new-value-2' },
          needsReview: true,
          requiredChecks: ['check-b']
        },
        {
          path: '../traversal-attack',
          priorPreimageAvailable: true,
          priorPreimageProof: 'verified'
        }
      ],
      secretPaths: ['/secret/internal/path'],
      privateContent: 'DO_NOT_LEAK'
    };
    const res = safeResult(raw, 'change impact');
    expect(res).toEqual({
      ok: true,
      authority: false,
      readOnly: true,
      base: 'a'.repeat(40),
      commit: 'b'.repeat(40),
      changedFilesCount: 2,
      impactedCategories: ['care', 'contract'],
      requiresFullGate: true,
      waivesFullGate: false,
      needsReview: true,
      priorPreimageComparisonRequired: true,
      preimageAvailability: {
        comparisonRequired: true,
        counts: {
          verified: 1,
          unavailable: 1,
          total: 2
        },
        entries: [
          {
            relativeRepoPath: 'lib/resident-weight-ledger.js',
            availability: 'verified',
            canProposeBinding: false,
            needsReview: true
          },
          {
            relativeRepoPath: 'new-care-file.js',
            availability: 'unavailable',
            canProposeBinding: false,
            needsReview: true
          }
        ]
      },
      aggregateRequiredChecks: ['check-a', 'check-b'],
      affectedCareSelections: { weights: ['lib/resident-weight-ledger.js'] },
      bindingRefreshRequired: true,
      hasUnassessedImpact: false
    });
    const str = JSON.stringify(res);
    expect(str).not.toContain('/secret/internal/path');
    expect(str).not.toContain('DO_NOT_LEAK');
    expect(str).not.toContain('traversal-attack');
    expect(str).not.toContain('digest-old-value');
    expect(str).not.toContain('digest-new-value');
  });

  it('artifact scaffold translates paths to basename allowlist and suppresses workspace path', () => {
    const raw = {
      workspaceDir: '/home/keeper/private/scaffold',
      files: ['/home/keeper/private/scaffold/deploy-request.json', '/home/keeper/private/scaffold/deploy-binding.json'],
      preserved: ['/home/keeper/private/scaffold/existing.json'],
      authority: true,
      readOnly: true
    };
    const res = safeResult(raw, 'artifact scaffold');
    expect(res).toEqual({
      ok: true,
      status: 'completed',
      authority: false,
      readOnly: false,
      counts: {
        written: 2,
        preserved: 1,
        total: 3
      },
      artifacts: ['deploy-request.json', 'deploy-binding.json'],
      preserved: ['existing.json']
    });
    expect(JSON.stringify(res)).not.toContain('/home/keeper/private/scaffold');
  });
});
