'use strict';

jest.mock('../scripts/delivery/source-command', () => ({
  ...jest.requireActual('../scripts/delivery/source-command'), createSourceCommand: jest.fn()
}));

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createSourceDelivery } = require('../scripts/delivery/source-operations');
const { createSourceCommand } = require('../scripts/delivery/source-command');
const { createSourceJournal } = require('../scripts/delivery/source-journal');
const { createSourceLifecycle } = require('../scripts/delivery/source-lifecycle');
const { runDeliveryHookEntry } = require('../scripts/delivery/delivery-hook-entry');
const supervision = require('../scripts/local-ci/delivery-supervision');

const head = 'a'.repeat(40), tree = 'b'.repeat(40), base = 'c'.repeat(40), merged = 'd'.repeat(40);
const pin = { repo: 'owner/repo', head, tree, branch: 'topic', base: 'master', baseOid: base };
const fp = 'f'.repeat(64);
const accepted = { runId: 'run', fingerprint: fp, candidateTree: tree, comparisonBase: base };
let root, f;

function setupCompleteHookFixture(directory) {
  const huskyDir = path.join(directory, '.husky');
  const generatedDir = path.join(huskyDir, '_');
  fs.mkdirSync(generatedDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(huskyDir, 0o700);
  fs.chmodSync(generatedDir, 0o700);

  const bridge = path.join(path.dirname(require.resolve('husky')), 'husky');
  fs.copyFileSync(bridge, path.join(generatedDir, 'h'));
  fs.chmodSync(path.join(generatedDir, 'h'), 0o600);
  const shim = '#!/usr/bin/env sh\n. "$(dirname "$0")/h"\n';
  for (const name of ['pre-commit', 'pre-push']) {
    fs.writeFileSync(path.join(generatedDir, name), shim, { mode: 0o700 });
    fs.chmodSync(path.join(generatedDir, name), 0o700);
  }

  const localCiDir = path.join(directory, 'scripts/local-ci');
  const deliveryDir = path.join(directory, 'scripts/delivery');
  fs.mkdirSync(localCiDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(deliveryDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(path.join(directory, 'scripts'), 0o700);
  fs.chmodSync(localCiDir, 0o700);
  fs.chmodSync(deliveryDir, 0o700);

  for (const name of ['pre-commit', 'pre-push']) {
    const source = path.join(process.cwd(), '.husky', name);
    const target = path.join(huskyDir, name);
    fs.copyFileSync(source, target);
    fs.chmodSync(target, 0o644);
  }
  for (const name of ['commit-checks.js', 'pre-push.js']) {
    const source = path.join(process.cwd(), 'scripts/local-ci', name);
    const target = path.join(localCiDir, name);
    fs.copyFileSync(source, target);
    fs.chmodSync(target, 0o644);
  }
  const entry = path.join(deliveryDir, 'delivery-hook-entry.js');
  fs.copyFileSync(path.join(process.cwd(), 'scripts/delivery/delivery-hook-entry.js'), entry);
  fs.chmodSync(entry, 0o644);

  fs.mkdirSync(path.join(directory, '.git'), { recursive: true, mode: 0o700 });
  fs.chmodSync(path.join(directory, '.git'), 0o700);
  fs.mkdirSync(path.join(directory, 'external'), { recursive: true, mode: 0o700 });
  fs.chmodSync(path.join(directory, 'external'), 0o700);
}

function fixture() {
  const state = { merged: false, created: false, effectCalls: 0, commandCalls: [], events: [], remoteHead: base };
  const journal = () => createSourceJournal({ commonDir: root });
  const operation = () => {
    const id = deps.onOperationBinding.mock.calls.at(-1)?.[0].operationId;
    return id ? journal().read(id) : journal().status().find(record => record.coordinationState === 'current');
  };
  function effect() {
    state.effectCalls++; state.events.push('effect');
    expect(operation().phases.at(-1).phase).toBe('intent');
    if (state.cancelAtEffect) state.cancelAtEffect();
  }
  const pr = () => ({ number: 4, state: state.merged ? 'closed' : 'open', merged: state.merged,
    merge_commit_sha: state.merged ? merged : null, user: { login: 'author' },
    head: { sha: state.wrongMergedHead && state.merged ? merged : head, ref: pin.branch, repo: { full_name: pin.repo } },
    base: { sha: base, ref: pin.base, repo: { full_name: pin.repo } } });
  const remote = jest.fn(async ({ endpoint, method = 'GET', fields }) => {
    if (method !== 'GET') {
      effect(); if (method === 'PUT') state.merged = true; else state.created = true;
      if (state.lostResponse) throw Object.assign(new Error('PRIVATE provider body'), { status: 404 });
      return method === 'PUT' ? { merged: true, sha: state.badResponseSha ? 'bad' : state.wrongResponseSha ? 'e'.repeat(40) : merged } : { number: 4 };
    }
    if (endpoint.includes('/git/ref/heads/')) return { object: { sha: endpoint.endsWith('/master') ? state.merged ? merged : base : head } };
    if (endpoint.endsWith('/protection')) return { required_status_checks: { contexts: [] },
      required_pull_request_reviews: { required_approving_review_count: 1 }, enforce_admins: { enabled: true } };
    if (endpoint.includes('/rules/branches/')) return [];
    if (endpoint.includes('/reviews?')) return state.denyReviews ? [] : [{ id: 1, state: 'APPROVED', commit_id: head, user: { login: 'reviewer', type: 'User' } }];
    if (endpoint.includes('/collaborators/')) return { permission: 'write' };
    if (endpoint.includes('/check-runs?')) return { check_runs: [] };
    if (endpoint.includes('/statuses?')) return [];
    if (endpoint.includes('/pulls?')) return state.created || state.existing ? [{ number: 4 }] : [];
    if (endpoint.endsWith('/pulls/4')) return pr();
    if (endpoint.includes('/git/commits/')) {
      if (state.postError) throw new Error('PRIVATE postcheck failure');
      return { sha: merged, tree: { sha: tree }, parents: [{ sha: base }] };
    }
    throw new Error(`Unexpected endpoint ${endpoint} ${fields}`);
  });
  const command = {
    git: jest.fn(async args => {
      state.commandCalls.push(args);
      if (args[0] === 'push' || (args[0] === '-c' && args.includes('push'))) {
        effect();
        if (state.lostResponse) throw new Error('PRIVATE lost push response');
        if (args[0] === '-c') {
          const hooksPath = args[1].slice('core.hooksPath='.length);
          const descriptor = JSON.parse(fs.readFileSync(path.join(hooksPath, 'descriptor.json'), 'utf8'));
          await runDeliveryHookEntry({
            cwd: deps.cwd,
            descriptor,
            input: `${descriptor.destination.split(':')[1]} ${head} ${descriptor.destination.split(':')[1]} ${state.remoteHead || base}\n`,
            argv: ['origin', 'https://github.com/owner/repo.git'],
            runPrePushImpl: deps.runPrePushImpl,
            receiptStoreImpl: deps.receiptStoreImpl,
            reusableReceiptImpl: deps.reusableReceiptImpl
          });
        }
        state.remoteHead = head;
        return '';
      }
      if (args[0] === 'ls-remote') return state.remoteHead ? `${state.remoteHead}\trefs/heads/topic` : `${base}\trefs/heads/topic`;
      throw new Error('Not a network command');
    }),
    gh: jest.fn(async (args, options) => JSON.stringify(await remote({ endpoint: args[5], method: args[4],
      fields: options?.input === undefined ? undefined : JSON.parse(options.input) })))
  };
  createSourceCommand.mockImplementation(() => command);
  const exec = jest.fn((binary, args, options) => {
    expect(binary).toBe('/usr/bin/git'); expect(options.timeout).toBe(30000);
    if (options.shell !== undefined) expect(options.shell).toBe(false);
    if (['ls-remote', 'push'].includes(args[0])) throw new Error('Blocking network command forbidden');
    if (args[0] === 'symbolic-ref') return pin.branch;
    if (args[0] === 'remote') return 'https://github.com/owner/repo.git';
    if (args[0] === 'check-ref-format') return '';
    if (args[0] === 'config') return args.includes('core.hooksPath') ? '.husky/_\n' : '';
    if (args[0] === 'rev-parse') return (args.includes('--git-dir') || args.includes('--absolute-git-dir')) ? path.join(root, '.git') : (args[2]?.includes('tree') ? tree : head);
    if (args[0] === 'cat-file') {
      expect(args).toEqual(['cat-file', '-t', base]);
      expect(options.env.GIT_NO_LAZY_FETCH).toBe('1');
      return 'commit';
    }
    if (args[0] === 'merge-base') {
      expect(args).toEqual(['merge-base', '--is-ancestor', base, head]);
      expect(options.env.GIT_NO_LAZY_FETCH).toBe('1');
      return '';
    }
    throw new Error('Unexpected local command');
  });
  const candidate = {
    fingerprint: fp,
    candidateTree: tree,
    sourceDigest: 'source',
    policyDigest: 'policy',
    dependencyDigest: 'dependencies',
    toolchainDigest: 'toolchain',
    environmentDigest: 'environment',
    comparisonBase: base
  };
  const gateResult = {
    success: true,
    candidateTree: tree,
    fingerprint: fp,
    runId: 'run',
    verifiedCandidate: candidate
  };
  const deps = { cwd: root, stateDir: path.join(root, 'external'), requestId: '9'.repeat(32),
    execFileSyncImpl: exec, remote, commandImpl: command,
    captureCandidateImpl: jest.fn(() => ({ ...candidate })),
    receiptStoreImpl: () => ({ read: () => ({ ...candidate, version: 1, status: 'passed', runId: 'run', bootId: 'boot' }) }),
    reusableReceiptImpl: jest.fn(() => true), bootIdImpl: () => 'boot',
    createSourceJournalImpl: jest.fn(options => createSourceJournal({ ...options, commonDir: root })),
    onOperationBinding: jest.fn(async ({ operationId, owner, requestId }) => {
      state.events.push('binding'); const record = journal().read(operationId);
      expect(record.owner).toEqual(owner); expect(record.phases.at(-1).phase).toBe('authorized');
      expect(requestId).toBe('9'.repeat(32));
    }),
    runPrePushImpl: jest.fn(async () => ({ ok: true, tree, gate: gateResult })),
    ensureFullGateImpl: jest.fn(async () => gateResult) };
  return { state, deps, exec, remote, command, operation, journal, api: createSourceDelivery(deps) };
}
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'source-lifecycle-')));
  fs.chmodSync(root, 0o700);
  setupCompleteHookFixture(root);
  f = fixture();
});
afterEach(() => { jest.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); });
const args = { pin, number: 4, title: 'PRIVATE title', body: 'PRIVATE body' };

test.each(['push', 'pr', 'merge'])('%s requires binding and durable intent, retains actual identity and finishes verified', async kind => {
  const result = await f.api[kind](args);
  expect(result).toMatchObject({ ok: true, outcome: 'verified', lockState: 'released', cleanupUncertain: false });
  const record = f.journal().read(result.operationId);
  expect(record).toMatchObject({ kind, acceptanceIdentity: accepted, outcome: 'verified' });
  expect(record.requestIdentity).toMatch(/^[a-f0-9]{64}$/);
  expect(JSON.stringify(record)).not.toContain('PRIVATE');
  expect(f.state.events).toEqual(['binding', 'effect']);
  expect(f.state.effectCalls).toBe(1);
  if (kind === 'merge') {
    expect(record.reviewIdentity).toMatchObject({ policy: 'github-independent', reviewId: expect.any(String) });
  } else {
    expect(Object.hasOwn(record.reviewIdentity, 'policy')).toBe(false);
  }
});

test.each([
  ['lost effect response', state => { state.lostResponse = true; }, 'effect'],
  ['postcheck failure', state => { state.postError = true; }, 'postcheck']
])('%s is recorded as a sanitized terminal boundary without changing unknown outcome', async (_label, setState, boundary) => {
  setState(f.state);
  const result = await f.api.merge(args);
  expect(result).toMatchObject({ outcome: 'unknown', lockState: 'retained', cleanupUncertain: false });
  const terminal = f.journal().read(result.operationId).phases.at(-1);
  expect(terminal.phase).toBe('terminal');
  expect(terminal.data).toMatchObject({ diagnosticVersion: 1, failureBoundary: boundary });
  expect(JSON.stringify(terminal.data)).not.toContain('PRIVATE');
});

test('pre-write response refusal is classified at response boundary without retrying the operation', async () => {
  const original = f.deps.createSourceJournalImpl.getMockImplementation();
  const response = jest.fn(() => { throw new Error('PRIVATE pre-write response refusal'); });
  f.deps.createSourceJournalImpl.mockImplementation(options => {
    const journal = original(options);
    return { ...journal, begin(...input) {
      return { ...journal.begin(...input), response };
    } };
  });
  const result = await f.api.merge(args);
  expect(response).toHaveBeenCalledTimes(1);
  expect(f.state.effectCalls).toBe(1);
  expect(result).toMatchObject({ outcome: 'unknown', lockState: 'retained', cleanupUncertain: false });
  const terminal = f.journal().read(result.operationId).phases.at(-1);
  expect(terminal).toMatchObject({ phase: 'terminal', data: { diagnosticVersion: 1, failureBoundary: 'response' } });
  expect(JSON.stringify(terminal)).not.toContain('PRIVATE');
});

test.each(['push', 'pr', 'merge'])('%s lost response remains unknown with its operation ID and retained lock', async kind => {
  f.state.lostResponse = true;
  const result = await f.api[kind](args);
  expect(result).toMatchObject({ ok: false, operationId: expect.stringMatching(/^[a-f0-9]{32}$/), outcome: 'unknown', lockState: 'retained' });
  expect(f.journal().read(result.operationId).outcome).toBe('unknown');
  expect(f.state.effectCalls).toBe(1); expect(JSON.stringify(result)).not.toContain('PRIVATE');
  const retry = await f.api[kind](args);
  if (kind === 'pr') expect(retry).toMatchObject({ ok: true, created: false });
  else expect(retry.ok).toBe(false);
  expect(f.state.effectCalls).toBe(1);
});

test.each(['push', 'pr', 'merge'])('%s binding failure is rejected before intent or effect', async kind => {
  f.deps.onOperationBinding.mockRejectedValue(new Error('PRIVATE binding failure'));
  const result = await f.api[kind](args);
  expect(result).toMatchObject({ ok: false, outcome: 'rejected', lockState: 'released', cleanupUncertain: false });
  expect(f.journal().read(result.operationId).phases.some(phase => phase.phase === 'intent')).toBe(false);
  expect(f.state.effectCalls).toBe(0);
});

test.each(['push', 'pr', 'merge'])('%s intent durability failure invokes no effect and exposes retained uncertainty', async kind => {
  const disk = Object.create(fs); let fault = false;
  disk.fsyncSync = fd => { if (fault) throw new Error('PRIVATE fsync fault'); return fs.fsyncSync(fd); };
  f.deps.createSourceJournalImpl.mockImplementation(options => {
    const journal = createSourceJournal({ ...options, fsImpl: disk, commonDir: root });
    const begin = journal.begin;
    journal.begin = (...input) => {
      const handle = begin(...input);
      const originalIntent = handle.intent;
      handle.intent = (...data) => {
        fault = true;
        return originalIntent(...data);
      };
      return handle;
    };
    return journal;
  });
  const result = await f.api[kind](args);
  expect(result).toMatchObject({ ok: false, outcome: 'unknown', lockState: 'uncertain', cleanupUncertain: true });
  expect(result.operationId).toMatch(/^[a-f0-9]{32}$/); expect(f.state.effectCalls).toBe(0);
  fault = false; expect(f.journal().read(result.operationId).phases.some(phase => phase.phase === 'intent')).toBe(false);
});

test('beforeIntent hook preparation failure rejects before intent and effect', async () => {
  const preparePrivateHookImpl = jest.fn(() => {
    throw new Error('PRIVATE hook preparation failed');
  });
  const api = createSourceDelivery({ ...f.deps, preparePrivateHookImpl });
  const result = await api.push({ pin });
  expect(result).toMatchObject({ ok: false, outcome: 'rejected', lockState: 'released', cleanupUncertain: false });
  expect(result.operationId).toMatch(/^[a-f0-9]{32}$/);
  expect(f.state.effectCalls).toBe(0);
  expect(f.journal().read(result.operationId).phases.some(phase => phase.phase === 'intent')).toBe(false);
  expect(JSON.stringify(result)).not.toContain('PRIVATE');
});

test.each(['response', 'terminal'])('%s persistence failure cannot replace a completed effect with rejection', async phase => {
  const disk = Object.create(fs); let fault = false;
  disk.fsyncSync = fd => { if (fault) throw new Error('fsync fault'); return fs.fsyncSync(fd); };
  f.deps.createSourceJournalImpl.mockImplementation(options => {
    const journal = createSourceJournal({ ...options, fsImpl: disk, commonDir: root });
    const begin = journal.begin;
    journal.begin = (...input) => {
      const handle = begin(...input), original = phase === 'response' ? handle.response : handle.finish;
      handle[phase === 'response' ? 'response' : 'finish'] = (...data) => { fault = true; return original(...data); };
      return handle;
    }; return journal;
  });
  const result = await f.api.merge(args);
  expect(result).toMatchObject({ ok: false, outcome: 'unknown', lockState: 'uncertain' });
  expect(f.state.effectCalls).toBe(1); fault = false;
  const record = f.journal().read(result.operationId);
  expect(record.outcome).toBeNull();
  expect(record.phases.some(entry => entry.phase === 'terminal')).toBe(false);
});

test.each(['wrongMergedHead', 'postError', 'badResponseSha', 'wrongResponseSha'])('merge %s never produces a verified journal outcome', async field => {
  f.state[field] = true; const result = await f.api.merge(args);
  expect(result).toMatchObject({ outcome: 'unknown', releaseHandoffBlocked: true });
  expect(f.journal().read(result.operationId).outcome).toBe('unknown');
});

test('verified merge with cleanup uncertainty stays verified but blocks handoff', async () => {
  const disk = Object.create(fs);
  disk.rmdirSync = file => { if (file.endsWith('.lock')) throw new Error('Cleanup failed'); return fs.rmdirSync(file); };
  f.deps.createSourceJournalImpl.mockImplementation(options => createSourceJournal({ ...options, fsImpl: disk, commonDir: root }));
  const result = await f.api.merge(args);
  expect(result).toMatchObject({ ok: true, outcome: 'verified', lockState: 'uncertain', cleanupUncertain: true, releaseHandoffBlocked: true });
  expect(f.journal().read(result.operationId).outcome).toBe('verified');
});

test('read-only status/reconcile need no candidate, pin, current receipt or old worktree', async () => {
  const mergedResult = await f.api.merge(args);
  const forbidden = jest.fn(() => { throw new Error('Current candidate must not be read'); });
  const disk = Object.create(fs), writes = ['mkdirSync', 'rmdirSync', 'renameSync', 'unlinkSync', 'writeSync', 'writeFileSync', 'fsyncSync', 'chmodSync'];
  writes.forEach(method => { disk[method] = jest.fn(() => { throw new Error('Read-only write attempted'); }); });
  const api = createSourceDelivery({ cwd: root, stateDir: path.join(root, 'unused'), remote: f.remote,
    execFileSyncImpl: forbidden, captureCandidateImpl: forbidden, receiptStoreImpl: forbidden,
    createSourceJournalImpl: options => createSourceJournal({ ...options, fsImpl: disk, commonDir: root }) });
  expect(await api.status()).toMatchObject({ ok: true, readOnly: true, authority: false, releaseHandoffBlocked: true });
  expect(await api.reconcile({ operationId: mergedResult.operationId })).toMatchObject({ ok: true, readOnly: true, effect: 'verified', authority: false, releaseHandoffBlocked: true });
  expect(forbidden).not.toHaveBeenCalled(); writes.forEach(method => expect(disk[method]).not.toHaveBeenCalled());
});

test('status projects every retained record to bounded summaries without private evidence or silent truncation', async () => {
  const record = { operationId: 'a'.repeat(32), kind: 'merge', outcome: 'unknown', ownerLiveness: 'unknown',
    cleanupState: 'not-recorded', cleanupUncertain: false, coordinationState: 'current', authority: true,
    owner: { token: 'PRIVATE owner' }, acceptanceIdentity: { fingerprint: 'PRIVATE fingerprint' },
    phases: [{ phase: 'created', data: { secret: 'PRIVATE phase data' } }, { phase: 'intent', data: { number: 4 } }] };
  const records = Array.from({ length: 256 }, (_, index) => ({ ...record, operationId: index.toString(16).padStart(32, '0') }));
  const api = createSourceDelivery({ ...f.deps, createSourceJournalImpl: () => ({ status: () => records }) });
  const result = await api.status();
  expect(result).toMatchObject({ ok: true, readOnly: true, authority: false, releaseHandoffBlocked: true });
  expect(result.operations).toHaveLength(256);
  expect(Object.keys(result.operations[0]).sort()).toEqual(['operationId', 'kind', 'outcome', 'ownerLiveness',
    'cleanupState', 'cleanupUncertain', 'coordinationState', 'authority', 'phases'].sort());
  expect(result.operations[0]).toMatchObject({ authority: false, phases: [{ phase: 'created' }, { phase: 'intent' }] });
  expect(result.operations[255].operationId).toBe(records[255].operationId);
  expect(JSON.stringify(result)).not.toContain('PRIVATE');
});

test('existing PR returns without a new journal or mutation', async () => {
  f.state.existing = true;
  expect(await f.api.pr(args)).toMatchObject({ ok: true, number: 4, created: false });
  expect(f.deps.createSourceJournalImpl).not.toHaveBeenCalled(); expect(f.state.effectCalls).toBe(0);
});

test('default binding waits for authenticated supervision ACK and sends only the operation ID', async () => {
  let acknowledge, entered;
  const waiting = new Promise(resolve => { entered = resolve; });
  const bindOperation = jest.fn(() => { entered(); return new Promise(resolve => { acknowledge = resolve; }); });
  jest.spyOn(supervision, 'currentSupervision').mockReturnValue({ bindOperation });
  const api = createSourceDelivery({ ...f.deps, onOperationBinding: undefined });
  const pending = api.push({ pin }); await waiting;
  expect(f.state.effectCalls).toBe(0);
  const operationId = bindOperation.mock.calls[0][0];
  expect(bindOperation.mock.calls[0]).toEqual([operationId]);
  expect(f.journal().read(operationId).phases.at(-1).phase).toBe('authorized');
  acknowledge();
  expect(await pending).toMatchObject({ ok: true, operationId, outcome: 'verified' });
  expect(f.state.effectCalls).toBe(1);
});

test.each(['missing-context', 'rejected-ack', 'cancelled-context', 'cancelled-request'])('default binding %s refuses before intent and effect', async variant => {
  const controller = new AbortController(), requestController = new AbortController();
  const bindOperation = jest.fn(async () => {
    if (variant === 'rejected-ack') throw new Error('PRIVATE authenticated ACK failed');
    if (variant === 'cancelled-context') controller.abort();
    if (variant === 'cancelled-request') requestController.abort();
  });
  jest.spyOn(supervision, 'currentSupervision').mockReturnValue(variant === 'missing-context' ? undefined
    : { bindOperation, signal: controller.signal });
  const api = createSourceDelivery({ ...f.deps, onOperationBinding: undefined, signal: requestController.signal });
  const result = await api.push({ pin });
  expect(result).toMatchObject({ ok: false, outcome: 'rejected', lockState: 'released' });
  expect(f.journal().read(result.operationId).phases.some(phase => phase.phase === 'intent')).toBe(false);
  expect(f.state.effectCalls).toBe(0); expect(JSON.stringify(result)).not.toContain('PRIVATE');
});

test('production async adapter is selected without commandImpl despite a synchronous local exec test seam', async () => {
  const controller = new AbortController(), control = { socket: '/tmp/delivery-test/control.sock', token: '0'.repeat(64) };
  const api = createSourceDelivery({ ...f.deps, commandImpl: undefined, remote: undefined, signal: controller.signal, control });
  const result = await api.push({ pin });
  expect(result.ok).toBe(true);
  expect(createSourceCommand).toHaveBeenCalledWith(expect.objectContaining({ cwd: root, signal: controller.signal, control,
    runImpl: expect.any(Function) }));
  expect(f.command.git.mock.calls.some(([argv]) => argv.includes('push'))).toBe(true);
  expect(f.command.gh).toHaveBeenCalled();
  expect(f.exec.mock.calls.every(([, argv]) => !['push', 'ls-remote'].includes(argv[0]))).toBe(true);
});

test.each([['pr', 'POST'], ['merge', 'PUT']])('default %s adapter sends private fields only through JSON stdin', async (kind, method) => {
  const original = f.command.gh;
  f.command.gh = jest.fn(async (argv, options) => {
    if (argv[4] !== method) return original(argv, options);
    const endpoint = kind === 'pr' ? 'repos/owner/repo/pulls' : 'repos/owner/repo/pulls/4/merge';
    expect(argv).toEqual(['api', '--hostname', 'github.com', '--method', method, endpoint, '--input', '-']);
    expect(JSON.stringify(argv)).not.toContain('PRIVATE');
    const fields = JSON.parse(options.input);
    expect(fields).toEqual(kind === 'pr' ? { title: args.title, body: args.body, head: pin.branch, base: pin.base }
      : { sha: head, merge_method: 'squash' });
    return JSON.stringify(await f.remote({ method, endpoint: argv[5], fields }));
  });
  const result = await createSourceDelivery({ ...f.deps, remote: undefined })[kind](args);
  expect(result).toMatchObject({ ok: true, outcome: 'verified' });
  expect(result.number).toBe(kind === 'pr' ? 4 : undefined);
});

test('request identity binds title/body hashes without retaining either string', async () => {
  const first = await f.api.pr(args); const firstRecord = f.journal().read(first.operationId);
  f.state.created = false;
  const second = await f.api.pr({ ...args, body: 'different PRIVATE body' });
  expect(f.journal().read(second.operationId).requestIdentity).not.toBe(firstRecord.requestIdentity);
  expect(JSON.stringify(f.journal().status())).not.toContain('PRIVATE');
});

test('stable request identity does not depend on caller pin object key ordering or operation ID', async () => {
  const first = await f.api.pr(args); f.state.created = false;
  const reordered = Object.fromEntries(Object.entries(pin).reverse());
  const second = await f.api.pr({ ...args, pin: reordered });
  expect(first.operationId).not.toBe(second.operationId);
  expect(f.journal().read(first.operationId).requestIdentity).toBe(f.journal().read(second.operationId).requestIdentity);
});

test('cancellation blocks binding-to-intent transition and propagates into pre-push/coordinator', async () => {
  const controller = new AbortController();
  const api = createSourceDelivery({ ...f.deps, signal: controller.signal });
  f.deps.onOperationBinding.mockImplementation(async () => controller.abort());
  expect(await api.push({ pin })).toMatchObject({ ok: false, outcome: 'rejected' });
  expect(f.state.effectCalls).toBe(0);
  expect(f.deps.runPrePushImpl).not.toHaveBeenCalled();
  const second = new AbortController(); await f.api.validate({ signal: second.signal });
  expect(f.deps.ensureFullGateImpl).toHaveBeenCalledWith(expect.objectContaining({ signal: second.signal }));
});

test('changed receipt after operation binding is freshly refused before intent', async () => {
  f.deps.onOperationBinding.mockImplementation(async () => f.deps.reusableReceiptImpl.mockReturnValue(false));
  expect(await f.api.merge(args)).toMatchObject({ ok: false, outcome: 'rejected', error: { category: 'receipt' } });
  expect(f.state.effectCalls).toBe(0);
});

test.each(['push', 'pr', 'merge', 'merge-revoked'])('explicit afterOperationId %s repeats actual source checks and uses only a trusted termination callback', async variant => {
  const kind = variant.startsWith('merge') ? 'merge' : variant;
  const oldPin = { ...pin, head: '1'.repeat(40), tree: '2'.repeat(40), baseOid: '3'.repeat(40) }, oldMerged = '4'.repeat(40);
  const disk = Object.create(fs);
  disk.readFileSync = (file, ...input) => {
    const value = fs.readFileSync(file, ...input);
    if (file !== `/proc/${process.pid}/stat`) return value;
    const split = value.lastIndexOf(')') + 2, fields = value.slice(split).split(' '); fields[19] = '0'; return value.slice(0, split) + fields.join(' ');
  };
  const worker = createSourceJournal({ commonDir: root, fsImpl: disk });
  const old = worker.begin('merge', oldPin, 3, 'old-request', { ...accepted, candidateTree: oldPin.tree, comparisonBase: oldPin.baseOid });
  old.intent(); old.finish('unknown'); old.close(); const oldRecord = worker.read(old.operationId);
  const original = f.remote.getMockImplementation();
  f.remote.mockImplementation(async call => {
    if (call.endpoint.endsWith('/pulls/3')) return { merged: true, merge_commit_sha: oldMerged,
      head: { sha: oldPin.head, ref: pin.branch, repo: { full_name: pin.repo } }, base: { ref: pin.base, repo: { full_name: pin.repo } } };
    if (call.endpoint.endsWith(`/git/commits/${oldMerged}`)) return { sha: oldMerged, tree: { sha: oldPin.tree }, parents: [{ sha: oldPin.baseOid }] };
    return original(call);
  });
  const verifyTerminationImpl = jest.fn(async ({ cwd, operation, signal }) => {
    expect(cwd).toBe(root); expect(signal).toBeUndefined(); expect(operation).toEqual(oldRecord); expect(Object.isFrozen(operation)).toBe(true);
    return { version: 1, operationId: old.operationId, owner: operation.owner, ownerState: 'terminated',
      registryId: '5'.repeat(32), registryDigest: '6'.repeat(64), registryComplete: true, groupsChecked: true,
      groups: [{ registrationId: '7'.repeat(32), role: 'worker', identity: operation.owner,
        pgid: operation.owner.pid, termination: 'terminated', membersChecked: true }] };
  });
  if (variant === 'merge-revoked') {
    const binding = f.deps.onOperationBinding.getMockImplementation();
    f.deps.onOperationBinding.mockImplementation(async input => { await binding(input); f.state.denyReviews = true; });
  }
  const result = await createSourceDelivery({ ...f.deps, verifyTerminationImpl })[kind]({ ...args, afterOperationId: old.operationId });
  if (variant === 'merge-revoked') expect(result).toMatchObject({ ok: false, outcome: 'rejected', lockState: 'released', error: { category: 'review' } });
  else expect(result).toMatchObject({ ok: true, outcome: 'verified' });
  expect(verifyTerminationImpl).toHaveBeenCalledTimes(1);
  expect(f.deps.runPrePushImpl.mock.calls.length).toBe(kind === 'push' ? 1 : 0);
  const reviewCalls = f.remote.mock.calls.filter(([call]) => call.endpoint.includes('/reviews?')).length;
  if (kind === 'merge') expect(reviewCalls).toBeGreaterThanOrEqual(4);
  else expect(reviewCalls).toBeLessThan(4);
  expect(f.state.effectCalls).toBe(variant === 'merge-revoked' ? 0 : 1);
  expect(f.journal().read(old.operationId)).toEqual(oldRecord);
  expect(f.journal().readHandoff(result.operationId).predecessorId).toBe(old.operationId);
});

test('lifecycle has no Boolean termination or registration bypass when trusted dependencies are absent', async () => {
  // A supplied callback throwing is always fail-closed, regardless of test command seams.
  const check = async () => ({ acceptanceIdentity: accepted, reviewIdentity: {} });
  const effect = jest.fn();
  const lifecycle = createSourceLifecycle({ cwd: root, disk: fs, signal: () => undefined, readRemote: f.remote,
    deps: { createSourceJournalImpl: f.deps.createSourceJournalImpl, onOperationBinding: async () => { throw new Error('Unavailable supervision evidence'); } } });
  expect(await lifecycle.run({ kind: 'push', pin, method: 'PUSH', destination: 'origin', checked: await check(),
    precheck: check, effect, postcheck: async () => ({ verified: true, result: { ok: true } }) }))
    .toMatchObject({ ok: false, outcome: 'rejected', lockState: 'released' });
  expect(effect).not.toHaveBeenCalled();
});
