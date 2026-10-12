'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');
const { verifyBinary, RESTIC_SHA256, BORG_SHA256 } = require('../tools/blue-whale/bw-c20-synthetic-evaluation/engines');
const { isBwrapAvailable } = require('../tools/blue-whale/bw-c20-durable-admission/restore-child');

const toolsDir = process.env.BW_C20_TEST_ENGINE_DIR || '';
if (toolsDir) {
  verifyBinary(path.join(toolsDir, 'restic'), RESTIC_SHA256);
  verifyBinary(path.join(toolsDir, 'borg'), BORG_SHA256);
  if (!isBwrapAvailable()) throw new Error('Declared observation allocation proof requires bubblewrap');
}
const nativeTest = toolsDir ? test : test.skip;
const worker = path.resolve(__dirname, '../tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap-worker.js');

describe('Daily observation allocation native three-process repository proof', () => {
  let root;
  afterEach(() => {
    if (root && fs.existsSync(root)) {
      try { fs.rmSync(root, { recursive: true, force: true }); } catch (_) {}
    }
  });

  nativeTest('genuine C1/C2 observation file birth and idle C3 survive cold processes with both engines', () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-obs-alloc-native-'));
    fs.chmodSync(root, 0o700);
    const config = {
      birth: true,
      continuity: true,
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
        cwd: root,
        encoding: 'utf8',
        timeout: 240000,
        env: {
          PATH: process.env.PATH,
          NODE_PATH: process.env.NODE_PATH,
          TMPDIR: process.env.TMPDIR,
          BW_C20_TEST_ENGINE_DIR: toolsDir
        }
      });
      if (result.status !== 0) throw new Error(`${phase} failed: ${result.stderr}`);
      return JSON.parse(result.stdout.trim().split('\n').pop());
    }

    // Phase 1: Genuine Oct 1 seed / C1
    const first = execute('p1');
    expect(first.trustedPin).toBeDefined();
    expect(first.c1CutSha256).toBeDefined();
    config.trustedPin = first.trustedPin;
    config.expectedBaseSha256 = first.c1CutSha256;
    config.denyPaths = [
      path.join(config.dbDir, 'sensor-authority.db'),
      path.join(config.filesRoot, 'N'),
      path.join(config.filesRoot, 'T'),
      path.join(config.filesRoot, 'R'),
      path.join(config.filesRoot, 'pilot-journal'),
      config.authorityRoot,
      config.stagingRoot
    ];

    // Phase 2: Cold bootstrap from C1 + native Oct 2 birth and append -> C2
    const second = execute('p2');
    expect(second.comparisonResult.tablesChecked41).toBe(41);
    expect(second.comparisonResult.typedBytesMatched).toBe(true);
    expect(second.comparisonResult.legacyClassARootsMatched).toBe(true);
    expect(second.comparisonResult.earlierCutVerifiedAfterLaterCut).toBe(true);
    expect(second.comparisonResult.engine).toEqual(['restic', 'borg']);

    // Check born observation file exists and has both records
    const oct2ObsPath = path.join(config.filesRoot, 'N', 'forest-1', 'observations', '2026-10-02-observations.jsonl');
    expect(fs.existsSync(oct2ObsPath)).toBe(true);
    const oct2Lines = fs.readFileSync(oct2ObsPath, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    expect(oct2Lines.length).toBe(2);
    expect(oct2Lines[0].resident_notes).toBe('Native Oct 2 birth observation');
    expect(oct2Lines[1].resident_notes).toBe('Native Oct 2 second append');

    // Phase 3: Cold bootstrap from C2 -> idle C3
    config.expectedBaseSha256 = second.c2CutSha256;
    const third = execute('p3');
    expect(third.isIdle).toBe(true);
  }, 300000);
});
