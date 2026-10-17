'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const RUN_CLI_PATH = path.resolve(__dirname, '../tools/blue-whale/bw-c20-durable-admission/run.js');

function ensurePrivateTmpDir() {
  const tmp = os.tmpdir();
  if (!fs.existsSync(tmp)) {
    fs.mkdirSync(tmp, { recursive: true, mode: 0o700 });
  }
}

function isAllowedParent(dirPath, cwd) {
  try {
    if (!fs.existsSync(dirPath)) return false;
    const resolved = path.resolve(dirPath);
    if (resolved === cwd || resolved.startsWith(cwd + path.sep)) return false;
    let curr = resolved;
    while (curr !== path.dirname(curr)) {
      if (fs.existsSync(curr)) {
        const st = fs.lstatSync(curr);
        if (st.isSymbolicLink()) return false;
        if (process.getuid && st.uid !== 0 && st.uid !== process.getuid()) return false;
      }
      curr = path.dirname(curr);
    }
    return true;
  } catch {
    return false;
  }
}

// A fallback parent must be canonical (no symlinked ancestors), owned by the
// current user, outside the checkout, and free of group/world-writable
// ancestors (except a sticky bit) and injected node_modules, so a full-CI
// TMPDIR inside the checkout never degrades to an exhausted or shared root.
function isSafeExternalAncestry(candidate) {
  try {
    let current = candidate;
    while (true) {
      const stat = fs.lstatSync(current);
      if (!stat.isDirectory() || fs.realpathSync(current) !== current ||
          ((stat.mode & 0o022) && !(stat.mode & 0o1000))) return false;
      try { fs.lstatSync(path.join(current, 'node_modules')); return false; }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      const next = path.dirname(current);
      if (next === current) return true;
      current = next;
    }
  } catch (_) {
    return false;
  }
}

function resolveExternalScratchParent(osTmpdir = os.tmpdir()) {
  const cwd = path.resolve(process.cwd());
  // Prefer the caller's TMPDIR only when it is a safe external parent. The
  // disk-backed /var/tmp is the fallback for full CI, where TMPDIR lives inside
  // the checkout; /tmp is a last resort.
  const candidates = [path.resolve(osTmpdir), '/var/tmp', '/tmp'];
  for (const candidate of candidates) {
    if (isAllowedParent(candidate, cwd) && isSafeExternalAncestry(candidate)) {
      return candidate;
    }
  }
  throw new Error('Unable to find an allowed external scratch parent outside checkout');
}

function createExternalCliScratch(prefix, osTmpdir) {
  const parent = resolveExternalScratchParent(osTmpdir);
  const dir = fs.mkdtempSync(path.join(parent, prefix));
  fs.chmodSync(dir, 0o700);
  return dir;
}

describe('BW-C20 Pilot Component Comparison: CLI Interface & Options Parser', () => {
  let tmpRoot;
  let extScratchDir;

  beforeEach(() => {
    ensurePrivateTmpDir();
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-comp-cli-test-'));
    fs.chmodSync(tmpRoot, 0o700);
  });

  afterEach(() => {
    if (extScratchDir && fs.existsSync(extScratchDir)) {
      fs.rmSync(extScratchDir, { recursive: true, force: true });
      extScratchDir = null;
    }
    if (tmpRoot && fs.existsSync(tmpRoot)) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
      tmpRoot = null;
    }
  });

  test('CLI: default is dry-run and outputs bounded plan without creating directories', () => {
    const res = spawnSync(process.execPath, [RUN_CLI_PATH, '--component-comparison'], { encoding: 'utf8' });
    expect(res.status).toBe(0);

    const parsed = JSON.parse(res.stdout);
    expect(parsed.mode).toBe('dry-run');
    expect(parsed.status).toBe('PLAN_VERIFIED');
    expect(parsed.componentComparison).toBe(true);
    expect(parsed.strategy).toBe('B');
    expect(parsed.configuration.cuts).toBe(2);
    expect(parsed.configuration.scales).toEqual([128]);
    expect(parsed.configuration.engines).toEqual(['restic']);
  });

  test('CLI: rejects combining --component-comparison with --qualification', () => {
    const res = spawnSync(process.execPath, [
      RUN_CLI_PATH,
      '--component-comparison',
      '--qualification'
    ], { encoding: 'utf8' });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('Cannot combine --component-comparison with --qualification or --simulated');
  });

  test('CLI: rejects combining --component-comparison with --simulated', () => {
    const res = spawnSync(process.execPath, [
      RUN_CLI_PATH,
      '--component-comparison',
      '--simulated'
    ], { encoding: 'utf8' });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('Cannot combine --component-comparison with --qualification or --simulated');
  });

  test('CLI: rejects unknown flags with fail-closed non-zero exit', () => {
    const res = spawnSync(process.execPath, [
      RUN_CLI_PATH,
      '--component-comparison',
      '--unrecognized-mode'
    ], { encoding: 'utf8' });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('Unknown argument rejected');
  });

  test('CLI: rejects duplicate flags with fail-closed non-zero exit', () => {
    const res = spawnSync(process.execPath, [
      RUN_CLI_PATH,
      '--component-comparison',
      '--component-comparison'
    ], { encoding: 'utf8' });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('Duplicate flag rejected');
  });

  test('CLI: rejects duplicate scales in scale list', () => {
    const res = spawnSync(process.execPath, [
      RUN_CLI_PATH,
      '--component-comparison',
      '--scales', '128,128'
    ], { encoding: 'utf8' });
    expect(res.status).toBe(1);
  });

  test('CLI: rejects non-numeric or out-of-bounds scales', () => {
    const res1 = spawnSync(process.execPath, [
      RUN_CLI_PATH,
      '--component-comparison',
      '--scales', '0'
    ], { encoding: 'utf8' });
    expect(res1.status).toBe(1);

    const res2 = spawnSync(process.execPath, [
      RUN_CLI_PATH,
      '--component-comparison',
      '--scales', '4096'
    ], { encoding: 'utf8' });
    expect(res2.status).toBe(1);

    const res3 = spawnSync(process.execPath, [
      RUN_CLI_PATH,
      '--component-comparison',
      '--scales', 'abc'
    ], { encoding: 'utf8' });
    expect(res3.status).toBe(1);
  });

  test('CLI: enforces cuts count of exactly 2 for component comparison', () => {
    const res1 = spawnSync(process.execPath, [
      RUN_CLI_PATH,
      '--component-comparison',
      '--cuts', '1'
    ], { encoding: 'utf8' });
    expect(res1.status).toBe(1);
    expect(res1.stderr).toContain('--cuts must be 2 for --component-comparison');
  });

  test('CLI: --execute requires --scratch-root', () => {
    const res = spawnSync(process.execPath, [
      RUN_CLI_PATH,
      '--component-comparison',
      '--execute'
    ], { encoding: 'utf8' });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('--scratch-root <fresh-owned-private-root> is required');
  });

  test('CLI: rejects existing scratch-root directory', () => {
    extScratchDir = createExternalCliScratch('bw-c20-comp-cli-ext-');
    const existingDir = path.join(extScratchDir, 'already-exists');
    fs.mkdirSync(existingDir, { mode: 0o700 });

    const res = spawnSync(process.execPath, [
      RUN_CLI_PATH,
      '--component-comparison',
      '--execute',
      '--scratch-root', existingDir
    ], { encoding: 'utf8' });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('Scratch root already exists');
  });

  test('CLI: rejects explicit scratch-root inside current working directory and performs no source writes', () => {
    const insideScratch = path.join(process.cwd(), '.scratch-inside-cwd-cli-rejection');
    const res = spawnSync(process.execPath, [
      RUN_CLI_PATH,
      '--component-comparison',
      '--execute',
      '--scratch-root', insideScratch
    ], { encoding: 'utf8' });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('--scratch-root must be outside current working directory');
    expect(fs.existsSync(insideScratch)).toBe(false);

    const cwdRes = spawnSync(process.execPath, [
      RUN_CLI_PATH,
      '--component-comparison',
      '--execute',
      '--scratch-root', process.cwd()
    ], { encoding: 'utf8' });
    expect(cwdRes.status).toBe(1);
    expect(cwdRes.stderr).toContain('--scratch-root must be outside current working directory');
  });

  test('Scratch allocation stays outside the checkout and avoids /tmp under the full-CI gate shape', () => {
    const cwd = path.resolve(process.cwd());
    const gateTmp = path.join(cwd, '.local-ci-tmp', 'tmp', 'node');

    const parent = resolveExternalScratchParent(gateTmp);
    expect(parent).not.toBe(cwd);
    expect(parent.startsWith(cwd + path.sep)).toBe(false);
    expect(parent === '/tmp' || parent.startsWith('/tmp' + path.sep)).toBe(false);
    expect(parent === '/var/tmp' || parent.startsWith('/var/tmp' + path.sep)).toBe(true);

    extScratchDir = createExternalCliScratch('bw-c20-comp-cli-gate-shape-', gateTmp);
    expect(extScratchDir.startsWith(cwd + path.sep)).toBe(false);
    expect(extScratchDir === '/tmp' || extScratchDir.startsWith('/tmp' + path.sep)).toBe(false);
    expect(fs.statSync(extScratchDir).mode & 0o777).toBe(0o700);
  });

  test('CLI: allows single candidate engine like --engines restic or --engines borg in dry-run', () => {
    const resRestic = spawnSync(process.execPath, [RUN_CLI_PATH, '--component-comparison', '--engines', 'restic'], { encoding: 'utf8' });
    expect(resRestic.status).toBe(0);
    const parsedRestic = JSON.parse(resRestic.stdout);
    expect(parsedRestic.configuration.engines).toEqual(['restic']);

    const resBorg = spawnSync(process.execPath, [RUN_CLI_PATH, '--component-comparison', '--engines', 'borg'], { encoding: 'utf8' });
    expect(resBorg.status).toBe(0);
    const parsedBorg = JSON.parse(resBorg.stdout);
    expect(parsedBorg.configuration.engines).toEqual(['borg']);
  });

  test('CLI: rejects multiple engines with fail-closed error for Strategy B component comparison', () => {
    const res = spawnSync(process.execPath, [RUN_CLI_PATH, '--component-comparison', '--engines', 'restic,borg'], { encoding: 'utf8' });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('Snapshot-first Strategy B requires exactly one candidate engine');
  });

  test('CLI: rejects multiple scales with fail-closed error for component comparison', () => {
    const res = spawnSync(process.execPath, [RUN_CLI_PATH, '--component-comparison', '--scales', '128,512'], { encoding: 'utf8' });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('Multiple scales rejected');
  });

  test('CLI: whole serialized dry-run output contains no host paths or canaries', () => {
    const res = spawnSync(process.execPath, [RUN_CLI_PATH, '--component-comparison'], { encoding: 'utf8' });
    expect(res.status).toBe(0);
    const out = res.stdout;
    expect(out).not.toContain('/home/');
    expect(out).not.toContain('CANARY');
    expect(out).not.toContain('SECRET');
  });
});
