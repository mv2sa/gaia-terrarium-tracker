'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PIN = Object.freeze({ repo: 'owner/repo', head: 'a'.repeat(40), tree: 'b'.repeat(40),
  branch: 'feature', base: 'master', baseOid: 'c'.repeat(40) });
const ACCEPTED = Object.freeze({ runId: 'run-1', fingerprint: 'fingerprint-1', candidateTree: PIN.tree,
  comparisonBase: PIN.baseOid });
const ID = 'd'.repeat(32);
let root, common;

function makeStore() {
  const { createSourcePushRecoveryStore } = require('../scripts/delivery/source-push-recovery-store');
  const registry = path.join(common, 'delivery-source-v1');
  const storeDir = path.join(registry, 'operations');
  return createSourcePushRecoveryStore({ commonDir: common, registryDir: registry, storeDir });
}

function makeJournal() {
  jest.resetModules();
  let facade;
  jest.doMock('../scripts/delivery/source-push-recovery-journal', () => ({
    createPushRecoveryJournal(value) {
      facade = value;
      return {
        readPushRecovery: intentId => value.readCommittedRecovery(intentId),
        beginPushRecovery: callback => callback(value)
      };
    }
  }), { virtual: true });
  const { createSourceJournal } = require('../scripts/delivery/source-journal');
  return { journal: createSourceJournal({ commonDir: common }), facade: () => facade };
}

function startedPush(journal) {
  const handle = journal.begin('push', PIN, null, 'request-1', ACCEPTED, { reviewId: 'review-1' });
  handle.intent();
  handle.finish('unknown');
  return handle;
}

function loadFacade(journal) {
  journal.beginPushRecovery(facade => facade);
}

function hash(value) { return crypto.createHash('sha256').update(value).digest('hex'); }
function makePrivateInput(name, bytes = Buffer.from('{"kind":"plan"}')) {
  const directory = path.join(root, 'selected-inputs');
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = path.join(directory, name);
  fs.writeFileSync(file, bytes, { mode: 0o600 });
  return { directory, file, bytes };
}
function storeWithWrongInputOwner(file) {
  const disk = Object.create(fs);
  disk.lstatSync = (target, options) => {
    const stat = fs.lstatSync(target, options);
    if (target !== file) return stat;
    return new Proxy(stat, { get(value, key) {
      if (key === 'uid') return typeof value.uid === 'bigint' ? value.uid + 1n : value.uid + 1;
      return Reflect.get(value, key, value);
    } });
  };
  const { createSourcePushRecoveryStore } = require('../scripts/delivery/source-push-recovery-store');
  const registry = path.join(common, 'delivery-source-v1');
  return createSourcePushRecoveryStore({ fsImpl: disk, commonDir: common, registryDir: registry,
    storeDir: path.join(registry, 'operations') });
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'source-push-recovery-'));
  common = path.join(root, 'common');
  fs.mkdirSync(common, { mode: 0o700 });
});

afterEach(() => {
  jest.resetModules();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('private source-push recovery store', () => {
  test('construction and snapshot reads do not create the recovery namespace', () => {
    const registry = path.join(common, 'delivery-source-v1');
    makeStore();
    expect(fs.existsSync(registry)).toBe(false);
  });

  test('captures exact raw bytes and metadata, rejecting semantically equivalent JSON rewrites', () => {
    const store = makeStore();
    const registry = path.join(common, 'delivery-source-v1');
    const operations = path.join(registry, 'operations');
    fs.mkdirSync(operations, { recursive: true, mode: 0o700 });
    const file = path.join(operations, `${ID}.json`);
    const original = Buffer.from('{"version":1,"value":"same"}');
    fs.writeFileSync(file, original, { mode: 0o600 });
    const captured = store.captureSnapshot([file]);
    expect(captured.rawBytes.get(file)).toEqual(original);
    expect(store.compareSnapshots(captured.snapshot, captured.snapshot)).toBe(true);

    fs.writeFileSync(file, Buffer.from('{\n  "version": 1,\n  "value": "same"\n}\n'));
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(JSON.parse(original.toString('utf8')));
    expect(store.compareSnapshots(captured.snapshot, store.captureSnapshot([file]).snapshot)).toBe(false);
  });

  test('cross-leaf mode metadata uses policy-compatible permission/special bits only', () => {
    const store = makeStore();
    const registry = path.join(common, 'delivery-source-v1');
    const operations = path.join(registry, 'operations');
    fs.mkdirSync(operations, { recursive: true, mode: 0o700 });
    const file = path.join(operations, `${ID}.json`);
    fs.writeFileSync(file, Buffer.from('{"mode":"private"}'), { mode: 0o600 });
    const captured = store.captureSnapshot([file]);
    const directory = captured.snapshot.directories.find(entry => entry.path === operations);
    const fileMetadata = captured.snapshot.files[0];
    // The stable policy fixture uses 0700 directories and 0600 files as serialized mode values.
    expect(directory.mode).toBe(0o700);
    expect(fileMetadata.mode).toBe(0o600);
    expect(directory.mode).toBe(Number(fs.statSync(operations, { bigint: true }).mode & 0o7777n));
    expect(fileMetadata.mode).toBe(Number(fs.statSync(file, { bigint: true }).mode & 0o7777n));
    expect(directory.mode).not.toBe(Number(fs.statSync(operations, { bigint: true }).mode & 0o177777n));
    expect(fileMetadata.mode).not.toBe(Number(fs.statSync(file, { bigint: true }).mode & 0o177777n));
    expect(store.directoryMetadata('/tmp').mode).toBe(0o1777);
  });

  test.each(['mode', 'symlink', 'hardlink', 'oversize'])('bounded reads refuse %s input', mutation => {
    const store = makeStore();
    const registry = path.join(common, 'delivery-source-v1');
    const operations = path.join(registry, 'operations');
    fs.mkdirSync(operations, { recursive: true, mode: 0o700 });
    const file = path.join(operations, `${ID}.json`);
    fs.writeFileSync(file, Buffer.from('{"value":1}'), { mode: 0o600 });
    if (mutation === 'mode') fs.chmodSync(file, 0o640);
    if (mutation === 'symlink') {
      const target = `${file}.target`;
      fs.renameSync(file, target);
      fs.symlinkSync(target, file);
    }
    if (mutation === 'hardlink') fs.linkSync(file, `${file}.link`);
    if (mutation === 'oversize') fs.writeFileSync(file, Buffer.alloc(140000, 0x61));
    expect(() => store.captureSnapshot([file])).toThrow();
  });

  test('fixed private artifacts preserve bytes, use exclusive 0600 files, and reject extras', () => {
    const store = makeStore();
    const registry = path.join(common, 'delivery-source-v1');
    fs.mkdirSync(path.join(registry, 'operations'), { recursive: true, mode: 0o700 });
    store.createIntentDirectory(ID);
    const values = {
      claim: Buffer.from('{"kind":"claim"}'), plan: Buffer.from('{"kind":"plan"}'),
      approval: Buffer.from('{"kind":"approval"}'), handoff: Buffer.from('{"kind":"handoff"}')
    };
    for (const [type, bytes] of Object.entries(values)) {
      expect(store.writeIntentArtifact(ID, type, bytes).mode & 0o777).toBe(0o600);
    }
    expect(() => store.writeIntentArtifact(ID, 'plan', values.plan)).toThrow();
    const read = store.readIntentArtifacts(ID);
    for (const type of Object.keys(values)) expect(read[type].bytes).toEqual(values[type]);
    expect(store.writeFile).toBeUndefined();
    fs.writeFileSync(path.join(store.pushRecoveryRoot, ID, 'other.json'), '{}', { mode: 0o600 });
    expect(() => store.readIntentArtifacts(ID)).toThrow();
  });

  test('external plan, approval, and review inputs are privately bound and rechecked without writes', () => {
    const store = makeStore();
    const selected = makePrivateInput('plan.json', Buffer.from('{"kind":"plan","payload":"private"}'));
    const bound = store.readPrivateRecoveryInput(selected.file, 'plan');
    const approvalFile = makePrivateInput('approval.json', Buffer.from('{"kind":"approval"}'));
    const boundApproval = store.readPrivateRecoveryInput(approvalFile.file, 'approval');
    expect(bound.value).toEqual({ kind: 'plan', payload: 'private' });
    expect(boundApproval.value).toEqual({ kind: 'approval' });
    expect(bound.file.path).toBe(selected.file);
    expect(bound.file.mode).toBe(0o600);
    expect(store.assertBoundPrivateFile(bound, { kind: 'plan' })).toBeUndefined();
    expect(fs.readdirSync(selected.directory).sort()).toEqual(['approval.json', 'plan.json']);
    expect(fs.existsSync(path.join(common, 'delivery-source-v1'))).toBe(false);
    expect(() => store.readPrivateRecoveryInput(selected.file, 'review')).not.toThrow();
  });

  test.each(['mode', 'symlink', 'hardlink', 'parent-mode', 'mtime', 'in-place-bytes', 'replacement',
    'bound-bytes', 'bound-metadata', 'bound-kind', 'foreign-owner', 'malformed'])
  ('private input binding refuses %s changes', mutation => {
    const initial = makePrivateInput('input.json', Buffer.from('{"kind":"plan"}'));
    const store = mutation === 'foreign-owner' ? storeWithWrongInputOwner(initial.file) : makeStore();
    if (mutation === 'malformed') {
      fs.writeFileSync(initial.file, Buffer.from('PRIVATE-BODY-NOT-JSON'), { mode: 0o600 });
      expect(() => store.readPrivateRecoveryInput(initial.file, 'plan')).toThrow('Unsafe or unresolved source journal.');
      return;
    }
    if (mutation === 'foreign-owner') {
      expect(() => store.readPrivateRecoveryInput(initial.file, 'plan')).toThrow('Unsafe or unresolved source journal.');
      return;
    }
    const bound = store.readPrivateRecoveryInput(initial.file, 'plan');
    if (mutation === 'mode') fs.chmodSync(initial.file, 0o640);
    else if (mutation === 'symlink') {
      const target = `${initial.file}.target`;
      fs.renameSync(initial.file, target);
      fs.symlinkSync(target, initial.file);
    } else if (mutation === 'hardlink') fs.linkSync(initial.file, `${initial.file}.link`);
    else if (mutation === 'parent-mode') fs.chmodSync(initial.directory, 0o750);
    else if (mutation === 'mtime') fs.utimesSync(initial.file, new Date(), new Date(Date.now() + 2000));
    else if (mutation === 'in-place-bytes') fs.writeFileSync(initial.file, Buffer.from('{"kind":"bad"}'));
    else if (mutation === 'replacement') {
      const replacement = `${initial.file}.replacement`;
      fs.writeFileSync(replacement, initial.bytes, { mode: 0o600 });
      fs.renameSync(replacement, initial.file);
    } else if (mutation === 'bound-bytes') bound.bytes[0] ^= 1;
    else if (mutation === 'bound-metadata') {
      expect(() => store.assertBoundPrivateFile({ ...bound }, { kind: 'plan' })).toThrow();
      return;
    } else if (mutation === 'bound-kind') {
      expect(() => store.assertBoundPrivateFile(bound, { kind: 'approval' })).toThrow();
      return;
    }
    expect(() => store.assertBoundPrivateFile(bound, { kind: 'plan' })).toThrow('Unsafe or unresolved source journal.');
  });

  test.each([['plan', 262145], ['approval', 16385], ['review', 65537]])
  ('external %s reader enforces its fixed byte cap', (kind, size) => {
    const selected = makePrivateInput(`${kind}.json`, Buffer.alloc(size, 0x20));
    const store = makeStore();
    expect(() => store.readPrivateRecoveryInput(selected.file, kind)).toThrow();
  });

  test('external input kind rejects unknown selectors and malformed bound identities', () => {
    const selected = makePrivateInput('approval.json', Buffer.from('{"kind":"approval"}'));
    const store = makeStore();
    expect(() => store.readPrivateRecoveryInput(selected.file, 'arbitrary')).toThrow();
    expect(() => store.assertBoundPrivateFile({}, { kind: 'plan' })).toThrow();
  });
});

describe('source journal push-recovery facade', () => {
  test('inspection is read-only and binds the current PUSH predecessor without asserting process death', () => {
    const loaded = makeJournal();
    const handle = startedPush(loaded.journal);
    const registry = path.join(common, 'delivery-source-v1');
    const entriesBefore = fs.readdirSync(registry).sort();
    const operationPath = path.join(registry, 'operations', `${handle.operationId}.json`);
    const operationBefore = fs.readFileSync(operationPath);
    const inspected = loaded.journal.inspectCurrentPush(handle.operationId);
    expect(inspected.predecessor).toMatchObject({ operationId: handle.operationId, kind: 'push',
      outcome: 'unknown', hasIntent: true });
    expect(inspected.predecessor.raw.files).toHaveLength(2);
    expect(inspected.predecessor.reservation.path).toMatch(/\.lock\/owner\.json$/);
    expect(inspected.journal.scopeId).toMatch(/^[a-f0-9]{64}$/);
    expect(fs.readdirSync(registry).sort()).toEqual(entriesBefore);
    expect(fs.existsSync(path.join(registry, 'push-recovery-v1'))).toBe(false);
    expect(fs.readFileSync(operationPath)).toEqual(operationBefore);
    expect(loaded.journal.beginPushRecovery(facade => facade.assertCurrentPredecessor(inspected.predecessor))
      .operation.operationId).toBe(handle.operationId);
  });

  test.each(['json-reformat', 'replacement-inode', 'timestamp', 'mode', 'symlink', 'hardlink'])(
    'exact predecessor recheck rejects %s drift', mutation => {
      const loaded = makeJournal();
      const handle = startedPush(loaded.journal);
      const inspected = loaded.journal.inspectCurrentPush(handle.operationId);
      const file = path.join(common, 'delivery-source-v1', 'operations', `${handle.operationId}.json`);
      const original = fs.readFileSync(file);
      if (mutation === 'json-reformat') {
        fs.writeFileSync(file, `${JSON.stringify(JSON.parse(original.toString('utf8')), null, 2)}\n`);
      } else if (mutation === 'replacement-inode') {
        const replacement = `${file}.replacement`;
        fs.writeFileSync(replacement, original, { mode: 0o600 });
        fs.renameSync(replacement, file);
      } else if (mutation === 'timestamp') {
        fs.utimesSync(file, new Date(), new Date(Date.now() + 2000));
      } else if (mutation === 'mode') fs.chmodSync(file, 0o640);
      else if (mutation === 'symlink') {
        const target = `${file}.target`;
        fs.renameSync(file, target);
        fs.symlinkSync(target, file);
      } else if (mutation === 'hardlink') fs.linkSync(file, `${file}.link`);
      expect(() => loaded.journal.beginPushRecovery(facade => facade.assertCurrentPredecessor(inspected.predecessor)))
        .toThrow();
    });

  test('reservation bytes are bound exactly and generation drift refuses inspection', () => {
    const loaded = makeJournal();
    const handle = startedPush(loaded.journal);
    const inspected = loaded.journal.inspectCurrentPush(handle.operationId);
    const reservationFile = inspected.predecessor.reservation.path;
    const original = JSON.parse(fs.readFileSync(reservationFile, 'utf8'));
    fs.writeFileSync(reservationFile, `${JSON.stringify(original, null, 2)}\n`);
    expect(() => loaded.journal.beginPushRecovery(facade => facade.assertCurrentPredecessor(inspected.predecessor)))
      .toThrow();

    fs.writeFileSync(reservationFile, JSON.stringify({ ...original, generation: original.generation + 1 }));
    expect(() => loaded.journal.inspectCurrentPush(handle.operationId)).toThrow();
  });

  test('inspection refuses noncurrent, non-PUSH, intent-less and custom-store records', () => {
    const loaded = makeJournal();
    const first = loaded.journal.begin('push', PIN, null, 'request-1', ACCEPTED, {});
    first.intent();
    first.finish('verified');
    expect(first.close().lockState).toBe('released');
    const current = loaded.journal.begin('push', PIN, null, 'request-2', ACCEPTED, {});
    expect(() => loaded.journal.inspectCurrentPush(first.operationId)).toThrow();
    expect(() => loaded.journal.inspectCurrentPush(current.operationId)).toThrow();

    const otherPin = { ...PIN, branch: 'merge-case', base: 'merge-base' };
    const merge = loaded.journal.begin('merge', otherPin, 2, 'request-3',
      { ...ACCEPTED, candidateTree: otherPin.tree, comparisonBase: otherPin.baseOid }, {});
    expect(() => loaded.journal.inspectCurrentPush(merge.operationId)).toThrow();

    const customStore = path.join(root, 'custom-operations');
    const { createSourceJournal } = require('../scripts/delivery/source-journal');
    const customJournal = createSourceJournal({ commonDir: common, stateDir: customStore });
    const customHandle = customJournal.begin('push', { ...PIN, base: 'other-base' }, null, 'request-custom',
      { ...ACCEPTED, candidateTree: PIN.tree, comparisonBase: PIN.baseOid }, {});
    customHandle.intent();
    expect(() => customJournal.inspectCurrentPush(customHandle.operationId)).toThrow();
  });

  test('partial recovery namespace blocks ordinary admission before any successor write', () => {
    const loaded = makeJournal();
    const registry = path.join(common, 'delivery-source-v1');
    const operations = path.join(registry, 'operations');
    fs.mkdirSync(operations, { recursive: true, mode: 0o700 });
    const recoveryRoot = path.join(registry, 'push-recovery-v1');
    fs.mkdirSync(recoveryRoot, { mode: 0o700 });
    const residue = path.join(recoveryRoot, ID);
    fs.mkdirSync(residue, { mode: 0o700 });
    fs.writeFileSync(path.join(residue, 'claim.json'), '{}', { mode: 0o600 });
    const entriesBefore = fs.readdirSync(registry).sort();
    expect(() => loaded.journal.begin('push', PIN, null, 'request-1', ACCEPTED, {})).toThrow();
    expect(fs.readdirSync(registry).sort()).toEqual(entriesBefore);
    expect(fs.readdirSync(operations)).toHaveLength(0);
  });

  test('private facade rechecks externally selected plan and approval Bound files without journal writes', () => {
    const loaded = makeJournal();
    const store = makeStore();
    const planFile = makePrivateInput('plan.json', Buffer.from('{"kind":"plan"}'));
    const approvalFile = makePrivateInput('approval.json', Buffer.from('{"kind":"approval"}'));
    const plan = store.readPrivateRecoveryInput(planFile.file, 'plan');
    const approval = store.readPrivateRecoveryInput(approvalFile.file, 'approval');
    const entriesBefore = fs.readdirSync(common).sort();
    expect(loaded.journal.beginPushRecovery(facade => facade.assertInputBindings({ plan, approval })))
      .toBeUndefined();
    expect(fs.readdirSync(common).sort()).toEqual(entriesBefore);
    fs.writeFileSync(planFile.file, Buffer.from('{"kind":"changed"}'));
    expect(() => loaded.journal.beginPushRecovery(facade => facade.assertInputBindings({ plan, approval })))
      .toThrow();
  });

  test.each([['rejected', false], ['unknown', false], ['verified', true]])(
    'recovery-only handle releases only verified successors (%s)', async (outcome, shouldRelease) => {
      const loaded = makeJournal();
      const predecessorHandle = startedPush(loaded.journal);
      const predecessor = loaded.journal.inspectCurrentPush(predecessorHandle.operationId).predecessor;
      const intentId = 'e'.repeat(32), planId = 'f'.repeat(64);
      const planBytes = Buffer.from('{"test":"plan"}'), approvalBytes = Buffer.from('{"test":"approval"}');
      const pin = { ...PIN, head: 'd'.repeat(40), tree: 'e'.repeat(40), branch: 'successor' };
      const acceptanceIdentity = { runId: 'successor-run', fingerprint: 'successor-fingerprint',
        candidateTree: pin.tree, comparisonBase: pin.baseOid };
      let prepared;
      await loaded.journal.beginPushRecovery(facade => facade.underAllocationGuard(async () => {
        prepared = facade.prepareSuccessor({ execution: { operationId: '1'.repeat(32),
          requestIdentity: 'successor-request' }, pin, acceptanceIdentity, reviewIdentity: {}, generation: 2 });
        const claim = { version: 1, kind: 'push-recovery-claim', intentId, planId,
          planFileSha256: hash(planBytes), approvalFileSha256: hash(approvalBytes), claimedAt: Date.now(),
          bootId: fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(),
          operationId: prepared.record.operationId, requestId: '2'.repeat(32),
          requestIdentity: prepared.record.requestIdentity, owner: prepared.record.owner,
          successorBinding: prepared.record.bindingDigest };
        facade.claimIntent(claim);
        facade.persistInputs({ intentId, planBytes, approvalBytes });
        facade.persistSuccessor(prepared);
        const handoff = { version: 1, kind: 'push-recovery-handoff', intentId, planId,
          scopeId: loaded.journal.inspectCurrentPush(predecessor.operationId).journal.scopeId,
          predecessorId: predecessor.operationId, successorId: prepared.record.operationId,
          previousGeneration: predecessor.generation, generation: prepared.record.generation,
          predecessorBinding: predecessor.bindingDigest, predecessorRawSha256: predecessor.raw.sha256,
          reservationRawSha256: predecessor.reservation.sha256, nativeProofSha256: '3'.repeat(64),
          successorBinding: prepared.record.bindingDigest, claimSha256: hash(require('../scripts/delivery/source-push-recovery-codec').canonicalBytes(claim)),
          releasePolicy: 'verified-successor-only', predecessorEffect: 'unknown', attribution: 'unproven' };
        facade.persistHandoff(handoff);
        facade.replaceReservation({ expected: predecessor, next: prepared });
      }));
      const handle = loaded.journal.beginPushRecovery(facade => facade.makeVerifiedOnlyHandle(prepared));
      handle.intent();
      handle.finish(outcome);
      expect(handle.close()).toEqual({ released: shouldRelease });
      const current = loaded.journal.status().find(item => item.operationId === prepared.record.operationId);
      expect(current.coordinationState).toBe(shouldRelease ? 'absent' : 'current');
      const registry = path.join(common, 'delivery-source-v1');
      expect(fs.existsSync(path.join(registry, `${prepared.record.operationId}.cleanup`))).toBe(shouldRelease);
    });

  test('bindAutonomousRecoveryPlan creates a WeakMap-bound plan capability and readIntentArtifacts accepts 3-file autonomous intents', () => {
    const registry = path.join(common, 'delivery-source-v1');
    fs.mkdirSync(registry, { mode: 0o700 });
    const store = makeStore();
    const bytes = Buffer.from('{"kind":"source-push-recovery-plan","autonomous":true}');
    const bound = store.bindAutonomousRecoveryPlan(bytes);
    expect(bound.file).toBeNull();
    expect(bound.value).toEqual({ kind: 'source-push-recovery-plan', autonomous: true });
    expect(() => store.assertBoundPrivateFile(bound, { kind: 'plan' })).not.toThrow();
    // Copied object or wrong kind or in-place buffer mutation all fail closed.
    expect(() => store.assertBoundPrivateFile({ ...bound }, { kind: 'plan' })).toThrow();
    expect(() => store.assertBoundPrivateFile(bound, { kind: 'approval' })).toThrow();
    bound.bytes[0] = 0x20;
    expect(() => store.assertBoundPrivateFile(bound, { kind: 'plan' })).toThrow();
    expect(() => store.bindAutonomousRecoveryPlan(Buffer.alloc(0))).toThrow();
    expect(() => store.bindAutonomousRecoveryPlan(Buffer.from('not-json'))).toThrow();

    const intentId = 'a'.repeat(32);
    store.createIntentDirectory(intentId);
    store.writeIntentArtifact(intentId, 'claim', Buffer.from('{"version":2,"mode":"autonomous"}'));
    store.writeIntentArtifact(intentId, 'plan', bytes);
    expect(() => store.readIntentArtifacts(intentId)).toThrow(); // partial residue refuses
    store.writeIntentArtifact(intentId, 'handoff', Buffer.from('{"version":1}'));
    const read = store.readIntentArtifacts(intentId);
    expect(read.approval).toBeNull();
    expect(read.claim.value).toEqual({ version: 2, mode: 'autonomous' });
    expect(read.plan.bytes).toEqual(bytes);
  });
});
