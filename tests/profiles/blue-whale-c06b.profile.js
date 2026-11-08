'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { createEvidence } = require('../helpers/blue-whale-c05a-evidence');
const { BUDGETS, preflight } = require('../helpers/blue-whale-c05b');
const { privateDirectory, fail } = require('../helpers/blue-whale-c05a-policy');
const { sha256 } = require('../helpers/blue-whale-c05a-artifacts');
const { observeUnexpectedWorkerOutput } = require('../helpers/blue-whale-c06b-profile-output');
const { phaseBudgetPolicy, caseBudget } = require('../helpers/blue-whale-c06b-profile-budgets');
const { runC06bWorker: runWorker } = require('../helpers/blue-whale-c06b-supervisor');

// These IDs are accepted by the unchanged reviewed C05b process supervisor.
// The worker interprets them only as fixed C06-b qualification cases.
const CASES = ['baseline', 'pattern-1mib', 'pattern-50mib', 'pattern-512mib', 'entries-5000', 'native-lifecycle'];
const FAULT_CASE = 'post-cancel-failure-cleanup';
const evidence = createEvidence([...CASES, 'aggregate-memory-growth', FAULT_CASE]);
const accepted = new Map(), failures = [];
const diagnosticArtifacts = [];
let root, workspace, provenance, retainRoot = false, blocked = false, blockedReason = null;
const MAX_CASE_BUDGET_MS = Math.max(BUDGETS.caseMs, ...CASES.map(caseBudget));
jest.setTimeout(MAX_CASE_BUDGET_MS + 30000);

// Reuse the frozen C05 process boundary and only replace its one fixed worker
// path. No caller-supplied path, C05 worker operation, or shell command is run.
function spawnGaiaWorker(binary, args, options) {
  const original = require.resolve('../helpers/blue-whale-c05b-worker');
  const index = args.indexOf(original);
  if (binary !== '/bin/bash' || index < 0 || args.filter(value => value === original).length !== 1 ||
      args[index - 1] !== '--max-old-space-size=128') fail('C06B_SOURCE_BINDING_BLOCKED');
  const bound = [...args];
  bound[index] = require.resolve('../helpers/blue-whale-c06b-worker');
  bound[2] = 'c06b-worker';
  const child = spawn(binary, bound, options);
  observeUnexpectedWorkerOutput(child, path.join(process.env.C05_ARTIFACT_ROOT, 'reports'), bound[index + 1]);
  return child;
}

function spawnFailureWorker(binary, args, options) {
  const original = require.resolve('../helpers/blue-whale-c05b-worker');
  const index = args.indexOf(original);
  if (binary !== '/bin/bash' || index < 0 || args.filter(value => value === original).length !== 1 ||
      args[index - 1] !== '--max-old-space-size=128') fail('C06B_SOURCE_BINDING_BLOCKED');
  const bound = [...args]; bound[index] = require.resolve('../helpers/blue-whale-c06b-profile-failure-worker');
  bound[2] = 'c06b-failure-worker';
  return spawn(binary, bound, options);
}

beforeAll(() => {
  try {
    const artifactRoot = process.env.C05_ARTIFACT_ROOT;
    privateDirectory(artifactRoot);
    const pins = require('../fixtures/blue-whale-c05a-artifacts.json');
    const frozen = JSON.parse(fs.readFileSync(path.join(artifactRoot,
      'reports/c05b-reviewed-candidate-20261104-r3/source-manifest.json'), 'utf8'));
    const supervisor = frozen.sources.find(entry => entry.path === 'tests/helpers/blue-whale-c05b.js');
    const liveSupervisorHash = sha256(fs.readFileSync(require.resolve('../helpers/blue-whale-c05b')));
    const c06bSupervisorHash = sha256(fs.readFileSync(require.resolve('../helpers/blue-whale-c06b-supervisor')));
    const installedPackage = path.dirname(require.resolve('@zip.js/zip.js/package.json'));
    const installedNativePath = path.join(installedPackage, 'index-native.cjs');
    const installedNativeSha256 = sha256(fs.readFileSync(installedNativePath));
    const binaryPath = path.join(artifactRoot, '7zip/7zz');
    const binaryStat = fs.lstatSync(binaryPath);
    const sevenZipSha256 = sha256(fs.readFileSync(binaryPath));
    if (!supervisor || supervisor.sha256 !== liveSupervisorHash ||
        installedNativeSha256 !== pins.candidate.entrySha256 ||
        !binaryStat.isFile() || binaryStat.isSymbolicLink() || binaryStat.uid !== process.getuid() ||
        sevenZipSha256 !== pins.sevenZip.binarySha256) fail('C06B_SOURCE_BINDING_BLOCKED');
    provenance = { node: process.version, platform: process.platform, arch: process.arch,
      zipJsVersion: pins.candidate.version, installedNativeSha256,
      c05SupervisorSha256: liveSupervisorHash, c06bSupervisorSha256: c06bSupervisorHash,
      sevenZipBinarySha256: sevenZipSha256,
      sevenZipVersion: pins.sevenZip.version };
    root = fs.mkdtempSync(path.join(artifactRoot, 'c06b-probe-'));
    fs.chmodSync(root, 0o700);
    preflight(root);
  } catch (error) {
    blocked = true;
    blockedReason = /^[A-Z0-9_]+$/.test(error?.code || '') ? error.code : 'C06B_PROFILE_BLOCKED';
    if (!root) fail('C06B_PROFILE_BLOCKED');
  }
});

beforeEach(() => {
  if (blocked || !root) fail('C06B_PROFILE_BLOCKED');
  preflight(root);
  workspace = fs.mkdtempSync(path.join(root, 'case-'));
  fs.chmodSync(workspace, 0o700);
});

afterEach(() => {
  if (!workspace) return;
  if (retainRoot) { workspace = undefined; return; }
  try { evidence.completeCase(workspace); }
  catch (error) { blocked = true; throw error; }
  finally { workspace = undefined; }
});

afterAll(() => {
  if (!root) return;
  const reports = path.join(process.env.C05_ARTIFACT_ROOT, 'reports');
  privateDirectory(reports);
  const reportPath = path.join(reports, `c06b-${crypto.randomBytes(8).toString('hex')}.json`);
  evidence.publish(root, reportPath, {
    schemaVersion: 1,
    milestone: 'C06-b',
    observedAt: new Date().toISOString(),
    fullGate: false,
    productionActivated: false,
    published: false,
    actualBoundary: 'loopback HTTP multipart job upload -> encrypted authenticated preview -> confirmed job apply/resume; Owner authorization is a test-only allow stub, no server/auth activation',
    scope: 'Generated isolated fixtures, actual Gaia restore jobs and pinned Ubuntu x64/Node22 worker resource evidence',
    artifactPins: provenance,
    budgets: BUDGETS,
    phaseBudgetPolicy: phaseBudgetPolicy(),
    failures,
    profileBlocked: blocked,
    admissionBlockCode: blockedReason,
    diagnosticArtifacts,
    retainedWorkspace: retainRoot ? 'private C06-b qualification root retained after unknown child settlement' : null,
    retainedQualificationRoot: retainRoot ? path.basename(root) : null,
    supervision: 'Reviewed C05b supervisor for other cases; fixed C06-b supervisor adapter for entries-5000 only. Both use the same fixed child argv, environment, process-group quiescence, FD limit 64, and Node heap 128 MiB.',
    unqualified: ['whole-server RSS', 'native 7-Zip peak RSS', 'page-cache/physical allocation',
      'physical ENOSPC and power-loss durability', 'other platforms', 'live Owner authentication',
      'SQLite/sensor-authority activation', 'protected/continuity restore', 'C07/C08'],
    measurementLimits: 'Node worker peak RSS and sampled descriptor count; scratch evidence is logical file-size accounting at named-operation boundaries, not physical filesystem high-water'
  }, { retainRoot });
  console.info(`C06B_SANITIZED_REPORT ${reportPath}`);
});

test.each(CASES)('actual encrypted restore job boundary: %s', async id => {
  let result;
  try {
    result = await runWorker({ id, artifactRoot: process.env.C05_ARTIFACT_ROOT,
      workspace, spawnImpl: spawnGaiaWorker });
    expect(result.milestone).toBe('C06-b');
    expect(result.ownedGroupQuiescent).toBe(true);
    expect(result.peakNodeRssBytes).toBeLessThanOrEqual(BUDGETS.nodeRssBytes);
    expect(result.peakFdSample).toBeLessThanOrEqual(BUDGETS.fileDescriptors);
    expect(result.fdEndEqualsBaseline).toBe(true);
    expect(result.inheritedHardFdLimit).toBe(64);
    expect(result.unsettledCleanup).toBe(false);
    accepted.set(id, result);
    evidence.propose(result);
  } catch (error) {
    blocked = true;
    const groupQuiescent = error.groupQuiescent === true || result?.ownedGroupQuiescent === true;
    if (groupQuiescent) {
      // Copy only fixed-schema diagnostics before removing generated payloads
      // whose entire process group is already confirmed stopped.
      const directory = path.join(process.env.C05_ARTIFACT_ROOT, 'reports', `c06b-diagnostic-${crypto.randomBytes(8).toString('hex')}`);
      fs.mkdirSync(directory, { mode: 0o700 });
      for (const [source, name] of [[path.join(workspace, '.c06b-progress'), 'progress.txt'],
        [path.join(workspace, '.c06b-phase-metrics.json'), 'phase-metrics.json'],
        [path.join(workspace, 'installation', '.c06b-cancel-witness.json'), 'cancel-witness.json']]) {
        try { fs.copyFileSync(source, path.join(directory, name), fs.constants.COPYFILE_EXCL); }
        catch (copyError) { if (copyError.code !== 'ENOENT') { retainRoot = true; throw copyError; } }
      }
      fs.writeFileSync(path.join(directory, 'failure.json'), JSON.stringify({ id, code: error.code,
        ownedGroupQuiescent: true, supervisedElapsedMs: error.supervisedElapsedMs,
        workerFailureCode: error.measurements?.failureCode || error.measurements?.diagnosticCode || null }), { flag: 'wx', mode: 0o600 });
      diagnosticArtifacts.push(path.basename(directory));
    } else retainRoot = true;
    failures.push({ id, code: error.code || 'C06B_EVIDENCE_ASSERTION', groupQuiescent: groupQuiescent || error.groupQuiescent,
      measurements: error.measurements });
    throw error;
  }
});

test('integrated actual-job 50-to-512 MiB RSS growth stays within the measured-range ceiling', () => {
  const small = accepted.get('pattern-50mib'), large = accepted.get('pattern-512mib');
  expect(Boolean(small && large)).toBe(true);
  const growthBytes = large.peakNodeRssBytes - small.peakNodeRssBytes;
  expect(growthBytes).toBeLessThanOrEqual(BUDGETS.aggregateRssGrowthBytes);
  const row = { id: 'aggregate-memory-growth', passed: true, growthBytes,
    rss50MiBBytes: small.peakNodeRssBytes, rss512MiBBytes: large.peakNodeRssBytes,
    ceilingBytes: BUDGETS.aggregateRssGrowthBytes };
  accepted.set(row.id, row);
  evidence.propose(row);
});

test('intentional post-cancellation assertion failure settles HTTP resources and exits its owned group', async () => {
  let failure;
  try { await runWorker({ id: 'native-lifecycle', artifactRoot: process.env.C05_ARTIFACT_ROOT, workspace, spawnImpl: spawnFailureWorker }); }
  catch (error) { failure = error; }
  try {
    expect(failure).toMatchObject({ code: 'C05_WORKER_REJECTED', groupQuiescent: true,
      measurements: { diagnosticCode: 'C06B_INTENTIONAL_POST_CANCEL_FAILURE', intentionalFailureObserved: true,
        httpServersSettled: true, fdEndEqualsBaseline: true, resourceBudgetsSatisfied: true } });
    expect(failure.measurements.peakNodeRssBytes).toBeLessThanOrEqual(BUDGETS.nodeRssBytes);
    expect(failure.measurements.peakFdSample).toBeLessThanOrEqual(BUDGETS.fileDescriptors);
    expect(failure.supervisedElapsedMs).toBeLessThanOrEqual(BUDGETS.caseMs);
    evidence.propose({ id: FAULT_CASE, passed: true, expectedRefusal: 'C06B_INTENTIONAL_POST_CANCEL_FAILURE',
      ownedGroupQuiescent: true, httpServersSettled: true, fdEndEqualsBaseline: true,
      peakNodeRssBytes: failure.measurements.peakNodeRssBytes, peakFdSample: failure.measurements.peakFdSample,
      finalKernelMaxRssBytes: failure.measurements.finalKernelMaxRssBytes,
      supervisedElapsedMs: failure.supervisedElapsedMs });
  } catch (error) {
    if (failure?.groupQuiescent !== true) retainRoot = true;
    blocked = true; failures.push({ id: FAULT_CASE, code: 'C06B_FAILURE_PROBE_INVALID', groupQuiescent: failure?.groupQuiescent });
    throw error;
  }
});
