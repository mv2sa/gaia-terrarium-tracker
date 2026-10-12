'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { verifyBinary, RESTIC_SHA256, BORG_SHA256 } = require('../tools/blue-whale/bw-c20-synthetic-evaluation/engines');
const { isBwrapAvailable } = require('../tools/blue-whale/bw-c20-durable-admission/restore-child');

const toolsDir = process.env.BW_C20_TEST_ENGINE_DIR || '';
if (process.env.BW_C20_TEST_ENGINE_DIR !== undefined) {
  if (!toolsDir || !fs.existsSync(toolsDir)) {
    throw new Error(`Explicitly declared BW_C20_TEST_ENGINE_DIR missing or invalid: ${toolsDir}`);
  }
}
if (toolsDir) {
  verifyBinary(path.join(toolsDir, 'restic'), RESTIC_SHA256);
  verifyBinary(path.join(toolsDir, 'borg'), BORG_SHA256);
  if (!isBwrapAvailable()) throw new Error('Declared continuity proof requires bubblewrap');
}
const nativeTest = toolsDir ? test : test.skip;
const worker = path.resolve(__dirname, '../tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap-worker.js');
const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

describe('Continuity native three-process repository proof', () => {
  let root;
  afterEach(() => { if (root) fs.rmSync(root, { recursive: true }); });
  nativeTest('genuine C1/C2 continuity and idle C3 survive cold processes with both engines', () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-continuity-native-'));
    fs.chmodSync(root, 0o700);
    const config = { continuity: true, terrariumId: 'forest-1', authorityRoot: path.join(root, 'authority'),
      dbDir: path.join(root, 'db'), filesRoot: path.join(root, 'files'), stagingRoot: path.join(root, 'staging'),
      controlRoot: path.join(root, 'control'), comparisonRoot: path.join(root, 'comparison'),
      simulated: false, toolsDir };
    function execute(phase) {
      const input = path.join(root, `${phase}.json`);
      fs.writeFileSync(input, JSON.stringify(config), { mode: 0o600 });
      const result = spawnSync(process.execPath, [worker, phase, input], {
        cwd: root, encoding: 'utf8', timeout: 240000,
        env: { PATH: process.env.PATH, NODE_PATH: process.env.NODE_PATH, TMPDIR: process.env.TMPDIR,
          BW_C20_TEST_ENGINE_DIR: toolsDir }
      });
      if (result.status !== 0) throw new Error(`${phase} failed: ${result.stderr}`);
      return JSON.parse(result.stdout.trim().split('\n').pop());
    }
    const first = execute('p1');
    config.trustedPin = first.trustedPin;
    config.expectedBaseSha256 = first.c1CutSha256;
    config.denyPaths = [path.join(config.dbDir, 'sensor-authority.db'),
      path.join(config.filesRoot, 'N'), path.join(config.filesRoot, 'T'), path.join(config.filesRoot, 'R'),
      path.join(config.filesRoot, 'pilot-journal'), config.authorityRoot, config.stagingRoot];
    const second = execute('p2');
    expect(second.comparisonResult.tablesChecked41).toBe(41);
    expect(second.comparisonResult.typedBytesMatched).toBe(true);
    expect(second.comparisonResult.legacyClassARootsMatched).toBe(true);
    expect(second.comparisonResult.earlierCutVerifiedAfterLaterCut).toBe(true);
    expect(second.comparisonResult.engine).toEqual(['restic', 'borg']);
    const events = JSON.parse(fs.readFileSync(path.join(config.filesRoot, 'N', 'keeper-continuity', 'events.json'))).events;
    expect(events.map(event => event.event_id)).toEqual([
      '00000000-0000-4000-8000-000000000101', '00000000-0000-4000-8000-000000000102', '00000000-0000-4000-8000-000000000103'
    ]);
    config.expectedBaseSha256 = second.c2CutSha256;
    expect(execute('p3').isIdle).toBe(true);
  }, 300000);

  nativeTest('genuine C1/C2 native care record/correction survives cold processes with both engines', () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-care-native-'));
    fs.chmodSync(root, 0o700);
    const config = {
      care: true, terrariumId: 'forest-1', authorityRoot: path.join(root, 'authority'),
      dbDir: path.join(root, 'db'), filesRoot: path.join(root, 'files'), stagingRoot: path.join(root, 'staging'),
      controlRoot: path.join(root, 'control'), comparisonRoot: path.join(root, 'comparison'),
      simulated: false, toolsDir
    };
    function execute(phase) {
      const input = path.join(root, `${phase}.json`);
      fs.writeFileSync(input, JSON.stringify(config), { mode: 0o600 });
      const result = spawnSync(process.execPath, [worker, phase, input], {
        cwd: root, encoding: 'utf8', timeout: 240000,
        env: { PATH: process.env.PATH, NODE_PATH: process.env.NODE_PATH, TMPDIR: process.env.TMPDIR,
          BW_C20_TEST_ENGINE_DIR: toolsDir }
      });
      if (result.status !== 0) throw new Error(`${phase} failed: ${result.stderr}`);
      return JSON.parse(result.stdout.trim().split('\n').pop());
    }
    const first = execute('p1');
    config.trustedPin = first.trustedPin;
    config.expectedBaseSha256 = first.c1CutSha256;
    config.denyPaths = [path.join(config.dbDir, 'sensor-authority.db'),
      path.join(config.filesRoot, 'N'), path.join(config.filesRoot, 'T'), path.join(config.filesRoot, 'R'),
      path.join(config.filesRoot, 'pilot-journal'), config.authorityRoot, config.stagingRoot];
    const second = execute('p2');
    expect(second.comparisonResult.tablesChecked41).toBe(41);
    expect(second.comparisonResult.typedBytesMatched).toBe(true);
    expect(second.comparisonResult.legacyClassARootsMatched).toBe(true);
    expect(second.comparisonResult.earlierCutVerifiedAfterLaterCut).toBe(true);
    expect(second.comparisonResult.engine).toEqual(['restic', 'borg']);
    // The C2 correction is present and the replay added no care publication.
    const ledger = fs.readFileSync(path.join(config.filesRoot, 'N', 'forest-1', 'care', 'resident-weights.jsonl'), 'utf8')
      .trim().split('\n').map(line => JSON.parse(line));
    expect(ledger.some(e => e.record_id.endsWith('c002') && e.corrects && e.corrects.endsWith('c000'))).toBe(true);
    const pubs = fs.readFileSync(path.join(config.filesRoot, 'pilot-journal', 'publications', 'publications.jsonl'), 'utf8')
      .trim().split('\n').map(line => JSON.parse(line)).filter(p => p.kind === 'care_append');
    expect(pubs.filter(p => p.transactionId.endsWith('c002'))).toHaveLength(1);
    config.expectedBaseSha256 = second.c2CutSha256;
    expect(execute('p3').isIdle).toBe(true);
  }, 300000);

  nativeTest('genuine C1/C2 native length records and series-changing correction survive cold processes with both engines', () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-length-native-'));
    fs.chmodSync(root, 0o700);
    const config = {
      care: true, length: true, terrariumId: 'forest-1', authorityRoot: path.join(root, 'authority'),
      dbDir: path.join(root, 'db'), filesRoot: path.join(root, 'files'), stagingRoot: path.join(root, 'staging'),
      controlRoot: path.join(root, 'control'), comparisonRoot: path.join(root, 'comparison'),
      simulated: false, toolsDir
    };
    function execute(phase) {
      const input = path.join(root, `${phase}.json`);
      fs.writeFileSync(input, JSON.stringify(config), { mode: 0o600 });
      const result = spawnSync(process.execPath, [worker, phase, input], {
        cwd: root, encoding: 'utf8', timeout: 300000,
        env: { PATH: process.env.PATH, NODE_PATH: process.env.NODE_PATH, TMPDIR: process.env.TMPDIR,
          BW_C20_TEST_ENGINE_DIR: toolsDir }
      });
      if (result.status !== 0) throw new Error(`${phase} failed: ${result.stderr}`);
      return { ...JSON.parse(result.stdout.trim().split('\n').pop()), processId: result.pid };
    }
    const assertDead = pid => {
      expect(pid).toBeGreaterThan(0);
      expect(() => process.kill(pid, 0)).toThrow();
    };
    const first = execute('p1');
    assertDead(first.processId);
    config.trustedPin = first.trustedPin;
    config.expectedBaseSha256 = first.c1CutSha256;
    config.denyPaths = [path.join(config.dbDir, 'sensor-authority.db'),
      path.join(config.filesRoot, 'N'), path.join(config.filesRoot, 'T'), path.join(config.filesRoot, 'R'),
      path.join(config.filesRoot, 'pilot-journal'), config.authorityRoot, config.stagingRoot];
    const weightPath = path.join(config.filesRoot, 'N', 'forest-1', 'care', 'resident-weights.jsonl');
    const lengthPath = path.join(config.filesRoot, 'N', 'forest-1', 'care', 'resident-lengths.jsonl');
    const c1Weight = fs.readFileSync(weightPath);
    const c1Length = fs.readFileSync(lengthPath);

    const second = execute('p2');
    assertDead(second.processId);
    expect(second.processId).not.toBe(first.processId);
    expect(second.comparisonResult.tablesChecked41).toBe(41);
    expect(second.comparisonResult.typedBytesMatched).toBe(true);
    expect(second.comparisonResult.legacyClassARootsMatched).toBe(true);
    expect(second.comparisonResult.earlierCutVerifiedAfterLaterCut).toBe(true);
    expect(second.comparisonResult.engine).toEqual(['restic', 'borg']);
    expect(second.careC2PrefixesMatched).toBe(true);

    const expectationDir = path.join(config.stagingRoot, 'c1-care-ledger-expectations');
    for (const [family, sourcePath, prefix] of [['weight', weightPath, c1Weight], ['length', lengthPath, c1Length]]) {
      const expected = fs.readFileSync(path.join(expectationDir, `${family}.jsonl`));
      expect(expected).toEqual(prefix);
      expect(sha256(expected)).toBe(second.careC1Expectations[family].sha256);
      expect(fs.readFileSync(sourcePath).subarray(0, expected.length)).toEqual(expected);
    }

    const weightRows = fs.readFileSync(weightPath, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line));
    const lengthRows = fs.readFileSync(lengthPath, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line));
    expect(weightRows.some(event => event.record_id.endsWith('c002') && event.corrects?.endsWith('c000'))).toBe(true);
    expect(lengthRows.some(event => event.record_id.endsWith('c102') && event.corrects?.endsWith('c100') &&
      event.measurement_type === 'other' && event.measurement_label === 'Tail' && event.source_unit === 'in' &&
      event.millimetres === '31.75' && event.actor.label === 'generated-pilot')).toBe(true);
    const pubsPath = path.join(config.filesRoot, 'pilot-journal', 'publications', 'publications.jsonl');
    const pubs = fs.readFileSync(pubsPath, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(pubs.filter(pub => pub.kind === 'care_append')).toHaveLength(2);
    expect(pubs.filter(pub => pub.kind === 'care_length_append')).toHaveLength(2);
    expect(pubs.filter(pub => pub.transactionId.endsWith('c102'))).toHaveLength(1);
    expect(pubs.filter(pub => pub.transactionId.endsWith('c002'))).toHaveLength(1);

    config.expectedBaseSha256 = second.c2CutSha256;
    const beforeIdle = {
      weight: fs.readFileSync(weightPath), length: fs.readFileSync(lengthPath), publications: fs.readFileSync(pubsPath),
      tip: fs.readFileSync(path.join(config.filesRoot, 'pilot-journal', 'publications', 'publication-tip.json'))
    };
    const third = execute('p3');
    assertDead(third.processId);
    expect(third.processId).not.toBe(second.processId);
    expect(third.isIdle).toBe(true);
    expect(fs.readFileSync(weightPath)).toEqual(beforeIdle.weight);
    expect(fs.readFileSync(lengthPath)).toEqual(beforeIdle.length);
    expect(fs.readFileSync(pubsPath)).toEqual(beforeIdle.publications);
    expect(fs.readFileSync(path.join(config.filesRoot, 'pilot-journal', 'publications', 'publication-tip.json')))
      .toEqual(beforeIdle.tip);
  }, 360000);

  nativeTest('genuine C1/C2 reserved publication continuity survives cold processes with both engines', () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-continuity-reserved-native-'));
    fs.chmodSync(root, 0o700);
    const config = {
      continuity: true,
      reservedPublication: true,
      terrariumId: 'forest-1',
      authorityRoot: path.join(root, 'authority'),
      dbDir: path.join(root, 'db'),
      filesRoot: path.join(root, 'files'),
      stagingRoot: path.join(root, 'staging'),
      controlRoot: path.join(root, 'control'),
      comparisonRoot: path.join(root, 'comparison'),
      simulated: false,
      toolsDir
    };
    function execute(phase) {
      const input = path.join(root, `${phase}.json`);
      fs.writeFileSync(input, JSON.stringify(config), { mode: 0o600 });
      const result = spawnSync(process.execPath, [worker, phase, input], {
        cwd: root, encoding: 'utf8', timeout: 240000,
        env: { PATH: process.env.PATH, NODE_PATH: process.env.NODE_PATH, TMPDIR: process.env.TMPDIR,
          BW_C20_TEST_ENGINE_DIR: toolsDir }
      });
      if (result.status !== 0) throw new Error(`${phase} failed: ${result.stderr}`);
      return JSON.parse(result.stdout.trim().split('\n').pop());
    }
    const first = execute('p1');
    config.trustedPin = first.trustedPin;
    config.expectedBaseSha256 = first.c1CutSha256;
    config.denyPaths = [path.join(config.dbDir, 'sensor-authority.db'),
      path.join(config.filesRoot, 'N'), path.join(config.filesRoot, 'T'), path.join(config.filesRoot, 'R'),
      path.join(config.filesRoot, 'pilot-journal'), config.authorityRoot, config.stagingRoot];
    const second = execute('p2');
    expect(second.comparisonResult.tablesChecked41).toBe(41);
    expect(second.comparisonResult.typedBytesMatched).toBe(true);
    expect(second.comparisonResult.legacyClassARootsMatched).toBe(true);
    expect(second.comparisonResult.earlierCutVerifiedAfterLaterCut).toBe(true);
    expect(second.comparisonResult.engine).toEqual(['restic', 'borg']);
    const events = JSON.parse(fs.readFileSync(path.join(config.filesRoot, 'N', 'keeper-continuity', 'events.json'))).events;
    expect(events.map(event => event.event_id)).toEqual([
      '00000000-0000-4000-8000-000000000101', '00000000-0000-4000-8000-000000000103'
    ]);
    const resDoc = JSON.parse(fs.readFileSync(path.join(config.filesRoot, 'N', 'keeper-continuity', 'reservations.json'), 'utf8'));
    expect(resDoc.reservations).toEqual([]);
    config.expectedBaseSha256 = second.c2CutSha256;
    expect(execute('p3').isIdle).toBe(true);
  }, 300000);

  nativeTest('genuine C1/C2 v5 reserved publication recovery survives cold processes with both engines', () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-continuity-recovery-native-'));
    fs.chmodSync(root, 0o700);
    const config = {
      continuity: true,
      reservedPublication: true,
      recoveryEnabled: true,
      terrariumId: 'forest-1',
      authorityRoot: path.join(root, 'authority'),
      dbDir: path.join(root, 'db'),
      filesRoot: path.join(root, 'files'),
      stagingRoot: path.join(root, 'staging'),
      controlRoot: path.join(root, 'control'),
      comparisonRoot: path.join(root, 'comparison'),
      simulated: false,
      toolsDir
    };
    function execute(phase) {
      const input = path.join(root, `${phase}.json`);
      fs.writeFileSync(input, JSON.stringify(config), { mode: 0o600 });
      const result = spawnSync(process.execPath, [worker, phase, input], {
        cwd: root, encoding: 'utf8', timeout: 240000,
        env: { PATH: process.env.PATH, NODE_PATH: process.env.NODE_PATH, TMPDIR: process.env.TMPDIR,
          BW_C20_TEST_ENGINE_DIR: toolsDir }
      });
      if (result.status !== 0) throw new Error(`${phase} failed: ${result.stderr}`);
      return JSON.parse(result.stdout.trim().split('\n').pop());
    }
    const first = execute('p1');
    config.trustedPin = first.trustedPin;
    config.expectedBaseSha256 = first.c1CutSha256;
    config.c1HeadSha256 = first.c1HeadSha256;
    config.expectedHeadSha256 = first.c1HeadSha256;
    config.denyPaths = [path.join(config.dbDir, 'sensor-authority.db'),
      path.join(config.filesRoot, 'N'), path.join(config.filesRoot, 'T'), path.join(config.filesRoot, 'R'),
      path.join(config.filesRoot, 'pilot-journal'), config.authorityRoot, config.stagingRoot];
    const second = execute('p2');
    expect(second.comparisonResult.tablesChecked41).toBe(41);
    expect(second.comparisonResult.typedBytesMatched).toBe(true);
    expect(second.comparisonResult.legacyClassARootsMatched).toBe(true);
    expect(second.comparisonResult.earlierCutVerifiedAfterLaterCut).toBe(true);
    expect(second.comparisonResult.engine).toEqual(['restic', 'borg']);
    const events = JSON.parse(fs.readFileSync(path.join(config.filesRoot, 'N', 'keeper-continuity', 'events.json'))).events;
    expect(events.map(event => event.event_id)).toEqual([
      '00000000-0000-4000-8000-000000000101', '00000000-0000-4000-8000-000000000103'
    ]);
    const resDoc = JSON.parse(fs.readFileSync(path.join(config.filesRoot, 'N', 'keeper-continuity', 'reservations.json'), 'utf8'));
    expect(resDoc.reservations).toEqual([]);
    config.expectedBaseSha256 = second.c2CutSha256;
    expect(execute('p3').isIdle).toBe(true);
  }, 300000);

  nativeTest('genuine C1/C2 v6 native auth continuity outbox recovery survives cold processes with both engines', () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-auth-outbox-native-'));
    fs.chmodSync(root, 0o700);
    const config = {
      authOutbox: true,
      continuity: true,
      reservedPublication: true,
      terrariumId: 'forest-1',
      authorityRoot: path.join(root, 'authority'),
      dbDir: path.join(root, 'db'),
      filesRoot: path.join(root, 'files'),
      stagingRoot: path.join(root, 'staging'),
      controlRoot: path.join(root, 'control'),
      comparisonRoot: path.join(root, 'comparison'),
      simulated: false,
      toolsDir
    };
    function execute(phase) {
      const input = path.join(root, `${phase}.json`);
      fs.writeFileSync(input, JSON.stringify(config), { mode: 0o600 });
      const result = spawnSync(process.execPath, [worker, phase, input], {
        cwd: root, encoding: 'utf8', timeout: 240000,
        env: { PATH: process.env.PATH, NODE_PATH: process.env.NODE_PATH, TMPDIR: process.env.TMPDIR,
          BW_C20_TEST_ENGINE_DIR: toolsDir }
      });
      if (result.status !== 0) throw new Error(`${phase} failed: ${result.stderr}`);
      return JSON.parse(result.stdout.trim().split('\n').pop());
    }
    const first = execute('p1');
    config.trustedPin = first.trustedPin;
    config.authDir = first.authDir;
    config.expectedBaseSha256 = first.c1CutSha256;
    config.c1HeadSha256 = first.c1HeadSha256;
    config.expectedHeadSha256 = first.c1HeadSha256;
    config.denyPaths = [path.join(config.dbDir, 'sensor-authority.db'),
      path.join(config.filesRoot, 'N'), path.join(config.filesRoot, 'T'), path.join(config.filesRoot, 'R'),
      path.join(config.filesRoot, 'pilot-journal'), config.authorityRoot, config.stagingRoot];
    const second = execute('p2');
    expect(second.comparisonResult.tablesChecked41).toBe(41);
    expect(second.comparisonResult.typedBytesMatched).toBe(true);
    expect(second.comparisonResult.legacyClassARootsMatched).toBe(true);
    expect(second.comparisonResult.earlierCutVerifiedAfterLaterCut).toBe(true);
    expect(second.comparisonResult.engine).toEqual(['restic', 'borg']);
    const events = JSON.parse(fs.readFileSync(path.join(config.filesRoot, 'N', 'keeper-continuity', 'events.json'))).events;
    expect(events.some(event => event.transition === 'owner_demoted')).toBe(true);
    const resDoc = JSON.parse(fs.readFileSync(path.join(config.filesRoot, 'N', 'keeper-continuity', 'reservations.json'), 'utf8'));
    expect(resDoc.reservations).toEqual([]);
    config.expectedBaseSha256 = second.c2CutSha256;
    expect(execute('p3').isIdle).toBe(true);
  }, 300000);
});
