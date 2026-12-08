'use strict';

jest.mock('child_process', () => ({ ...jest.requireActual('child_process'), spawn: jest.fn() }));
jest.mock('../scripts/local-ci/candidate-inputs', () => ({ sourceIdentity: jest.fn() }));
jest.mock('../scripts/local-ci/delivery-supervision', () => ({
  currentSupervision: jest.fn(() => null), groupAlive: jest.fn(() => false),
  identity: jest.fn(() => ({ start: 'fixed' })), POLICY: { killMs: 0, pollMs: 1 }
}));

const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const { createHash } = require('crypto');
const { spawn } = require('child_process');
const { sourceIdentity } = require('../scripts/local-ci/candidate-inputs');
const supervision = require('../scripts/local-ci/delivery-supervision');
const { MODE, FRAME, readHandledReport } = require('../scripts/local-ci/native-diagnostic-terminal');
const { safeTestReport, diagnosticReproduction } = require('../scripts/local-ci/diagnostic-report');
const { executeNativeQualificationDiagnostic, DIAGNOSTIC_MODE_FILES } = require('../scripts/local-ci/native-qualification-profile');
const { runSnapshotProcess } = require('../scripts/local-ci/snapshot-process');
const { ALL_STAGE_COMMANDS, commandIdentity } = require('../scripts/local-ci/command-manifest');

let parent, root;
beforeEach(() => {
  parent = fs.mkdtempSync(path.join(os.tmpdir(), 'terminal-injected-'));
  root = path.join(parent, 'checkout');
  fs.mkdirSync(root, { mode: 0o700 });
  fs.mkdirSync(path.join(root, 'tests'));
  fs.writeFileSync(path.join(root, DIAGNOSTIC_MODE_FILES[MODE][0]), 'synthetic selected source');
  jest.clearAllMocks();
  supervision.groupAlive.mockReturnValue(false);
});
afterEach(() => { jest.restoreAllMocks(); fs.rmSync(parent, { recursive: true, force: true }); });

function report() {
  const files = DIAGNOSTIC_MODE_FILES[MODE];
  const source = path.join(root, files[0]), stat = fs.statSync(source), bytes = fs.readFileSync(source);
  const identity = createHash('sha256').update(JSON.stringify([[files[0], stat.mode & 0o7777, bytes.length,
    createHash('sha256').update(bytes).digest('hex')]])).digest('hex');
  return safeTestReport({ files, nativeMode: MODE, outcome: 'failed', exitCode: 1, signal: null,
    sourceIdentity: identity, sourceStable: true, failureCategory: 'child-failed',
    repro: diagnosticReproduction(files, MODE),
    parsed: { testCases: [{ testId: `${files[0]}::injected`, status: 'failed' }] } });
}
function writeReport(value = report()) {
  const dir = path.join(root, '.local-ci-tmp');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, 'delivery-diagnostic-report.json'), JSON.stringify(value), { flag: 'wx', mode: 0o600 });
}
function profileSpawn(code, change = () => {}) {
  spawn.mockImplementation(() => {
    const child = new EventEmitter();
    child.stdout = new PassThrough(); child.stderr = new PassThrough();
    queueMicrotask(() => { writeReport(); change(); child.emit('spawn'); child.emit('close', code, null); });
    return child;
  });
}

test.each([86, 1])('profile wrapper exit %i remains a failure unless specifically handled', async code => {
  profileSpawn(code);
  const promise = executeNativeQualificationDiagnostic({ cwd: root, internalTerminal: true });
  if (code === 86) await expect(promise).resolves.toEqual(FRAME);
  else await expect(promise).rejects.toThrow('NATIVE_DIAGNOSTIC_COMMAND_FAILED');
  const measurement = JSON.parse(fs.readFileSync(path.join(root, '.local-ci-tmp/native-scheduling-measurement.json')));
  expect(measurement).toMatchObject({ status: 'fail', exitCode: code, signal: null });
});

test.each(['wrong scope', 'unstable', 'wrong source', 'unsafe mode', 'symlink'])('invalid report: %s', async variant => {
  profileSpawn(86, () => {
    const file = path.join(root, '.local-ci-tmp/delivery-diagnostic-report.json');
    if (variant === 'unsafe mode') fs.chmodSync(file, 0o644);
    else if (variant === 'symlink') { fs.renameSync(file, `${file}.old`); fs.symlinkSync(`${file}.old`, file); }
    else {
      const value = JSON.parse(fs.readFileSync(file));
      if (variant === 'unstable') value.source.stable = false;
      else if (variant === 'wrong source') value.source.identity = 'f'.repeat(64);
      else value.native.mode = 'diagnostic-native-cohort-v1';
      fs.writeFileSync(file, JSON.stringify(value));
    }
  });
  await expect(executeNativeQualificationDiagnostic({ cwd: root, internalTerminal: true })).rejects.toThrow();
});

function snapshot({ code = 1, closeSignal = null, frame = FRAME, register = true, releaseError = false,
  premature = false, force = false, aborted = false, pipeError = false, admissionMissing = false,
  registrationError = false, mode = MODE } = {}) {
  const origin = path.join(parent, 'origin');
  const candidate = { candidateTree: 'a'.repeat(40), sourceDigest: 'b'.repeat(64),
    execution: { node: process.execPath, browserRoot: parent }, environment: { PATH: '/usr/bin:/bin' } };
  fs.writeFileSync(path.join(parent, 'python-source.json'), JSON.stringify({ version: 1, root, origin, tree: candidate.candidateTree }));
  sourceIdentity.mockReturnValue({ candidateTree: candidate.candidateTree, sourceDigest: candidate.sourceDigest });
  const controller = new AbortController();
  spawn.mockImplementation(() => {
    const child = new EventEmitter();
    child.pid = 12345;
    child.stdio = [null, null, null, new PassThrough(), new PassThrough()];
    child.stdio[4].on('finish', () => queueMicrotask(() => {
      if (!premature) child.stdio[3].write(typeof frame === 'string' ? frame : JSON.stringify(frame));
      if (pipeError) child.stdio[3].emit('error', new Error('transport'));
      if (aborted) controller.abort();
      if (force) supervision.groupAlive.mockReturnValueOnce(true).mockReturnValue(false);
      child.emit('close', code, closeSignal);
    }));
    if (premature) queueMicrotask(() => child.stdio[3].write(JSON.stringify(frame)));
    if (admissionMissing || registrationError) queueMicrotask(() => child.emit('close', code, closeSignal));
    return child;
  });
  const registerConsumer = register ? jest.fn(async () => {
    if (registrationError) throw new Error('registration');
    return async () => { if (releaseError) throw new Error('release'); };
  }) : undefined;
  return runSnapshotProcess({ cwd: root, origin, candidate, signal: controller.signal, mode, registerConsumer });
}

test('normal admitted registered failure rejects with advisory only', async () => {
  const error = await snapshot().catch(e => e);
  expect(error.message).toBe('Snapshot runner failed.');
  expect(error.nativeDiagnosticObservation).toEqual(FRAME);
  expect(error.nativeDelegateSettlement).toBeUndefined();
  expect(error.cleanupUnknown).toBe(false);
});

test.each([
  ['wrong code', { code: 2 }], ['signal', { closeSignal: 'SIGTERM' }], ['missing registration', { register: false }],
  ['release failure', { releaseError: true }], ['premature', { premature: true }], ['wrong mode', { mode: 'diagnostic-native-cohort-v1' }],
  ['missing admission', { admissionMissing: true }], ['registration failure', { registrationError: true }],
  ['wrong frame', { frame: { ...FRAME, authority: true } }], ['duplicate frame', { frame: JSON.stringify(FRAME).repeat(2) }],
  ['duplicate JSON key', { frame: JSON.stringify(FRAME).replace('"version":1', '"version":1,"version":1') }],
  ['frame wrong mode', { frame: { ...FRAME, mode: 'diagnostic-native-cohort-v1' } }],
  ['oversize', { frame: 'x'.repeat(1025) }], ['force', { force: true }], ['abort', { aborted: true }],
  ['transport', { pipeError: true }]
])('%s has no observation', async (_name, options) => {
  jest.spyOn(process, 'kill').mockImplementation(() => true);
  const error = await snapshot(options).catch(e => e);
  expect(error).toBeInstanceOf(Error);
  expect(error.nativeDiagnosticObservation).toBeUndefined();
});

test('report reader requires a private exact report', () => {
  writeReport();
  expect(readHandledReport(root)).toBe(true);
});

test('force cleanup without permission cannot attach an observation', async () => {
  jest.spyOn(process, 'kill').mockImplementation(() => { throw Object.assign(new Error('denied'), { code: 'EPERM' }); });
  const error = await snapshot({ force: true }).catch(e => e);
  expect(error).toBeInstanceOf(Error);
  expect(error.nativeDiagnosticObservation).toBeUndefined();
  expect(error.cleanupUnknown).toBe(true);
});

test('private report uses bounded nonblocking descriptor reads', () => {
  writeReport();
  const open = jest.spyOn(fs, 'openSync'), read = jest.spyOn(fs, 'readSync');
  expect(readHandledReport(root)).toBe(true);
  expect(open).toHaveBeenCalledTimes(2);
  for (const call of open.mock.calls) {
    expect(call[1] & fs.constants.O_NONBLOCK).toBe(fs.constants.O_NONBLOCK);
    expect(call[1] & fs.constants.O_NOFOLLOW).toBe(fs.constants.O_NOFOLLOW);
  }
  for (const call of read.mock.calls) expect(call[2] + call[3]).toBeLessThanOrEqual(call[1].length);
});

test.each(['report', 'source'])('rejects %s growing during a bounded read', target => {
  writeReport();
  const file = target === 'report' ? path.join(root, '.local-ci-tmp/delivery-diagnostic-report.json')
    : path.join(root, DIAGNOSTIC_MODE_FILES[MODE][0]);
  const ino = fs.statSync(file).ino, original = fs.readSync;
  let changed = false;
  jest.spyOn(fs, 'readSync').mockImplementation((fd, ...args) => {
    const result = original(fd, ...args);
    if (!changed && fs.fstatSync(fd).ino === ino) { changed = true; fs.appendFileSync(file, 'x'); }
    return result;
  });
  expect(() => readHandledReport(root)).toThrow();
  expect(changed).toBe(true);
});

test.each(['descriptor mode', 'pathname replacement', 'directory mode'])('rejects raced %s', variant => {
  writeReport();
  const file = path.join(root, '.local-ci-tmp/delivery-diagnostic-report.json');
  const ino = fs.statSync(file).ino;
  const read = fs.readSync, fstat = fs.fstatSync;
  let changed = false;
  if (variant === 'descriptor mode') {
    jest.spyOn(fs, 'fstatSync').mockImplementation(fd => {
      const stat = fstat(fd);
      if (stat.ino === ino) return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { mode: stat.mode | 0o002 });
      return stat;
    });
  } else {
    jest.spyOn(fs, 'readSync').mockImplementation((fd, ...args) => {
      const result = read(fd, ...args);
      if (!changed && fstat(fd).ino === ino) {
        changed = true;
        if (variant === 'directory mode') fs.chmodSync(path.dirname(file), 0o755);
        else { fs.renameSync(file, `${file}.old`); fs.writeFileSync(file, '{}', { mode: 0o600 }); }
      }
      return result;
    });
  }
  expect(() => readHandledReport(root)).toThrow();
});

test.each(['invalid utf8', 'BOM', 'noncanonical', 'duplicate key', 'hardlink', 'source hardlink', 'source oversize', 'directory mode'])(
  'rejects unsafe %s', variant => {
    writeReport();
    const file = path.join(root, '.local-ci-tmp/delivery-diagnostic-report.json');
    const source = path.join(root, DIAGNOSTIC_MODE_FILES[MODE][0]);
    if (variant === 'invalid utf8') {
      const bytes = fs.readFileSync(file); bytes[bytes.indexOf(Buffer.from('failed'))] = 0xff; fs.writeFileSync(file, bytes);
    } else if (variant === 'BOM') fs.writeFileSync(file, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), fs.readFileSync(file)]));
    else if (variant === 'noncanonical') fs.appendFileSync(file, '\n');
    else if (variant === 'duplicate key') fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('"version":1', '"version":1,"version":1'));
    else if (variant === 'hardlink') fs.linkSync(file, `${file}.link`);
    else if (variant === 'source hardlink') fs.linkSync(source, `${source}.link`);
    else if (variant === 'source oversize') fs.writeFileSync(source, Buffer.alloc(1024 * 1024 + 1));
    else fs.chmodSync(path.dirname(file), 0o755);
    expect(() => readHandledReport(root)).toThrow();
  });

test('minimal two-file inspector closure still exits zero with the exact 44 identities', async () => {
  const destination = path.join(root, 'scripts/local-ci');
  fs.mkdirSync(destination, { recursive: true });
  for (const name of ['snapshot-runner.js', 'command-manifest.js']) {
    fs.copyFileSync(path.join(__dirname, '../scripts/local-ci', name), path.join(destination, name));
  }
  const realSpawn = jest.requireActual('child_process').spawn;
  const child = realSpawn(process.execPath, [path.join(destination, 'snapshot-runner.js'), 'inspect'], {
    cwd: root, stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'], timeout: 5000
  });
  let output = '', stderr = '';
  child.stdio[3].on('data', chunk => { output += chunk; if (output.length > 1024 * 1024) child.kill(); });
  child.stderr.on('data', chunk => { stderr += chunk; if (stderr.length > 16384) child.kill(); });
  child.stdio[4].end('admitted\n');
  const outcome = await new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code, signal) => resolve({ code, signal }));
  });
  expect(outcome).toEqual({ code: 0, signal: null });
  expect(stderr).toBe('');
  const expected = ALL_STAGE_COMMANDS.map(commandIdentity);
  expect(expected).toHaveLength(44);
  expect(JSON.parse(output)).toEqual({ commands: expected });
});
