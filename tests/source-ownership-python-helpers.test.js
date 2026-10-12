'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const { pythonLauncher } = require('../scripts/local-ci/toolset-prepare');
const {
  PYTHON_AST_BATCH,
  pythonExecutionCalls,
  pythonIsolationArgs
} = require('./source-ownership-python-helpers');

const tempRoots = [];

function privateTempDir() {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'snapshot-python-test-')));
  fs.chmodSync(directory, 0o700);
  tempRoots.push(directory);
  return directory;
}

function privateDir(parent, name) {
  const directory = path.join(parent, name);
  fs.mkdirSync(directory, { mode: 0o700 });
  fs.chmodSync(directory, 0o700);
  return directory;
}

function privateFile(file, content) {
  fs.writeFileSync(file, content, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  return file;
}

// A trusted real interpreter (system or controlled venv) — never candidate code.
// The snapshot binding is cleared for the probe so the launcher's plain branch runs
// the real interpreter regardless of the outer gate environment.
function resolvePrivatePython() {
  const env = { ...process.env };
  delete env.EX02_PYTHON_SNAPSHOT;
  const probe = spawnSync('python3', ['-c', 'import sys;print(sys.executable)'], { env, encoding: 'utf8' });
  if (probe.status !== 0) throw new Error(`No real python3 available: ${probe.stderr}`);
  return probe.stdout.trim();
}

function buildSnapshotRoot() {
  const tmp = privateTempDir();
  const root = privateDir(tmp, 'snapshot');
  privateDir(root, '.git');
  const origin = privateDir(tmp, 'origin');
  const binding = privateFile(path.join(tmp, 'python-source.json'), JSON.stringify({
    version: 1,
    root,
    origin,
    tree: 'a'.repeat(40)
  }));
  return { tmp, root, binding };
}

function writeLauncher(tmp, interpreter) {
  const launcher = path.join(tmp, 'python3-launcher');
  fs.writeFileSync(launcher, pythonLauncher(interpreter, 'python3'), { mode: 0o700 });
  fs.chmodSync(launcher, 0o700);
  return launcher;
}

// Run one generated launcher inside the private snapshot without chdir: cwd and the
// binding env are supplied per spawn, so no process-global state is mutated.
function runLauncher(launcher, args, { cwd, binding, input }) {
  return spawnSync(launcher, args, {
    cwd,
    env: { ...process.env, EX02_PYTHON_SNAPSHOT: binding },
    input,
    encoding: 'utf8',
    timeout: 30000
  });
}

afterEach(() => {
  jest.restoreAllMocks();
  while (tempRoots.length) fs.rmSync(tempRoots.pop(), { recursive: true, force: true });
});

describe('python isolation adapter for the snapshot gate', () => {
  test('selects -S standalone and omits it inside a bound snapshot', () => {
    expect(pythonIsolationArgs('CODE', {})).toEqual(['-I', '-B', '-S', '-c', 'CODE']);
    expect(pythonIsolationArgs('CODE', { EX02_PYTHON_SNAPSHOT: '/snapshot/python-source.json' }))
      .toEqual(['-I', '-B', '-c', 'CODE']);
    expect(pythonIsolationArgs('CODE')).toEqual(pythonIsolationArgs('CODE', process.env));
    expect(pythonIsolationArgs('CODE', { EX02_PYTHON_SNAPSHOT: '' }))
      .toEqual(['-I', '-B', '-S', '-c', 'CODE']);
  });

  test('generated snapshot launcher rejects -S and runs the adapter AST batch', () => {
    const { tmp, root, binding } = buildSnapshotRoot();
    const launcher = writeLauncher(tmp, resolvePrivatePython());
    const sentinel = path.join(tmp, 'sentinel');
    const payload = JSON.stringify({
      files: {
        'fixture.py': [
          'import subprocess',
          'def register():',
          '    subprocess.run(["probe"])',
          `open(${JSON.stringify(sentinel)}, "w").write("executed")`
        ].join('\n')
      }
    });

    // Regression: the snapshot program strips leading -I/-B but rejects -S.
    const rejected = runLauncher(launcher, ['-I', '-B', '-S', '-c', PYTHON_AST_BATCH], {
      cwd: root, binding, input: payload
    });
    expect(rejected.status).not.toBe(0);
    expect(`${rejected.stdout}${rejected.stderr}`).toMatch(/Unsupported snapshot Python arguments/);

    // Supported: the adapter drops -S inside the snapshot and the SAME launcher executes
    // the helper's stdlib AST batch, detecting the call without executing parsed source.
    const args = pythonIsolationArgs(PYTHON_AST_BATCH, { EX02_PYTHON_SNAPSHOT: binding });
    expect(args).toEqual(['-I', '-B', '-c', PYTHON_AST_BATCH]);
    const accepted = runLauncher(launcher, args, { cwd: root, binding, input: payload });
    expect(accepted.status).toBe(0);
    const results = JSON.parse(accepted.stdout).results;
    expect(results['fixture.py'].filter(call => call.startsWith('register: subprocess.run('))).toHaveLength(1);
    // Parsed source is never executed: the top-level write must not have run.
    expect(fs.existsSync(sentinel)).toBe(false);
  });

  test('returns valid parsed call sites for well-formed candidate source', () => {
    const calls = pythonExecutionCalls('valid_fixture.py', 'import subprocess\nsubprocess.run(["ok"])\n');
    expect(calls).toHaveLength(1);
    expect(calls[0].startsWith('subprocess.run(')).toBe(true);
  });

  test('fails closed on candidate source that does not parse', () => {
    expect(() => pythonExecutionCalls('broken_fixture.py', 'def broken(:\n    pass\n'))
      .toThrow(/Python AST scan failed for broken_fixture\.py/);
  });

  test('fails fast when the isolated interpreter times out', () => {
    jest.isolateModules(() => {
      const timeoutError = Object.assign(new Error('spawnSync python3 ETIMEDOUT'), { code: 'ETIMEDOUT' });
      jest.doMock('child_process', () => ({
        spawnSync: jest.fn(() => ({ error: timeoutError, status: null }))
      }));
      const isolated = require('./source-ownership-python-helpers');
      expect(() => isolated.pythonExecutionCalls('timeout_fixture.py', 'import subprocess\n'))
        .toThrow('ETIMEDOUT');
    });
  });
});
