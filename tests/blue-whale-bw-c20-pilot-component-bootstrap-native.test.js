'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');
const { isBwrapAvailable } = require('../tools/blue-whale/bw-c20-durable-admission/restore-child');

const TOOLS_DIR = process.env.BW_C20_TEST_ENGINE_DIR || '';
const hasEngineEnv = Boolean(TOOLS_DIR);

if (hasEngineEnv) {
  if (!fs.existsSync(TOOLS_DIR)) {
    throw new Error(`Required engine directory missing from ${TOOLS_DIR}; declared missing must fail positive native test`);
  }
  if (!fs.existsSync(path.join(TOOLS_DIR, 'restic'))) {
    throw new Error(`Prerequisite restic binary missing from ${TOOLS_DIR}`);
  }
  if (!fs.existsSync(path.join(TOOLS_DIR, 'borg'))) {
    throw new Error(`Prerequisite borg binary missing from ${TOOLS_DIR}`);
  }
  if (!isBwrapAvailable()) {
    throw new Error('Prerequisite bwrap is not available');
  }
}

const nativeEngineTest = hasEngineEnv ? test : test.skip;
const workerPath = path.resolve(__dirname, '../tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap-worker.js');

jest.setTimeout(240000);

describe('BW-C20 Pilot Component Cold Bootstrap Native Engines Integration', () => {
  let tmpDir;

  function runWorkerSubprocess(phase, config) {
    const configFile = path.join(tmpDir, `config-native-${phase}-${Date.now()}.json`);
    fs.writeFileSync(configFile, JSON.stringify(config), { mode: 0o600 });
    const result = spawnSync(process.execPath, [workerPath, phase, configFile], {
      cwd: tmpDir,
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        NODE_PATH: process.env.NODE_PATH || path.resolve(__dirname, '../node_modules'),
        TMPDIR: process.env.TMPDIR || os.tmpdir(),
        BW_C20_TEST_ENGINE_DIR: TOOLS_DIR
      },
      timeout: 180000
    });
    if (result.status !== 0) {
      throw new Error(`Worker ${phase} failed (exit ${result.status}, signal ${result.signal}):\n${result.stderr}\n${result.stdout}`);
    }
    const lines = result.stdout.trim().split('\n');
    return JSON.parse(lines[lines.length - 1]);
  }

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-pilot-bootstrap-native-'));
    fs.chmodSync(tmpDir, 0o700);
  });

  afterEach(() => {
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  nativeEngineTest('Native 3-process cold bootstrap lifecycle with real Borg and Restic engines', () => {
    const authorityRoot = path.join(tmpDir, 'authority');
    const dbDir = path.join(tmpDir, 'db');
    const filesRoot = path.join(tmpDir, 'files');
    const stagingRoot = path.join(tmpDir, 'staging');
    const controlRoot = path.join(tmpDir, 'control');
    const comparisonRoot = path.join(tmpDir, 'comparison-out');
    const terrariumId = 'forest-1';

    // Phase 1 in separate subprocess: setup, enroll, stage C1, verify C1, commit C1, exit
    const p1Config = {
      authorityRoot,
      dbDir,
      filesRoot,
      stagingRoot,
      terrariumId
    };
    const p1Result = runWorkerSubprocess('p1', p1Config);
    expect(p1Result.trustedPin).toBeDefined();
    expect(p1Result.c1CutSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(p1Result.c1HeadSha256).toMatch(/^[0-9a-f]{64}$/);

    // Phase 2 in fresh separate subprocess: cold bootstrap C1, mutate C2, stage C2, verify C2, commit C2, REAL native control comparison, exit
    const p2Config = {
      authorityRoot,
      trustedPin: p1Result.trustedPin,
      terrariumId,
      controlRoot,
      stagingRoot,
      comparisonRoot,
      simulated: false,
      toolsDir: TOOLS_DIR,
      denyPaths: [
        path.join(dbDir, 'sensor-authority.db'),
        path.join(filesRoot, 'N'),
        path.join(filesRoot, 'T'),
        path.join(filesRoot, 'R'),
        path.join(filesRoot, 'pilot-journal'),
        authorityRoot,
        path.join(authorityRoot, 'allocations'),
        path.join(authorityRoot, 'retained'),
        stagingRoot
      ]
    };
    const p2Result = runWorkerSubprocess('p2', p2Config);
    expect(p2Result.c2CutSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(p2Result.c2HeadSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(p2Result.comparisonResult.tablesChecked41).toBe(41);
    expect(p2Result.comparisonResult.typedBytesMatched).toBe(true);
    expect(p2Result.comparisonResult.legacyClassARootsMatched).toBe(true);
    expect(p2Result.comparisonResult.earlierCutVerifiedAfterLaterCut).toBe(true);
    expect(p2Result.comparisonResult.engine).toEqual(['restic', 'borg']);

    // Phase 3 in another fresh separate subprocess: cold bootstrap C2, stage C3 idle, verify null fragments, exit
    const p3Config = {
      authorityRoot,
      trustedPin: p1Result.trustedPin,
      terrariumId,
      stagingRoot,
      expectedBaseSha256: p2Result.c2CutSha256
    };
    const p3Result = runWorkerSubprocess('p3', p3Config);
    expect(p3Result.isIdle).toBe(true);
    expect(p3Result.c3CutSha256).toMatch(/^[0-9a-f]{64}$/);
  });
});
