'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { spawnSync } = require('node:child_process');
const { parseArguments, buildReport } = require('./helpers/blue-whale-c20-fb-profile');
const { validateWorkerPath, WORKER_PATH, FB_WORKER_PATH,
  runSupervisedWorker } = require('./helpers/blue-whale-c20-fa-supervisor');
const { validateReport, publishReportSibling } = require('./helpers/blue-whale-c20-fa-report');
const { FB_EXECUTION_FILES } = require('./helpers/blue-whale-c20-fb-worker');
const { PROJECT_ROOT, sha256 } = require('./helpers/blue-whale-c20-fa-policy');
const { createSourceAccessGuard } = require('./helpers/blue-whale-c20-fb-recovery');
const { createFaFixture, closeFaFixture } = require('./helpers/blue-whale-c20-fa-fixture');
const { freezeExpected, createControlledMutationPlan, serializeMutationPlan, decodeMutationPlan,
  applyControlledFixtureMutation, assertMutationMatchesPlan, expectationSha256 } = require('./helpers/blue-whale-c20-fb-fixture');

const tempRoots = [];
const activeFixtures = [];

function makeTempRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'c20-fb-profile-test-'));
  fs.chmodSync(root, 0o700);
  tempRoots.push(root);
  return root;
}

function fakeChild() {
  const child = new EventEmitter();
  child.pid = 424244;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = signal => { process.nextTick(() => child.emit('close', null, signal)); return true; };
  return child;
}

function reportFixture() {
  const sourceGraph = { schemaVersion: 1, complete: true, verifiedForExecution: true,
    entries: [{ relativePath: 'tests/helpers/blue-whale-c20-fb-worker.js', sha256: 'a'.repeat(64), sizeBytes: 32 }],
    sha256: 'b'.repeat(64), entryCount: 1, preMeasurementSha256: 'c'.repeat(64),
    postMeasurementSha256: 'c'.repeat(64), lazyInputs: [], lazyInputCount: 0,
    lazyInputSha256: sha256(Buffer.from('[]')), moduleLoadHashingOverheadMs: null,
    moduleLoadBound: null, failureCode: null };
  const engine = { pathLabel: 'BW_C20_TEST_ENGINE_DIR/restic', version: '0.19.1',
    binarySha256: 'd'.repeat(64), sizeBytes: 512, mode: 0o700 };
  const frame = { ok: true, failureCode: null, cleanupSettled: true,
    execution: { engineIdentityValidated: true, sourceGraphFrozenBeforeMeasurement: true,
      sourceGraphVerifiedAfterMeasurement: true, captureServiceCreated: true,
      captureInvocations: 3, captureReturns: 2, coherentSourceCutAttempts: 3,
      coherentSourceCutAcquired: true, realStageInvocations: 3,
      namedWriterLaunches: 1, namedWriterSettlements: 1, fixturesCreated: 1,
      nativeReconstructionCases: 15, independentReadbackCases: 3 },
    runtime: null, engine: null, result: { status: 'complete', caseCount: 15, cases: [] } };
  return { sourceGraph, engine, frame };
}

afterEach(() => {
  while (activeFixtures.length) closeFaFixture(activeFixtures.pop());
  while (tempRoots.length) fs.rmSync(tempRoots.pop(), { recursive: true, force: true });
});

test('Fb profile has a distinct strict fixture-root CLI and fixed worker identity', () => {
  expect(parseArguments(['--fixture-root', '/private/fb-fixtures'])).toEqual({ fixtureRoot: '/private/fb-fixtures' });
  expect(() => parseArguments([])).toThrow(expect.objectContaining({ code: 'C20_FB_PROFILE_USAGE_INVALID' }));
  expect(() => parseArguments(['--fixture-root', '/a', '--unexpected'])).toThrow(
    expect.objectContaining({ code: 'C20_FB_PROFILE_USAGE_INVALID' }));
  expect(WORKER_PATH).toBe(require.resolve('./helpers/blue-whale-c20-fa-worker'));
  expect(FB_WORKER_PATH).toBe(require.resolve('./helpers/blue-whale-c20-fb-worker'));
  expect(validateWorkerPath(WORKER_PATH)).toBe(WORKER_PATH);
  expect(validateWorkerPath(FB_WORKER_PATH)).toBe(FB_WORKER_PATH);
  expect(() => validateWorkerPath(path.join(PROJECT_ROOT, 'tests/helpers/unapproved-worker.js')))
    .toThrow(expect.objectContaining({ code: 'C20_FA_WORKER_SPAWN_FAILED' }));
});

test('supervisor dispatches the explicitly selected canonical Fb worker while Fa remains default', async () => {
  const fixtureRoot = makeTempRoot();
  const runRoot = path.join(fixtureRoot, 'run-0123456789abcdef');
  fs.mkdirSync(runRoot, { mode: 0o700 });
  const child = fakeChild();
  const spawn = jest.fn(() => child);
  const pending = runSupervisedWorker({ fixtureRoot, runRoot, engineDir: '/private/engine', workerPath: FB_WORKER_PATH,
    spawnImpl: spawn, supervisorDependencies: { childCloseBudgetMs: 100 } });
  expect(spawn).toHaveBeenCalledWith(process.execPath, [FB_WORKER_PATH], expect.objectContaining({ detached: true, shell: false }));
  child.emit('error', new Error('test-only spawn signal'));
  await expect(pending).resolves.toMatchObject({ ok: false, failureCode: 'C20_FA_WORKER_SPAWN_FAILED' });
  child.stdout.destroy(); child.stderr.destroy();
  const defaultChild = fakeChild();
  let defaultArgs;
  const defaultPending = runSupervisedWorker({ fixtureRoot, runRoot, engineDir: '/private/engine',
    spawnImpl: (_node, args) => { defaultArgs = args; return defaultChild; },
    supervisorDependencies: { childCloseBudgetMs: 100 } });
  expect(defaultArgs).toEqual([WORKER_PATH]);
  defaultChild.emit('error', new Error('test-only spawn signal'));
  await expect(defaultPending).resolves.toMatchObject({ ok: false, failureCode: 'C20_FA_WORKER_SPAWN_FAILED' });
  defaultChild.stdout.destroy(); defaultChild.stderr.destroy();
});

test('fixed Fb execution inventory binds its named entry, worker, scenario, fixtures, and shared runtime', () => {
  for (const relativePath of ['package-lock.json', 'tests/profiles/blue-whale-c20-fb.profile.js',
    'tests/helpers/blue-whale-c20-fb-worker.js', 'tests/helpers/blue-whale-c20-fb-scenario.js',
    'tests/helpers/blue-whale-c20-fb-profile.js', 'tests/helpers/blue-whale-c20-fb-evidence.js',
    'tests/helpers/blue-whale-c20-fb-fixture.js', 'tests/helpers/blue-whale-c20-fb-recovery.js',
    'tests/helpers/blue-whale-c20-fb-faults.js', 'tests/helpers/blue-whale-c20-fa-policy.js',
    'tests/helpers/blue-whale-c20-fa-supervisor.js', 'lib/services/backup-recovery.js',
    'scripts/blue-whale-apply-context.js']) {
    expect(FB_EXECUTION_FILES).toContain(relativePath);
    expect(fs.statSync(path.join(PROJECT_ROOT, relativePath)).isFile()).toBe(true);
  }
});

test('cold qualified worker preloads native SQLite before freezing a stable fixed source graph', () => {
  const workerPath = require.resolve('./helpers/blue-whale-c20-fb-worker');
  const policyPath = require.resolve('./helpers/blue-whale-c20-fa-policy');
  const source = `const worker=require(${JSON.stringify(workerPath)});` +
    `const policy=require(${JSON.stringify(policyPath)});` +
    'const frozen=worker.preloadExecutionDependencies();' +
    'const after=policy.collectSourceGraph({explicitPaths:worker.FB_EXECUTION_FILES});' +
    'const native=frozen.entries.some(item=>item.relativePath.endsWith("better_sqlite3.node"));' +
    'process.stdout.write(JSON.stringify({nativeBindingBound:native,graphStable:frozen.sha256===after.sha256,entryCount:frozen.entryCount}));';
  const result = spawnSync(process.execPath, ['-e', source], { cwd: PROJECT_ROOT,
    env: { ...process.env, PATH: process.env.PATH || '/usr/bin:/bin' },
    encoding: 'utf8', timeout: 30000, maxBuffer: 8192 });
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(0);
  expect(result.stderr).toBe('');
  expect(JSON.parse(result.stdout)).toEqual(expect.objectContaining({ nativeBindingBound: true, graphStable: true }));
});

test('injected filesystem and database source reads are explicitly denied by the reconstruction guard', () => {
  const root = makeTempRoot();
  const roots = Object.fromEntries(['N', 'R', 'T', 'A'].map(name => {
    const directory = path.join(root, name);
    fs.mkdirSync(directory, { mode: 0o700 });
    return [name, directory];
  }));
  const sourceFile = path.join(roots.N, 'generated-source.json');
  fs.writeFileSync(sourceFile, '{}', { mode: 0o600 });
  const ledger = { guardedOperations: 0, sourceAccessAttempts: 0 };
  const guard = createSourceAccessGuard({ roots });
  expect(() => guard.fs.readFileSync(sourceFile)).toThrow(expect.objectContaining({ code: 'C20_FB_SOURCE_ACCESS_BLOCKED' }));
  expect(() => new guard.Database(path.join(roots.A, 'sensor-authority.sqlite')))
    .toThrow(expect.objectContaining({ code: 'C20_FB_SOURCE_ACCESS_BLOCKED' }));
  guard.close(ledger);
  expect(guard.attempts()).toEqual(['readFileSync', 'DatabaseConstructor']);
  expect(ledger).toEqual({ guardedOperations: 1, sourceAccessAttempts: 2 });
});

test('B expectation is frozen from A plus one exact append event and media payload before mutation', () => {
  const root = makeTempRoot();
  const fixture = createFaFixture(path.join(root, 'generated'), { workload: 'baseline' });
  activeFixtures.push(fixture);
  const expectedA = freezeExpected(fixture);
  const expectedASha256 = expectationSha256(expectedA);
  const plan = createControlledMutationPlan(fixture, expectedA);
  const encoded = serializeMutationPlan(plan);
  const decoded = decodeMutationPlan(encoded);
  expect(Buffer.byteLength(encoded)).toBeLessThan(3000);
  expect(decoded.databaseEvent).toEqual(plan.authorityEvent.databaseEvent);
  expect(plan.expectedB.authorityRows.sensor_events).toHaveLength(expectedA.authorityRows.sensor_events.length + 1);
  expect(plan.expectedB.mediaFiles.size).toBe(expectedA.mediaFiles.size + 1);

  const altered = JSON.parse(encoded);
  altered.databaseEvent.raw_value += 1;
  expect(() => decodeMutationPlan(JSON.stringify(altered)))
    .toThrow(expect.objectContaining({ code: 'C20_FB_MUTATION_INVALID' }));

  applyControlledFixtureMutation({ notesRoot: fixture.roots.N, authorityDbPath: fixture.dbPath,
    timelapseRoot: fixture.roots.T, plan: decoded });
  expect(assertMutationMatchesPlan(fixture, plan)).toBe(true);
  expect(expectationSha256(expectedA)).toBe(expectedASha256);
});

test('Fb report binds case evidence without inheriting Fa identity or exposing private data', () => {
  const root = makeTempRoot();
  const fixtureRoot = path.join(root, 'fixtures');
  fs.mkdirSync(fixtureRoot, { mode: 0o700 });
  const { sourceGraph, engine, frame } = reportFixture();
  const report = buildReport({ failureCode: null, sourceGraph, runtime: {
    platform: 'linux', architecture: 'x64', nodeVersion: process.version,
    nodeModuleAbi: process.versions.modules, opensslVersion: process.versions.openssl,
    nodeExecutableSha256: 'e'.repeat(64), nodeExecutableLabel: 'process.execPath (path omitted)',
    packageLockSha256: 'f'.repeat(64), nodePathInputCount: 1, nodePathInputsSha256: '0'.repeat(64)
  }, engine, supervisor: { started: true, ok: true, failureCode: null, childExitCode: 0,
    childSignal: null, childCloseObserved: true, ownedProcessGroupVerified: true,
    ownedProcessGroupQuiescent: true, hadOwnedGroupSurvivors: false, cleanupSettled: true,
    workerWallMs: 20, supervisorSampledWorkerPeakRssBytes: 1024, supervisorRssSampleCount: 1,
    workerRssScope: 'supervised Node worker PID only; excludes Restic and all descendants', frame },
    runRootRetained: false, runRootToken: 'run-0123456789abcdef' });
  expect(report.milestone).toBe('C20-Fb');
  expect(report.authority).toBe(false);
  expect(report.result.status).toBe('complete');
  expect(report.outcome).toBe('failed-or-incomplete');
  expect(report.failureCode).toBe('C20_FB_SCENARIO_EVIDENCE_INVALID');
  expect(validateReport(report)).toBe(report);
  const published = publishReportSibling(fixtureRoot, report, '0123456789abcdef', 'C20-Fb');
  expect(published.fileName).toBe('blue-whale-c20-fb-0123456789abcdef.json');
  const bytes = fs.readFileSync(path.join(root, published.fileName), 'utf8');
  expect(bytes).toContain('C20-Fb');
  expect(bytes).not.toContain(root);
  expect(bytes).not.toContain('rawContents');
  expect(() => publishReportSibling(fixtureRoot, { ...report, privatePath: root }, '0123456789abcdef', 'C20-Fb'))
    .toThrow(expect.objectContaining({ code: 'C20_FA_REPORT_WRITE_FAILED' }));
});
