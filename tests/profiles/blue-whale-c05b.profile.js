'use strict';

// Explicit resource experiment only. Never default CI, production data or codec adoption.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { loadArtifacts } = require('../helpers/blue-whale-c05a-artifacts');
const { createEvidence } = require('../helpers/blue-whale-c05a-evidence');
const { privateDirectory, fail } = require('../helpers/blue-whale-c05a-policy');
const { BUDGETS, CASE_IDS, preflight, runWorker } = require('../helpers/blue-whale-c05b');

jest.setTimeout(BUDGETS.caseMs + 30000);
const accepted = new Map(), failures = [];
const evidence = createEvidence([...CASE_IDS, 'aggregate-memory-growth']);
let root, workspace, provenance, cleanupBlocked = false, retainRoot = false;
beforeAll(() => {
  provenance = loadArtifacts(process.env.C05_ARTIFACT_ROOT).provenance;
  root = fs.mkdtempSync(path.join(process.env.C05_ARTIFACT_ROOT, 'c05b-probe-')); fs.chmodSync(root, 0o700);
  preflight(root);
});
beforeEach(() => {
  if (cleanupBlocked) fail('C05_PROFILE_BLOCKED');
  preflight(root);
  workspace = fs.mkdtempSync(path.join(root, 'case-')); fs.chmodSync(workspace, 0o700);
});
afterEach(() => {
  if (!workspace) return;
  if (retainRoot) { workspace = undefined; return; }
  try { evidence.completeCase(workspace); }
  catch (error) { cleanupBlocked = true; throw error; }
  finally { workspace = undefined; }
});
afterAll(() => {
  if (!root) return;
  const reportDir = path.join(process.env.C05_ARTIFACT_ROOT, 'reports'); privateDirectory(reportDir);
  const reportPath = path.join(reportDir, `c05b-${crypto.randomBytes(8).toString('hex')}.json`);
  evidence.publish(root, reportPath, { schemaVersion: 1, milestone: 'C05-b', observedAt: new Date().toISOString(),
    authority: false, fullGate: false, productionIntegration: false, librarySelected: false,
    recommendation: 'awaiting independent review; a pass is not adoption authorization',
    budgets: BUDGETS, provenance, failures, retainedWorkspace: retainRoot ? root : null,
    qualificationScope: 'pinned Ubuntu x64 generated legal shapes only; patterned and incompressible workloads distinguished',
    memoryScope: 'fresh Node worker kernel maxRSS; native RSS remains sampled/observational only',
    unqualified: ['Windows/WinZip', 'macOS/Keka', 'arm64', 'universal hardware limits',
      'physical ENOSPC/power-loss durability', 'concurrently mutable live source trees', 'complete native-process RSS bound', 'C06', 'C07'] }, { retainRoot });
  console.info(`C05_B_SANITIZED_REPORT ${reportPath}`);
});

test.each(CASE_IDS.filter(id => id !== 'supervisor-orphan'))('resource/interoperability case: %s', async id => {
  let result;
  try { result = await runWorker({ id, artifactRoot: process.env.C05_ARTIFACT_ROOT, workspace }); }
  catch (error) {
    if (error.groupQuiescent === false) { retainRoot = true; cleanupBlocked = true; }
    failures.push({ id, code: error.code, groupQuiescent: error.groupQuiescent, measurements: error.measurements }); throw error;
  }
  expect(result.passed).toBe(true);
  expect(result.peakNodeRssBytes).toBeGreaterThan(0);
  expect(result.peakNodeRssBytes).toBeLessThanOrEqual(BUDGETS.nodeRssBytes);
  expect(result.peakFdSample).toBeLessThanOrEqual(BUDGETS.fileDescriptors);
  expect(result.fdEndEqualsBaseline).toBe(true);
  expect(result.ownedGroupQuiescent).toBe(true);
  accepted.set(id, result); evidence.propose(result);
});

test('supervisor recovers a real stopped native child after its worker is killed', async () => {
  let refusal;
  try { await runWorker({ id: 'supervisor-orphan', artifactRoot: process.env.C05_ARTIFACT_ROOT, workspace }); }
  catch (error) { refusal = error; }
  if (refusal?.groupQuiescent === false) { retainRoot = true; cleanupBlocked = true; }
  expect(refusal).toMatchObject({ code: 'C05_WORKER_REJECTED', groupQuiescent: true, orphanedConsumersTerminated: true });
  evidence.propose({ id: 'supervisor-orphan', passed: true, ownedGroupQuiescent: true,
    orphanedConsumersTerminated: true, supervisedElapsedMs: refusal.supervisedElapsedMs, verifiedResult: false });
});

test('aggregate size does not cause linear Node memory growth', () => {
  const small = accepted.get('pattern-50mib'), large = accepted.get('pattern-512mib');
  expect(Boolean(small && large)).toBe(true);
  const growthBytes = large.peakNodeRssBytes - small.peakNodeRssBytes;
  expect(growthBytes).toBeLessThanOrEqual(BUDGETS.aggregateRssGrowthBytes);
  evidence.propose({ id: 'aggregate-memory-growth', passed: true,
    rss50MiBBytes: small.peakNodeRssBytes, rss512MiBBytes: large.peakNodeRssBytes,
    growthBytes, limitBytes: BUDGETS.aggregateRssGrowthBytes });
});
