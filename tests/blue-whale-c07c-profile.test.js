'use strict';

const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { lifecycleError } = require('../lib/backup-key-lifecycle-contract');
const {
  IDS, validatePrivateDirectory, createCaseRoot, cleanupCaseRoot
} = require('./helpers/backup-key-lifecycle-integration-fixtures');
const { auditAck, auditLease, createResultFrame } = require('./helpers/backup-key-lifecycle-worker');
const { validateFrame, runOwnedWorker } = require('./helpers/backup-key-lifecycle-profile-supervisor');
const {
  parseArgs, validateAdmission, runOwnedCase, makeProfileContext, runProfile
} = require('./profiles/blue-whale-c07c.profile');

function makePrivateParent() {
  const inherited = process.env.C07C_FIXTURE_ROOT;
  if (inherited) return { root: validatePrivateDirectory(inherited), owned: false };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'c07c-profile-tests-'));
  fs.chmodSync(root, 0o700);
  return { root, owned: true };
}

function makeFrame(command, type = 'result', fields = {}) {
  if (type === 'barrier') return { version: 1, type, name: 'before-create-generated-key',
    providerCalls: { create: 0, describe: 0, publish: 0, borrow: 0 },
    providerSuccesses: { create: 0, describe: 0, publish: 0, borrow: 0 }, ...fields };
  return { version: 1, type, command, ok: true, code: null, result: null, status: null,
    providerCalls: { create: 0, describe: 0, publish: 0, borrow: 0 },
    providerSuccesses: { create: 0, describe: 0, publish: 0, borrow: 0 }, closeSucceeded: true, ...fields };
}

class FakeChild extends EventEmitter {
  constructor({ closeOnKill = true } = {}) {
    super();
    this.stdin = new PassThrough();
    this.stdout = new PassThrough();
    this.stderr = new PassThrough();
    this.exitCode = null;
    this.signalCode = null;
    this.closeOnKill = closeOnKill;
    this.kills = [];
    this.closeEmitted = false;
  }

  kill(signal) {
    this.kills.push(signal);
    if (this.closeOnKill) setImmediate(() => this.finish(null, signal));
    return true;
  }

  finish(code, signal) {
    if (this.closeEmitted) return;
    this.exitCode = code;
    this.signalCode = signal;
    this.stdout.end();
    this.stderr.end();
    this.stdin.end();
    this.emit('exit', code, signal);
    setImmediate(() => {
      this.closeEmitted = true;
      this.emit('close', code, signal);
    });
  }
}

function fakeSpawn(frames, termination = { code: 0, signal: null }, closeOnKill = true) {
  const children = [];
  const spawnImpl = (binary, args) => {
    const child = new FakeChild({ closeOnKill });
    children.push(child);
    setImmediate(() => {
      for (const frame of frames) child.stdout.write(`${JSON.stringify(frame)}\n`);
      if (termination) child.finish(termination.code, termination.signal);
    });
    return child;
  };
  return { spawnImpl, children };
}

function testContext(parent, overrides = {}) {
  return makeProfileContext({ fixtureRoot: parent, reportRoot: parent,
    reportPath: path.join(parent, 'profile-test-report.json'), nativeBinding: undefined },
  { totalTimeoutMs: 10000, ...overrides });
}

function fakeLeaseFixture() {
  const localAUTH = Object.freeze({ fixtureAuthority: true });
  const status = Object.freeze({ head: { modelRevision: 14, storeRevision: 29,
    snapshot: { runtimeEnabled: false, keys: [{ role: 'decrypt-only' }, { role: 'active' }, { role: 'pending' }],
      exports: [{ status: 'acknowledged' }] } }, operations: [{ request: { opId: IDS.leaseCrash,
      type: 'LEASE_DECRYPT' }, phase: 'INTENT' }], recoveryRequired: true });
  const providerCalls = { create: 0, describe: 0, publish: 0, borrow: 0 };
  const providerSuccesses = { create: 0, describe: 0, publish: 0, borrow: 0 };
  const fixture = { localAUTH, providerCalls, providerSuccesses, closed: true, status: () => status,
    coordinator: { withMaterial(request, context, use) {
      if (request.opId === IDS.leaseRebase && request.keyId === IDS.key1 && context === localAUTH) {
        providerCalls.borrow++;
        providerSuccesses.borrow++;
        return Promise.resolve(use(Buffer.from('fixture-key-bytes'))).then(() => undefined);
      }
      return Promise.reject(lifecycleError('RECOVERY_REQUIRED'));
    }, execute() { return Promise.reject(lifecycleError('RECOVERY_REQUIRED')); } } };
  return fixture;
}

function fakeAckFixture(priorAck) {
  const binding = { modelId: '00000000-0000-4000-8000-000000070001', purpose: 'portable-backup',
    keyId: IDS.key1, fingerprint: 'a'.repeat(64), keyGeneration: 1, exportId: IDS.export1,
    exportGeneration: 1, descriptorVersion: 1, descriptorSha256: 'b'.repeat(64) };
  const ack = priorAck ? [{ opId: IDS.ack1, request: { expectedRevision: 3 }, phase: 'DONE' }] : [];
  const status = { head: { modelRevision: priorAck ? 4 : 3, storeRevision: 11,
    snapshot: { runtimeEnabled: false, keys: [{ role: 'pending' }], exports: [{ status: 'published' }] } },
  operations: [...ack, { request: { type: 'EXPORT_RECOVERY', keyId: IDS.key1, exportId: IDS.export1 },
    phase: 'DONE', terminalResult: { binding } }], recoveryRequired: false };
  const calls = [];
  return { calls, fixture: { localAUTH: Object.freeze({ fixtureAuthority: true }), status: () => status,
    coordinator: { execute(request) { calls.push(request); return Promise.resolve({ code: 'C07C_DONE', modelRevision: 4 }); } } } };
}

test('profile admission rejects missing, duplicate, symlink, and unprepared native inputs before spawn', async () => {
  expect(() => parseArgs(['--native-binding', '/not-used'])).toThrow('C07C_PROFILE_FIXTURE_ROOT_REQUIRED');
  expect(() => parseArgs(['--fixture-root', '/one', '--fixture-root', '/two']))
    .toThrow('C07C_PROFILE_ARGUMENTS_INVALID');
  expect(parseArgs(['--fixture-root', '/prepared/private/fixtures']).nativeBinding).toBeUndefined();
  const parent = makePrivateParent();
  const outer = createCaseRoot(parent.root, 'case-admission');
  const fixtureRoot = path.join(outer, 'fixtures');
  fs.mkdirSync(fixtureRoot, { mode: 0o700 });
  fs.chmodSync(fixtureRoot, 0o700);
  const link = path.join(outer, 'fixtures-link');
  fs.symlinkSync(fixtureRoot, link);
  expect(() => validateAdmission({ fixtureRoot: link })).toThrow('C07C_FIXTURE_ROOT_INVALID');
  let spawnCalls = 0;
  await expect(runProfile(['--fixture-root', fixtureRoot, '--native-binding', path.join(outer, 'missing.node')],
    { spawnImpl() { spawnCalls++; } })).rejects.toMatchObject({ code: 'C07C_NATIVE_BINDING_INVALID' });
  expect(spawnCalls).toBe(0);
  fs.rmSync(outer, { recursive: true, force: false });
  if (parent.owned) fs.rmdirSync(parent.root);
});

test('real auditLease output with loss/activation fence metadata passes the bounded frame validator', async () => {
  const fixture = fakeLeaseFixture();
  const result = await auditLease(fixture);
  expect(result).toMatchObject({ heldLeasePhase: 'INTENT', exactCode: 'C07C_RECOVERY_REQUIRED',
    sameKeyCode: 'C07C_RECOVERY_REQUIRED', differentKeyCode: 'C07C_DONE',
    lossCode: 'C07C_RECOVERY_REQUIRED', activationCode: 'C07C_RECOVERY_REQUIRED' });
  const frame = createResultFrame('audit-lease', fixture, result, null, result.status);
  expect(validateFrame(JSON.parse(JSON.stringify(frame)), 'audit-lease').result).toMatchObject({
    lossCode: 'C07C_RECOVERY_REQUIRED', activationCode: 'C07C_RECOVERY_REQUIRED'
  });
});

test('auditAck replays the persisted request revision after commit and current revision before commit', async () => {
  const after = fakeAckFixture(true);
  await auditAck(after.fixture, true);
  expect(after.calls[0].expectedRevision).toBe(3);
  const before = fakeAckFixture(false);
  await auditAck(before.fixture, false);
  expect(before.calls[0].expectedRevision).toBe(3);
});

test.each([
  { name: 'result followed by malformed stdout', kind: 'malformed', expectedCode: 'C07C_PROFILE_TRAILING_OUTPUT_INVALID' },
  { name: 'output exceeding the byte bound', kind: 'overflow', expectedCode: 'C07C_PROFILE_TRAILING_OUTPUT_INVALID' },
  { name: 'extra terminal frame', kind: 'extra', expectedCode: 'C07C_PROFILE_EXTRA_OUTPUT' },
  { name: 'signal termination after a success frame', kind: 'signal', expectedCode: 'C07C_PROFILE_EXIT_MISMATCH' }
])('supervisor rejects $name without accepting the first result', async ({ kind, expectedCode }) => {
  const parent = makePrivateParent();
  const caseRoot = createCaseRoot(parent.root, 'case-frame-test');
  const command = 'status';
  const success = makeFrame(command);
  let frames = [success];
  let termination = { code: 0, signal: null };
  if (kind === 'malformed') frames = [success, Buffer.from('{"invalid": }\n')];
  if (kind === 'overflow') frames = [success, Buffer.alloc(9000, 0x78)];
  if (kind === 'extra') frames = [success, success];
  if (kind === 'signal') termination = { code: null, signal: 'SIGTERM' };
  const encoded = frames.map(frame => Buffer.isBuffer(frame) ? frame : Buffer.from(`${JSON.stringify(frame)}\n`));
  const fake = fakeSpawn([], termination);
  fake.spawnImpl = (binary, args) => {
    const child = new FakeChild();
    fake.children.push(child);
    setImmediate(() => { for (const bytes of encoded) child.stdout.write(bytes); child.finish(termination.code, termination.signal); });
    return child;
  };
  const deadline = Date.now() + 5000;
  await expect(runOwnedWorker(command, { fixtureRoot: parent.root, caseRoot, spawnImpl: fake.spawnImpl,
    childTimeoutMs: 2000, overallDeadline: deadline })).rejects.toMatchObject({ code: expectedCode });
  expect(fake.children[0].closeEmitted).toBe(true);
  cleanupCaseRoot(caseRoot, parent.root, true);
  if (parent.owned) fs.rmdirSync(parent.root);
});

test('unresolved barrier callback is bounded and its failed case root stays retained until close', async () => {
  const parent = makePrivateParent();
  const ctx = testContext(parent.root);
  const fake = fakeSpawn([makeFrame('status', 'barrier')], null, true);
  const pending = runOwnedCase(ctx, 'unresolved-callback', async caseRoot => runOwnedWorker('status', {
    fixtureRoot: parent.root, caseRoot, spawnImpl: fake.spawnImpl, childTimeoutMs: 20,
    overallDeadline: ctx.deadline, settlementOptions: { releaseGraceMs: 5, terminateGraceMs: 50, killGraceMs: 50 },
    onBarrier: () => new Promise(() => {})
  }));
  await expect(pending).rejects.toMatchObject({ code: 'C07C_PROFILE_CHILD_TIMEOUT' });
  expect(ctx.retainedCases).toHaveLength(1);
  const retained = path.join(parent.root, ctx.retainedCases[0]);
  expect(fs.lstatSync(retained).isDirectory()).toBe(true);
  expect(fake.children[0].closeEmitted).toBe(true);
  cleanupCaseRoot(retained, parent.root, true);
  if (parent.owned) fs.rmdirSync(parent.root);
});

test('unconfirmed child settlement retains the private case root and reports failure', async () => {
  const parent = makePrivateParent();
  const ctx = testContext(parent.root);
  const fake = fakeSpawn([makeFrame('status', 'barrier')], null, false);
  const pending = runOwnedCase(ctx, 'unsettled-worker', async caseRoot => runOwnedWorker('status', {
    fixtureRoot: parent.root, caseRoot, spawnImpl: fake.spawnImpl, childTimeoutMs: 1000,
    overallDeadline: ctx.deadline, settlementOptions: { releaseGraceMs: 5, terminateGraceMs: 5, killGraceMs: 5 },
    onBarrier: () => 'not-a-valid-decision'
  }));
  await expect(pending).rejects.toMatchObject({ code: 'C07C_PROFILE_CHILD_UNSETTLED' });
  expect(fake.children[0].kills).toEqual(['SIGTERM', 'SIGKILL']);
  const retained = path.join(parent.root, ctx.retainedCases[0]);
  expect(fs.lstatSync(retained).isDirectory()).toBe(true);
  fake.children[0].finish(0, null);
  await new Promise(resolve => setImmediate(resolve));
  expect(fake.children[0].closeEmitted).toBe(true);
  cleanupCaseRoot(retained, parent.root, true);
  if (parent.owned) fs.rmdirSync(parent.root);
});
