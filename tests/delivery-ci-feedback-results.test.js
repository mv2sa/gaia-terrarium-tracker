'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { runDelivery } = require('../scripts/delivery/cli');
const { safeResult } = require('../scripts/delivery/cli-results');
const { analyzeChangeImpact } = require('../scripts/delivery/change-impact');
const { frontendAdvisory, projectFrontendAdvisory } = require('../scripts/delivery/frontend-journeys');
const { gateEvidence } = require('../scripts/local-ci/gate-evidence');
const { projectGateTimingsResult } = require('../scripts/local-ci/gate-timings');
const { ALL_STAGE_COMMANDS, commandIdentity } = require('../scripts/local-ci/command-manifest');

const cleanupDirs = [];
afterEach(() => {
  while (cleanupDirs.length) fs.rmSync(cleanupDirs.pop(), { recursive: true, force: true });
});

function createGitFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-ci-feedback-'));
  cleanupDirs.push(dir);
  const git = args => execFileSync('/usr/bin/git', args, {
    cwd: dir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_AUTHOR_NAME: 'Test Author', GIT_AUTHOR_EMAIL: 'author@test.local',
      GIT_COMMITTER_NAME: 'Test Committer', GIT_COMMITTER_EMAIL: 'committer@test.local' }
  });
  git(['init', '-b', 'master']);
  git(['config', 'user.name', 'Test Committer']);
  git(['config', 'user.email', 'committer@test.local']);
  fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"delivery-feedback-fixture"}\n');
  git(['add', '.']);
  git(['commit', '-m', 'base']);
  const base = git(['rev-parse', 'HEAD']).trim();

  const changedPaths = [
    'tests/smoke/first-paint.spec.js',
    'public/style-guide.html',
    'public/app/features/unregistered/page.js'
  ];
  for (const relativePath of changedPaths) {
    const file = path.join(dir, relativePath);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `fixture: ${relativePath}\n`);
  }
  git(['add', '.']);
  git(['commit', '-m', 'frontend changes']);
  return { dir, base, commit: git(['rev-parse', 'HEAD']).trim() };
}

function expectImpactContract(result) {
  expect(result).toMatchObject({
    authority: false,
    readOnly: true,
    requiresFullGate: true,
    waivesFullGate: false,
    hasUnassessedImpact: true
  });
}

function withoutFrontendAdvisory(result) {
  const { frontendAdvisory: _, ...impact } = result;
  return impact;
}

const timingCandidate = () => ({ fingerprint: 'a'.repeat(64), candidateTree: 'b'.repeat(40),
  sourceDigest: 'c'.repeat(64), policyDigest: 'd'.repeat(64), dependencyDigest: 'e'.repeat(64),
  toolchainDigest: 'f'.repeat(64), environmentDigest: '1'.repeat(64), comparisonBase: '2'.repeat(40) });

function preserveTimings(cwd, { successCandidate = timingCandidate(), failureCandidate = successCandidate } = {}) {
  const producer = gateEvidence(cwd);
  const design = ALL_STAGE_COMMANDS.find(command => command.id === 'check-design');
  producer.preserve({ runId: '33333333-3333-4333-8333-333333333333', candidate: successCandidate,
    startedAt: 1000, endedAt: 1060, status: 'passed', results: [
      { id: commandIdentity(design), status: 'pass', durationMs: 25, signal: null },
      { id: 'test', status: 'pass', durationMs: 20, signal: null },
      { id: 'lint-js', status: 'warn', durationMs: 15, signal: null }
    ] });
  producer.preserve({ runId: '44444444-4444-4444-8444-444444444444', candidate: failureCandidate,
    startedAt: 2000, endedAt: 2090, status: 'failed', results: [
      { id: 'check-design', status: 'fail', durationMs: 35, signal: null },
      { id: 'test', status: 'error', durationMs: 30, signal: null },
      { id: 'check-size', status: 'pass', durationMs: 10, signal: null }
    ] });
}

function byteInventory(directory) {
  const entries = {};
  function visit(current, relative = '') {
    for (const name of fs.readdirSync(current).sort()) {
      const target = path.join(current, name);
      const child = relative ? `${relative}/${name}` : name;
      const stat = fs.lstatSync(target);
      if (stat.isDirectory()) {
        entries[child] = `directory:${stat.mode & 0o777}`;
        visit(target, child);
      } else if (stat.isSymbolicLink()) {
        entries[child] = `symlink:${fs.readlinkSync(target)}`;
      } else if (stat.isFile()) {
        entries[child] = `file:${stat.mode & 0o777}:${fs.readFileSync(target).toString('base64')}`;
      } else {
        entries[child] = `other:${stat.mode & 0o777}`;
      }
    }
  }
  visit(directory);
  return entries;
}

function gateStatusWithoutTimings(overrides = {}) {
  return {
    run: { runId: 'failed-current', phase: 'terminal', status: 'failed', startedAt: 100, endedAt: 200, terminal: true },
    lastPhase: 'terminal', terminal: true, ownerLiveness: 'dead', cleanupUnknown: false,
    receipt: { runId: 'receipt-current', status: 'passed', startedAt: 50, endedAt: 75 },
    failureSummary: { version: 1, runId: 'failed-current',
      candidate: { fingerprint: 'a'.repeat(64), candidateTree: 'b'.repeat(40) }, outcome: 'failed',
      failedCount: 1, notStartedCount: 0,
      failed: [{ id: 'check-design', status: 'fail', exitCode: 1, signal: null, durationMs: 25 }],
      notStarted: [], artifactIds: [], cleanupCertain: true },
    ...overrides
  };
}

function withoutTimings(result) {
  const { timings: _, ...status } = result;
  return status;
}

describe('delivery CLI frontend advisory result boundary', () => {
  test('projects only the canonical advisory from actual change-impact analysis', () => {
    const fixture = createGitFixture();
    const report = analyzeChangeImpact({ cwd: fixture.dir, base: fixture.base, commit: fixture.commit });
    const canonical = projectFrontendAdvisory(report.frontendAdvisory);
    const result = safeResult(report, 'change impact');

    expect(canonical.valid).toBe(true);
    expect(result.frontendAdvisory).toEqual(canonical.value);
    expectImpactContract(result);
    expect(result.frontendAdvisory.selectionComplete).toBe(false);
    expect(result.frontendAdvisory.commands).toEqual([
      { kind: 'smoke', journeyIds: ['first-paint'],
        command: 'npx --no-install playwright test --config=playwright.smoke.config.js tests/smoke/first-paint.spec.js --workers=4' },
      { kind: 'visual', journeyIds: ['style-guide-visual', 'ex03-evidence-visual'],
        command: 'npx --no-install playwright test --config=playwright.config.js tests/visual/style-guide.spec.js tests/visual/ex03-evidence.spec.js --workers=1' }
    ]);
    expect(result.frontendAdvisory.unassessedFrontendPaths).toContain('public/app/features/unregistered/page.js');
    expect(JSON.stringify(result)).not.toContain('bindings');
  });

  test('runDelivery returns advisory data from the actual Git-backed analysis without running commands', async () => {
    const fixture = createGitFixture();
    const result = await runDelivery(['change', 'impact', '--base', fixture.base, '--commit', fixture.commit,
      '--cwd', fixture.dir], { env: {} });

    expect(result.exitCode).toBe(0);
    expectImpactContract(result.result);
    expect(result.result.changedFilesCount).toBe(3);
    expect(result.result.frontendAdvisory.commands.map(({ kind, command }) => ({ kind, command }))).toEqual([
      { kind: 'smoke', command: 'npx --no-install playwright test --config=playwright.smoke.config.js tests/smoke/first-paint.spec.js --workers=4' },
      { kind: 'visual', command: 'npx --no-install playwright test --config=playwright.config.js tests/visual/style-guide.spec.js tests/visual/ex03-evidence.spec.js --workers=1' }
    ]);
    expect(result.result.frontendAdvisory.commands.every(({ command }) =>
      command.startsWith('npx --no-install playwright test --config=') && !command.includes(';') && !command.includes('&&'))).toBe(true);
    expect(result.result.frontendAdvisory.unassessedFrontendPaths).toContain('public/app/features/unregistered/page.js');
    expect(JSON.stringify(result)).not.toContain('fixture:');
  });

  test('omits the optional advisory for legacy change-impact results', () => {
    const fixture = createGitFixture();
    const report = analyzeChangeImpact({ cwd: fixture.dir, base: fixture.base, commit: fixture.commit });
    delete report.frontendAdvisory;
    const result = safeResult(report, 'change impact');

    expect(result).not.toHaveProperty('frontendAdvisory');
    expectImpactContract(result);
  });

  test.each([
    ['null', () => null, 'malformed-frontend-advisory'],
    ['poisoned command', advisory => ({ ...advisory, commands: [{ kind: 'smoke', journeyIds: [], command: 'rm -rf /; echo poison' }] }), 'malformed-frontend-advisory'],
    ['malformed path', advisory => ({ ...advisory, matchedSources: advisory.matchedSources.map((source, index) =>
      index === 0 ? { ...source, path: '../private/secret.js' } : source) }), 'malformed-frontend-advisory'],
    ['oversized path budget', () => frontendAdvisory(Array.from({ length: 101 }, (_, index) =>
      `public/css/advisory-${index}.css`)), 'frontend-advisory-budget']
  ])('fails closed on %s and preserves existing impact fields', (label, makeAdvisory, error) => {
    const fixture = createGitFixture();
    const report = analyzeChangeImpact({ cwd: fixture.dir, base: fixture.base, commit: fixture.commit });
    const baseline = safeResult(report, 'change impact');
    const raw = { ...report, frontendAdvisory: makeAdvisory(report.frontendAdvisory), privatePayload: 'DO_NOT_LEAK' };
    const result = safeResult(raw, 'change impact');

    expect(result.frontendAdvisory).toEqual({ authority: false, selectionComplete: false,
      fullGateRequired: true, error });
    expect(withoutFrontendAdvisory(result)).toEqual(withoutFrontendAdvisory(baseline));
    expectImpactContract(result);
    expect(result.frontendAdvisory.commands).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain('rm -rf');
    expect(JSON.stringify(result)).not.toContain('../private');
    expect(JSON.stringify(result)).not.toContain('DO_NOT_LEAK');
    expect(label).toBeTruthy();
  });

  test('runDelivery projects gate-evidence timings canonically without changing retained bytes', async () => {
    const fixture = createGitFixture();
    preserveTimings(fixture.dir);
    const gitDir = execFileSync('/usr/bin/git', ['rev-parse', '--absolute-git-dir'], { cwd: fixture.dir, encoding: 'utf8' }).trim();
    const before = byteInventory(gitDir);
    const result = await runDelivery(['gate', 'status', '--cwd', fixture.dir], { env: {} });
    const after = byteInventory(gitDir);

    expect(result.exitCode).toBe(0);
    expect(result.result).toMatchObject({ ok: true, authority: false, readOnly: true, run: null,
      lastPhase: 'none', terminal: false, ownerLiveness: 'none', cleanupUnknown: false });
    expect(projectGateTimingsResult(result.result.timings)).toEqual(result.result.timings);
    expect(result.result.timings).toMatchObject({ evidenceStatus: 'available',
      slots: { success: { status: 'passed', runId: '33333333-3333-4333-8333-333333333333' },
        failure: { status: 'failed', runId: '44444444-4444-4444-8444-444444444444' } } });
    expect(result.result.timings.topSlowest.map(({ slot, id, durationMs }) => [slot, id, durationMs])).toEqual([
      ['failure', 'check-design', 35], ['failure', 'test', 30], ['success', 'check-design', 25],
      ['success', 'test', 20], ['success', 'lint-js', 15]
    ]);
    expect(result.result.timings.comparisons.find(row => row.id === 'check-design')).toMatchObject({
      candidateRelation: 'same-candidate', success: { status: 'pass', durationMs: 25 },
      failure: { status: 'fail', durationMs: 35 }, deltaMs: 10
    });
    expect(after).toEqual(before);
  });

  test('timing comparisons stay null for different or incomplete candidate identities', async () => {
    const fixture = createGitFixture();
    const successCandidate = timingCandidate();
    const differentCandidate = { ...successCandidate, sourceDigest: '9'.repeat(64) };
    preserveTimings(fixture.dir, { successCandidate, failureCandidate: differentCandidate });
    let result = await runDelivery(['gate', 'status', '--cwd', fixture.dir], { env: {} });
    let comparison = result.result.timings.comparisons.find(row => row.id === 'check-design');
    expect(comparison).toMatchObject({ candidateRelation: 'different-candidate', deltaMs: null });

    const incompleteCandidate = { ...successCandidate };
    delete incompleteCandidate.toolchainDigest;
    const producer = gateEvidence(fixture.dir);
    producer.preserve({ runId: '55555555-5555-4555-8555-555555555555', candidate: incompleteCandidate,
      startedAt: 3000, endedAt: 3070, status: 'failed', results: [
        { id: 'check-design', status: 'fail', durationMs: 70, signal: null }
      ] });
    result = await runDelivery(['gate', 'status', '--cwd', fixture.dir], { env: {} });
    comparison = result.result.timings.comparisons.find(row => row.id === 'check-design');
    expect(comparison).toMatchObject({ candidateRelation: 'unknown', deltaMs: null });
  });

  test('legacy gate status omits absent timings, and malformed timings only become canonical unknown', async () => {
    const fixture = createGitFixture();
    preserveTimings(fixture.dir);
    const cliResult = await runDelivery(['gate', 'status', '--cwd', fixture.dir], { env: {} });
    const validTimings = cliResult.result.timings;
    const legacy = safeResult({ run: null, lastPhase: 'none', terminal: false, ownerLiveness: 'none', cleanupUnknown: false }, 'gate status');
    expect(legacy).toEqual({ ok: true, authority: false, readOnly: true, run: null, lastPhase: 'none',
      terminal: false, ownerLiveness: 'none', cleanupUnknown: false });
    const baseStatus = gateStatusWithoutTimings();
    const baseline = safeResult({ ...baseStatus, timings: validTimings }, 'gate status');
    const expectedUnknown = projectGateTimingsResult(null);
    expect(baseline).toMatchObject({ authority: false, readOnly: true, terminal: true, lastPhase: 'terminal',
      ownerLiveness: 'dead', cleanupUnknown: false, run: { runId: 'failed-current', status: 'failed' },
      receipt: { runId: 'receipt-current', status: 'passed' },
      failureSummary: { runId: 'failed-current', failedCount: 1, outcome: 'failed' } });
    const tampered = [
      value => ({ ...value, topSlowest: value.topSlowest.map((row, index) => index ? row : { ...row, durationMs: 999 }) }),
      value => ({ ...value, comparisons: value.comparisons.map((row, index) => index ? row : { ...row, deltaMs: 999 }) }),
      value => ({ ...value, privateTimingPayload: 'DO_NOT_LEAK' }),
      value => ({ ...value, slots: { ...value.slots,
        success: { ...value.slots.success,
          commands: value.slots.success.commands.map((row, index) => index ? row : { ...row, durationMs: -1 }) }
      } })
    ];

    for (const mutate of tampered) {
      const result = safeResult({ ...baseStatus, timings: mutate(JSON.parse(JSON.stringify(validTimings))) }, 'gate status');
      expect(result.timings).toEqual(expectedUnknown);
      expect(withoutTimings(result)).toEqual(withoutTimings(baseline));
      expect(JSON.stringify(result.timings)).not.toContain('DO_NOT_LEAK');
    }

    const accessor = { ...baseStatus };
    Object.defineProperty(accessor, 'timings', { enumerable: true, get() { throw new Error('DO_NOT_LEAK'); } });
    const accessorResult = safeResult(accessor, 'gate status');
    expect(accessorResult.timings).toEqual(expectedUnknown);
    expect(withoutTimings(accessorResult)).toEqual(withoutTimings(baseline));
    expect(JSON.stringify(accessorResult.timings)).not.toContain('DO_NOT_LEAK');
  });
});
