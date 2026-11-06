'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { loadArtifacts, sha256 } = require('../helpers/blue-whale-c05a-artifacts');
const { createEvidence } = require('../helpers/blue-whale-c05a-evidence');
const { BUDGETS, runWorker, preflight } = require('../helpers/blue-whale-c05b');
const { privateDirectory, fail } = require('../helpers/blue-whale-c05a-policy');

const CASES = ['baseline', 'pattern-1mib', 'pattern-50mib', 'pattern-512mib', 'entries-5000',
  'random-511mib', 'archive-cap-refusal', 'native-lifecycle'];
const evidence = createEvidence([...CASES, 'aggregate-memory-growth']);
const accepted = new Map(), failures = [];
let root, workspace, provenance, retainRoot = false, blocked = false;
jest.setTimeout(BUDGETS.caseMs + 30000);

// Reuse the already reviewed, bounded owned-process supervisor unchanged. Bind
// ONLY its fixed repository worker argument to this fixed C06 worker; no request
// selects source and no C05 qualification code or bytes are edited or executed
// as a substitute for the actual Gaia API operation in the C06 worker.
function spawnGaiaWorker(binary, args, options) {
  const original = require.resolve('../helpers/blue-whale-c05b-worker');
  const index = args.indexOf(original);
  if (binary !== '/bin/bash' || index < 0 || args.filter(value => value === original).length !== 1 ||
      args[index - 1] !== '--max-old-space-size=128') fail('C06_SOURCE_BINDING_BLOCKED');
  const bound = [...args]; bound[index] = require.resolve('../helpers/blue-whale-c06a-worker'); bound[2] = 'c06a-worker';
  return spawn(binary, bound, options);
}

beforeAll(() => {
  provenance = loadArtifacts(process.env.C05_ARTIFACT_ROOT).provenance;
  const frozen = JSON.parse(fs.readFileSync(path.join(process.env.C05_ARTIFACT_ROOT,
    'reports/c05b-reviewed-candidate-20261104-r3/source-manifest.json'), 'utf8'));
  const supervisor = frozen.sources.find(entry => entry.path === 'tests/helpers/blue-whale-c05b.js');
  if (!supervisor || sha256(fs.readFileSync(require.resolve('../helpers/blue-whale-c05b'))) !== supervisor.sha256) fail('C06_SOURCE_BINDING_BLOCKED');
  root = fs.mkdtempSync(path.join(process.env.C05_ARTIFACT_ROOT, 'c06a-probe-')); fs.chmodSync(root, 0o700); preflight(root);
});
beforeEach(() => {
  if (blocked) fail('C06_PROFILE_BLOCKED');
  preflight(root); workspace = fs.mkdtempSync(path.join(root, 'case-')); fs.chmodSync(workspace, 0o700);
});
afterEach(() => {
  if (!workspace) return;
  if (retainRoot) { workspace = undefined; return; }
  try { evidence.completeCase(workspace); } catch (error) { blocked = true; throw error; }
  finally { workspace = undefined; }
});
afterAll(() => {
  if (!root) return;
  const directory = path.join(process.env.C05_ARTIFACT_ROOT, 'reports'); privateDirectory(directory);
  const file = path.join(directory, `c06a-${crypto.randomBytes(8).toString('hex')}.json`);
  evidence.publish(root, file, { schemaVersion: 1, milestone: 'C06-a', observedAt: new Date().toISOString(),
    fullGate: false, productionActivated: false, published: false, actualEntryApi: 'createBackupArchiveToFile',
    scope: 'API-only actual Gaia V2 export on generated data, pinned Ubuntu x64/Node22',
    artifactPins: provenance, budgets: BUDGETS, failures, retainedWorkspace: retainRoot ? root : null,
    runtimeArtifact: 'installed publisher react-native conditional target ./index-native.cjs, not public Node-native subpath',
    supervision: 'unchanged reviewed C05 supervisor with a fixed test-owned C06 worker binding; C05 operation worker is not executed',
    unqualified: ['HTTP/jobs/UI encryption', 'Gaia encrypted restore/C06-b', 'persisted keys/C07', 'other platforms',
      'universal hardware limits', 'physical ENOSPC/power-loss durability', 'whole-server RSS', 'native 7-Zip peak RSS', 'page-cache/physical scratch high-water'],
    qualificationLimits: 'Node worker peak RSS; two-point growth is not asymptotic proof; private plaintext staging remains' }, { retainRoot });
  console.info(`C06_A_SANITIZED_REPORT ${file}`);
});

test.each(CASES)('actual Gaia V2 encrypted export: %s', async id => {
  let result;
  try { result = await runWorker({ id, artifactRoot: process.env.C05_ARTIFACT_ROOT, workspace, spawnImpl: spawnGaiaWorker }); }
  catch (error) {
    if (error.groupQuiescent === false) { retainRoot = true; blocked = true; }
    failures.push({ id, code: error.code, groupQuiescent: error.groupQuiescent, measurements: error.measurements }); throw error;
  }
  expect(result.milestone).toBe('C06-a'); expect(result.ownedGroupQuiescent).toBe(true);
  expect(result.peakNodeRssBytes).toBeLessThanOrEqual(BUDGETS.nodeRssBytes);
  expect(result.peakFdSample).toBeLessThanOrEqual(BUDGETS.fileDescriptors);
  expect(result.fdEndEqualsBaseline).toBe(true); expect(result.noEarlyDatasetCleanup).toBe(true);
  expect(result.peakEncryptedSourceReaders).toBeLessThanOrEqual(1);
  expect(result.noAssetActivity).toMatchObject({ fetch: 0, wasm: 0, worker: 0 });
  accepted.set(id, result); evidence.propose(result);
});

test('integrated aggregate-size RSS comparison stays inside the declared measured-range ceiling', () => {
  const small = accepted.get('pattern-50mib'), large = accepted.get('pattern-512mib');
  expect(Boolean(small && large)).toBe(true);
  const growthBytes = large.peakNodeRssBytes - small.peakNodeRssBytes;
  expect(growthBytes).toBeLessThanOrEqual(BUDGETS.aggregateRssGrowthBytes);
  evidence.propose({ id: 'aggregate-memory-growth', passed: true, growthBytes,
    rss50MiBBytes: small.peakNodeRssBytes, rss512MiBBytes: large.peakNodeRssBytes, ceilingBytes: BUDGETS.aggregateRssGrowthBytes });
});
