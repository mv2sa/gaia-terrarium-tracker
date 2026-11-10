'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const Database = require('better-sqlite3');
const { withCoherentSourceCut } = require('../lib/source-lease');
const { createOperationContext } = require('../lib/backup-recovery/resources');
const { stageApplicationRecoveryDataset } = require('../lib/backup-recovery/capture');
const { createSensorAuthorityService } = require('../lib/services/sensor-authority');
const { createKeeperContinuityService } = require('../lib/services/keeper-continuity');
const {
  SECOND_TERRARIUM,
  SOURCE_CUTOFF,
  WORKLOAD_BYTES,
  READINGS_PER_TERRARIUM,
  createFaFixture,
  verifyFaStagedDataset,
  snapshotFaSources,
  closeFaFixture
} = require('./helpers/blue-whale-c20-fa-fixture');

let scratchRoot;
let scratchParent;
let scratchIdentity;
let scratchParentIdentity;
let fixtureAttempted;
let fixture;

jest.setTimeout(120_000);

function identityOf(stat) {
  return { dev: String(stat.dev), ino: String(stat.ino), uid: stat.uid };
}

function validateScratchParent() {
  const configured = process.env.TMPDIR;
  if (configured && !path.isAbsolute(configured)) throw new Error('FA_PRIVATE_TMP_PARENT_INVALID');
  const parent = path.resolve(configured || os.tmpdir());
  if (fs.realpathSync(parent) !== parent) throw new Error('FA_PRIVATE_TMP_PARENT_INVALID');
  let finalStat;
  for (let current = parent; ; current = path.dirname(current)) {
    const stat = fs.lstatSync(current);
    const mode = stat.mode & 0o7777;
    const rootSticky = stat.uid === 0 && Boolean(mode & 0o1000);
    if (!stat.isDirectory() || stat.isSymbolicLink() || ((mode & 0o022) !== 0 && !rootSticky)) {
      throw new Error('FA_PRIVATE_TMP_PARENT_INVALID');
    }
    if (current === parent) finalStat = stat;
    if (current === path.dirname(current)) break;
  }
  const finalMode = finalStat.mode & 0o7777;
  const parentOwned = finalStat.uid === process.getuid();
  const rootStickyTemp = finalStat.uid === 0 && Boolean(finalMode & 0o1000) && Boolean(finalMode & 0o002);
  if (!parentOwned && !rootStickyTemp) throw new Error('FA_PRIVATE_TMP_PARENT_INVALID');
  return { path: parent, identity: identityOf(finalStat) };
}

function makeOwnedScratchRoot() {
  const parent = validateScratchParent();
  const root = fs.mkdtempSync(path.join(parent.path, 'blue-whale-c20-fa-'));
  let stat = fs.lstatSync(root);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid()) {
    throw new Error('FA_PRIVATE_SCRATCH_OWNERSHIP_INVALID');
  }
  const identity = identityOf(stat);
  if ((stat.mode & 0o777) !== 0o700) {
    fs.chmodSync(root, 0o700);
    stat = fs.lstatSync(root);
    if (!stat.isDirectory() || stat.isSymbolicLink() || identity.dev !== String(stat.dev) ||
        identity.ino !== String(stat.ino) || stat.uid !== process.getuid()) {
      throw new Error('FA_PRIVATE_SCRATCH_OWNERSHIP_INVALID');
    }
  }
  scratchParent = parent.path;
  scratchParentIdentity = parent.identity;
  scratchIdentity = identity;
  return root;
}

function removeOwnedScratchRoot(root) {
  if (!root) return;
  let parentStat;
  let stat;
  try {
    parentStat = fs.lstatSync(scratchParent);
    stat = fs.lstatSync(root);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  const sameParent = parentStat.isDirectory() && !parentStat.isSymbolicLink() &&
    scratchParentIdentity.dev === String(parentStat.dev) && scratchParentIdentity.ino === String(parentStat.ino);
  const sameRoot = stat.isDirectory() && !stat.isSymbolicLink() && stat.uid === process.getuid() &&
    scratchIdentity.dev === String(stat.dev) && scratchIdentity.ino === String(stat.ino);
  if (!sameParent || !sameRoot || path.dirname(root) !== scratchParent ||
      !path.basename(root).startsWith('blue-whale-c20-fa-') || fs.realpathSync(root) !== root) {
    throw new Error('FA_PRIVATE_SCRATCH_OWNERSHIP_INVALID');
  }
  fs.rmSync(root, { recursive: true });
}

function createStageDirectories(activeFixture, suffix) {
  const appDir = path.join(activeFixture.baseDir, `staged-app-${suffix}`);
  const mediaDir = path.join(activeFixture.baseDir, `staged-media-${suffix}`);
  fs.mkdirSync(appDir, { mode: 0o700 });
  fs.mkdirSync(mediaDir, { mode: 0o700 });
  return { appDir, mediaDir };
}

async function stageFixture(activeFixture, suffix, sourceCutoffOverride = null) {
  const { appDir, mediaDir } = createStageDirectories(activeFixture, suffix);
  const operation = createOperationContext({ scratchParent: activeFixture.scratchDir, prefix: 'fa-test' });
  const datasetScratch = path.join(operation.dir, 'dataset');
  fs.mkdirSync(datasetScratch, { mode: 0o700 });
  let sourceCutoff;
  try {
    const staged = await withCoherentSourceCut({
      session: activeFixture.session,
      limits: { maxDurationMs: operation.limits.maxDurationMs }
    }, ({ sourcePaths, cutoff }) => {
      sourceCutoff = sourceCutoffOverride || new Date(cutoff).toISOString();
      return stageApplicationRecoveryDataset({
        sourcePaths,
        sourceCutoff,
        appStagingDir: appDir,
        mediaStagingDir: mediaDir,
        scratchDir: datasetScratch,
        Database,
        fs,
        createSensorAuthorityService,
        createKeeperContinuityService,
        limits: operation.limits,
        check: operation.check,
        reserveTempBytes: operation.reserveTempBytes
      });
    });
    return { appDir, mediaDir, staged, sourceCutoff };
  } finally {
    operation.cleanup();
  }
}

function createOwnedFixture(baseDir, options) {
  fixtureAttempted = true;
  fixture = createFaFixture(baseDir, options);
  return fixture;
}

function assertSourceCanariesPresent(activeFixture) {
  const setupTokenPath = path.join(activeFixture.roots.N, 'setup-token.txt');
  expect(fs.readFileSync(setupTokenPath).equals(Buffer.from(activeFixture.expected.secretCanaries[0]))).toBe(true);
  const misplacedSecretPath = path.join(activeFixture.roots.N, 'terra-1', 'fixture-private.key');
  expect(fs.readFileSync(misplacedSecretPath).equals(Buffer.from(activeFixture.expected.secretCanaries[1]))).toBe(true);
  const db = new Database(activeFixture.dbPath, { readonly: true, fileMustExist: true });
  try {
    const record = db.prepare('SELECT credential_id FROM sensor_node_credentials WHERE credential_id=?')
      .get(activeFixture.expected.secretCanaries[2]);
    expect(record).toBeDefined();
  } finally {
    db.close();
  }
}

function assertObservationFidelity(activeFixture, appDir) {
  for (const terrariumId of activeFixture.expected.terrariumIds) {
    const relativePath = `notes/${terrariumId}/observations/2026-10-16-observations.jsonl`;
    const actual = fs.readFileSync(path.join(appDir, ...relativePath.split('/')));
    const expected = activeFixture.expected.observationExpectations[terrariumId];
    expect(actual.equals(expected.retained)).toBe(true);
    expect(actual.includes(expected.candidate)).toBe(false);
    expect(actual.includes(Buffer.from([0xff, 0x80]))).toBe(true);
  }
}

function assertWorkloadShape(activeFixture, expectedEvents, appDir) {
  expect(activeFixture.expected.eventCount).toBe(expectedEvents);
  expect(activeFixture.expected.physicalReadings).toHaveLength(expectedEvents);
  expect(activeFixture.expected.workloadBytesPerTerrarium).toBe(WORKLOAD_BYTES[activeFixture.workload]);
  expect(READINGS_PER_TERRARIUM[activeFixture.workload] * activeFixture.expected.terrariumIds.length).toBe(expectedEvents);
  for (const terrariumId of activeFixture.expected.terrariumIds) {
    const markdownPath = path.join(appDir, 'notes', terrariumId, 'care', 'keeper-notes.md');
    expect(fs.statSync(markdownPath).size).toBe(WORKLOAD_BYTES[activeFixture.workload]);
  }
}

async function runWorkload(workload, expectedEvents) {
  createOwnedFixture(path.join(scratchRoot, `installation-${workload}`), { workload });
  expect(fixture.roots).toEqual(expect.objectContaining({ N: expect.any(String), R: expect.any(String),
    T: expect.any(String), A: expect.any(String) }));
  expect(fixture.expected.terrariumIds).toHaveLength(2);
  expect(fixture.expected.terrariumIds).toContain(SECOND_TERRARIUM);
  expect(fixture.expected.sourceCutoff).toBe(SOURCE_CUTOFF);
  assertSourceCanariesPresent(fixture);

  const before = snapshotFaSources(fixture);
  const staged = await stageFixture(fixture, workload, SOURCE_CUTOFF);
  const summary = verifyFaStagedDataset(fixture, { appDir: staged.appDir, mediaDir: staged.mediaDir });
  const after = snapshotFaSources(fixture);
  expect(after.sha256).toBe(before.sha256);
  expect(after.fileCount).toBe(before.fileCount);
  expect(after.authorityRowCount).toBe(before.authorityRowCount);
  expect(summary).toEqual(expect.objectContaining({ verified: true, terrariumCount: 2, eventCount: expectedEvents,
    secretCanariesExcluded: true }));
  assertWorkloadShape(fixture, expectedEvents, staged.appDir);
  assertObservationFidelity(fixture, staged.appDir);
}

function writeSelfConsistentManifestEntry(appDir, relativePath, bytes) {
  const manifestPath = path.join(appDir, 'backup-manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const entry = manifest.files.find(file => file.path === relativePath);
  if (!entry) throw new Error('FA_TEST_MANIFEST_ENTRY_MISSING');
  entry.size = bytes.length;
  entry.sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
}

beforeEach(() => {
  scratchRoot = makeOwnedScratchRoot();
  fixtureAttempted = false;
  fixture = null;
});

afterEach(() => {
  if (fixture) {
    if (!closeFaFixture(fixture)) throw new Error('FA_FIXTURE_CLOSE_OWNERSHIP_UNCONFIRMED');
  } else if (fixtureAttempted) {
    return;
  }
  removeOwnedScratchRoot(scratchRoot);
  scratchRoot = null;
  scratchParent = null;
  scratchIdentity = null;
  scratchParentIdentity = null;
  fixture = null;
  fixtureAttempted = false;
});

test('baseline fixture stages all four isolated roots with exact selective-v2 and authority inputs', async () => {
  await runWorkload('baseline', 32);
});

test('larger fixture freezes 4096 readings and 2 MiB unfiltered keeper markdown per terrarium', async () => {
  await runWorkload('larger', 4096);
});

test('staged verifier rejects omitted authority and manifest-consistent wrong content', async () => {
  createOwnedFixture(path.join(scratchRoot, 'installation-tamper'), { workload: 'baseline' });
  const staged = await stageFixture(fixture, 'tamper', SOURCE_CUTOFF);
  const eventPath = path.join(staged.appDir, 'sensor-authority', 'sensor_events', '0001.ndjson');
  const originalEvents = fs.readFileSync(eventPath);
  fs.unlinkSync(eventPath);
  expect(() => verifyFaStagedDataset(fixture, staged)).toThrow(expect.objectContaining({ code: 'FA_STAGED_APP_PATHS_MISMATCH' }));
  fs.writeFileSync(eventPath, originalEvents, { mode: 0o600 });

  const relativePath = `notes/${SECOND_TERRARIUM}/care/keeper-notes.md`;
  const markdownPath = path.join(staged.appDir, ...relativePath.split('/'));
  const wrongContent = Buffer.from(fs.readFileSync(markdownPath));
  wrongContent[0] = 0x58;
  fs.writeFileSync(markdownPath, wrongContent, { mode: 0o600 });
  writeSelfConsistentManifestEntry(staged.appDir, relativePath, wrongContent);
  expect(() => verifyFaStagedDataset(fixture, staged)).toThrow(expect.objectContaining({ code: 'FA_STAGED_CONTENT_MISMATCH' }));
});

test('real stager binds continuity generated_at to the supplied non-default source cutoff', async () => {
  createOwnedFixture(path.join(scratchRoot, 'installation-live-cutoff'), { workload: 'baseline' });
  const staged = await stageFixture(fixture, 'live-cutoff');
  expect(staged.sourceCutoff).not.toBe(fixture.expected.sourceCutoff);
  const continuity = JSON.parse(fs.readFileSync(path.join(staged.appDir, 'keeper-continuity', 'events.json'), 'utf8'));
  expect(continuity.generated_at).toBe(staged.sourceCutoff);
  expect(continuity.events).toEqual(fixture.expected.continuity.events);
  expect(verifyFaStagedDataset(fixture, staged).verified).toBe(true);
  expect(() => verifyFaStagedDataset(fixture, { ...staged, sourceCutoff: fixture.expected.sourceCutoff }))
    .toThrow(expect.objectContaining({ code: 'FA_STAGED_CONTINUITY_MISMATCH' }));
});
