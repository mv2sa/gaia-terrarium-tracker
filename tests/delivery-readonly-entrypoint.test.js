'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const childProcess = require('child_process');
const net = require('net');

// Only the remote transport's trusted test dependency is replaced. Public CLI,
// process factory, source implementation, journal reads and GET guard are real.
jest.mock('../scripts/delivery/source-command', () => {
  const actual = jest.requireActual('../scripts/delivery/source-command');
  const calls = [];
  return { ...actual, testCalls: calls, createSourceCommand: options => actual.createSourceCommand({ ...options,
    resolveGithubCliImpl: () => ({ verify: () => '/fixture/gh' }),
    runImpl: async (binary, args, controls) => {
      calls.push({ binary, args, controls });
      if (args[0] !== 'api' || args[args.indexOf('--method') + 1] !== 'GET') throw new Error('Only GET is allowed.');
      return JSON.stringify({ object: { sha: 'a'.repeat(40) } });
    }
  }) };
});

const { runDelivery } = require('../scripts/delivery/cli');
const { sourceFactory } = require('../scripts/delivery/cli-process');
const { createSourceJournal } = require('../scripts/delivery/source-journal');
const { testCalls } = require('../scripts/delivery/source-command');
require('../scripts/delivery/source-operations'); // Load the module graph before write guards.

const pin = { repo: 'owner/repo', head: 'a'.repeat(40), tree: 'b'.repeat(40), branch: 'feature', base: 'master', baseOid: 'c'.repeat(40) };
const accepted = { runId: 'fixture', fingerprint: 'fixture', candidateTree: pin.tree, comparisonBase: pin.baseOid };
let root;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-readonly-entrypoint-'));
  fs.mkdirSync(path.join(root, '.git'), { mode: 0o700 });
  childProcess.execFileSync('/usr/bin/git', ['init', '-q'], { cwd: root });
  testCalls.length = 0;
});
afterEach(() => { jest.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); });

function bytesTree(directory) {
  const values = {};
  function walk(target) {
    for (const entry of fs.readdirSync(target)) {
      const file = path.join(target, entry);
      if (fs.lstatSync(file).isDirectory()) walk(file);
      else values[path.relative(directory, file)] = fs.readFileSync(file).toString('base64');
    }
  }
  walk(directory); return values;
}
function forbidWrites() {
  const mutations = [];
  const deny = name => (..._args) => { mutations.push(name); throw new Error('Filesystem mutations forbidden.'); };
  for (const name of ['writeFileSync', 'appendFileSync', 'mkdirSync', 'mkdtempSync', 'chmodSync', 'fchmodSync',
    'renameSync', 'unlinkSync', 'rmSync', 'rmdirSync', 'symlinkSync', 'linkSync', 'copyFileSync', 'cpSync',
    'truncateSync', 'ftruncateSync', 'writeSync', 'writevSync', 'fsyncSync', 'fdatasyncSync', 'utimesSync',
    'futimesSync', 'lutimesSync', 'lchmodSync', 'chownSync', 'fchownSync', 'lchownSync', 'createWriteStream',
    'writeFile', 'appendFile', 'mkdir', 'mkdtemp', 'chmod', 'fchmod', 'rename', 'unlink', 'rm', 'rmdir',
    'symlink', 'link', 'copyFile', 'cp', 'truncate', 'ftruncate', 'write', 'writev', 'utimes', 'futimes', 'lutimes',
    'lchmod', 'chown', 'fchown', 'lchown', 'fsync', 'fdatasync']) {
    if (typeof fs[name] === 'function') jest.spyOn(fs, name).mockImplementation(deny(name));
  }
  for (const name of ['writeFile', 'appendFile', 'mkdir', 'mkdtemp', 'chmod', 'rename', 'unlink', 'rm', 'rmdir',
    'symlink', 'link', 'copyFile', 'cp', 'truncate', 'utimes', 'lutimes', 'chown', 'lchown', 'lchmod']) {
    if (typeof fs.promises[name] === 'function') jest.spyOn(fs.promises, name).mockImplementation(async () => deny(`promises.${name}`)());
  }
  const writable = flags => typeof flags === 'string' ? /[wa+]/.test(flags)
    : Boolean(flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_APPEND));
  for (const name of ['openSync', 'open']) {
    const original = fs[name];
    jest.spyOn(fs, name).mockImplementation((file, flags, ...rest) => {
      if (writable(flags)) return deny(name)(file, flags);
      return original(file, flags, ...rest);
    });
  }
  const originalOpen = fs.promises.open;
  jest.spyOn(fs.promises, 'open').mockImplementation(async (file, flags, ...rest) => {
    if (writable(flags)) return deny('promises.open')(file, flags);
    return originalOpen(file, flags, ...rest);
  });
  const forbidden = jest.fn(deny('process-or-socket'));
  jest.spyOn(childProcess, 'fork').mockImplementation(forbidden);
  jest.spyOn(childProcess, 'spawn').mockImplementation(forbidden);
  jest.spyOn(net, 'createServer').mockImplementation(forbidden);
  return { mutations, forbidden };
}

test.each(['status', 'reconcile'])('actual public source %s is zero-write with existing journal and unavailable temporary capability storage', async method => {
  const journal = createSourceJournal({ cwd: root });
  const handle = journal.begin('push', pin, undefined, 'fixture-request', accepted);
  handle.intent(); handle.close(); // All fixture persistence precedes observation guards.
  const before = bytesTree(root), guards = forbidWrites();
  let result;
  try {
    result = await runDelivery(['source', method, '--cwd', root,
      ...(method === 'reconcile' ? ['--operation-id', handle.operationId] : [])]);
  } finally { jest.restoreAllMocks(); }
  expect(guards.mutations).toEqual([]);
  expect(guards.forbidden).not.toHaveBeenCalled();
  expect(result).toMatchObject({ exitCode: 0, result: { ok: true, readOnly: true, authority: false, releaseHandoffBlocked: true } });
  if (method === 'reconcile') {
    expect(result.result).toMatchObject({ operationId: handle.operationId, effect: 'unknown', observation: 'desired-state-observed' });
    expect(testCalls).toHaveLength(1);
    expect(testCalls[0]).toMatchObject({ binary: '/fixture/gh', controls: { timeoutMs: 120000 } });
    expect(testCalls[0].args).toEqual(['api', '--hostname', 'github.com', '--method', 'GET', 'repos/owner/repo/git/ref/heads/feature']);
  } else expect(testCalls).toHaveLength(0);
  expect(bytesTree(root)).toEqual(before);
  expect(fs.existsSync(path.join(root, '.git/delivery-supervision-v1'))).toBe(false);
});

test('direct read-only factory preserves external state and signal dependencies without invoking supervision', async () => {
  const stateDir = path.join(root, 'external');
  const journal = createSourceJournal({ cwd: root, stateDir });
  const handle = journal.begin('push', pin, undefined, 'fixture-request', accepted);
  handle.intent(); handle.close();
  const controller = new AbortController();
  const remote = jest.fn(async request => {
    expect(request).toEqual({ method: 'GET', endpoint: 'repos/owner/repo/git/ref/heads/feature' });
    return { object: { sha: pin.head } };
  });
  const forbidden = jest.fn(() => { throw new Error('Forbidden mutation boundary.'); });
  const api = sourceFactory({ cwd: root, stateDir, signal: controller.signal }, {
    fork: forbidden, createSupervision: forbidden, createSourceSupervisionEvidence: forbidden,
    sourceDeps: { remote, captureCandidateImpl: forbidden, ensureFullGateImpl: forbidden, receiptStoreImpl: forbidden }
  });
  const before = bytesTree(root), guards = forbidWrites();
  let result;
  try { result = await api.reconcile({ operationId: handle.operationId }); }
  finally { jest.restoreAllMocks(); }
  expect(result).toMatchObject({ ok: true, effect: 'unknown', observation: 'desired-state-observed', authority: false });
  expect(remote).toHaveBeenCalledTimes(1);
  expect(forbidden).not.toHaveBeenCalled();
  expect(guards.mutations).toEqual([]);
  expect(bytesTree(root)).toEqual(before);
});
