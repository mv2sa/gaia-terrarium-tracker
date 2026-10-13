'use strict';

// I2 is an extension of the existing p1/p2/p3 worker. P1 seals a native v9 C1;
// P2 cold-admits it, captures independent C1 bytes under the existing care read
// scope, performs actual native replacements/NOOP, then exercises the same C2/C3
// dual-engine lane and the actual child-death uncertainty boundaries.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const Database = require('better-sqlite3');
const { verifyBinary, RESTIC_SHA256, BORG_SHA256 } = require('../tools/blue-whale/bw-c20-synthetic-evaluation/engines');
const { isBwrapAvailable } = require('../tools/blue-whale/bw-c20-durable-admission/restore-child');
const { FAULT_POINTS } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-length-preference-process-faults');
const { scopeKey } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-care-preference-records');
const { parsePilotPublicationsLogStrict } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-journal');

const worker = path.resolve(__dirname, '../tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap-worker.js');
const ENGINE_DIR = process.env.BW_C20_TEST_ENGINE_DIR;
const TERRARIUM = 'i2-arbitrary-terrarium';
const PREFERENCE_RELATIVE = tid => `${tid}/care/resident-length-preferences.json`;

if (ENGINE_DIR !== undefined) {
  if (!ENGINE_DIR || !path.isAbsolute(ENGINE_DIR) || !fs.existsSync(ENGINE_DIR)) {
    throw new Error(`Declared I2 process tooling is missing or invalid: ${ENGINE_DIR || '(empty)'}`);
  }
  verifyBinary(path.join(ENGINE_DIR, 'restic'), RESTIC_SHA256);
  verifyBinary(path.join(ENGINE_DIR, 'borg'), BORG_SHA256);
  if (!isBwrapAvailable()) throw new Error('Declared I2 process proof requires bubblewrap for source-denied restores');
}
const nativeTest = ENGINE_DIR ? test : test.skip;

const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

function newConfig(root, overrides = {}) {
  return {
    care: true, length: true, lengthPreference: true, terrariumId: TERRARIUM,
    authorityRoot: path.join(root, 'authority'), dbDir: path.join(root, 'db'),
    filesRoot: path.join(root, 'files'), stagingRoot: path.join(root, 'staging'),
    controlRoot: path.join(root, 'control'), comparisonRoot: path.join(root, 'comparison'),
    sourceCacheRoot: path.join(root, 'source-cache'), simulated: false, toolsDir: ENGINE_DIR,
    ...overrides
  };
}

function saveConfig(root, label, config) {
  const file = path.join(root, `${label}.json`);
  fs.writeFileSync(file, JSON.stringify(config), { mode: 0o600, flag: 'w' });
  return file;
}

function run(phase, config, root, { expectSuccess = true } = {}) {
  const result = spawnSync(process.execPath, [worker, phase, saveConfig(root, phase, config)], {
    cwd: root, encoding: 'utf8', timeout: 300000,
    env: {
      PATH: process.env.PATH,
      NODE_PATH: process.env.NODE_PATH,
      TMPDIR: process.env.TMPDIR,
      NODE_ENV: 'test',
      BW_C20_TEST_ENGINE_DIR: ENGINE_DIR
    }
  });
  if (result.error) throw result.error;
  if (expectSuccess && result.status !== 0) throw new Error(`${phase} failed: ${result.stderr}`);
  return result;
}

function lastJson(result) {
  const lines = result.stdout.trim().split('\n');
  return JSON.parse(lines.at(-1));
}

function assertDead(result, report = null) {
  expect(result.pid).toBeGreaterThan(0);
  if (report) expect(report.pid).toBe(result.pid);
  expect(() => process.kill(result.pid, 0)).toThrow();
}

function readDb(authorityRoot, work) {
  const db = new Database(path.join(authorityRoot, 'authority.db'), { readonly: true, fileMustExist: true });
  try { return work(db); } finally { db.close(); }
}

function rowFiles(directory) {
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory).sort().map(name => {
    const file = path.join(directory, name);
    const stat = fs.lstatSync(file, { bigint: true });
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`Unexpected preference evidence entry: ${file}`);
    return Object.freeze({ name, bytes: fs.readFileSync(file), dev: String(stat.dev), ino: String(stat.ino),
      nlink: String(stat.nlink), mode: String(stat.mode & 0o777n) });
  });
}

function snapshot(config) {
  const enrollmentRow = readDb(config.authorityRoot, db => db.prepare(
    'SELECT allocation_record_json, signed_enrollment_json FROM authority_enrollments WHERE terrarium_id=?'
  ).get(config.terrariumId));
  if (!enrollmentRow) throw new Error('Process evidence requires the genuine C1 enrollment row');
  const allocation = JSON.parse(enrollmentRow.allocation_record_json);
  const scope = allocation.preferenceGenesis.scopeKey;
  const currentKey = `care-preference-current-v1:${scope}`;
  const versionPrefix = `care-preference-version-v1:${scope}:`;
  const authority = readDb(config.authorityRoot, db => {
    const metadata = db.prepare('SELECT key,value FROM authority_meta').all();
    const rows = metadata.filter(row => row.key.startsWith(versionPrefix))
      .sort((a, b) => BigInt(a.key.slice(versionPrefix.length)) < BigInt(b.key.slice(versionPrefix.length)) ? -1 : 1)
      .map(row => Object.freeze({ key: row.key, value: row.value }));
    const current = metadata.find(row => row.key === currentKey)?.value || null;
    const pending = metadata.find(row => row.key === 'care-custody-pending-v1')?.value || null;
    const head = db.prepare('SELECT head_sha256,ordinal,cut_sha256 FROM authority_head WHERE id=1').get() || null;
    return { current, catalogue: rows, pending, head };
  });
  const preferencePath = path.join(config.filesRoot, 'N', PREFERENCE_RELATIVE(config.terrariumId));
  const preferenceStat = fs.lstatSync(preferencePath, { bigint: true });
  const publicationsPath = path.join(config.filesRoot, 'pilot-journal', 'publications', 'publications.jsonl');
  const publicationTipPath = path.join(config.filesRoot, 'pilot-journal', 'publications', 'publication-tip.json');
  const tempDirectory = path.dirname(preferencePath);
  const temps = fs.readdirSync(tempDirectory).filter(name =>
    /^resident-length-preferences\.json\.\d+\.\d+\.[0-9a-f]{16}\.tmp$/.test(name)
  ).sort().map(name => Object.freeze({ name, bytes: fs.readFileSync(path.join(tempDirectory, name)) }));
  const intentDirectory = path.join(config.filesRoot, 'pilot-journal', 'intents');
  const intents = rowFiles(intentDirectory);
  const scopeRoot = path.join(config.authorityRoot, 'care-preference-history', scope);
  const allocationRoot = path.join(config.authorityRoot, 'allocations', 'length-preference', scope);
  const checkpointRoot = path.join(config.authorityRoot, 'care-preference-checkpoints', scope);
  const weightPath = path.join(config.filesRoot, 'N', config.terrariumId, 'care', 'resident-weights.jsonl');
  const lengthPath = path.join(config.filesRoot, 'N', config.terrariumId, 'care', 'resident-lengths.jsonl');
  return Object.freeze({
    scope, allocation, preference: Object.freeze({ bytes: fs.readFileSync(preferencePath), dev: String(preferenceStat.dev),
      ino: String(preferenceStat.ino), nlink: String(preferenceStat.nlink), mode: String(preferenceStat.mode & 0o777n) }),
    authority, history: rowFiles(path.join(scopeRoot, 'versions')),
    anchors: rowFiles(allocationRoot), checkpoints: rowFiles(checkpointRoot), intents,
    temps: Object.freeze(temps),
    publications: fs.readFileSync(publicationsPath), publicationTip: fs.readFileSync(publicationTipPath),
    weight: fs.readFileSync(weightPath), length: fs.readFileSync(lengthPath)
  });
}

function expectByteFileSetsSame(before, after, names) {
  for (const name of names) {
    const left = new Map(before[name].map(item => [item.name, item]));
    const right = new Map(after[name].map(item => [item.name, item]));
    for (const [fileName, old] of left) {
      const current = right.get(fileName);
      expect(current).toBeDefined();
      expect(current.bytes).toEqual(old.bytes);
      expect(current.dev).toBe(old.dev);
      expect(current.ino).toBe(old.ino);
      expect(current.mode).toBe(old.mode);
    }
  }
}

function assertC1PreferenceCustodyPreserved(before, after) {
  const replaced = !after.preference.bytes.equals(before.preference.bytes);
  const oldCurrentVersion = JSON.parse(before.authority.current).preferenceVersion;
  for (const oldFile of before.history) {
    const current = after.history.find(file => file.name === oldFile.name);
    expect(current).toBeDefined();
    expect(current).toMatchObject({ dev: oldFile.dev, ino: oldFile.ino, nlink: oldFile.nlink, mode: oldFile.mode });
    expect(current.bytes).toEqual(oldFile.bytes);
  }
  for (const oldAnchor of before.anchors) {
    const current = after.anchors.find(file => file.name === oldAnchor.name);
    expect(current).toBeDefined();
    expect(current).toMatchObject({ dev: oldAnchor.dev, ino: oldAnchor.ino, mode: oldAnchor.mode });
    expect(current.bytes).toEqual(oldAnchor.bytes);
    expect(current.nlink).toBe(replaced && oldAnchor.name === `${oldCurrentVersion}.allocation` ? '1' : oldAnchor.nlink);
  }
  for (const oldCheckpoint of before.checkpoints) {
    const current = after.checkpoints.find(file => file.name === oldCheckpoint.name);
    expect(current).toBeDefined();
    expect(current).toMatchObject({ dev: oldCheckpoint.dev, ino: oldCheckpoint.ino,
      nlink: oldCheckpoint.nlink, mode: oldCheckpoint.mode });
    expect(current.bytes).toEqual(oldCheckpoint.bytes);
  }
  for (const oldCatalogueRow of before.authority.catalogue) {
    expect(after.authority.catalogue.find(row => row.key === oldCatalogueRow.key)).toEqual(oldCatalogueRow);
  }
  expect(after.publications.subarray(0, before.publications.length)).toEqual(before.publications);
}

function preferenceFaultRequestConfig(config, point, operationId) {
  return { ...config, preferenceFaultPoint: point, preferenceOperationId: operationId };
}

describe('BW-C20 v9 length-preference existing-worker process evidence', () => {
  let root;
  afterEach(() => {
    if (root && fs.existsSync(root)) fs.rmSync(root, { recursive: true });
    root = null;
  });

  test('lengthPreference defaults off and incompatible preference modes reject before any root exists', () => {
    const legacyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-pref-v8-default-'));
    fs.chmodSync(legacyRoot, 0o700);
    try {
      const legacyConfig = newConfig(legacyRoot, { lengthPreference: undefined });
      delete legacyConfig.lengthPreference;
      const p1 = run('p1', legacyConfig, legacyRoot);
      assertDead(p1);
      const allocation = readDb(legacyConfig.authorityRoot, db => JSON.parse(db.prepare(
        'SELECT allocation_record_json FROM authority_enrollments WHERE terrarium_id=?'
      ).get(TERRARIUM).allocation_record_json));
      const enrollment = readDb(legacyConfig.authorityRoot, db => JSON.parse(db.prepare(
        'SELECT signed_enrollment_json FROM authority_enrollments WHERE terrarium_id=?'
      ).get(TERRARIUM).signed_enrollment_json).payload);
      expect(enrollment.contractVersion).toBe(8);
      expect(enrollment.enabledCohorts).not.toContain('care_preference_replace');
      expect(allocation.version).toBe(1);
      expect(fs.existsSync(path.join(legacyConfig.filesRoot, 'N', TERRARIUM, 'care', 'resident-length-preferences.json'))).toBe(false);
    } finally { fs.rmSync(legacyRoot, { recursive: true }); }

    const rejected = [
      [{ care: false, length: true, lengthPreference: true }, 'LENGTH_REQUIRES_CARE'],
      [{ care: true, length: false, lengthPreference: true }, 'LENGTH_PREFERENCE_REQUIRES_CARE_AND_LENGTH'],
      [{ care: true, length: true, lengthPreference: true, continuity: true }, 'LENGTH_PREFERENCE_OPTIONAL_COMBINATION_UNQUALIFIED'],
      [{ care: true, length: true, lengthPreference: true, birth: true }, 'LENGTH_PREFERENCE_OPTIONAL_COMBINATION_UNQUALIFIED'],
      [{ care: true, length: true, lengthPreference: true, reservedPublication: true }, 'LENGTH_PREFERENCE_OPTIONAL_COMBINATION_UNQUALIFIED'],
      [{ care: true, length: true, lengthPreference: true, recovery: true }, 'LENGTH_PREFERENCE_OPTIONAL_COMBINATION_UNQUALIFIED'],
      [{ care: true, length: true, lengthPreference: true, authOutbox: true }, 'LENGTH_PREFERENCE_OPTIONAL_COMBINATION_UNQUALIFIED'],
      [{ care: true, length: true, lengthPreference: 'true' }, 'Tools length preference mode must be an explicit boolean']
    ];
    for (const [overrides, expectedError] of rejected) {
      const invalidRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-pref-invalid-mode-'));
      fs.chmodSync(invalidRoot, 0o700);
      try {
        const config = newConfig(invalidRoot, overrides);
        const result = run('p1', config, invalidRoot, { expectSuccess: false });
        expect(result.status).not.toBe(0);
        expect(result.stderr).toContain(expectedError);
        for (const directory of [config.authorityRoot, config.dbDir, config.filesRoot, config.stagingRoot]) {
          expect(fs.existsSync(directory)).toBe(false);
        }
      } finally { fs.rmSync(invalidRoot, { recursive: true }); }
    }
  }, 300000);

  nativeTest('genuine p1/C1, cold C1 byte capture, C2 replacement/NOOP/same-unit replacement, C2/C3 and both archives', () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-pref-i2-process-'));
    fs.chmodSync(root, 0o700);
    const config = newConfig(root);
    fs.mkdirSync(config.sourceCacheRoot, { mode: 0o700 });
    fs.writeFileSync(path.join(config.sourceCacheRoot, 'decoy-cache.bin'), Buffer.from('not an authority source'), { mode: 0o600 });

    const p1 = run('p1', config, root);
    const first = lastJson(p1);
    assertDead(p1);
    expect(first.initialPreferenceGeneration).toMatchObject({ status: 'NATIVE_GENERATED', preferred_unit: 'mm' });
    expect(first.c1PreferenceResult).toMatchObject({
      status: 'NATIVE_COMMITTED', preferenceVersion: '2', preferred_unit: 'cm'
    });
    config.trustedPin = first.trustedPin;
    config.expectedBaseSha256 = first.c1CutSha256;
    config.c1PreferenceVersion = first.c1PreferenceResult.preferenceVersion;
    config.preferenceOperationId = crypto.randomUUID();
    config.denyPaths = [path.join(config.dbDir, 'sensor-authority.db'),
      path.join(config.filesRoot, 'N'), path.join(config.filesRoot, 'T'), path.join(config.filesRoot, 'R'),
      path.join(config.filesRoot, 'pilot-journal'), config.authorityRoot, config.stagingRoot,
      config.sourceCacheRoot];
    const beforeC2 = snapshot(config);
    const c1PreferenceBytes = Buffer.from(beforeC2.preference.bytes);
    const genesisH = beforeC2.history.find(file => file.name === '1.bin');
    expect(genesisH).toBeDefined();
    expect(sha256(genesisH.bytes)).toBe(beforeC2.allocation.preferenceGenesis.seedCommitment.objectHash);
    expect(JSON.parse(genesisH.bytes.toString('utf8')).residents[
      JSON.parse(fs.readFileSync(path.join(config.filesRoot, 'N', TERRARIUM, 'enclosure_baseline.json'), 'utf8')).primary_resident_id
    ].unit).toBe('mm');
    expect(JSON.parse(c1PreferenceBytes.toString('utf8')).residents[
      JSON.parse(fs.readFileSync(path.join(config.filesRoot, 'N', TERRARIUM, 'enclosure_baseline.json'), 'utf8')).primary_resident_id
    ].unit).toBe('cm');

    const p2 = run('p2', config, root);
    const second = lastJson(p2);
    assertDead(p2);
    expect(second.pid).not.toBe(p1.pid);
    expect(second.comparisonResult).toMatchObject({
      tablesChecked41: 41, typedBytesMatched: true, legacyClassARootsMatched: true,
      earlierCutVerifiedAfterLaterCut: true, engine: ['restic', 'borg']
    });
    expect(second.preferenceC1Expectation).toMatchObject({ root: 'N', path: PREFERENCE_RELATIVE(TERRARIUM),
      preferenceVersion: '2', nativeDocumentVersion: 1, size: c1PreferenceBytes.length, sha256: sha256(c1PreferenceBytes) });
    expect(fs.readFileSync(second.preferenceC1Expectation.file)).toEqual(c1PreferenceBytes);
    expect(second.preferenceC2Evidence).toMatchObject({
      c1PreferenceVersion: '2',
      replacement: { status: 'NATIVE_COMMITTED', preferenceVersion: '3', unit: 'mm' },
      noop: { status: 'TOOLS_NOOP', replayed: true, preferenceVersion: '3', setterDelta: 0,
        cursorUnchanged: true, bytesUnchanged: true },
      sameUnitReplacement: { status: 'NATIVE_COMMITTED', preferenceVersion: '4', unit: 'mm' },
      finalBytes: { preferenceVersion: '4' }
    });
    expect(second.preferenceC2Evidence.replacement.operationId)
      .not.toBe(second.preferenceC2Evidence.sameUnitReplacement.operationId);
    expect(second.preferenceC2Evidence.counters.setterCalls).toBe(2);
    expect(second.preferenceC2Evidence.nativeIoByWrite).toHaveLength(2);
    for (const io of second.preferenceC2Evidence.nativeIoByWrite) {
      expect(io).toMatchObject({ writeFileCalls: 1, tempFsyncCount: 1, renameCalls: 1, parentFsyncCount: 1 });
      expect(io.writeFileBytes).toBe(io.nativeBufferBytes);
    }
    expect(second.preferenceC2Evidence.counters.historyObjectWrites.count).toBeGreaterThan(0);
    expect(second.preferenceC2Evidence.counters.historyObjectWrites.bytes).toBeGreaterThan(0);
    expect(second.preferenceC2Evidence.counters.hashes.bytes).toBeGreaterThan(0);

    const afterC2 = snapshot(config);
    const preferencePath = path.join(config.filesRoot, 'N', PREFERENCE_RELATIVE(TERRARIUM));
    const c2PreferenceBytes = fs.readFileSync(preferencePath);
    expect(c2PreferenceBytes.includes(Buffer.from('operation_id'))).toBe(false);
    expect(sha256(c2PreferenceBytes)).toBe(second.preferenceC2Evidence.finalBytes.sha256);
    expect(JSON.parse(c2PreferenceBytes.toString('utf8')).residents[
      JSON.parse(fs.readFileSync(path.join(config.filesRoot, 'N', TERRARIUM, 'enclosure_baseline.json'), 'utf8')).primary_resident_id
    ].unit).toBe('mm');
    expect(afterC2.authority.current).not.toBe(beforeC2.authority.current);
    expect(afterC2.authority.catalogue.length).toBeGreaterThan(beforeC2.authority.catalogue.length);
    assertC1PreferenceCustodyPreserved(beforeC2, afterC2);
    const currentRecord = JSON.parse(afterC2.authority.current);
    const latestCatalogue = JSON.parse(afterC2.authority.catalogue.find(row =>
      row.key === `care-preference-version-v1:${beforeC2.scope}:4`
    ).value);
    expect(currentRecord).toMatchObject({ preferenceVersion: '4',
      recordDigest: expect.any(String), manifestDigest: expect.any(String), publication: {
        sequence: expect.any(String), digest: expect.any(String), checkpointSha256: expect.any(String)
      } });
    expect(latestCatalogue.payload).toMatchObject({ preferenceVersion: '4',
      nativeContextEpoch: first.c1PreferenceResult.context_epoch,
      predecessorRecordDigest: expect.any(String), request: {
        workflow: 'length_preference', operationId: second.preferenceC2Evidence.sameUnitReplacement.operationId,
        body: { context_epoch: first.c1PreferenceResult.context_epoch, unit: 'mm' }
      } });
    const published = parsePilotPublicationsLogStrict(path.join(config.filesRoot,
      'pilot-journal', 'publications', 'publications.jsonl')).publicationsMap;
    const latestPreferencePublication = [...published.values()].find(pub =>
      pub.transactionId === second.preferenceC2Evidence.sameUnitReplacement.operationId
    );
    const latestCheckpointBytes = fs.readFileSync(path.join(config.authorityRoot, 'care-preference-checkpoints',
      beforeC2.scope, '4.json'));
    expect(currentRecord.publication).toMatchObject({ sequence: latestPreferencePublication.sequence,
      digest: latestPreferencePublication.digest, checkpointSha256: sha256(latestCheckpointBytes) });
    expect(afterC2.history.map(file => file.name)).toEqual(expect.arrayContaining([
      '1.bin', '1.manifest.json', '2.bin', '2.manifest.json', '3.bin', '3.manifest.json', '4.bin', '4.manifest.json'
    ]));
    expect(afterC2.anchors.map(file => file.name)).toEqual(expect.arrayContaining([
      '1.allocation', '2.allocation', '3.allocation', '4.allocation'
    ]));
    expect(afterC2.checkpoints.map(file => file.name)).toEqual(expect.arrayContaining(['2.json', '3.json', '4.json']));
    expect(afterC2.anchors.find(file => file.name === '2.allocation').nlink).toBe('1');
    expect(afterC2.preference.nlink).toBe('2');
    const publicationRecords = published;
    const allPublications = [...publicationRecords.values()];
    expect(allPublications.filter(pub => pub.kind === 'care_preference_replace')).toHaveLength(3);
    expect(allPublications.filter(pub => pub.kind === 'care_preference_replace').map(pub => pub.transactionId))
      .toEqual(expect.arrayContaining([first.c1PreferenceResult.operationId,
        second.preferenceC2Evidence.replacement.operationId,
        second.preferenceC2Evidence.sameUnitReplacement.operationId]));
    const orderedPublications = [...allPublications].sort((a, b) => BigInt(a.sequence) < BigInt(b.sequence) ? -1 : 1);
    orderedPublications.forEach((pub, index) => expect(pub.sequence).toBe(String(index + 1)));
    expect([...publicationRecords.values()].some(pub => pub.kind === 'care_length_append')).toBe(true);
    expect([...publicationRecords.values()].some(pub => pub.kind === 'care_append')).toBe(true);
    expect([...publicationRecords.values()].some(pub => pub.root === 'R')).toBe(true);

    config.expectedBaseSha256 = second.c2CutSha256;
    const beforeP3 = snapshot(config);
    const p3 = run('p3', config, root);
    const third = lastJson(p3);
    assertDead(p3);
    expect(new Set([p1.pid, p2.pid, p3.pid]).size).toBe(3);
    expect(third.isIdle).toBe(true);
    expect(third.preferenceProcessCounters.setterCalls).toBe(0);
    const afterP3 = snapshot(config);
    expect(afterP3.preference.bytes).toEqual(beforeP3.preference.bytes);
    expect(afterP3.preference.nlink).toBe(beforeP3.preference.nlink);
    expect(afterP3.authority).toEqual(beforeP3.authority);
    expect(afterP3.history.map(file => [file.name, file.bytes, file.dev, file.ino]))
      .toEqual(beforeP3.history.map(file => [file.name, file.bytes, file.dev, file.ino]));
    expect(afterP3.anchors.map(file => [file.name, file.bytes, file.dev, file.ino, file.nlink]))
      .toEqual(beforeP3.anchors.map(file => [file.name, file.bytes, file.dev, file.ino, file.nlink]));
    expect(afterP3.checkpoints.map(file => [file.name, file.bytes]))
      .toEqual(beforeP3.checkpoints.map(file => [file.name, file.bytes]));
    expect(afterP3.intents.map(file => [file.name, file.bytes]))
      .toEqual(beforeP3.intents.map(file => [file.name, file.bytes]));
    expect(afterP3.temps.map(file => [file.name, file.bytes]))
      .toEqual(beforeP3.temps.map(file => [file.name, file.bytes]));
    expect(afterP3.publications).toEqual(beforeP3.publications);
    expect(afterP3.publicationTip).toEqual(beforeP3.publicationTip);
    expect(afterP3.weight).toEqual(beforeP3.weight);
    expect(afterP3.length).toEqual(beforeP3.length);
  }, 360000);

  test('unsupported private fault names cannot silently pass as successful fault cases', () => {
    const faults = require('../tools/blue-whale/bw-c20-durable-admission/pilot-length-preference-process-faults');
    expect(faults.FAULT_POINTS).toEqual(expect.arrayContaining(['before_reservation', 'after_intent',
      'short_write', 'after_h_object', 'after_current', 'complete_preseal']));
    expect(typeof faults.arm).toBe('function');
    expect(() => faults.arm('not-a-preference-boundary', () => {})).toThrow(TypeError);
  });

  test.each(FAULT_POINTS)('real worker child exits 42/dead at preference phase %s and preserves observed facts', point => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), `bw-pref-fault-${point}-`));
    fs.chmodSync(root, 0o700);
    const config = newConfig(root);
    fs.mkdirSync(config.sourceCacheRoot, { mode: 0o700 });
    fs.writeFileSync(path.join(config.sourceCacheRoot, 'denied-source-cache.bin'), Buffer.from('private cache sentinel'), { mode: 0o600 });
    const p1 = run('p1', config, root);
    const first = lastJson(p1);
    assertDead(p1);
    config.trustedPin = first.trustedPin;
    config.expectedBaseSha256 = first.c1CutSha256;
    config.c1PreferenceVersion = first.c1PreferenceResult.preferenceVersion;
    config.preferenceOperationId = crypto.randomUUID();
    const before = snapshot(config);
    const faultConfig = preferenceFaultRequestConfig(config, point, config.preferenceOperationId);
    const crash = run(point === 'complete_preseal' ? 'p2' : 'pref-fault', faultConfig, root, { expectSuccess: false });
    expect(crash.status).toBe(42);
    const report = lastJson(crash);
    assertDead(crash, report);
    expect(report).toMatchObject({ status: 'CRASHED', exitCode: 42, point });
    if (point === 'complete_preseal') {
      expect(report.preferenceMetrics).toMatchObject({ setterCalls: 2 });
      expect(report.preferenceMetrics.nativeIO).toMatchObject({ writeFileCalls: 1,
        tempFsyncCount: 1, renameCalls: 1, parentFsyncCount: 1 });
    } else if (['before_intent', 'after_intent', 'after_temp_created', 'after_prepared', 'short_write', 'before_temp_sync', 'after_temp_sync',
      'before_temp_close', 'after_temp_close', 'before_rename', 'after_rename', 'before_parent_sync',
      'after_parent_sync', 'after_retained_anchor', 'after_h_object', 'after_h_manifest', 'after_catalogue',
      'after_publication', 'after_checkpoint', 'after_current', 'after_intent_cleanup'].includes(point)) {
      expect(report.preferenceMetrics.nativeIO).toBeDefined();
      expect(report.preferenceMetrics.nativeIO.tempCreateCalls).toBe(
        ['before_intent', 'after_intent'].includes(point) ? 0 : 1
      );
    } else expect(report.preferenceMetrics.nativeIO).toBeNull();
    if (['before_intent', 'after_intent'].includes(point)) {
      expect(report.preferenceMetrics.nativeIO.sourceReadBytes).toBeGreaterThan(0);
      expect(report.preferenceMetrics.nativeIO.writeFileCalls).toBe(0);
    }
    if (point === 'short_write') {
      expect(report.preferenceMetrics.nativeIO).toMatchObject({ writeFileCalls: 1, tempFsyncCount: 0,
        parentFsyncCount: 0, renameCalls: 0 });
      expect(report.preferenceMetrics.nativeIO.nativeBufferBytes).toBeGreaterThan(report.bytesWritten);
      expect(report.preferenceMetrics.nativeIO.writeFileBytes).toBe(report.bytesWritten);
    }
    if (['before_temp_sync', 'after_temp_sync', 'before_temp_close', 'after_temp_close', 'before_rename'].includes(point)) {
      expect(report.preferenceMetrics.nativeIO.writeFileCalls).toBe(1);
      expect(report.preferenceMetrics.nativeIO.writeFileBytes).toBe(report.preferenceMetrics.nativeIO.nativeBufferBytes);
      expect(report.preferenceMetrics.nativeIO.tempFsyncCount).toBe(point === 'before_temp_sync' ? 0 : 1);
      expect(report.preferenceMetrics.nativeIO.renameCalls).toBe(0);
    }
    if (point === 'before_parent_sync') {
      expect(report.preferenceMetrics.nativeIO).toMatchObject({ tempFsyncCount: 1, renameCalls: 1, parentFsyncCount: 0 });
    }
    if (['after_parent_sync', 'after_retained_anchor', 'after_h_object', 'after_h_manifest', 'after_catalogue',
      'after_publication', 'after_checkpoint', 'after_current', 'after_intent_cleanup'].includes(point)) {
      expect(report.preferenceMetrics.nativeIO).toMatchObject({ writeFileCalls: 1, tempFsyncCount: 1,
        renameCalls: 1, parentFsyncCount: 1 });
      expect(report.preferenceMetrics.nativeIO.writeFileBytes).toBe(report.preferenceMetrics.nativeIO.nativeBufferBytes);
    }
    if (point === 'before_temp_close') expect(report.observer.tempCloseCalls).toBe(0);
    if (point === 'after_temp_close') expect(report.observer.tempCloseCalls).toBe(1);
    if (point === 'after_h_object') {
      expect(report.observer).toMatchObject({ historyWriteSyncCalls: 1,
        historyFileCloseCalls: 1, historyFileFsyncCount: 1, historyDirectoryFsyncCount: 1 });
      expect(report.observer.historyWriteSyncBytes).toBeGreaterThan(0);
      expect(report.preferenceMetrics.historyObjectWrites.bytes).toBeGreaterThan(0);
    }
    if (point === 'after_h_manifest') {
      expect(report.observer.historyWriteSyncCalls).toBe(2);
      expect(report.observer.historyFileCloseCalls).toBe(2);
      expect(report.observer.historyFileFsyncCount).toBe(2);
      expect(report.observer.historyDirectoryFsyncCount).toBe(2);
      expect(report.observer.historyWriteSyncBytes).toBeGreaterThan(0);
    }
    const after = snapshot(config);
    const nextVersion = String(BigInt(JSON.parse(before.authority.current).preferenceVersion) + 1n);
    const pending = after.authority.pending === null ? null : JSON.parse(after.authority.pending);
    const tempFiles = after.temps;
    const intent = after.intents.find(file => file.name === `${config.preferenceOperationId}.json`);
    const beforeReservation = point === 'before_reservation';
    expect(after.authority.head).toEqual(before.authority.head);
    assertC1PreferenceCustodyPreserved(before, after);
    if (point !== 'complete_preseal') {
      expect(after.weight).toEqual(before.weight);
      expect(after.length).toEqual(before.length);
    }
    if (beforeReservation) {
      expect(pending).toBeNull();
      expect(after.preference.bytes).toEqual(before.preference.bytes);
      expect(after.preference).toMatchObject({ dev: before.preference.dev, ino: before.preference.ino, nlink: before.preference.nlink });
      expect(after.authority.current).toBe(before.authority.current);
      expect(after.authority.catalogue).toEqual(before.authority.catalogue);
      expect(after.publications).toEqual(before.publications);
      expect(after.history.map(file => [file.name, file.bytes])).toEqual(before.history.map(file => [file.name, file.bytes]));
      expect(after.anchors.map(file => [file.name, file.bytes])).toEqual(before.anchors.map(file => [file.name, file.bytes]));
      expect(after.checkpoints.map(file => [file.name, file.bytes])).toEqual(before.checkpoints.map(file => [file.name, file.bytes]));
      expect(after.intents).toEqual(before.intents);
      expect(tempFiles).toEqual([]);
    } else if (point === 'complete_preseal') {
      expect(pending).toBeNull();
      expect(JSON.parse(after.authority.current).preferenceVersion).toBe('4');
      expect(after.preference.bytes).not.toEqual(before.preference.bytes);
      expect(after.history.map(file => file.name)).toContain('4.bin');
      expect(after.authority.catalogue.length).toBe(before.authority.catalogue.length + 2);
      expect(after.authority.head).toEqual(before.authority.head);
      expect(tempFiles).toEqual([]);
    } else {
      expect(pending).toMatchObject({ workflow: 'length_preference', operationId: config.preferenceOperationId });
      const expectedPhases = {
        after_reservation: 'RESERVED', before_intent: 'RESERVED', after_intent: 'INTENT',
        after_temp_created: 'TEMP_CREATED', after_prepared: 'PREPARED', short_write: 'PREPARED',
        before_temp_sync: 'PREPARED', after_temp_sync: 'PREPARED',
        before_temp_close: 'TEMP_SYNCED', after_temp_close: 'TEMP_SYNCED', before_rename: 'TEMP_SYNCED',
        after_rename: 'TEMP_SYNCED', before_parent_sync: 'RENAMED', after_parent_sync: 'RENAMED',
        after_retained_anchor: 'NATIVE_DURABLE', after_h_object: 'NATIVE_DURABLE',
        after_h_manifest: 'NATIVE_DURABLE', after_catalogue: 'CATALOGUED',
        after_publication: 'CATALOGUED', after_checkpoint: 'CATALOGUED',
        after_current: 'PUBLISHED', after_intent_cleanup: 'CURRENT_COMMITTED'
      };
      expect(pending.phase).toBe(expectedPhases[point]);
      expect(pending.toVersion).toBe(nextVersion);
      expect(after.authority.head).toEqual(before.authority.head);
      if (point === 'after_current' || point === 'after_intent_cleanup') {
        expect(typeof after.authority.current).toBe('string');
      } else expect(after.authority.current).toBe(before.authority.current);
      const hasDurableIntent = ['after_intent', 'after_temp_created', 'after_prepared', 'short_write',
        'before_temp_sync', 'after_temp_sync', 'before_temp_close', 'after_temp_close', 'before_rename',
        'after_rename', 'before_parent_sync', 'after_parent_sync', 'after_retained_anchor', 'after_h_object',
        'after_h_manifest', 'after_catalogue', 'after_publication', 'after_checkpoint', 'after_current'].includes(point);
      expect(after.intents.some(file => file.name === `${config.preferenceOperationId}.json`)).toBe(hasDurableIntent);
      const sourceIsReplaced = ['after_rename', 'before_parent_sync', 'after_parent_sync', 'after_retained_anchor',
        'after_h_object', 'after_h_manifest', 'after_catalogue', 'after_publication', 'after_checkpoint',
        'after_current', 'after_intent_cleanup'].includes(point);
      if (!sourceIsReplaced) expect(after.preference.bytes).toEqual(before.preference.bytes);
      else {
        const prepared = Buffer.from(pending.prepared.bytesBase64, 'base64');
        expect(prepared.length).toBe(pending.prepared.byteLength);
        expect(sha256(prepared)).toBe(pending.prepared.objectHash);
        expect(after.preference.bytes).toEqual(prepared);
      }
      if (['after_rename', 'before_parent_sync', 'after_parent_sync'].includes(point)) {
        expect(after.preference.nlink).toBe('1');
      }
      if (['after_retained_anchor', 'after_h_object', 'after_h_manifest', 'after_catalogue',
        'after_publication', 'after_checkpoint', 'after_current', 'after_intent_cleanup'].includes(point)) {
        expect(after.preference.nlink).toBe('2');
        expect(after.anchors.map(file => file.name)).toContain(`${nextVersion}.allocation`);
      }
      if (point === 'after_h_object') {
        expect(after.history.map(file => file.name)).toContain(`${nextVersion}.bin`);
        expect(after.history.map(file => file.name)).not.toContain(`${nextVersion}.manifest.json`);
      }
      if (['after_h_manifest', 'after_catalogue', 'after_publication', 'after_checkpoint',
        'after_current', 'after_intent_cleanup'].includes(point)) {
        expect(after.history.map(file => file.name)).toContain(`${nextVersion}.manifest.json`);
      }
      if (['after_catalogue', 'after_publication', 'after_checkpoint', 'after_current', 'after_intent_cleanup'].includes(point)) {
        expect(after.authority.catalogue.map(row => row.key)).toContain(
          `care-preference-version-v1:${before.scope}:${nextVersion}`
        );
      }
      if (['after_publication', 'after_checkpoint', 'after_current', 'after_intent_cleanup'].includes(point)) {
        expect(after.publications).not.toEqual(before.publications);
      } else expect(after.publications).toEqual(before.publications);
      if (['after_checkpoint', 'after_current', 'after_intent_cleanup'].includes(point)) {
        expect(after.checkpoints.map(file => file.name)).toContain(`${nextVersion}.json`);
      }
      if (point === 'after_current' || point === 'after_intent_cleanup') {
        expect(JSON.parse(after.authority.current).preferenceVersion).toBe(nextVersion);
      } else expect(after.authority.current).toBe(before.authority.current);
      if (['after_temp_created', 'after_prepared', 'short_write', 'before_temp_sync', 'after_temp_sync',
        'before_temp_close', 'after_temp_close', 'before_rename'].includes(point)) {
        if (tempFiles.length !== 1) throw new Error(
          `Expected one actual native preference temp at ${point}; report=${JSON.stringify(report)}`
        );
        if (point === 'after_temp_created' || point === 'after_prepared') expect(tempFiles[0].bytes).toHaveLength(0);
        if (point === 'short_write') {
          const prepared = Buffer.from(pending.prepared.bytesBase64, 'base64');
          expect(tempFiles[0].bytes.length).toBeGreaterThan(0);
          expect(tempFiles[0].bytes.length).toBeLessThan(prepared.length);
          expect(tempFiles[0].bytes).toEqual(prepared.subarray(0, tempFiles[0].bytes.length));
          expect(report.bytesWritten).toBe(tempFiles[0].bytes.length);
          expect(report.requested).toBe(prepared.length);
        }
        if (['before_temp_sync', 'after_temp_sync', 'before_temp_close', 'after_temp_close', 'before_rename'].includes(point)) {
          expect(tempFiles[0].bytes).toEqual(Buffer.from(pending.prepared.bytesBase64, 'base64'));
        }
      } else expect(tempFiles).toEqual([]);
    }

    const inspect = run('care-inspect', { ...config, expectedBaseSha256: first.c1CutSha256 }, root, { expectSuccess: false });
    expect(inspect.status).toBe(0);
    const inspected = lastJson(inspect);
    if (beforeReservation) expect(inspected.settled).toBe(true);
    else if (point === 'complete_preseal') expect(inspected).toMatchObject({
      blockedCode: 'CARE_PREFERENCE_RECORD_REFUSED', blockedReason: 'PUBLICATION_TIP_AHEAD_OF_SEALED_CUT'
    });
    else expect(inspected).toMatchObject({ blockedCode: 'CARE_CUSTODY_REFUSED', blockedReason: 'PENDING_UNCERTAIN_APPEND' });
    if (point === 'after_reservation') {
      for (const workflow of ['weight_record', 'length_record']) {
        const operationId = workflow === 'weight_record' ? '00000000-0000-4000-8000-00000000b101'
          : '00000000-0000-4000-8000-00000000b102';
        const blockedWriter = run('care-fault', { ...config, workflow, residentId:
          JSON.parse(fs.readFileSync(path.join(config.filesRoot, 'N', TERRARIUM, 'enclosure_baseline.json'), 'utf8')).primary_resident_id,
          body: workflow === 'weight_record'
            ? { operation_id: operationId, source_value: '500', source_unit: 'g', measured_date: '2026-10-03' }
            : { operation_id: operationId, measurement_type: 'svl', measurement_label: null,
              source_value: '121', source_unit: 'mm', measured_date: '2026-10-03' }
        }, root, { expectSuccess: false });
        expect(blockedWriter.status).not.toBe(0);
        expect(blockedWriter.stderr).toContain('PENDING_UNCERTAIN_APPEND');
      }
    }
    const afterInspect = snapshot(config);
    expect(afterInspect.preference.bytes).toEqual(after.preference.bytes);
    expect(afterInspect.publications).toEqual(after.publications);
    expect(afterInspect.authority.current).toBe(after.authority.current);
  }, 300000);
});
