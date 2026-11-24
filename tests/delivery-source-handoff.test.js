'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { createSourceJournal } = require('../scripts/delivery/source-journal');
const { reconcileSourceOperation } = require('../scripts/delivery/source-reconcile');

const oldPin = { repo: 'owner/repo', head: 'a'.repeat(40), tree: 'b'.repeat(40), branch: 'old-feature', base: 'master', baseOid: 'c'.repeat(40) };
const merged = 'd'.repeat(40);
const nextPin = { ...oldPin, head: 'e'.repeat(40), tree: 'f'.repeat(40), branch: 'new-feature', baseOid: '1'.repeat(40) };
const nextId = '2'.repeat(32);
const accepted = pin => ({ runId: 'fresh-run', fingerprint: 'fresh-fingerprint', candidateTree: pin.tree, comparisonBase: pin.baseOid });
const pull = { number: 7, merged: true, merge_commit_sha: merged,
  head: { sha: oldPin.head, ref: oldPin.branch, repo: { full_name: oldPin.repo } },
  base: { sha: nextPin.baseOid, ref: oldPin.base, repo: { full_name: oldPin.repo } } };
const commit = { sha: merged, tree: { sha: oldPin.tree }, parents: [{ sha: oldPin.baseOid }] };
const remote = jest.fn(async ({ method, endpoint }) => {
  expect(method).toBe('GET');
  if (endpoint.endsWith('/pulls/7')) return pull;
  if (endpoint.endsWith(`/git/commits/${merged}`)) return commit;
  throw new Error('Unexpected GET.');
});
const authorize = jest.fn(async ({ operation }) => ({ authorized: true, operationId: operation.operationId,
  requestIdentity: operation.requestIdentity, runId: operation.acceptanceIdentity.runId, fingerprint: operation.acceptanceIdentity.fingerprint }));
const termination = old => ({ version: 1, operationId: old.operationId, owner: old.owner, ownerState: 'terminated',
  registryId: '3'.repeat(32), registryDigest: '4'.repeat(64), registryComplete: true, groupsChecked: true,
  groups: [{ registrationId: '5'.repeat(32), role: 'worker', identity: old.owner, pgid: old.owner.pid,
    termination: 'terminated', membersChecked: true }] });
let root, registry, old, oldFile, oldBytes, reservationFile;
const journal = options => createSourceJournal({ commonDir: root, ...options });
function seed({ kind = 'merge', live = false, intent = true } = {}) {
  const disk = Object.create(fs);
  if (!live) disk.readFileSync = (file, ...args) => {
    const result = fs.readFileSync(file, ...args);
    if (file !== `/proc/${process.pid}/stat`) return result;
    const index = result.lastIndexOf(')') + 2, fields = result.slice(index).split(' ');
    fields[19] = '0'; // Simulated original owner whose PID has since been reused.
    return result.slice(0, index) + fields.join(' ');
  };
  const worker = journal({ fsImpl: disk }), handle = worker.begin(kind, oldPin, 7, 'old-request', accepted(oldPin));
  if (intent) { handle.intent(); handle.finish('unknown'); }
  handle.close(); old = worker.read(handle.operationId);
  oldFile = path.join(registry, 'operations', `${old.operationId}.json`); oldBytes = fs.readFileSync(oldFile);
  reservationFile = path.join(registry, fs.readdirSync(registry).find(name => name.endsWith('.lock')), 'owner.json');
  return old;
}
const request = overrides => ({ afterOperation: old.operationId, expectedGeneration: old.generation,
  kind: 'merge', pin: nextPin, number: 8, requestIdentity: 'new-request', acceptanceIdentity: accepted(nextPin),
  reviewIdentity: { reviewId: 'fresh-review' }, authorize,
  verifyTermination: jest.fn(async record => termination(record)), readRemote: remote, ...overrides });
const admission = (overrides, options) => journal({ operationId: nextId, ...options }).beginAfter(request(overrides));
const reservation = () => JSON.parse(fs.readFileSync(reservationFile));
const assertOld = () => expect(fs.readFileSync(oldFile)).toEqual(oldBytes);

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'source-handoff-')); registry = path.join(root, 'delivery-source-v1');
  remote.mockClear(); authorize.mockClear(); seed();
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

test('explicit successor atomically owns generation 2, but needs fresh authorization and its own durable intent', async () => {
  const calls = [], verifyTermination = jest.fn(async record => {
    expect(Object.isFrozen(record)).toBe(true); expect(Object.isFrozen(record.owner)).toBe(true);
    expect(() => { record.pin.head = merged; }).toThrow();
    calls.push('terminated'); return termination(record);
  });
  const fresh = jest.fn(async context => { calls.push(context.phase); return authorize(context); });
  const store = journal({ operationId: nextId }), handle = await store.beginAfter(request({ authorize: fresh, verifyTermination }));
  expect(calls).toEqual(['before-guard', 'terminated', 'under-guard']);
  expect(reservation()).toMatchObject({ operationId: nextId, generation: 2, bindingDigest: handle.read().bindingDigest });
  expect(handle.read().phases.map(phase => phase.phase)).toEqual(['created', 'authorized']);
  expect(store.readHandoff(nextId)).toMatchObject({ predecessorId: old.operationId, successorId: nextId,
    previousGeneration: 1, generation: 2, positiveProof: { mergedCommit: merged, mergedTree: oldPin.tree, parent: oldPin.baseOid } });
  expect(remote).toHaveBeenCalledTimes(2); expect(verifyTermination).toHaveBeenCalledTimes(1);
  const effect = jest.fn(); await handle.intent(); effect();
  expect(calls.at(-1)).toBe('before-intent'); expect(effect).toHaveBeenCalledTimes(1);
  expect(handle.read().acceptanceIdentity.comparisonBase).toBe(nextPin.baseOid);
  expect(store.status().find(record => record.operationId === old.operationId).coordinationState).toBe('historical-or-prepared');
  expect(store.status().find(record => record.operationId === nextId).coordinationState).toBe('current');
  assertOld();
});

test('only one reservation replacement occurs, after durable successor and handoff and without a deletion gap', async () => {
  const disk = Object.create(fs), replacements = [];
  disk.renameSync = (source, target) => {
    if (target === reservationFile) {
      replacements.push({ target, previousOwner: reservation().operationId,
        successorPhase: journal().read(nextId).phases.at(-1).phase,
        predecessorId: journal().readHandoff(nextId).predecessorId });
    }
    fs.renameSync(source, target);
  };
  disk.unlinkSync = file => { if (file === reservationFile) throw new Error('Reservation deletion forbidden.'); return fs.unlinkSync(file); };
  disk.rmdirSync = file => { if (file === path.dirname(reservationFile)) throw new Error('Reservation directory deletion forbidden.'); return fs.rmdirSync(file); };
  await admission({}, { fsImpl: disk });
  expect(replacements).toEqual([{ target: reservationFile, previousOwner: old.operationId,
    successorPhase: 'authorized', predecessorId: old.operationId }]);
  expect(reservation().operationId).toBe(nextId); assertOld();
});

test.each(['omitted', 'wrong', 'stale-generation', 'wrong-base', 'base-alias', 'duplicate-id', 'unknown-id'])('%s predecessor/admission refuses without consuming the reservation', async variant => {
  const input = request(); let operationId = nextId;
  if (variant === 'omitted') delete input.afterOperation;
  if (variant === 'wrong' || variant === 'unknown-id') input.afterOperation = '6'.repeat(32);
  if (variant === 'stale-generation') input.expectedGeneration++;
  if (variant === 'wrong-base') input.pin = { ...nextPin, base: 'another-base' };
  if (variant === 'base-alias') input.pin = { ...nextPin, base: 'refs/heads/master' };
  if (variant === 'duplicate-id') operationId = old.operationId;
  await expect(journal({ operationId }).beginAfter(input)).rejects.toThrow();
  expect(reservation()).toMatchObject({ operationId: old.operationId, generation: 1 }); assertOld();
});

test('normal begin cannot bypass a pending scope with another branch, repo casing, ID or external store', () => {
  for (const pin of [nextPin, { ...nextPin, repo: 'OWNER/REPO' }]) {
    expect(() => journal({ stateDir: path.join(root, 'other-store') }).begin('push', pin, null, 'new-request', accepted(pin))).toThrow();
  }
  expect(reservation().operationId).toBe(old.operationId); assertOld();
});

test('alternate-store explicit successor remains discoverable and handoff reuse cannot displace it', async () => {
  const external = path.join(root, 'external'); await admission({}, { stateDir: external });
  expect(journal().read(nextId).generation).toBe(2); expect(reservation().stateDir).toBe(external);
  await expect(admission()).rejects.toThrow();
  await expect(journal({ operationId: '7'.repeat(32) }).beginAfter(request())).rejects.toThrow();
  expect(reservation().operationId).toBe(nextId); assertOld();
});

test('valid orphan preparation is inert; only a separately authorized successor can transfer the old generation', async () => {
  const controller = new AbortController(), disk = Object.create(fs);
  disk.renameSync = (source, target) => {
    fs.renameSync(source, target);
    if (target.endsWith(`${nextId}.handoff/binding.json`)) controller.abort();
  };
  await expect(admission({ signal: controller.signal }, { fsImpl: disk })).rejects.toThrow();
  expect(reservation().operationId).toBe(old.operationId);
  expect(journal().read(nextId).phases.some(phase => phase.phase === 'intent')).toBe(false);
  expect(journal().status().find(record => record.operationId === nextId)).toMatchObject({ coordinationState: 'historical-or-prepared', authority: false });
  const successor = await journal({ operationId: '8'.repeat(32) }).beginAfter(request());
  expect(reservation()).toMatchObject({ operationId: successor.operationId, generation: 2 });
  expect(journal().readHandoff(nextId).successorId).toBe(nextId); assertOld();
});

test.each(['intent', 'settled'])('stale reservation cannot transfer past a higher generation with %s evidence', async phase => {
  const stale = fs.readFileSync(reservationFile);
  const existing = await admission();
  await existing.intent();
  if (phase === 'settled') {
    existing.verification(); existing.finish('verified'); existing.close();
  }
  const progressed = fs.readFileSync(path.join(registry, 'operations', `${nextId}.json`));
  // Model contradictory retained metadata in this disposable fixture, without running any remote effect.
  fs.mkdirSync(path.dirname(reservationFile), { recursive: true, mode: 0o700 });
  fs.writeFileSync(reservationFile, stale, { mode: 0o600 });
  remote.mockClear();
  const verifyTermination = jest.fn(async record => termination(record)), replacementId = '8'.repeat(32);
  await expect(journal({ operationId: replacementId }).beginAfter(request({ verifyTermination }))).rejects.toThrow();
  expect(verifyTermination).not.toHaveBeenCalled();
  expect(remote).not.toHaveBeenCalled();
  expect(fs.readFileSync(reservationFile)).toEqual(stale);
  expect(fs.readFileSync(path.join(registry, 'operations', `${nextId}.json`))).toEqual(progressed);
  expect(() => journal().read(replacementId)).toThrow();
  assertOld();
});

test('completed successor does not make its immutable handoff ID reusable', async () => {
  const handle = await admission(); handle.finish('rejected'); handle.close();
  await expect(admission()).rejects.toThrow();
  expect(() => journal({ operationId: nextId }).begin('merge', nextPin, 8, 'another-request', accepted(nextPin))).toThrow();
  expect(journal().readHandoff(nextId).predecessorId).toBe(old.operationId); assertOld();
});

test('all admissions honor the same guard while fresh proof is in flight', async () => {
  let enter, release;
  const entered = new Promise(resolve => { enter = resolve; }), waiting = new Promise(resolve => { release = resolve; });
  const first = admission({ verifyTermination: async record => { enter(); await waiting; return termination(record); } });
  await entered;
  await expect(journal({ operationId: '8'.repeat(32), stateDir: path.join(root, 'external') }).beginAfter(request())).rejects.toThrow();
  expect(() => journal().begin('push', nextPin, null, 'concurrent', accepted(nextPin))).toThrow();
  expect(reservation().operationId).toBe(old.operationId);
  release(); await first; expect(reservation().operationId).toBe(nextId); assertOld();
});

test.each(['push', 'pr', 'no-intent'])('%s predecessor is ineligible even with a purported proof', async variant => {
  fs.rmSync(registry, { recursive: true }); seed(variant === 'no-intent' ? { intent: false } : { kind: variant });
  const proof = jest.fn(async record => termination(record));
  await expect(admission({ verifyTermination: proof })).rejects.toThrow();
  expect(remote).not.toHaveBeenCalled(); expect(proof).not.toHaveBeenCalled(); assertOld();
});

test('live original owner is refused even if a trusted verifier would return terminated', async () => {
  fs.rmSync(registry, { recursive: true }); seed({ live: true });
  const verifier = jest.fn(async record => termination(record));
  await expect(admission({ verifyTermination: verifier })).rejects.toThrow();
  expect(verifier).not.toHaveBeenCalled(); expect(reservation().operationId).toBe(old.operationId); assertOld();
});

test('exited real worker still needs complete registered-group proof', async () => {
  fs.rmSync(registry, { recursive: true });
  const source = require.resolve('../scripts/delivery/source-journal');
  const result = execFileSync(process.execPath, ['-e', `
    const j = require(${JSON.stringify(source)}).createSourceJournal({commonDir:${JSON.stringify(root)}});
    const h = j.begin('merge', ${JSON.stringify(oldPin)}, 7, 'child-request', ${JSON.stringify(accepted(oldPin))});
    h.intent(); h.finish('unknown'); h.close(); process.stdout.write(h.operationId);
  `], { encoding: 'utf8' });
  old = journal().read(result); oldFile = path.join(registry, 'operations', `${result}.json`); oldBytes = fs.readFileSync(oldFile);
  reservationFile = path.join(registry, fs.readdirSync(registry).find(name => name.endsWith('.lock')), 'owner.json');
  await expect(admission({ verifyTermination: async record => ({ ...termination(record), groupsChecked: false }) })).rejects.toThrow();
  await admission(); expect(reservation().operationId).toBe(nextId); assertOld();
});

test.each(['boolean', 'empty-groups', 'incomplete', 'unchecked', 'live-child', 'unknown-child', 'wrong-owner', 'wrong-token', 'duplicate-group', 'unbounded'])('%s termination evidence refuses despite PID reuse', async variant => {
  await expect(admission({ verifyTermination: async record => {
    const evidence = termination(record);
    if (variant === 'boolean') return true;
    if (variant === 'empty-groups') evidence.groups = [];
    if (variant === 'incomplete') evidence.registryComplete = false;
    if (variant === 'unchecked') evidence.groupsChecked = false;
    if (variant === 'live-child' || variant === 'unknown-child') evidence.groups.push({ ...evidence.groups[0],
      registrationId: '9'.repeat(32), role: 'registered', termination: variant === 'live-child' ? 'alive' : 'unknown' });
    if (variant === 'wrong-owner') evidence.owner = { ...record.owner, ticks: '99' };
    if (variant === 'wrong-token') evidence.groups[0].identity = { ...record.owner, token: '0'.repeat(32) };
    if (variant === 'duplicate-group') evidence.groups.push(evidence.groups[0]);
    if (variant === 'unbounded') evidence.groups = Array(33).fill(evidence.groups[0]);
    return evidence;
  } })).rejects.toThrow();
  expect(reservation().operationId).toBe(old.operationId); assertOld();
});

test.each(['proc-unreadable', 'boot-unreadable'])('%s owner identity blocks rather than treating absence as termination', async variant => {
  const disk = Object.create(fs); let checking = false;
  disk.readFileSync = (file, ...args) => {
    if (checking && file === (variant === 'proc-unreadable' ? `/proc/${process.pid}/stat` : '/proc/sys/kernel/random/boot_id'))
      throw Object.assign(new Error('unreadable'), { code: 'EACCES' });
    return fs.readFileSync(file, ...args);
  };
  await expect(admission({ authorize: async context => { checking = true; return authorize(context); } }, { fsImpl: disk })).rejects.toThrow();
  expect(reservation().operationId).toBe(old.operationId); assertOld();
});

test.each(['403', '404', 'unmerged', 'head', 'tree', 'parent', 'multiple-parents', 'commit-sha'])('fresh GET %s is not positive merge proof', async variant => {
  await expect(admission({ readRemote: async ({ method, endpoint }) => {
    expect(method).toBe('GET');
    if (variant === '403' || variant === '404') throw Object.assign(new Error('unavailable'), { status: Number(variant) });
    const alteredPull = JSON.parse(JSON.stringify(pull)), alteredCommit = JSON.parse(JSON.stringify(commit));
    if (variant === 'unmerged') alteredPull.merged = false;
    if (variant === 'head') alteredPull.head.sha = nextPin.head;
    if (variant === 'tree') alteredCommit.tree.sha = nextPin.tree;
    if (variant === 'parent') alteredCommit.parents[0].sha = nextPin.baseOid;
    if (variant === 'multiple-parents') alteredCommit.parents.push({ sha: nextPin.head });
    if (variant === 'commit-sha') alteredCommit.sha = nextPin.head;
    return endpoint.includes('/pulls/') ? alteredPull : alteredCommit;
  } })).rejects.toThrow();
  expect(reservation().operationId).toBe(old.operationId); assertOld();
});

test.each(['before-guard', 'under-guard'])('authorization refusal at %s does not consume predecessor', async phase => {
  await expect(admission({ authorize: async context => {
    if (context.phase === phase) throw new Error('fresh authorization refused'); return authorize(context);
  } })).rejects.toThrow();
  expect(reservation().operationId).toBe(old.operationId); assertOld();
});

test.each(['boolean', 'wrong-request', 'wrong-receipt', 'missing-callback', 'stale-acceptance'])('%s cannot supply fresh successor authorization', async variant => {
  const input = request({ authorize: async context => {
    if (variant === 'boolean') return true;
    const proof = await authorize(context);
    if (variant === 'wrong-request') proof.requestIdentity = 'different-request';
    if (variant === 'wrong-receipt') proof.runId = 'old-run';
    return proof;
  } });
  if (variant === 'missing-callback') delete input.authorize;
  if (variant === 'stale-acceptance') input.acceptanceIdentity = accepted(oldPin);
  await expect(journal({ operationId: nextId }).beginAfter(input)).rejects.toThrow();
  expect(reservation().operationId).toBe(old.operationId); assertOld();
});

test.each(['before-guard', 'under-guard', 'before-transfer'])('cancellation at %s does not consume predecessor', async phase => {
  const controller = new AbortController(), disk = Object.create(fs);
  disk.renameSync = (source, target) => {
    fs.renameSync(source, target);
    if (phase === 'before-transfer' && target.endsWith(`${nextId}.handoff/binding.json`)) controller.abort();
  };
  await expect(admission({ signal: controller.signal, authorize: async context => {
    const proof = await authorize(context); if (context.phase === phase) controller.abort(); return proof;
  } }, { fsImpl: disk })).rejects.toThrow();
  expect(reservation().operationId).toBe(old.operationId); assertOld();
});

test.each(['authorization', 'cancellation'])('post-transfer %s failure closes only the new pre-effect record', async variant => {
  const controller = new AbortController(), fresh = jest.fn(async context => {
    if (context.phase === 'before-intent' && variant === 'authorization') throw new Error('expired fresh receipt');
    return authorize(context);
  });
  const handle = await admission({ authorize: fresh, signal: controller.signal });
  if (variant === 'cancellation') controller.abort();
  const effect = jest.fn(); await expect((async () => { await handle.intent(); effect(); })()).rejects.toThrow();
  expect(effect).not.toHaveBeenCalled(); expect(journal().read(nextId)).toMatchObject({ outcome: 'rejected' });
  expect(journal().read(nextId).phases.some(phase => phase.phase === 'intent')).toBe(false);
  expect(fs.existsSync(reservationFile)).toBe(false); expect(journal().readHandoff(nextId).predecessorId).toBe(old.operationId); assertOld();
});

test('mutable caller request cannot substitute its predecessor or trusted callbacks across awaits', async () => {
  const input = request();
  input.authorize = async context => {
    input.afterOperation = '0'.repeat(32); input.expectedGeneration = 999;
    input.readRemote = async () => { throw new Error('substituted reader'); };
    input.verifyTermination = async () => true;
    return authorize(context);
  };
  const handle = await journal({ operationId: nextId }).beginAfter(input);
  await handle.intent(); expect(reservation().operationId).toBe(nextId); assertOld();
});

test('predecessor locator is revalidated after trusted callbacks and fresh GETs', async () => {
  const file = path.join(registry, `${old.operationId}.locator`, 'binding.json');
  await expect(admission({ authorize: async context => {
    if (context.phase === 'under-guard') {
      const value = JSON.parse(fs.readFileSync(file)); value.requestIdentity = 'tampered'; fs.writeFileSync(file, JSON.stringify(value));
    }
    return authorize(context);
  } })).rejects.toThrow();
  expect(reservation().operationId).toBe(old.operationId); assertOld();
});

test.each(['predecessorRecordDigest', 'generation', 'positiveProof', 'unknown-field'])('immutable handoff %s tampering refuses historical evidence reads', async field => {
  await admission();
  const file = path.join(registry, `${nextId}.handoff`, 'binding.json'), value = JSON.parse(fs.readFileSync(file));
  if (field === 'positiveProof') value.positiveProof.parent = nextPin.baseOid;
  else if (field === 'generation') value.generation++;
  else value[field] = 'tampered';
  fs.writeFileSync(file, JSON.stringify(value));
  expect(() => journal().readHandoff(nextId)).toThrow(); assertOld();
});

test('historical reads, handoff reads and reconciliation remain zero-write before and after transfer', async () => {
  const disk = Object.create(fs), methods = ['mkdirSync', 'rmdirSync', 'unlinkSync', 'renameSync', 'fsyncSync', 'writeSync', 'writeFileSync', 'chmodSync'];
  methods.forEach(method => { disk[method] = jest.fn(() => { throw new Error('write forbidden'); }); });
  const readonly = journal({ fsImpl: disk });
  for (const transferred of [false, true]) {
    if (transferred) await admission();
    readonly.read(old.operationId); readonly.status();
    if (transferred) readonly.readHandoff(nextId);
    expect(await reconcileSourceOperation({ journal: readonly, operationId: old.operationId, readRemote: remote }))
      .toMatchObject({ effect: 'verified', observation: 'historical-verified', authority: false });
  }
  methods.forEach(method => expect(disk[method]).not.toHaveBeenCalled()); assertOld();
});

// Each durable primitive's before/after boundary is tested without invoking any source effect.
const stages = ['allocation:mkdir', 'registry:fsync:1', 'locator:mkdir', 'registry:fsync:2',
  'locator:write', 'locator:file-fsync', 'locator:rename', 'locator:directory-fsync',
  'prepared:write', 'prepared:file-fsync', 'prepared:rename', 'prepared:directory-fsync',
  'handoff:mkdir', 'registry:fsync:3', 'handoff:write', 'handoff:file-fsync', 'handoff:rename', 'handoff:directory-fsync',
  'transfer:write', 'transfer:file-fsync', 'transfer:rename', 'transfer:directory-fsync',
  'allocation:rmdir', 'registry:fsync:4', 'intent:write', 'intent:file-fsync', 'intent:rename', 'intent:directory-fsync'];
test.each(stages.flatMap(stage => ['before', 'after'].map(when => [stage, when])))('crash at %s %s preserves single-generation truth and forbids effects', async (stage, when) => {
  const disk = Object.create(fs); let fired = false, intent = false, registrySyncs = 0;
  const classify = target => {
    if (target === registry) return 'registry';
    if (target.includes(`${nextId}.locator`)) return 'locator';
    if (target.includes(`${nextId}.handoff`)) return 'handoff';
    if (target.includes(`${nextId}.json`)) return intent ? 'intent' : 'prepared';
    if (target === path.join(registry, 'operations')) return intent ? 'intent' : 'prepared';
    if (target.includes('.lock')) return 'transfer';
    if (target.endsWith('/.allocation')) return 'allocation';
    return 'other';
  };
  function fault(label, action) {
    const matches = label === stage && !fired;
    if (matches && when === 'before') { fired = true; throw new Error('simulated crash'); }
    const result = action();
    if (matches && when === 'after') { fired = true; throw new Error('simulated crash'); }
    return result;
  }
  disk.mkdirSync = (target, ...args) => fault(`${classify(target)}:mkdir`, () => fs.mkdirSync(target, ...args));
  disk.rmdirSync = target => fault(`${classify(target)}:rmdir`, () => fs.rmdirSync(target));
  disk.writeSync = (fd, ...args) => fault(`${classify(fs.readlinkSync(`/proc/self/fd/${fd}`))}:write`, () => fs.writeSync(fd, ...args));
  disk.renameSync = (source, target) => fault(`${classify(target)}:rename`, () => fs.renameSync(source, target));
  disk.fsyncSync = fd => {
    const target = fs.readlinkSync(`/proc/self/fd/${fd}`), category = classify(target);
    const label = category === 'registry' ? `registry:fsync:${++registrySyncs}` : `${category}:${fs.fstatSync(fd).isDirectory() ? 'directory-fsync' : 'file-fsync'}`;
    return fault(label, () => fs.fsyncSync(fd));
  };
  const effect = jest.fn();
  await expect((async () => { const handle = await admission({}, { fsImpl: disk }); intent = true; await handle.intent(); effect(); })()).rejects.toThrow();
  expect(fired).toBe(true); expect(effect).not.toHaveBeenCalled();
  const current = reservation();
  expect([old.operationId, nextId]).toContain(current.operationId);
  expect(current.generation).toBe(current.operationId === old.operationId ? 1 : 2);
  expect(journal().read(current.operationId).bindingDigest).toBe(current.bindingDigest);
  if (current.operationId === nextId) expect(journal().readHandoff(nextId).predecessorId).toBe(old.operationId);
  if (stage.startsWith('intent:')) expect(current.operationId).toBe(nextId);
  assertOld();
});
