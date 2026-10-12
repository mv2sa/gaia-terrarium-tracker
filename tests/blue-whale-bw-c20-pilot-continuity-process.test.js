'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const workerPath = path.resolve(__dirname, '../tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap-worker.js');
const TID = 'forest-1';

describe('BW-C20:F continuity-enabled 3-phase worker (non-native)', () => {
  let tmpDir;
  let config;

  function run(phase) {
    const configFile = path.join(tmpDir, `config-${phase}.json`);
    fs.writeFileSync(configFile, JSON.stringify(config), { mode: 0o600 });
    const res = spawnSync(process.execPath, [workerPath, phase, configFile], {
      cwd: tmpDir,
      encoding: 'utf8',
      env: { PATH: process.env.PATH, NODE_PATH: process.env.NODE_PATH, TMPDIR: process.env.TMPDIR },
      timeout: 120000
    });
    return res;
  }

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-continuity-proc-'));
    fs.chmodSync(tmpDir, 0o700);
    config = {
      authorityRoot: path.join(tmpDir, 'authority'),
      dbDir: path.join(tmpDir, 'db'),
      filesRoot: path.join(tmpDir, 'files'),
      stagingRoot: path.join(tmpDir, 'staging'),
      terrariumId: TID,
      continuity: true
    };
  });

  afterEach(() => {
    if (tmpDir && fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('P1 performs a real native unreserved continuity merge and seals C1', () => {
    const res = run('p1');
    expect(res.status).toBe(0);
    const out = JSON.parse(res.stdout.trim().split('\n').pop());
    expect(out.c1CutSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(out.trustedPin).toBeDefined();

    // The sealed C1 source carries a continuity_merge witness under the real N authority.
    const pubs = fs.readFileSync(path.join(config.filesRoot, 'pilot-journal', 'publications', 'publications.jsonl'), 'utf8')
      .trim().split('\n').map(line => JSON.parse(line));
    const continuity = pubs.filter(p => p.kind === 'continuity_merge');
    expect(continuity).toHaveLength(1);
    expect(continuity[0].root).toBe('N');
    expect(continuity[0].path).toBe('keeper-continuity/events.json');
    const authority = JSON.parse(fs.readFileSync(path.join(config.filesRoot, 'N', 'keeper-continuity', 'events.json'), 'utf8'));
    expect(authority.events).toHaveLength(2);
  });

  test('P1/P2/P3 continuity cold lifecycle reconstructs both cuts and preserves the earlier point', () => {
    const p1 = run('p1');
    expect(p1.status).toBe(0);
    const out = JSON.parse(p1.stdout.trim().split('\n').pop());
    config.trustedPin = out.trustedPin;
    config.expectedBaseSha256 = out.c1CutSha256;
    config.controlRoot = path.join(tmpDir, 'control');
    config.comparisonRoot = path.join(tmpDir, 'comparison');
    config.simulated = true;
    config.denyPaths = [path.join(config.dbDir, 'sensor-authority.db'),
      path.join(config.filesRoot, 'N'), path.join(config.filesRoot, 'T'), path.join(config.filesRoot, 'R'),
      path.join(config.filesRoot, 'pilot-journal'), config.authorityRoot, config.stagingRoot];

    const p2 = run('p2');
    if (p2.status !== 0) throw new Error(`Continuity P2 failed: ${p2.stderr}`);
    const second = JSON.parse(p2.stdout.trim().split('\n').pop());
    expect(second.comparisonResult.typedBytesMatched).toBe(true);
    expect(second.comparisonResult.earlierCutVerifiedAfterLaterCut).toBe(true);
    config.expectedBaseSha256 = second.c2CutSha256;
    const p3 = run('p3');
    if (p3.status !== 0) throw new Error(`Continuity P3 failed: ${p3.stderr}`);
    expect(JSON.parse(p3.stdout.trim().split('\n').pop()).isIdle).toBe(true);
  });
});
