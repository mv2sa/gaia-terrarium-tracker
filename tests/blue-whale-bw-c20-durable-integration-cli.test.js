'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const RUN_CLI_PATH = path.resolve(__dirname, '../tools/blue-whale/bw-c20-durable-admission/run.js');

describe('BW-C20 Integration Lane: CLI Runner Interface and Options Parser', () => {
  let tmpRoot;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-cli-test-'));
    fs.chmodSync(tmpRoot, 0o700);
  });

  afterEach(() => {
    if (tmpRoot && fs.existsSync(tmpRoot)) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('CLI: default is dry-run and outputs plan without modifying filesystem', () => {
    const res = spawnSync(process.execPath, [RUN_CLI_PATH], { encoding: 'utf8' });
    expect(res.status).toBe(0);

    const parsed = JSON.parse(res.stdout);
    expect(parsed.mode).toBe('dry-run');
    expect(parsed.status).toBe('PLAN_VERIFIED');
  });

  test('CLI: rejects unknown flags with fail-closed non-zero exit', () => {
    const res = spawnSync(process.execPath, [RUN_CLI_PATH, '--unknown-flag'], { encoding: 'utf8' });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('Unknown argument rejected');
  });

  test('CLI: rejects duplicate flags with fail-closed non-zero exit', () => {
    const res = spawnSync(process.execPath, [RUN_CLI_PATH, '--execute', '--execute'], { encoding: 'utf8' });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('Duplicate flag rejected');
  });

  test('CLI: --execute requires --scratch-root', () => {
    const res = spawnSync(process.execPath, [RUN_CLI_PATH, '--execute'], { encoding: 'utf8' });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('--scratch-root <fresh-owned-private-root> is required');
  });

  test('CLI: executes proof with --simulated and outputs sanitized receipt', () => {
    const scratch = path.join(tmpRoot, 'cli-exec-scratch');
    expect(fs.existsSync(scratch)).toBe(false);
    const isolatedCheckout = path.join(tmpRoot, 'cli-cwd');
    fs.mkdirSync(isolatedCheckout, { mode: 0o700 });
    const res = spawnSync(process.execPath, [
      RUN_CLI_PATH,
      '--scratch-root', scratch,
      '--execute',
      '--simulated',
      '--scales', '8',
      '--cuts', '1',
      '--engines', 'restic'
    ], { encoding: 'utf8', timeout: 60000, cwd: isolatedCheckout });

    expect(res.status).toBe(0);
    const parsed = JSON.parse(res.stdout);
    expect(parsed.phase).toBe('BW-C20-INTEGRATED-RESEARCH-PROOF');
    expect(parsed.success).toBe(true);
    expect(parsed.rawReportStoredPrivately).toBe(true);
    expect(parsed.qualified).toBe(false);
    expect(fs.statSync(scratch).mode & 0o777).toBe(0o700);

    // Private raw report stored in scratch root
    const rawReportPath = path.join(scratch, 'research-report.raw.json');
    expect(fs.existsSync(rawReportPath)).toBe(true);
  });
});
