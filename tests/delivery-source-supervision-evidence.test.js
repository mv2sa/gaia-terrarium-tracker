'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { fork, execFileSync, spawn, spawnSync } = require('child_process');
const { createSourceSupervisionEvidence, verifySourceTermination, inspectBoundPrTerminalEvidence } =
  require('../scripts/delivery/source-supervision-evidence');
const { createSourceJournal } = require('../scripts/delivery/source-journal');
const { createSupervision } = require('../scripts/local-ci/delivery-supervision');
const { waitForChildMessage, waitForChildClose } = require('./helpers/delivery-waits');

jest.setTimeout(30000);

const modulePath = name => JSON.stringify(path.resolve(__dirname, '../scripts', name));
const pin = { repo: 'owner/repo', head: 'a'.repeat(40), tree: 'b'.repeat(40), branch: 'feature', base: 'master', baseOid: 'c'.repeat(40) };
const accepted = { runId: 'run-1', fingerprint: 'fingerprint-1', candidateTree: pin.tree, comparisonBase: pin.baseOid };
const requestId = 'e'.repeat(32);
let root, child, workerState, supervision, recorder, extraGroup;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'source-supervision-'));
  execFileSync('/usr/bin/git', ['init', '-q'], { cwd: root });
  fs.chmodSync(path.join(root, '.git'), 0o700);
});
afterEach(async () => {
  jest.restoreAllMocks();
  try { await cleanup(supervision, child, workerState, root, extraGroup); }
  finally { supervision = child = workerState = recorder = extraGroup = undefined; }
});
async function cleanup(owner, worker, state, directory, hasExtraGroup) {
  const errors = [];
  let settled = true, termination;
  if (owner) {
    try { termination = await owner.terminate(); } catch (error) { errors.push(error); }
    try { await owner.close(); } catch (error) { settled = false; errors.push(error); }
  }
  if (worker) {
    if (!state.closed) {
      const closed = waitForChildClose(worker);
      try {
        if (worker.exitCode === null && worker.signalCode === null) worker.kill('SIGKILL');
      } catch (error) { errors.push(error); }
      try { await closed; } catch (error) { settled = false; errors.push(error); }
    }
  }
  if (hasExtraGroup && termination?.cleanup !== 'confirmed') {
    settled = false;
    errors.push(new Error('Detached group settlement unknown; fixture retained'));
  }
  if (settled) {
    try { fs.rmSync(directory, { recursive: true, force: true }); } catch (error) { errors.push(error); }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length) throw new AggregateError(errors, 'Fixture cleanup failed');
}
function treeBytes(dir) {
  const result = {};
  const walk = target => {
    for (const name of fs.readdirSync(target).sort()) {
      const file = path.join(target, name);
      if (fs.lstatSync(file).isDirectory()) walk(file);
      else result[path.relative(dir, file)] = fs.readFileSync(file).toString('base64');
    }
  };
  walk(dir); return result;
}
async function start({ bind = true, onBind, onObservation, extra = '', parentOperation, method, termMs = 1500 } = {}) {
  const kind = method ?? 'merge';
  recorder = createSourceSupervisionEvidence({ cwd: root, requestId, method });
  supervision = await createSupervision({ rootPid: () => child?.pid, requestId, termMs, killMs: 1000,
    onObservation: value => { recorder.onObservation(value); onObservation?.(value); },
    onBindOperation: value => { recorder.bindOperation(value); return onBind?.(value); } });
  const script = path.join(root, 'worker.js');
  fs.writeFileSync(script, `
    const { connectSupervision, currentSupervision } = require(${modulePath('local-ci/delivery-supervision')});
    const { createSourceJournal } = require(${modulePath('delivery/source-journal')});
    const fs = require('fs');
    process.once('message', async control => {
      let registered = false;
      try {
        const client = await connectSupervision(control);
        registered = true;
        const journal = createSourceJournal({ cwd: process.cwd() });
        const id = ${parentOperation ? JSON.stringify(parentOperation.operationId) : `journal.begin(${JSON.stringify(kind)}, ${JSON.stringify(pin)}, ${kind === 'merge' ? 7 : null}, 'source-request', ${JSON.stringify(accepted)}).operationId`};
        ${bind ? 'await client.run(() => currentSupervision().bindOperation(id));' : ''}
        ${extra}
        fs.writeFileSync('effect', 'stand-in');
        process.send({ ok: true, operation: journal.read(id) });
      } catch (_) { process.send({ ok: false, registered }); }
    });
    setInterval(() => {}, 1000);
  `);
  child = fork(script, [], { cwd: root, detached: true, execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  workerState = { closed: false };
  const state = workerState;
  child.once('close', (code, signal) => { state.closed = true; state.code = code; state.signal = signal; });
  const message = waitForChildMessage(child, { closedValue: { ok: false } });
  child.send(supervision.control);
  return message;
}
async function terminated(options) {
  const result = await start(options);
  expect(result.ok).toBe(true);
  await supervision.terminate();
  return result.operation;
}
const requestDir = () => path.join(root, '.git/delivery-supervision-v1', requestId);

function seedNativeInventory(count) {
  const store = path.dirname(requestDir());
  fs.mkdirSync(store, { mode: 0o700 });
  const ids = Array.from({ length: count }, (_, index) => index.toString(16).padStart(32, '0'));
  for (const id of ids) {
    const dir = path.join(store, id);
    fs.mkdirSync(dir, { mode: 0o700 });
    // Opaque count-only bytes, not a native observation, binding, or seal.
    fs.writeFileSync(path.join(dir, 'fixture-only'), `${id}\n`, { mode: 0o600, flag: 'wx' });
  }
  const snapshot = () => ids.map(id => {
    const dir = path.join(store, id);
    return [fs.lstatSync(dir).ino, fs.lstatSync(path.join(dir, 'fixture-only')).ino, fs.readdirSync(dir), treeBytes(dir)];
  });
  expect(fs.readdirSync(store).sort()).toEqual(ids);
  const before = snapshot();
  return { store, ids, expectRetained: () => expect(snapshot()).toEqual(before) };
}

test.each([[256, 'pr'], [264, 'push'], [268, 'pr']])(
  'with %i existing entries a real %s worker binds, performs the effect and leaves a verifiable chain',
  async (count, method) => {
    const { store, ids, expectRetained } = seedNativeInventory(count);
    const operation = await terminated({ method });
    expect(operation.kind).toBe(method);
    expect(fs.readFileSync(path.join(root, 'effect'), 'utf8')).toBe('stand-in');
    expect(fs.readdirSync(store).sort()).toEqual([...ids, requestId].sort());
    expect(createSourceJournal({ cwd: root }).read(operation.operationId)).toEqual(operation);
    const before = treeBytes(path.join(root, '.git'));
    expect(verifySourceTermination({ cwd: root, operation })).toMatchObject({
      operationId: operation.operationId, owner: operation.owner, ownerState: 'terminated',
      registryComplete: true, groupsChecked: true, groups: [{ role: 'worker', identity: operation.owner }]
    });
    expect(treeBytes(path.join(root, '.git'))).toEqual(before);
    expectRetained();
  }
);

test.each([[256, undefined], [265, 'push'], [269, 'pr'], [270, 'merge'], [272, 'merge']])(
  'with %i retained entries, stage %s cannot allocate a request or reach the journal or effect',
  async (count, method) => {
    const { store, ids, expectRetained } = seedNativeInventory(count);
    const mkdir = jest.spyOn(fs, 'mkdirSync');
    expect(await start({ method })).toEqual({ ok: false, registered: false });
    expect(mkdir.mock.calls.map(([dir]) => dir)).not.toContain(requestDir());
    expect(fs.readdirSync(store).sort()).toEqual(ids);
    expect(fs.existsSync(path.join(root, '.git/delivery-source-v1'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'effect'))).toBe(false);
    expectRetained();
  }
);

test('an already-bound legacy no-stage owner can still terminate and seal above its original ceiling', async () => {
  const { store, ids, expectRetained } = seedNativeInventory(255);
  const { ok, operation } = await start();
  expect(ok).toBe(true);
  expect(fs.readdirSync(store).sort()).toEqual([...ids, requestId].sort());
  expect(fs.readFileSync(path.join(root, 'effect'), 'utf8')).toBe('stand-in');
  const binding = path.join(requestDir(), 'binding.json'), bytes = fs.readFileSync(binding);
  const inode = fs.lstatSync(binding).ino;
  expect(JSON.parse(bytes)).toMatchObject({ operationId: operation.operationId, owner: { pid: child.pid } });
  expect(fs.existsSync(path.join(requestDir(), 'seal.json'))).toBe(false);
  // Grow the fixture inventory without manufacturing another owner's evidence.
  fs.mkdirSync(path.join(store, 'f'.repeat(32)), { mode: 0o700 });
  expect(fs.readdirSync(store)).toHaveLength(257);
  const [closed, stopped] = await Promise.all([waitForChildClose(child), supervision.terminate()]);
  expect(closed.signal).toBe('SIGTERM');
  expect(stopped.cleanup).toBe('confirmed');
  expect(verifySourceTermination({ cwd: root, operation })).toMatchObject({
    operationId: operation.operationId, owner: operation.owner, ownerState: 'terminated', registryComplete: true
  });
  expect(fs.lstatSync(binding).ino).toBe(inode);
  expect(fs.readFileSync(binding)).toEqual(bytes);
  expectRetained();
});

test('the bridge directory flock excludes a real eligible merge until the holder closes it', async () => {
  const { store, ids, expectRetained } = seedNativeInventory(269);
  const common = path.dirname(store), before = treeBytes(common);
  const options = { cwd: root, timeout: 2000, env: { LC_ALL: 'C' } };
  const probe = () => spawnSync('/usr/bin/flock',
    ['--exclusive', '--nonblock', '--conflict-exit-code', '75', store, '/bin/true'],
    { ...options, stdio: 'ignore' }).status;
  const holder = fs.openSync(store, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try {
    execFileSync('/usr/bin/flock', ['--exclusive', '--nonblock', '3'],
      { ...options, stdio: ['ignore', 'ignore', 'ignore', holder] });
    expect(probe()).toBe(75);
    expect(await start({ method: 'merge' })).toEqual({ ok: false, registered: false });
    expect(supervision.observation()).toMatchObject({ type: 'registered', requestId, owner: { pid: child.pid } });
    expect(probe()).toBe(75);
    expect(fs.readdirSync(store).sort()).toEqual(ids);
    expect(fs.existsSync(path.join(common, 'delivery-source-v1'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'effect'))).toBe(false);
    expect(treeBytes(common)).toEqual(before);
    await Promise.all([waitForChildClose(child), supervision.terminate()]);
    await supervision.close();
    child = supervision = recorder = undefined;
  } finally { fs.closeSync(holder); }

  expect(probe()).toBe(0);
  const operation = await terminated({ method: 'merge' });
  expect(fs.readdirSync(store).sort()).toEqual([...ids, requestId].sort());
  expect(fs.readFileSync(path.join(root, 'effect'), 'utf8')).toBe('stand-in');
  expect(verifySourceTermination({ cwd: root, operation })).toMatchObject({
    operationId: operation.operationId, registryComplete: true, groupsChecked: true
  });
  expectRetained();
});

test('native root binding persists before ACK/effect; exact duplicates revalidate; historical verifier is zero-write', async () => {
  const seen = [];
  const operation = await terminated({ onBind: value => {
    expect(fs.existsSync(path.join(root, 'effect'))).toBe(false);
    const binding = JSON.parse(fs.readFileSync(path.join(requestDir(), 'binding.json')));
    expect(binding.operationId).toBe(value.operationId);
    seen.push(value);
  }, extra: 'await client.bindOperation(id);' });
  expect(seen).toHaveLength(2);
  const before = treeBytes(path.join(root, '.git'));
  const proof = verifySourceTermination({ cwd: root, operation });
  expect(proof).toMatchObject({ operationId: operation.operationId, owner: operation.owner, ownerState: 'terminated',
    registryComplete: true, groupsChecked: true, groups: [{ role: 'worker', identity: operation.owner, membersChecked: true }] });
  expect(proof.registryId).toMatch(/^[a-f0-9]{32}$/);
  expect(proof.registryDigest).toMatch(/^[a-f0-9]{64}$/);
  expect(treeBytes(path.join(root, '.git'))).toEqual(before);
});

test.each(['throw', 'promise', 'cancel'])('binding refuses ACK and stand-in effect after trusted callback %s', async mode => {
  const result = await start({ onBind: () => {
    if (mode === 'promise') return Promise.reject(new Error('durability failed'));
    if (mode === 'cancel') { supervision.terminate(); return; }
    throw new Error('durability failed');
  } });
  expect(result.ok).toBe(false);
  expect(fs.existsSync(path.join(root, 'effect'))).toBe(false);
  expect((await supervision.terminate()).cleanup).toBe('unknown');
});

test('wrong journal owner and conflicting operation IDs refuse admission', async () => {
  const journal = createSourceJournal({ cwd: root });
  const handle = journal.begin('merge', pin, 7, 'parent', accepted);
  expect((await start({ parentOperation: journal.read(handle.operationId) })).ok).toBe(false);
  expect(fs.existsSync(path.join(root, 'effect'))).toBe(false);
});

test('conflicting root binding poisons the supervisor', async () => {
  const result = await start({ extra: "await client.bindOperation('f'.repeat(32));" });
  expect(result.ok).toBe(false);
  expect(fs.existsSync(path.join(root, 'effect'))).toBe(false);
  expect((await supervision.terminate()).cleanup).toBe('unknown');
});

test('bound PR evidence inspector rejects malformed and non-ordinary journal requests', async () => {
  expect(() => inspectBoundPrTerminalEvidence({ cwd: root, requestId: 'bad', operationId: 'f'.repeat(32) })).toThrow();
  const result = await start();
  expect(() => inspectBoundPrTerminalEvidence({ cwd: root, requestId: 'd'.repeat(32),
    operationId: result.operation.operationId })).toThrow();
});

test('cloned observations cannot become persisted native seals', async () => {
  const operation = await terminated();
  const clone = JSON.parse(JSON.stringify(supervision.observation()));
  expect(() => recorder.onObservation(clone)).toThrow();
  expect(() => verifySourceTermination({ cwd: root, operation })).toThrow();
});

test('a refused fresh recorder cannot invalidate an earlier request seal or chain', async () => {
  const observations = [];
  const operation = await terminated({ onObservation: record => observations.push(record) });
  const dir = requestDir(), before = treeBytes(dir);
  const seal = path.join(dir, 'seal.json'), inode = fs.lstatSync(seal).ino;
  const proof = verifySourceTermination({ cwd: root, operation });
  const later = createSourceSupervisionEvidence({ cwd: root, requestId });
  expect(() => later.onObservation(observations[0])).toThrow();
  expect(fs.lstatSync(seal).ino).toBe(inode);
  expect(treeBytes(dir)).toEqual(before);
  expect(proof.registryComplete).toBe(true);
  expect(verifySourceTermination({ cwd: root, operation })).toEqual(proof);
});

test('invalidating a recorder never removes a replaced non-owned seal', async () => {
  const operation = await terminated();
  const seal = path.join(requestDir(), 'seal.json');
  const bytesBefore = fs.readFileSync(seal);
  const replacement = path.join(requestDir(), 'replacement-temp');
  fs.writeFileSync(replacement, bytesBefore, { mode: 0o600 });
  fs.unlinkSync(seal);
  fs.renameSync(replacement, seal);
  const bytes = fs.readFileSync(seal);
  expect(() => recorder.onObservation({})).toThrow();
  expect(fs.readFileSync(seal)).toEqual(bytes);
  expect(fs.existsSync(path.join(requestDir(), 'seal-custody-invalid'))).toBe(true);
  expect(() => verifySourceTermination({ cwd: root, operation })).toThrow();
});

test.each(['seal', 'sequence', 'extra', 'corrupt', 'hardlink', 'symlink', 'replacement', 'public', 'owner'])('historical evidence refuses incomplete or substituted %s', async attack => {
  const operation = await terminated(), dir = requestDir();
  if (attack === 'seal') fs.unlinkSync(path.join(dir, 'seal.json'));
  if (attack === 'sequence') fs.unlinkSync(path.join(dir, '1.json'));
  if (attack === 'extra') fs.writeFileSync(path.join(dir, 'uncommitted'), 'x', { mode: 0o600 });
  if (attack === 'corrupt') fs.writeFileSync(path.join(dir, 'head.json'), '{bad');
  if (attack === 'hardlink') fs.linkSync(path.join(dir, 'seal.json'), path.join(root, 'linked'));
  if (attack === 'symlink') { fs.renameSync(dir, `${dir}.saved`); fs.symlinkSync(`${dir}.saved`, dir); }
  if (attack === 'replacement') {
    fs.renameSync(dir, `${dir}.saved`);
    fs.cpSync(`${dir}.saved`, dir, { recursive: true });
    fs.rmSync(`${dir}.saved`, { recursive: true });
  }
  if (attack === 'public') fs.chmodSync(path.join(dir, 'seal.json'), 0o644);
  if (attack === 'owner') operation.owner.token = '0'.repeat(32);
  expect(() => verifySourceTermination({ cwd: root, operation })).toThrow();
});

test('fsync failure refuses registration ACK and poisons evidence, without journal/effect mutation', async () => {
  const original = fs.fsyncSync;
  let failed = false;
  jest.spyOn(fs, 'fsyncSync').mockImplementation(fd => {
    const target = fs.readlinkSync(`/proc/self/fd/${fd}`);
    if (target.includes('delivery-supervision-v1')) { failed = true; throw new Error('fsync fault'); }
    return original(fd);
  });
  expect((await start()).ok).toBe(false);
  expect(failed).toBe(true);
  expect(fs.existsSync(path.join(root, 'effect'))).toBe(false);
  expect(createSourceJournal({ cwd: root }).status()).toEqual([]);
});

test('unbound native terminal cannot grant historical authority and read failure creates no storage', async () => {
  const result = await start({ bind: false });
  await supervision.terminate();
  expect(() => verifySourceTermination({ cwd: root, operation: result.operation })).toThrow();
  const empty = path.join(root, 'empty'); fs.mkdirSync(empty);
  execFileSync('/usr/bin/git', ['init', '-q'], { cwd: empty });
  fs.chmodSync(path.join(empty, '.git'), 0o700);
  expect(() => verifySourceTermination({ cwd: empty, operation: result.operation })).toThrow();
  expect(fs.existsSync(path.join(empty, '.git/delivery-supervision-v1'))).toBe(false);
});

test('native registered detached group outlives worker; no seal grants authority until all groups stop', async () => {
  extraGroup = true;
  const result = await start({ extra: `
    const detached = require('child_process').spawn('/bin/sleep', ['300'], { detached: true, stdio: 'ignore' });
    await client.registerGroup(detached.pid);
    fs.writeFileSync('detached-pid', String(detached.pid));
  ` });
  expect(result.ok).toBe(true);
  const pid = Number(fs.readFileSync(path.join(root, 'detached-pid'), 'utf8'));
  const closed = waitForChildClose(child);
  process.kill(-child.pid, 'SIGKILL'); await closed;
  const { identity } = require('../scripts/local-ci/delivery-supervision');
  expect(identity(pid).group).toBe(pid);
  expect(identity(pid).state).not.toBe('Z');
  expect(() => verifySourceTermination({ cwd: root, operation: result.operation })).toThrow();
  expect((await supervision.terminate()).cleanup).toBe('confirmed');
  const proof = verifySourceTermination({ cwd: root, operation: result.operation });
  expect(proof.groups).toHaveLength(2);
  expect(proof.groups[1]).toMatchObject({ role: 'registered', identity: { pid }, pgid: pid, termination: 'terminated' });
});

test('terminal seal directory-fsync failure cannot leave an apparent confirmed proof', async () => {
  const result = await start();
  const original = fs.fsyncSync;
  jest.spyOn(fs, 'fsyncSync').mockImplementation(fd => {
    if (fs.readlinkSync(`/proc/self/fd/${fd}`) === requestDir() && fs.existsSync(path.join(requestDir(), 'seal.json'))) {
      throw new Error('seal fsync failure');
    }
    return original(fd);
  });
  await supervision.terminate();
  expect(fs.existsSync(path.join(requestDir(), 'seal.json'))).toBe(false);
  expect(() => verifySourceTermination({ cwd: root, operation: result.operation })).toThrow();
});

test.each([['known seal', false], ['uninspectable seal', true]])(
  'post-rename pre-fsync failure leaves no confirmed proof with a %s', async (_label, uninspectable) => {
    const result = await start();
    const seal = path.join(requestDir(), 'seal.json');
    const rename = fs.renameSync, stat = fs.lstatSync;
    let replaced = false;
    const renameCut = jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      rename(from, to);
      if (to === seal) {
        replaced = true;
        throw Object.assign(new Error('seal renamed but not verified or synced'), { code: 'EIO' });
      }
    });
    const statCut = jest.spyOn(fs, 'lstatSync').mockImplementation((file, ...args) => {
      if (uninspectable && replaced && file === seal) throw Object.assign(new Error('seal custody unreadable'), { code: 'EIO' });
      return stat(file, ...args);
    });
    try { await supervision.terminate(); }
    finally { statCut.mockRestore(); renameCut.mockRestore(); }
    expect(replaced).toBe(true);
    expect(fs.existsSync(path.join(requestDir(), 'seal-publishing'))).toBe(true);
    expect(fs.existsSync(seal)).toBe(uninspectable);
    expect(() => verifySourceTermination({ cwd: root, operation: result.operation })).toThrow();
  });

test('fresh group scan refuses a live detached group even if owner is gone', async () => {
  const operation = await terminated();
  const sleeper = spawn('/bin/sleep', ['300'], { detached: true, stdio: 'ignore' });
  const sleeperClosed = waitForChildClose(sleeper);
  try {
    const original = fs.readdirSync;
    const native = require('../scripts/local-ci/delivery-supervision');
    const originalIdentity = native.identity;
    jest.spyOn(fs, 'readdirSync').mockImplementation((file, ...args) => file === '/proc' ? [String(sleeper.pid)] : original(file, ...args));
    jest.spyOn(native, 'identity').mockImplementation(pid => ({ ...originalIdentity(pid), group: operation.owner.pid }));
    expect(() => verifySourceTermination({ cwd: root, operation })).toThrow();
  } finally {
    try { if (sleeper.exitCode === null && sleeper.signalCode === null) sleeper.kill('SIGKILL'); }
    finally { await sleeperClosed; }
  }
});

test('cleanup closes supervision and reaps the worker when termination fails', async () => {
  expect((await start()).ok).toBe(true);
  const worker = child, state = workerState, directory = root;
  const owner = supervision, close = jest.spyOn(owner, 'close');
  jest.spyOn(owner, 'terminate').mockRejectedValue(new Error('injected termination failure'));
  await expect(cleanup(owner, worker, state, directory)).rejects.toThrow('injected termination failure');
  expect(close).toHaveBeenCalledTimes(1);
  expect(state).toMatchObject({ closed: true, signal: 'SIGKILL' });
  expect(fs.existsSync(directory)).toBe(false);
  supervision = child = workerState = recorder = undefined;
});

test('cleanup retains scratch on unknown settlement and never signals a closed worker', async () => {
  const worker = { kill: jest.fn() };
  const owner = { terminate: async () => ({ cleanup: 'unknown' }), close: async () => {} };
  await expect(cleanup(owner, worker, { closed: true }, root, true)).rejects.toThrow('Detached group settlement unknown');
  expect(worker.kill).not.toHaveBeenCalled();
  expect(fs.existsSync(root)).toBe(true);
});

test('cleanup retains scratch if supervision does not close', async () => {
  const owner = {
    terminate: async () => ({ cleanup: 'confirmed' }),
    close: async () => { throw new Error('injected close failure'); }
  };
  await expect(cleanup(owner, undefined, undefined, root)).rejects.toThrow('injected close failure');
  expect(fs.existsSync(root)).toBe(true);
});
