'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const crypto = require('crypto');
const { createSourceJournal } = require('../scripts/delivery/source-journal');
const historyControl = require('../scripts/delivery/source-history-control');
const { createSourceRetentionTestRepository } = require('./helpers/source-retention-test-repository');
const { writeExclusivePrivateFile } = require('../scripts/delivery/admin-store-private');

const pin = { repo: 'owner/repo', head: 'a'.repeat(40), tree: 'b'.repeat(40),
  branch: 'feature', base: 'master', baseOid: 'c'.repeat(40) };
let root, common;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'journal-test-')); common = path.join(root, 'common'); fs.mkdirSync(common, { mode: 0o700 }); });
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
const journal = options => createSourceJournal({ commonDir: common, ...options });
const accepted = { runId: 'run-1', fingerprint: 'fingerprint-1', candidateTree: pin.tree, comparisonBase: pin.baseOid };
const begin = (store, kind = 'merge') => store.begin(kind, pin, 7, 'request-1', accepted, { reviewId: 'review-1' });
const filename = id => path.join(common, 'delivery-source-v1', 'operations', `${id}.json`);

test('constructor, missing status and missing reads never create storage', () => {
  const store = journal(); expect(store.status()).toEqual([]);
  expect(store.capacitySnapshot()).toEqual({ limit: 256, operations: 0, pending: 0, observations: 0, recoveryIntents: 0 });
  expect(() => store.read('a'.repeat(32))).toThrow();
  expect(fs.readdirSync(common)).toEqual([]);
});
test('capacity snapshot rejects malformed registry without repairing it', () => {
  const registry = path.join(common, 'delivery-source-v1');
  fs.mkdirSync(registry, { mode: 0o700 });
  fs.writeFileSync(path.join(registry, 'unexpected'), 'x', { mode: 0o600 });
  expect(() => journal().capacitySnapshot()).toThrow();
  expect(fs.readdirSync(registry)).toEqual(['unexpected']);
});
test('pending archive blocks journal readers and writer effects before mutation', () => {
  const isolated = createSourceRetentionTestRepository();
  try {
    historyControl.initializeSourceHistoryControl(isolated);
    const store = createSourceJournal({ commonDir: isolated.common });
    const handle = store.begin('pr', pin, 7, 'request-1', accepted, {});
    const operationFile = path.join(isolated.common, 'delivery-source-v1', 'operations', `${handle.operationId}.json`);
    const before = fs.readFileSync(operationFile);
    const root = path.join(isolated.common, historyControl.SOURCE_HISTORY_ROOT);
    writeExclusivePrivateFile(path.join(root, historyControl.SOURCE_HISTORY_PENDING),
      JSON.stringify({ version: 2, purpose: 'archive', requestId: 'd'.repeat(32) }));
    expect(() => store.read(handle.operationId)).toThrow();
    expect(() => store.status()).toThrow();
    expect(() => handle.intent()).toThrow();
    expect(fs.readFileSync(operationFile).equals(before)).toBe(true);
    expect(fs.existsSync(path.join(isolated.common, 'delivery-source-v1', 'f'.repeat(32) + '.locator'))).toBe(false);
  } finally { isolated.cleanup(); }
});
test('consumed operation ID cannot be replayed after its journal files are removed', () => {
  const isolated = createSourceRetentionTestRepository();
  try {
    historyControl.initializeSourceHistoryControl(isolated);
    const operationId = historyControl.proposeSourceHistoryId(isolated.common, 'operation');
    const store = createSourceJournal({ commonDir: isolated.common, operationId });
    const handle = store.begin('pr', pin, 7, 'request-1', accepted, {});
    handle.finish('rejected'); handle.close();
    expect(handle.operationId).toBe(operationId);
    fs.rmSync(path.join(isolated.common, 'delivery-source-v1', `${operationId}.locator`), { recursive: true });
    fs.rmSync(path.join(isolated.common, 'delivery-source-v1', `${operationId}.cleanup`));
    fs.rmSync(path.join(isolated.common, 'delivery-source-v1', 'operations', `${operationId}.json`));
    expect(() => store.begin('pr', pin, 7, 'request-1', accepted, {})).toThrow();
    expect(() => createSourceJournal({ commonDir: isolated.common, operationId })
      .begin('pr', pin, 7, 'request-1', accepted, {})).toThrow();
    expect(fs.existsSync(path.join(isolated.common, 'delivery-source-v1', `${operationId}.locator`))).toBe(false);
    expect(fs.readdirSync(path.join(isolated.common, 'delivery-source-v1')).filter(name => name.endsWith('.lock')))
      .toEqual([]);
  } finally { isolated.cleanup(); }
});
test('bounded directory reads stop at limit plus one and close the iterator', () => {
  const registry = path.join(common, 'delivery-source-v1');
  fs.mkdirSync(registry, { mode: 0o700 });
  let reads = 0, closed = false;
  const disk = Object.create(fs);
  disk.opendirSync = () => ({
    readSync() { reads++; return { name: `entry-${reads}` }; },
    closeSync() { closed = true; }
  });
  expect(() => journal({ fsImpl: disk }).capacitySnapshot()).toThrow();
  expect(reads).toBe(256 * 5 + 3);
  expect(closed).toBe(true);
});
test('capacity snapshot does not report room in an uncatalogued external store', () => {
  const stateDir = path.join(root, 'uncatalogued-state');
  fs.mkdirSync(stateDir, { mode: 0o700 });
  const file = `${'a'.repeat(32)}.json`;
  fs.writeFileSync(path.join(stateDir, file), '{}', { mode: 0o600 });
  expect(() => journal({ stateDir }).capacitySnapshot()).toThrow();
  expect(fs.readdirSync(stateDir)).toEqual([file]);
  expect(fs.readdirSync(common)).toEqual([]);
});
test('durable ordered lifecycle retains identity and releases only known terminal results', () => {
  const store = journal(), handle = begin(store);
  handle.intent(); handle.response({ number: 7 }); handle.verification({ mergedTree: pin.tree });
  handle.finish('verified', { mergedCommit: 'd'.repeat(40) }); handle.close();
  expect(store.read(handle.operationId)).toMatchObject({ outcome: 'verified', pin, acceptanceIdentity: { runId: 'run-1' } });
  expect(store.status()[0]).toMatchObject({ ownerLiveness: 'alive', authority: false });
  expect(begin(store).operationId).not.toBe(handle.operationId);
});
test('history allocation inspects only a released ordinary PR under its live lease', () => {
  const store = journal(), handle = store.begin('pr', pin, 7, 'request-1', accepted, { reviewId: 'review-1' });
  handle.intent(); handle.verification(); handle.finish('verified'); handle.close();
  let escapedInspector;
  const result = store.withSourceHistoryAllocation(({ inspectPr, operations }) => {
    expect(operations).toHaveLength(1);
    escapedInspector = inspectPr;
    return inspectPr(handle.operationId);
  });
  expect(result).toMatchObject({ operationId: handle.operationId, generation: 1,
    files: [`${handle.operationId}.locator`, `${handle.operationId}.cleanup`, `operations/${handle.operationId}.json`] });
  expect(() => escapedInspector(handle.operationId)).toThrow();
});
test('read-only candidate preview matches guarded inspection without creating a lock', () => {
  const store = journal(), handle = store.begin('pr', pin, 7, 'request-1', accepted, { reviewId: 'review-1' });
  handle.intent(); handle.verification(); handle.finish('verified'); handle.close();
  const registry = path.join(common, 'delivery-source-v1');
  const before = fs.readdirSync(registry).sort();
  const preview = store.inspectSourceHistoryCandidates(({ inspectPr, operations }) => {
    expect(operations).toHaveLength(1);
    return inspectPr(handle.operationId);
  });
  expect(preview).toMatchObject({ operationId: handle.operationId, files: expect.arrayContaining([
    `${handle.operationId}.locator`, `${handle.operationId}.cleanup`, `operations/${handle.operationId}.json`
  ]) });
  expect(fs.readdirSync(registry).sort()).toEqual(before);
  expect(fs.existsSync(path.join(registry, '.allocation'))).toBe(false);
  const guarded = store.withSourceHistoryAllocation(({ inspectPr }) => inspectPr(handle.operationId));
  expect(guarded).toEqual(preview);
});
test.each([
  ['merge', accepted, 'verified'],
  ['pr', { ...accepted, policy: 'admin' }, 'verified'],
  ['pr', { ...accepted, receiptId: 'receipt-only' }, 'verified']
])('history allocation refuses nonordinary candidate %s', (kind, acceptance, outcome) => {
  const store = journal(), handle = store.begin(kind, pin, 7, 'request-1', acceptance, { reviewId: 'review-1' });
  handle.intent(); handle.verification(); handle.finish(outcome); handle.close();
  expect(() => store.withSourceHistoryAllocation(({ inspectPr }) => inspectPr(handle.operationId))).toThrow();
  expect(() => store.inspectSourceHistoryCandidates(({ inspectPr }) => inspectPr(handle.operationId))).toThrow();
});
test('history preview fails closed for busy reservations, observations, and alternate stores', () => {
  const busy = journal(), pending = begin(busy);
  expect(() => busy.inspectSourceHistoryCandidates(() => null)).toThrow();
  pending.finish('rejected'); pending.close();

  const observed = journal(), handle = observed.begin('pr', pin, 7, 'request-1', accepted, {});
  handle.intent(); handle.supervisorObservation('terminated'); handle.verification(); handle.finish('verified'); handle.close();
  expect(() => observed.inspectSourceHistoryCandidates(({ inspectPr }) => inspectPr(handle.operationId))).toThrow();

  const external = path.join(root, 'external');
  const alternate = journal({ stateDir: external });
  const foreign = alternate.begin('pr', pin, 7, 'request-2', accepted, {});
  foreign.intent(); foreign.verification(); foreign.finish('verified'); foreign.close();
  expect(() => alternate.inspectSourceHistoryCandidates(({ inspectPr }) => inspectPr(foreign.operationId))).toThrow();
  const defaultStore = journal(), local = defaultStore.begin('merge', { ...pin, repo: 'owner/other' }, 8,
    'request-3', accepted, {});
  local.finish('rejected'); local.close();
  expect(() => defaultStore.inspectSourceHistoryCandidates(({ inspectPr }) => inspectPr(foreign.operationId))).toThrow();
});
test('history allocation refuses while a scope reservation is pending', () => {
  const store = journal(), handle = begin(store);
  expect(() => store.withSourceHistoryAllocation(() => null)).toThrow();
  handle.close();
});
test('sanitized failure diagnostics are accepted only on terminal phases', () => {
  const handle = begin(journal());
  handle.intent();
  handle.finish('unknown', { diagnosticVersion: 1, failureBoundary: 'effect',
    commandStop: 'timeout', commandClose: 'unconfirmed' });
  expect(journal().read(handle.operationId).phases.at(-1).data).toMatchObject({
    diagnosticVersion: 1, failureBoundary: 'effect', commandStop: 'timeout', commandClose: 'unconfirmed'
  });
  handle.close();
  const otherPin = { ...pin, repo: 'other/repo' };
  const nonterminal = journal().begin('merge', otherPin, 8, 'request-2', accepted, { reviewId: 'review-2' });
  nonterminal.intent();
  expect(() => nonterminal.response({ diagnosticVersion: 1, failureBoundary: 'effect' })).toThrow();
  nonterminal.close();
});
test.each([
  [{ failureBoundary: 'effect' }, 'missing diagnostic version'],
  [{ diagnosticVersion: 1, failureBoundary: 'effect', commandStop: 'timeout' }, 'missing close state'],
  [{ diagnosticVersion: 1, failureBoundary: 'effect', commandStop: 'timeout', commandClose: 'seen', commandExitCode: 256 }, 'invalid exit code'],
  [{ diagnosticVersion: 1, failureBoundary: 'effect', commandStop: 'timeout', commandClose: 'seen', commandSignal: 'PRIVATE' }, 'invalid signal'],
  [{ diagnosticVersion: 1, failureBoundary: 'private', commandStop: 'timeout', commandClose: 'unconfirmed' }, 'invalid boundary']
])('rejects malformed terminal diagnostic schema: %s', (data) => {
  const handle = begin(journal());
  handle.intent();
  expect(() => handle.finish('unknown', data)).toThrow();
  handle.close();
});
test.each([null, 'unknown'])('pending outcome %s blocks new IDs and alternate external stores', outcome => {
  const first = begin(journal()); first.intent();
  if (outcome) first.finish(outcome);
  first.close();
  expect(() => begin(journal({ stateDir: path.join(root, 'external') }))).toThrow();
  expect(() => begin(journal())).toThrow();
});
test('real linked worktrees use the same common coordination registry', () => {
  const repo = path.join(root, 'repo'), worktree = path.join(root, 'worktree');
  fs.mkdirSync(repo, { mode: 0o700 });
  const git = args => execFileSync('/usr/bin/git', args, { cwd: repo, stdio: 'pipe' });
  git(['init']); git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-m', 'fixture']);
  fs.chmodSync(path.join(repo, '.git'), 0o700);
  git(['worktree', 'add', '-b', 'other', worktree]);
  const first = begin(createSourceJournal({ cwd: repo })); first.intent(); first.close();
  expect(() => begin(createSourceJournal({ cwd: worktree, stateDir: path.join(root, 'external') }))).toThrow();
});
test.each(['symlink', 'hardlink', 'public', 'oversize', 'unknown-field', 'bad-phase'])('unsafe record %s refuses read', attack => {
  const store = journal(), handle = begin(store), file = filename(handle.operationId);
  if (attack === 'symlink') { fs.renameSync(file, `${file}.saved`); fs.symlinkSync(`${file}.saved`, file); }
  if (attack === 'hardlink') fs.linkSync(file, `${file}.linked`);
  if (attack === 'public') fs.chmodSync(file, 0o644);
  if (attack === 'oversize') fs.writeFileSync(file, ' '.repeat(32769));
  if (attack === 'unknown-field' || attack === 'bad-phase') {
    const record = JSON.parse(fs.readFileSync(file));
    if (attack === 'unknown-field') record.secret = 'forbidden';
    else record.phases.push({ phase: 'created', data: {} });
    fs.writeFileSync(file, JSON.stringify(record));
  }
  expect(() => store.read(handle.operationId)).toThrow();
});
test('canonical private store is required, with no permission repair', () => {
  const external = path.join(root, 'external'); fs.mkdirSync(external, { mode: 0o755 });
  expect(() => begin(journal({ stateDir: external }))).toThrow();
  expect(fs.statSync(external).mode & 0o777).toBe(0o755);
  const link = path.join(root, 'link'); fs.symlinkSync(common, link);
  expect(() => begin(journal({ commonDir: link }))).toThrow();
});
test('path attacks and raw metadata are rejected before writing', () => {
  expect(() => journal().read('../escape')).toThrow();
  expect(() => begin(journal({ operationId: '../escape' }))).toThrow();
  const handle = begin(journal());
  expect(() => handle.intent({ body: 'secret' })).toThrow();
  expect(() => handle.response()).toThrow();
});
test.each(['intent', 'response', 'finish'])('fsync fault during %s poisons handle and retains lock', phase => {
  let fault = false;
  const disk = Object.create(fs);
  disk.fsyncSync = fd => { if (fault) throw new Error('injected durability failure'); return fs.fsyncSync(fd); };
  const store = journal({ fsImpl: disk }), handle = begin(store);
  if (phase !== 'intent') handle.intent();
  if (phase === 'finish') handle.response();
  fault = true;
  expect(() => phase === 'finish' ? handle.finish('verified') : handle[phase]()).toThrow();
  fault = false;
  expect(() => handle.close()).toThrow();
  expect(() => begin(journal())).toThrow();
});
test('post-rename directory fsync fault leaves durable uncertainty, never releases', () => {
  let fault = false;
  const disk = Object.create(fs);
  disk.fsyncSync = fd => {
    if (fault && fs.fstatSync(fd).isDirectory()) throw new Error('directory sync fault');
    return fs.fsyncSync(fd);
  };
  const store = journal({ fsImpl: disk }), handle = begin(store); handle.intent();
  fault = true; expect(() => handle.response({ number: 7 })).toThrow(); fault = false;
  expect(store.read(handle.operationId).phases.at(-1).phase).toBe('response');
  expect(() => handle.finish('verified')).toThrow();
  expect(() => begin(journal())).toThrow();
});
test.each(['ticks', 'boot', 'unreadable'])('owner %s mismatch never steals or permits worker writes', field => {
  const disk = Object.create(fs); let changed = false;
  disk.readFileSync = (file, ...args) => {
    if (changed && String(file).startsWith('/proc/')) {
      if (field === 'unreadable') throw new Error('unreadable');
      if (field === 'boot' && file.endsWith('boot_id')) return 'different-boot';
      if (field === 'ticks' && file.endsWith('/stat')) {
        const raw = fs.readFileSync(file, ...args), split = raw.lastIndexOf(')') + 2;
        const fields = raw.slice(split).split(' '); fields[19] = '0'; return raw.slice(0, split) + fields.join(' ');
      }
    }
    return fs.readFileSync(file, ...args);
  };
  const store = journal({ fsImpl: disk }), handle = begin(store); changed = true;
  expect(() => handle.intent()).toThrow();
  expect(store.status()[0].ownerLiveness).toBe(field === 'unreadable' ? 'unknown' : 'different-owner');
  expect(() => begin(journal())).toThrow();
});
test('tampered lock token fails closed and supervisor observations never replace operation', () => {
  const store = journal(), handle = begin(store), before = fs.readFileSync(filename(handle.operationId));
  handle.supervisorObservation('cancelled'); expect(fs.readFileSync(filename(handle.operationId))).toEqual(before);
  const registry = path.join(common, 'delivery-source-v1');
  const lock = path.join(registry, fs.readdirSync(registry).find(name => name.endsWith('.lock')), 'owner.json');
  const value = JSON.parse(fs.readFileSync(lock)); value.owner.token = '0'.repeat(32); fs.writeFileSync(lock, JSON.stringify(value));
  expect(() => handle.intent()).toThrow();
});
test('record exhaustion fails closed without pruning', () => {
  const store = journal(), handle = begin(store); handle.finish('rejected'); handle.close();
  const directory = path.dirname(filename(handle.operationId));
  for (let index = 0; index < 255; index++) fs.writeFileSync(path.join(directory, `${index.toString(16).padStart(32, '0')}.json`), '{}', { mode: 0o600 });
  expect(() => begin(store)).toThrow(); expect(fs.readdirSync(directory)).toHaveLength(256);
});
test('durability failure before intent prevents the invocation boundary', () => {
  const disk = Object.create(fs); let fault = false;
  disk.fsyncSync = fd => { if (fault) throw new Error('fsync failure'); return fs.fsyncSync(fd); };
  const handle = begin(journal({ fsImpl: disk })), effect = jest.fn();
  fault = true;
  expect(() => { handle.intent(); effect(); }).toThrow();
  expect(effect).not.toHaveBeenCalled();
});
test.each(['incomplete-lock', 'unknown-entry', 'public-lock', 'registry-cap'])('unsafe registry %s refuses even another base', attack => {
  const store = journal(), handle = begin(store); handle.intent(); handle.close();
  const registry = path.join(common, 'delivery-source-v1');
  const lock = path.join(registry, fs.readdirSync(registry).find(name => name.endsWith('.lock')));
  if (attack === 'incomplete-lock') fs.unlinkSync(path.join(lock, 'owner.json'));
  if (attack === 'unknown-entry') fs.writeFileSync(path.join(registry, 'surprise'), '{}', { mode: 0o600 });
  if (attack === 'public-lock') fs.chmodSync(lock, 0o755);
  if (attack === 'registry-cap') {
    for (let index = 0; index < 510; index++) fs.writeFileSync(path.join(registry, `extra-${index}`), '{}', { mode: 0o600 });
  }
  expect(() => store.begin('merge', { ...pin, base: 'other' }, 7, 'new-request', accepted)).toThrow();
});
test('wrong record uid refuses read without repairing ownership', () => {
  const store = journal(), handle = begin(store), disk = Object.create(fs);
  disk.lstatSync = file => {
    const stat = fs.lstatSync(file);
    if (file === filename(handle.operationId)) Object.defineProperty(stat, 'uid', { value: process.getuid() + 1 });
    return stat;
  };
  expect(() => journal({ fsImpl: disk }).read(handle.operationId)).toThrow();
});
test('closed external record remains indexed and readable from a fresh default journal', () => {
  const external = path.join(root, 'external'), store = journal({ stateDir: external });
  const handle = begin(store); handle.intent(); handle.finish('verified');
  expect(handle.close()).toMatchObject({ outcome: 'verified', lockState: 'released', cleanupUncertain: false });
  const fresh = journal();
  expect(fresh.read(handle.operationId)).toMatchObject({ outcome: 'verified', pin });
  expect(fresh.status()).toEqual([expect.objectContaining({ operationId: handle.operationId, cleanupState: 'released' })]);
  expect(() => begin(journal({ operationId: handle.operationId, stateDir: path.join(root, 'another') }))).toThrow();
});
test.each(['stateDir', 'operationId', 'requestIdentity'])('locator %s tampering rejects lookup without fallback', field => {
  const handle = begin(journal()), registry = path.join(common, 'delivery-source-v1');
  const file = path.join(registry, `${handle.operationId}.locator`, 'binding.json');
  const binding = JSON.parse(fs.readFileSync(file));
  if (field === 'stateDir') {
    binding.stateDir = path.join(root, 'replacement'); fs.mkdirSync(binding.stateDir, { mode: 0o700 });
    fs.copyFileSync(filename(handle.operationId), path.join(binding.stateDir, `${handle.operationId}.json`));
  } else binding[field] = field === 'operationId' ? '0'.repeat(32) : 'different-request';
  fs.writeFileSync(file, JSON.stringify(binding));
  expect(() => journal().read(handle.operationId)).toThrow();
  expect(() => journal().read('e'.repeat(32))).toThrow();
});
test.each(['relative', 'normalized', 'symlink', 'writable-parent', 'foreign-parent'])('external %s paths fail closed', attack => {
  let target = path.join(root, 'parent', 'private');
  fs.mkdirSync(path.dirname(target), { mode: 0o700 }); fs.mkdirSync(target, { mode: 0o700 });
  const disk = Object.create(fs);
  if (attack === 'relative') target = 'relative-store';
  if (attack === 'normalized') target = `${root}/parent/../parent/private`;
  if (attack === 'symlink') { const link = path.join(root, 'alias'); fs.symlinkSync(path.dirname(target), link); target = path.join(link, 'private'); }
  if (attack === 'writable-parent') fs.chmodSync(path.dirname(target), 0o770);
  if (attack === 'foreign-parent') disk.lstatSync = file => {
    const stat = fs.lstatSync(file);
    if (file === path.dirname(target)) Object.defineProperty(stat, 'uid', { value: process.getuid() + 1 });
    return stat;
  };
  expect(() => begin(journal({ stateDir: target, fsImpl: disk }))).toThrow();
});
test('replacement directory between record open and read is rejected by inode checks', () => {
  const handle = begin(journal()), file = filename(handle.operationId), directory = path.dirname(file);
  const disk = Object.create(fs); let replaced = false;
  disk.openSync = (target, ...args) => {
    const fd = fs.openSync(target, ...args);
    if (target === file && !replaced) {
      replaced = true; fs.renameSync(directory, `${directory}.old`); fs.mkdirSync(directory, { mode: 0o700 });
      fs.copyFileSync(path.join(`${directory}.old`, path.basename(file)), file);
    }
    return fd;
  };
  expect(() => journal({ fsImpl: disk }).read(handle.operationId)).toThrow();
});
test('locator pins storage inode across fresh instances, not merely its path', () => {
  const external = path.join(root, 'external'), handle = begin(journal({ stateDir: external }));
  fs.renameSync(external, `${external}.old`); fs.mkdirSync(external, { mode: 0o700 });
  fs.copyFileSync(path.join(`${external}.old`, `${handle.operationId}.json`), path.join(external, `${handle.operationId}.json`));
  expect(() => journal().read(handle.operationId)).toThrow();
  expect(() => journal().status()).toThrow();
});
test('total indexed capacity is bounded across alternate stores', () => {
  const first = begin(journal()); first.finish('rejected'); first.close();
  const registry = path.join(common, 'delivery-source-v1');
  const template = JSON.parse(fs.readFileSync(path.join(registry, `${first.operationId}.locator`, 'binding.json')));
  const record = journal().read(first.operationId);
  const stores = [path.join(root, 'external-one'), path.join(root, 'external-two')];
  stores.forEach(file => fs.mkdirSync(file, { mode: 0o700 }));
  for (let index = 0; index < 255; index++) {
    const operationId = index.toString(16).padStart(32, '0');
    const binding = { ...template, operationId, stateDir: stores[index % 2] };
    const storeStat = fs.lstatSync(binding.stateDir);
    binding.storageIdentity = { device: storeStat.dev, inode: storeStat.ino };
    const bindingDigest = crypto.createHash('sha256').update(JSON.stringify(binding)).digest('hex');
    const dir = path.join(registry, `${operationId}.locator`); fs.mkdirSync(dir, { mode: 0o700 });
    fs.writeFileSync(path.join(dir, 'binding.json'), JSON.stringify(binding), { mode: 0o600 });
    fs.writeFileSync(path.join(binding.stateDir, `${operationId}.json`), JSON.stringify({ ...record, operationId, bindingDigest }), { mode: 0o600 });
  }
  expect(journal().status()).toHaveLength(256);
  expect(journal().capacitySnapshot()).toMatchObject({ limit: 256, operations: 256 });
  expect(() => begin(journal({ stateDir: path.join(root, 'third-store') }))).toThrow();
  expect(fs.readdirSync(registry).filter(name => name.endsWith('.locator'))).toHaveLength(256);
});
test('push demand is checked at the independent operation threshold without partial allocation', () => {
  const first = begin(journal()); first.finish('rejected'); first.close();
  const registry = path.join(common, 'delivery-source-v1');
  const template = JSON.parse(fs.readFileSync(path.join(registry, `${first.operationId}.locator`, 'binding.json')));
  const record = journal().read(first.operationId), external = path.join(root, 'external');
  fs.mkdirSync(external, { mode: 0o700 });
  for (let index = 0; index < 247; index++) {
    const operationId = index.toString(16).padStart(32, '0'), binding = { ...template, operationId, stateDir: external };
    const stat = fs.lstatSync(external);
    binding.storageIdentity = { device: stat.dev, inode: stat.ino };
    const bindingDigest = crypto.createHash('sha256').update(JSON.stringify(binding)).digest('hex');
    const dir = path.join(registry, `${operationId}.locator`); fs.mkdirSync(dir, { mode: 0o700 });
    fs.writeFileSync(path.join(dir, 'binding.json'), JSON.stringify(binding), { mode: 0o600 });
    fs.writeFileSync(path.join(external, `${operationId}.json`),
      JSON.stringify({ ...record, operationId, bindingDigest }), { mode: 0o600 });
  }
  expect(journal().capacitySnapshot()).toMatchObject({ operations: 248, pending: 0 });
  const atThreshold = journal().begin('push', { ...pin }, null, 'at-threshold', accepted, {});
  atThreshold.finish('rejected');
  expect(atThreshold.close().lockState).toBe('released');
  expect(journal().capacitySnapshot()).toMatchObject({ operations: 249, pending: 0 });
  const locatorsBefore = fs.readdirSync(registry).filter(name => name.endsWith('.locator')).length;
  expect(() => journal().begin('push', { ...pin }, null, 'request-1', accepted, {})).toThrow();
  expect(fs.readdirSync(registry).filter(name => name.endsWith('.locator')).length).toBe(locatorsBefore);
});
test.each(['unlink-before', 'unlink-after', 'lock-fsync', 'rmdir-before', 'rmdir-after', 'registry-fsync'])('close %s failure preserves verified outcome and uncertainty', fault => {
  const disk = Object.create(fs); let closing = false, lock;
  disk.unlinkSync = file => {
    if (closing && file.endsWith('/owner.json') && fault === 'unlink-before') throw new Error('fault');
    fs.unlinkSync(file);
    if (closing && file.endsWith('/owner.json') && fault === 'unlink-after') throw new Error('fault');
  };
  disk.rmdirSync = file => {
    if (closing && file === lock && fault === 'rmdir-before') throw new Error('fault');
    fs.rmdirSync(file);
    if (closing && file === lock && fault === 'rmdir-after') throw new Error('fault');
  };
  disk.fsyncSync = fd => {
    const file = fs.readlinkSync(`/proc/self/fd/${fd}`);
    if (closing && fault === 'lock-fsync' && file === lock) throw new Error('fault');
    if (closing && fault === 'registry-fsync' && file === path.dirname(lock) && !fs.existsSync(lock)) throw new Error('fault');
    fs.fsyncSync(fd);
  };
  const store = journal({ fsImpl: disk }), handle = begin(store); handle.intent(); handle.finish('verified');
  const registry = path.join(common, 'delivery-source-v1'); lock = path.join(registry, fs.readdirSync(registry).find(name => name.endsWith('.lock')));
  closing = true;
  expect(handle.close()).toMatchObject({ outcome: 'verified', lockState: 'uncertain', cleanupUncertain: true });
  expect(journal().read(handle.operationId).outcome).toBe('verified');
  expect(journal().status()[0]).toMatchObject({ outcome: 'verified', cleanupState: 'started', cleanupUncertain: true });
  expect(() => handle.close()).toThrow(); expect(() => handle.supervisorObservation('terminated')).toThrow();
  if (fs.existsSync(lock)) {
    expect(() => begin(journal())).toThrow();
  } else {
    expect(['rmdir-after', 'registry-fsync']).toContain(fault);
  }
});
test.each([{}, { ...accepted, candidateTree: 'd'.repeat(40) }, { ...accepted, comparisonBase: 'd'.repeat(40) },
  { ...accepted, runId: undefined }, { ...accepted, fingerprint: undefined }])('missing or mismatched acceptance refuses before intent', acceptance => {
  expect(() => journal().begin('merge', pin, 7, 'request', acceptance)).toThrow();
  expect(fs.readdirSync(common)).toEqual([]);
});
test('observation capacity is global and refuses without pruning or changing the worker record', () => {
  const store = journal(), handle = begin(store), record = store.read(handle.operationId);
  const registry = path.join(common, 'delivery-source-v1');
  for (let index = 0; index < 256; index++) {
    fs.writeFileSync(path.join(registry, `${handle.operationId}-${index.toString(16).padStart(32, '0')}.observation`),
      JSON.stringify({ version: 1, operationId: handle.operationId, event: 'termination-unknown', owner: record.owner }), { mode: 0o600 });
  }
  expect(() => handle.supervisorObservation('cancelled')).toThrow();
  expect(store.read(handle.operationId)).toEqual(record);
  expect(fs.readdirSync(registry).filter(name => name.endsWith('.observation'))).toHaveLength(256);
});
test('store replacement during an intent write refuses the effect boundary', () => {
  const disk = Object.create(fs); let replace = false;
  disk.renameSync = (source, destination) => {
    if (replace && destination.endsWith('.json') && path.dirname(destination).endsWith('/operations')) {
      replace = false;
      const directory = path.dirname(destination);
      fs.renameSync(directory, `${directory}.old`); fs.mkdirSync(directory, { mode: 0o700 });
      fs.copyFileSync(path.join(`${directory}.old`, path.basename(destination)), destination);
    }
    fs.renameSync(source, destination);
  };
  const handle = begin(journal({ fsImpl: disk })), effect = jest.fn(); replace = true;
  expect(() => { handle.intent(); effect(); }).toThrow(); expect(effect).not.toHaveBeenCalled();
  expect(() => handle.finish('rejected')).toThrow();
});
