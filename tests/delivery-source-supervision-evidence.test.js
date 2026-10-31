'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { fork, execFileSync, spawn } = require('child_process');
const { createSourceSupervisionEvidence, verifySourceTermination } = require('../scripts/delivery/source-supervision-evidence');
const { createSourceJournal } = require('../scripts/delivery/source-journal');
const { createSupervision } = require('../scripts/local-ci/delivery-supervision');
const { waitForChildMessage, waitForChildClose } = require('./helpers/delivery-waits');

const modulePath = name => JSON.stringify(path.resolve(__dirname, '../scripts', name));
const pin = { repo: 'owner/repo', head: 'a'.repeat(40), tree: 'b'.repeat(40), branch: 'feature', base: 'master', baseOid: 'c'.repeat(40) };
const accepted = { runId: 'run-1', fingerprint: 'fingerprint-1', candidateTree: pin.tree, comparisonBase: pin.baseOid };
const requestId = 'e'.repeat(32);
let root, child, supervision, recorder;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'source-supervision-'));
  execFileSync('/usr/bin/git', ['init', '-q'], { cwd: root });
  fs.chmodSync(path.join(root, '.git'), 0o700);
});
afterEach(async () => {
  jest.restoreAllMocks();
  if (supervision) { await supervision.terminate(); await supervision.close(); }
  if (child) { try { process.kill(-child.pid, 'SIGKILL'); } catch (_) { /* Reaped. */ } }
  fs.rmSync(root, { recursive: true, force: true });
  supervision = child = recorder = undefined;
});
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
async function start({ bind = true, onBind, onObservation, extra = '', parentOperation } = {}) {
  recorder = createSourceSupervisionEvidence({ cwd: root, requestId });
  supervision = await createSupervision({ rootPid: () => child?.pid, requestId, termMs: 50, killMs: 1000,
    onObservation: value => { recorder.onObservation(value); onObservation?.(value); },
    onBindOperation: value => { recorder.bindOperation(value); return onBind?.(value); } });
  const script = path.join(root, 'worker.js');
  fs.writeFileSync(script, `
    const { connectSupervision, currentSupervision } = require(${modulePath('local-ci/delivery-supervision')});
    const { createSourceJournal } = require(${modulePath('delivery/source-journal')});
    const fs = require('fs');
    process.once('message', async control => {
      try {
        const client = await connectSupervision(control);
        const journal = createSourceJournal({ cwd: process.cwd() });
        const id = ${parentOperation ? JSON.stringify(parentOperation.operationId) : `journal.begin('merge', ${JSON.stringify(pin)}, 7, 'source-request', ${JSON.stringify(accepted)}).operationId`};
        ${bind ? 'await client.run(() => currentSupervision().bindOperation(id));' : ''}
        ${extra}
        fs.writeFileSync('effect', 'stand-in');
        process.send({ ok: true, operation: journal.read(id) });
      } catch (_) { process.send({ ok: false }); }
    });
    setInterval(() => {}, 1000);
  `);
  child = fork(script, [], { cwd: root, detached: true, execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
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

test('cloned observations cannot become persisted native seals', async () => {
  const operation = await terminated();
  const clone = JSON.parse(JSON.stringify(supervision.observation()));
  expect(() => recorder.onObservation(clone)).toThrow();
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

test('fresh group scan refuses a live detached group even if owner is gone', async () => {
  const operation = await terminated();
  const sleeper = spawn('/bin/sleep', ['300'], { detached: true, stdio: 'ignore' });
  try {
    const original = fs.readdirSync;
    const native = require('../scripts/local-ci/delivery-supervision');
    const originalIdentity = native.identity;
    jest.spyOn(fs, 'readdirSync').mockImplementation((file, ...args) => file === '/proc' ? [String(sleeper.pid)] : original(file, ...args));
    jest.spyOn(native, 'identity').mockImplementation(pid => ({ ...originalIdentity(pid), group: operation.owner.pid }));
    expect(() => verifySourceTermination({ cwd: root, operation })).toThrow();
  } finally { process.kill(-sleeper.pid, 'SIGKILL'); }
});
