'use strict';

// Process-level tools v8 continuation and native length fault evidence. The
// fixtures use the existing p1/p2/p3 worker and child-owned real native writer.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const Database = require('better-sqlite3');
const { createCareHistoryStore } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-care-history');
const { createEnrolledLengthFixture } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-length-fixtures');
const { setCareTestFault } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-care');

const worker = path.resolve(__dirname, '../tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap-worker.js');
const TID = 'length-process';
const id = suffix => `00000000-0000-4000-8000-00000000${suffix}`;
const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

function newConfig(root, length = true) {
  return {
    care: true, length, terrariumId: TID,
    authorityRoot: path.join(root, 'authority'), dbDir: path.join(root, 'db'),
    filesRoot: path.join(root, 'files'), stagingRoot: path.join(root, 'staging'),
    controlRoot: path.join(root, 'control'), comparisonRoot: path.join(root, 'comparison'), simulated: true
  };
}

function run(phase, config, root, { expectSuccess = true } = {}) {
  const input = path.join(root, `${phase}-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  fs.writeFileSync(input, JSON.stringify(config), { mode: 0o600 });
  const result = spawnSync(process.execPath, [worker, phase, input], {
    cwd: root, encoding: 'utf8', timeout: 300000,
    env: { PATH: process.env.PATH, NODE_PATH: process.env.NODE_PATH,
      TMPDIR: process.env.TMPDIR, NODE_ENV: 'test', BW_C20_TEST_ENGINE_DIR: process.env.BW_C20_TEST_ENGINE_DIR || '' }
  });
  if (expectSuccess && result.status !== 0) throw new Error(`${phase} failed: ${result.stderr}`);
  return result;
}

function lastJson(result) { return JSON.parse(result.stdout.trim().split('\n').at(-1)); }

function assertDead(result) {
  expect(result.pid).toBeGreaterThan(0);
  expect(() => process.kill(result.pid, 0)).toThrow();
}

function readHead(authorityRoot) {
  const db = new Database(path.join(authorityRoot, 'authority.db'), { readonly: true, fileMustExist: true });
  try { return db.prepare('SELECT head_sha256, ordinal, cut_sha256 FROM authority_head WHERE id=1').get() || null; }
  finally { db.close(); }
}

function ledgerPaths(config) {
  const care = path.join(config.filesRoot, 'N', config.terrariumId, 'care');
  return { weight: path.join(care, 'resident-weights.jsonl'), length: path.join(care, 'resident-lengths.jsonl') };
}

function careHistory(config, sourcePath) {
  const scopeKey = `${config.terrariumId}__${sha256(Buffer.from(sourcePath, 'utf8'))}`;
  const store = createCareHistoryStore({ root: path.join(config.authorityRoot, 'care-history') });
  return store.readAll({ scopeKey });
}

describe('BW-C20 tools v8 mixed native care process lane', () => {
  let root;
  afterEach(() => {
    setCareTestFault(null);
    if (root) fs.rmSync(root, { recursive: true, force: true });
    root = null;
  });

  test('a genuine length pending intent blocks both native writers, capture, stage, and pinned cold bootstrap', async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-length-pending-admission-'));
    fs.chmodSync(root, 0o700);
    const fx = await createEnrolledLengthFixture({ scratchRoot: root, terrariumId: 'length-pending-process' });
    const cohort = fx.source.fileCohort;
    const before = { weight: fs.readFileSync(fx.weightPath), length: fs.readFileSync(fx.lengthPath),
      cursor: cohort.cursor(), head: fx.authority.readHead() };
    const pubsPath = path.join(fx.fileFixture.journalRoot, 'publications', 'publications.jsonl');
    const pubsBefore = fs.readFileSync(pubsPath);
    setCareTestFault(point => { if (point === 'after_prepared') throw new Error('length pending intent boundary'); });
    await expect(cohort.appendCare({ workflow: 'length_record', terrariumId: fx.terrariumId,
      residentId: fx.residentActive, recordId: null,
      body: { operation_id: id('c500'), context_epoch: fx.fileFixture.registry.contexts[fx.terrariumId],
        measurement_type: 'total', measurement_label: null, source_value: '12.5', source_unit: 'cm',
        measured_date: '2026-10-03' } })).rejects.toThrow('length pending intent boundary');
    setCareTestFault(null);

    const blocked = { code: 'CARE_CUSTODY_REFUSED', reason: 'PENDING_UNCERTAIN_APPEND' };
    await expect(cohort.appendCare({ workflow: 'weight_record', terrariumId: fx.terrariumId,
      residentId: fx.residentActive, recordId: null,
      body: { operation_id: id('c501'), context_epoch: fx.fileFixture.registry.contexts[fx.terrariumId],
        source_value: '530', source_unit: 'g', measured_date: '2026-10-03' } })).rejects.toMatchObject(blocked);
    await expect(cohort.appendCare({ workflow: 'length_record', terrariumId: fx.terrariumId,
      residentId: fx.residentActive, recordId: null,
      body: { operation_id: id('c502'), context_epoch: fx.fileFixture.registry.contexts[fx.terrariumId],
        measurement_type: 'svl', measurement_label: null, source_value: '122', source_unit: 'mm',
        measured_date: '2026-10-03' } })).rejects.toMatchObject(blocked);

    const captureRoot = path.join(root, 'blocked-capture');
    await expect(cohort.captureCareSeed({ db: fx.dbFixture.db, dbContext: fx.dbContext, fileContext: fx.fileContext,
      source: fx.source, stagingRoot: captureRoot })).rejects.toMatchObject(blocked);
    expect(fs.existsSync(captureRoot)).toBe(false);
    const stageRoot = path.join(root, 'blocked-stage');
    await expect(cohort.stageCareDelta({ dbContext: fx.dbContext, fileContext: fx.fileContext, source: fx.source,
      parentVerifiedCut: null, ownedStagingRoot: stageRoot, verifiedSeed: fx.seedRef,
      authority: fx.authority })).rejects.toMatchObject(blocked);
    expect(fs.existsSync(stageRoot)).toBe(false);
    expect(() => require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority')
      .bootstrapCareComponent({ authorityRoot: fx.authorityRoot, trustedPin: fx.trustedPin,
        expectedTerrariumId: fx.terrariumId })).toThrow(expect.objectContaining(blocked));
    expect(fs.readFileSync(fx.weightPath)).toEqual(before.weight);
    expect(fs.readFileSync(fx.lengthPath)).toEqual(before.length);
    expect(cohort.cursor()).toEqual(before.cursor);
    expect(fx.authority.readHead()).toEqual(before.head);
    expect(fs.readFileSync(pubsPath)).toEqual(pubsBefore);
  });

  test('genuine p1/p2/p3 mixed v8 workers seal C1/C2 and leave an ordinary idle C3', () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-length-process-'));
    fs.chmodSync(root, 0o700);
    const config = newConfig(root, true);
    const p1 = run('p1', config, root);
    const first = lastJson(p1);
    assertDead(p1);
    config.trustedPin = first.trustedPin;
    config.expectedBaseSha256 = first.c1CutSha256;
    config.denyPaths = [path.join(config.dbDir, 'sensor-authority.db'),
      path.join(config.filesRoot, 'N'), path.join(config.filesRoot, 'T'), path.join(config.filesRoot, 'R'),
      path.join(config.filesRoot, 'pilot-journal'), config.authorityRoot, config.stagingRoot];

    const paths = ledgerPaths(config);
    const c1 = { weight: fs.readFileSync(paths.weight), length: fs.readFileSync(paths.length) };
    const initialPubsPath = path.join(config.filesRoot, 'pilot-journal', 'publications', 'publications.jsonl');
    const initialPubs = fs.readFileSync(initialPubsPath, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(initialPubs.filter(pub => pub.kind === 'care_append')).toHaveLength(1);
    expect(initialPubs.filter(pub => pub.kind === 'care_length_append')).toHaveLength(1);
    expect(JSON.parse(c1.length.toString('utf8').trim().split('\n')[0])).toMatchObject({
      version: 1, type: 'resident_length', actor: { kind: 'local', label: 'generated-pilot' }
    });

    const p2 = run('p2', config, root);
    const second = lastJson(p2);
    assertDead(p2);
    expect(p2.pid).not.toBe(p1.pid);
    expect(second.comparisonResult).toMatchObject({
      tablesChecked41: 41, typedBytesMatched: true, legacyClassARootsMatched: true,
      earlierCutVerifiedAfterLaterCut: true, engine: ['restic', 'borg']
    });
    expect(second.careC2PrefixesMatched).toBe(true);
    for (const family of ['weight', 'length']) {
      const expectation = second.careC1Expectations[family];
      const expectedBytes = fs.readFileSync(expectation.file);
      const source = fs.readFileSync(paths[family]);
      expect(expectedBytes.length).toBe(expectation.size);
      expect(sha256(expectedBytes)).toBe(expectation.sha256);
      expect(source.subarray(0, expectedBytes.length).equals(expectedBytes)).toBe(true);
      expect(expectedBytes.equals(c1[family])).toBe(true);
    }

    const weightRows = fs.readFileSync(paths.weight, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line));
    const lengthRows = fs.readFileSync(paths.length, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line));
    expect(weightRows.some(row => row.record_id === id('c002') && row.corrects === id('c000'))).toBe(true);
    expect(lengthRows.some(row => row.record_id === id('c102') && row.corrects === id('c100') &&
      row.measurement_type === 'other' && row.measurement_label === 'Tail' && row.source_unit === 'in' &&
      row.millimetres === '31.75' && row.actor.label === 'generated-pilot')).toBe(true);
    const pubsAfterP2 = fs.readFileSync(initialPubsPath, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(pubsAfterP2.filter(pub => pub.kind === 'care_append')).toHaveLength(2);
    expect(pubsAfterP2.filter(pub => pub.kind === 'care_length_append')).toHaveLength(2);
    expect(pubsAfterP2.filter(pub => pub.transactionId === id('c102'))).toHaveLength(1);
    expect(pubsAfterP2.filter(pub => pub.transactionId === id('c002'))).toHaveLength(1);

    config.expectedBaseSha256 = second.c2CutSha256;
    const beforeP3 = {
      weight: fs.readFileSync(paths.weight), length: fs.readFileSync(paths.length),
      publications: fs.readFileSync(initialPubsPath),
      tip: fs.readFileSync(path.join(config.filesRoot, 'pilot-journal', 'publications', 'publication-tip.json')),
      head: readHead(config.authorityRoot)
    };
    const p3 = run('p3', config, root);
    expect(lastJson(p3).isIdle).toBe(true);
    assertDead(p3);
    expect(new Set([p1.pid, p2.pid, p3.pid]).size).toBe(3);
    expect(fs.readFileSync(paths.weight)).toEqual(beforeP3.weight);
    expect(fs.readFileSync(paths.length)).toEqual(beforeP3.length);
    expect(fs.readFileSync(initialPubsPath)).toEqual(beforeP3.publications);
    expect(fs.readFileSync(path.join(config.filesRoot, 'pilot-journal', 'publications', 'publication-tip.json')))
      .toEqual(beforeP3.tip);
    expect(readHead(config.authorityRoot)).toEqual(beforeP3.head);
  }, 300000);

  test('length without explicit care refuses before p1 creates authority, source, database, or staging state', () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-length-mode-refusal-'));
    fs.chmodSync(root, 0o700);
    const config = newConfig(root, true);
    config.care = false;
    const result = run('p1', config, root, { expectSuccess: false });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('LENGTH_REQUIRES_CARE');
    for (const directory of [config.authorityRoot, config.dbDir, config.filesRoot, config.stagingRoot]) {
      expect(fs.existsSync(directory)).toBe(false);
    }
  });

  test.each(['before_prepare', 'after_prepared', 'short_write', 'before_file_sync', 'after_file_sync',
    'before_parent_sync', 'after_parent_sync', 'after_settle_before_publication',
    'after_publication_before_current'])('dead native length writer at %s preserves exact residue and protected uncertainty', point => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), `bw-length-fault-${point}-`));
    fs.chmodSync(root, 0o700);
    const config = newConfig(root, true);
    const p1 = run('p1', config, root);
    const first = lastJson(p1);
    assertDead(p1);
    config.trustedPin = first.trustedPin;
    const paths = ledgerPaths(config);
    const c1Weight = fs.readFileSync(paths.weight);
    const c1Length = fs.readFileSync(paths.length);
    const pubsPath = path.join(config.filesRoot, 'pilot-journal', 'publications', 'publications.jsonl');
    const pubsBefore = fs.readFileSync(pubsPath);
    const headBefore = readHead(config.authorityRoot);
    const fault = {
      care: true, length: true, workflow: 'length_record', terrariumId: config.terrariumId,
      authorityRoot: config.authorityRoot, trustedPin: config.trustedPin,
      residentId: JSON.parse(fs.readFileSync(path.join(config.filesRoot, 'N', config.terrariumId,
        'enclosure_baseline.json'), 'utf8')).primary_resident_id,
      careFaultPoint: point,
      body: { operation_id: id('c400'), context_epoch: '0'.repeat(64), measurement_type: 'other',
        measurement_label: 'Fault', source_value: '1.25', source_unit: 'in', measured_date: '2026-10-03' }
    };
    const result = run('care-fault', fault, root, { expectSuccess: false });
    expect(result.status).toBe(42);
    const crash = lastJson(result);
    expect(crash.point).toBe(point);
    expect(crash.isDead).toBe(true);
    assertDead(result);
    if (point === 'short_write') {
      expect(crash.bytesWritten).toBeGreaterThan(0);
      expect(crash.bytesWritten).toBeLessThan(crash.requested);
      expect(crash.metrics.writeBytes).toBe(crash.bytesWritten);
      expect(crash.metrics.writeSyncBytes).toBe(crash.bytesWritten);
    }
    if (point === 'before_file_sync') {
      expect(crash.metrics.fileFsyncCount).toBe(0);
      expect(crash.metrics.parentFsyncCount).toBe(0);
    }
    if (point === 'after_file_sync' || point === 'before_parent_sync') {
      expect(crash.metrics.fileFsyncCount).toBe(1);
      expect(crash.metrics.parentFsyncCount).toBe(0);
    }
    if (point === 'after_parent_sync') {
      expect(crash.metrics.fileFsyncCount).toBe(1);
      expect(crash.metrics.parentFsyncCount).toBe(1);
    }
    expect(fs.readFileSync(paths.weight)).toEqual(c1Weight);
    const afterLength = fs.readFileSync(paths.length);
    expect(afterLength.subarray(0, c1Length.length).equals(c1Length)).toBe(true);
    const scopeKey = `${config.terrariumId}__${sha256(Buffer.from(paths.length, 'utf8'))}`;
    const store = createCareHistoryStore({ root: path.join(config.authorityRoot, 'care-history') });
    const chain = store.verifyChain({ scopeKey });
    const afterPrepared = point !== 'before_prepare';
    expect(chain.suffixCount).toBe(afterPrepared ? 2 : 1);
    if (!afterPrepared) expect(afterLength).toEqual(c1Length);
    else {
      const suffixes = store.readAll({ scopeKey }).suffixes;
      const planned = suffixes.at(-1).bytes;
      const tail = afterLength.subarray(c1Length.length);
      if (point === 'short_write') {
        expect(tail.length).toBeGreaterThan(0);
        expect(tail.length).toBeLessThan(planned.length);
        expect(tail).toEqual(planned.subarray(0, tail.length));
      } else if (point === 'after_prepared') expect(tail.length).toBe(0);
      else expect(afterLength).toEqual(Buffer.concat([c1Length, planned]));
    }
    const pubsAfter = fs.readFileSync(pubsPath);
    const typed = pubsAfter.toString('utf8').trim().split('\n').map(line => JSON.parse(line))
      .filter(pub => pub.kind === 'care_length_append');
    expect(typed).toHaveLength(point === 'after_publication_before_current' ? 2 : 1);
    expect(readHead(config.authorityRoot)).toEqual(headBefore);

    const inspectConfig = { authorityRoot: config.authorityRoot, trustedPin: config.trustedPin, terrariumId: config.terrariumId };
    const inspect = run('care-inspect', inspectConfig, root, { expectSuccess: false });
    expect(inspect.status).toBe(0);
    const state = lastJson(inspect);
    if (afterPrepared) expect(state).toMatchObject({ blockedCode: 'CARE_CUSTODY_REFUSED', blockedReason: 'PENDING_UNCERTAIN_APPEND' });
    else expect(state).toMatchObject({ blockedCode: 'CARE_READ_ADMISSION_REFUSED', blockedReason: 'BASELINE_LOCK_BUSY' });
    expect(fs.readFileSync(paths.length)).toEqual(afterLength);
    expect(fs.readFileSync(paths.weight)).toEqual(c1Weight);
    expect(fs.readFileSync(pubsPath)).toEqual(pubsAfter);
    expect(readHead(config.authorityRoot)).toEqual(headBefore);

    if (afterPrepared) {
      const phaseTwo = run('p2', { ...config, expectedBaseSha256: first.c1CutSha256 }, root, { expectSuccess: false });
      expect(phaseTwo.status).not.toBe(0);
      expect(fs.existsSync(path.join(config.stagingRoot, 'cut-2'))).toBe(false);
      expect(fs.readFileSync(paths.length)).toEqual(afterLength);
      expect(fs.readFileSync(paths.weight)).toEqual(c1Weight);
      expect(fs.readFileSync(pubsPath)).toEqual(pubsAfter);
      expect(readHead(config.authorityRoot)).toEqual(headBefore);
    }
  }, 300000);

  test('pre-seal process exit preserves C2 weight and length publications without advancing the signed head', () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-length-preseal-'));
    fs.chmodSync(root, 0o700);
    const config = newConfig(root, true);
    const p1 = run('p1', config, root);
    const first = lastJson(p1);
    assertDead(p1);
    config.trustedPin = first.trustedPin;
    config.expectedBaseSha256 = first.c1CutSha256;
    config.careFaultPoint = 'pre_seal';
    const paths = ledgerPaths(config);
    const before = { weight: fs.readFileSync(paths.weight), length: fs.readFileSync(paths.length) };
    const pubsPath = path.join(config.filesRoot, 'pilot-journal', 'publications', 'publications.jsonl');
    const pubsBefore = fs.readFileSync(pubsPath);
    const headBefore = readHead(config.authorityRoot);
    const p2 = run('p2', config, root, { expectSuccess: false });
    expect(p2.status).toBe(42);
    expect(lastJson(p2)).toMatchObject({ point: 'pre_seal', isDead: true });
    assertDead(p2);
    const afterWeight = fs.readFileSync(paths.weight);
    const afterLength = fs.readFileSync(paths.length);
    expect(afterWeight.subarray(0, before.weight.length).equals(before.weight)).toBe(true);
    expect(afterLength.subarray(0, before.length.length).equals(before.length)).toBe(true);
    const pubsAfter = fs.readFileSync(pubsPath);
    const newCare = pubsAfter.toString('utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(newCare.filter(pub => pub.kind === 'care_append')).toHaveLength(2);
    expect(newCare.filter(pub => pub.kind === 'care_length_append')).toHaveLength(2);
    for (const [family, source] of [['weight', paths.weight], ['length', paths.length]]) {
      const history = careHistory(config, source);
      expect(Buffer.concat([history.initial.bytes, ...history.suffixes.map(item => item.bytes)])).toEqual(fs.readFileSync(source));
    }
    expect(readHead(config.authorityRoot)).toEqual(headBefore);

    const inspect = run('care-inspect', { authorityRoot: config.authorityRoot,
      trustedPin: config.trustedPin, terrariumId: config.terrariumId }, root);
    expect(lastJson(inspect)).toMatchObject({
      blockedCode: 'CARE_AUTHORITY_REFUSED', blockedReason: 'PUBLICATION_TIP_AHEAD_OF_SEALED_CUT'
    });
    expect(fs.readFileSync(paths.weight)).toEqual(afterWeight);
    expect(fs.readFileSync(paths.length)).toEqual(afterLength);
    expect(fs.readFileSync(pubsPath)).toEqual(pubsAfter);
    expect(readHead(config.authorityRoot)).toEqual(headBefore);
    expect(pubsBefore.length).toBeLessThan(pubsAfter.length);
  }, 300000);
});
