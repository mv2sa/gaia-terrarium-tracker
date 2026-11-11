'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { getEventListeners } = require('events');
const { runSnapshotProcess } = require('../scripts/local-ci/snapshot-process');
const { gateStatus } = require('../scripts/local-ci/gate-status');
const { snapshotFixtureDirectory } = require('./helpers/local-ci-snapshot-fixture');
const { identity, groupAlive, consumeProcStatReadWitness } = require('../scripts/local-ci/delivery-supervision');
const { receiptStore, bootId, startTicks } = require('../scripts/local-ci/gate-receipt');
const { ordinaryProcStat, terminalProcStat } = require('./helpers/native-proc-stat-fixture');

describe('independent receipt review regressions', () => {
  let scratch;
  let group;
  beforeEach(() => { scratch = snapshotFixtureDirectory(); group = null; });
  afterEach(() => {
    if (group) {
      try { process.kill(-group, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
    }
    scratch.cleanup();
  });

  function snapshot(script) {
    const cwd = path.join(scratch.directory, 'snapshot');
    const origin = path.join(scratch.directory, 'origin');
    fs.mkdirSync(path.join(cwd, 'scripts/local-ci'), { recursive: true });
    fs.mkdirSync(origin);
    fs.writeFileSync(path.join(cwd, 'scripts/local-ci/snapshot-runner.js'),
      `require('fs').readFileSync(4, 'utf8');\n${script}`);
    return { cwd, origin, mode: 'inspect', signal: new AbortController().signal,
      candidate: { execution: { node: process.execPath, browserRoot: scratch.directory },
        environment: { PATH: '/usr/bin:/bin' } } };
  }

  test('review: normal snapshot completion removes its exact abort listener', async () => {
    const options = snapshot("require('fs').writeFileSync(3, JSON.stringify({commands:['proof']}));");
    await runSnapshotProcess(options);
    expect(getEventListeners(options.signal, 'abort')).toHaveLength(0);
  });

  test('review: leader close cannot release a live detached descendant group', async () => {
    const options = snapshot("require('child_process').spawn('/bin/sleep',['300'],{stdio:'ignore'}); require('fs').writeFileSync(3,JSON.stringify({commands:['proof']}));process.exit(0);");
    const release = jest.fn();
    const result = runSnapshotProcess({ ...options, registerConsumer: ({ pid }) => {
      group = pid;
      expect(identity(pid).group).toBe(pid);
      return release;
    } });
    await expect(result).rejects.toMatchObject({
      message: 'Snapshot consumer group outlived its runner.', cleanupUnknown: false
    });
    expect(release).toHaveBeenCalledTimes(1);
    expect(getEventListeners(options.signal, 'abort')).toHaveLength(0);
  });

  test('review: consumer release errors reject rather than escaping the close event', async () => {
    const options = snapshot("require('fs').writeFileSync(3, JSON.stringify({commands:['proof']}));");
    await expect(runSnapshotProcess({ ...options, registerConsumer: () => () => {
      throw new Error('release failed');
    } })).rejects.toThrow('release failed');
    expect(getEventListeners(options.signal, 'abort')).toHaveLength(0);
  });

  test.each(['corrupt', 'public', 'oversized', 'symlink'])('review: %s status evidence is unknown/refused, not clean none', kind => {
    const root = path.join(scratch.directory, 'repository');
    fs.mkdirSync(root);
    execFileSync('/usr/bin/git', ['init', '-q'], { cwd: root });
    const directory = path.join(root, '.git/ex02-full-gate');
    fs.mkdirSync(directory, { mode: 0o700 });
    const file = path.join(directory, 'run.json');
    if (kind === 'symlink') fs.symlinkSync(path.join(scratch.directory, 'missing'), file);
    else fs.writeFileSync(file, kind === 'oversized' ? ' '.repeat(65537) : '{bad', { mode: kind === 'public' ? 0o644 : 0o600 });
    const status = gateStatus({ cwd: root });
    expect(status.lastPhase).toBe('unknown');
    expect(status.cleanupUnknown).toBe(true);
    expect(status.terminal).toBe(false);
  });

  test.each(['null', 'false', '0', '[]', '"string"'])('review: present valid-JSON malformed records refuse: %s', json => {
    const root = repository(); receiptStore(root);
    for (const file of ['run.json', 'current.json']) {
      const record = path.join(root, '.git/ex02-full-gate', file);
      fs.writeFileSync(record, json, { mode: 0o600 });
      const status = gateStatus({ cwd: root });
      expect(status.status).toBe('refused'); expect(status.cleanupUnknown).toBe(true); expect(status.terminal).toBe(false);
      fs.unlinkSync(record);
    }
  });

  test('review: incomplete terminal owner refuses and live unknown cleanup remains unknown', () => {
    const root = repository(); const store = receiptStore(root); const release = store.lock();
    store.recordRun({ runId: 'review-run', phase: 'verifying', status: 'running', startedAt: 1, endedAt: null, terminal: false, cleanupState: 'unknown' });
    expect(gateStatus({ cwd: root }).cleanupUnknown).toBe(true);
    store.recordRun({ runId: 'review-run', phase: 'terminal', status: 'passed', startedAt: 1, endedAt: 2, terminal: true, cleanupState: 'clean' });
    release();
    const record = path.join(root, '.git/ex02-full-gate/run.json');
    const value = JSON.parse(fs.readFileSync(record)); value.owner = { token: 'token' };
    fs.writeFileSync(record, JSON.stringify(value));
    const status = gateStatus({ cwd: root });
    expect(status.status).toBe('refused'); expect(status.cleanupUnknown).toBe(true); expect(status.terminal).toBe(false);
  });

  test('review: numeric run and receipt IDs are malformed even with otherwise valid metadata', () => {
    const root = repository(); const store = receiptStore(root); const release = store.lock();
    store.recordRun({ runId: 123, phase: 'terminal', status: 'passed', startedAt: 1, endedAt: 2, terminal: true, cleanupState: 'clean' });
    release();
    const invalidRun = gateStatus({ cwd: root });
    expect(invalidRun.status).toBe('refused'); expect(invalidRun.terminal).toBe(false); expect(invalidRun.cleanupUnknown).toBe(true);
    fs.unlinkSync(path.join(root, '.git/ex02-full-gate/run.json'));
    store.publish({ version: 1, status: 'passed', runId: 123, startedAt: 1, endedAt: 2 });
    const invalidReceipt = gateStatus({ cwd: root });
    expect(invalidReceipt.status).toBe('refused'); expect(invalidReceipt.terminal).toBe(false); expect(invalidReceipt.cleanupUnknown).toBe(true);
  });

  function repository() {
    const root = path.join(scratch.directory, 'repository');
    fs.mkdirSync(root); execFileSync('/usr/bin/git', ['init', '-q'], { cwd: root });
    return root;
  }
  function staleOwner(root, overrides = {}) {
    const lock = path.join(root, '.git/ex02-full-gate/lock');
    fs.mkdirSync(lock, { mode: 0o700 });
    fs.writeFileSync(path.join(lock, 'owner.json'), JSON.stringify({ version: 1, role: 'full-gate', kind: 'full-gate',
      phase: 'running', pid: 9999999, startTicks: '1', bootId: bootId(), token: require('crypto').randomUUID(), consumers: [], ...overrides }), { mode: 0o600 });
    return lock;
  }

  test('review: stale adoption retains exclusion before revocation; competing caller cannot become owner', () => {
    const root = repository(); const store = receiptStore(root); const other = receiptStore(root);
    store.publish({ runId: 'old' }); const lock = staleOwner(root);
    const nativeRemove = fs.rmSync;
    let observed = null;
    const spy = jest.spyOn(fs, 'rmSync').mockImplementation((file, ...args) => {
      if (file === path.join(root, '.git/ex02-full-gate/current.json')) {
        let error = null;
        try { const unexpected = other.lock(); unexpected(); } catch (failure) { error = failure.message; }
        observed = { lockPresent: fs.existsSync(lock), error };
      }
      return nativeRemove(file, ...args);
    });
    try {
      const release = store.lock();
      expect(observed).toEqual({ lockPresent: true, error: 'Unfinished gate reclaim blocks recovery.' });
      release();
    }
    finally { spy.mockRestore(); }
  });

  test('review: adoption crash after revocation leaves a blocking claim and no current receipt', () => {
    const root = repository(); const store = receiptStore(root);
    store.publish({ runId: 'old' }); const lock = staleOwner(root);
    const nativeRename = fs.renameSync;
    const spy = jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (to === path.join(lock, 'owner.json')) throw new Error('adoption crash');
      return nativeRename(from, to);
    });
    try { expect(() => store.lock()).toThrow('adoption crash'); }
    finally { spy.mockRestore(); }
    expect(store.read()).toBeNull();
    expect(fs.existsSync(path.join(lock, 'reclaim'))).toBe(true);
    expect(() => receiptStore(root).lock()).toThrow('Unfinished gate reclaim');
  });

  test.each([{ extraCapability: true }, { consumers: [{ pid: 1, startTicks: '1' }] },
    { consumers: [{ pid: 9999999, startTicks: '1', extra: true }] }])('review: unrecognized owner/consumer schema blocks without unsafe signals: %j', override => {
    const root = repository(); const store = receiptStore(root); staleOwner(root, override);
    const signal = jest.spyOn(process, 'kill');
    try { expect(() => store.lock()).toThrow(); expect(signal).not.toHaveBeenCalled(); }
    finally { signal.mockRestore(); }
  });

  test('review: dead new owner cannot inherit the previous owner terminal run', () => {
    const root = repository(); const store = receiptStore(root); const old = store.lock();
    store.recordRun({ runId: 'old-run', phase: 'terminal', status: 'passed', startedAt: 1, endedAt: 2, terminal: true, cleanupState: 'clean' });
    old();
    const fresh = store.lock();
    const ownerPath = path.join(root, '.git/ex02-full-gate/lock/owner.json');
    const owner = JSON.parse(fs.readFileSync(ownerPath));
    fs.writeFileSync(ownerPath, JSON.stringify({ ...owner, pid: 9999999, startTicks: startTicks(process.pid) }));
    const result = gateStatus({ cwd: root });
    expect(result.ownerLiveness).toBe('dead'); expect(result.run).toBeNull();
    expect(result.terminal).toBe(false); expect(result.cleanupUnknown).toBe(true);
    expect(fresh.token).not.toBeUndefined();
  });
});

describe('process group scan witnesses', () => {
  function withProcScan({ entries, rows = new Map(), errors = new Map() }, callback) {
    const originalRead = fs.readFileSync.bind(fs), originalReaddir = fs.readdirSync.bind(fs);
    const readSpy = jest.spyOn(fs, 'readFileSync').mockImplementation((file, ...args) => {
      if (errors.has(file)) throw errors.get(file);
      if (rows.has(file)) return rows.get(file);
      return originalRead(file, ...args);
    });
    const readdirSpy = jest.spyOn(fs, 'readdirSync').mockImplementation((directory, ...args) =>
      directory === '/proc' ? entries : originalReaddir(directory, ...args));
    try { return callback(readSpy); }
    finally { readdirSpy.mockRestore(); readSpy.mockRestore(); }
  }

  function terminalIdentityError(pid) {
    const target = `/proc/${pid}/stat`, originalRead = fs.readFileSync.bind(fs);
    const spy = jest.spyOn(fs, 'readFileSync').mockImplementation((file, ...args) =>
      file === target ? terminalProcStat(pid) : originalRead(file, ...args));
    let error;
    try { identity(pid); } catch (caught) { error = caught; }
    finally { spy.mockRestore(); }
    return error;
  }

  it('group scan skips a fresh unrelated terminal witness and still finds a live owned member', () => {
    const terminalPid = 78210, livePid = 78211, ownedGroup = 78212;
    const files = [`/proc/${terminalPid}/stat`, `/proc/${livePid}/stat`];
    withProcScan({ entries: [String(terminalPid), String(livePid)], rows: new Map([
      [files[0], terminalProcStat(terminalPid)],
      [files[1], ordinaryProcStat(livePid, { parent: 0, group: ownedGroup, start: '78123' })]
    ]) }, readSpy => {
      expect(groupAlive(ownedGroup)).toBe(true);
      expect(readSpy.mock.calls.map(([file]) => file)).toEqual(files);
    });
  });

  it('group scan reports false when every exact row has a fresh terminal witness', () => {
    const terminalPid = 78213;
    withProcScan({ entries: [String(terminalPid)], rows: new Map([
      [`/proc/${terminalPid}/stat`, terminalProcStat(terminalPid)]
    ]) }, readSpy => {
      expect(groupAlive(78214)).toBe(false);
      expect(readSpy).toHaveBeenCalledTimes(1);
    });
  });

  it.each([
    { label: 'malformed terminal record', pid: 78215,
      row: terminalProcStat(78215, { comm: 'bad\x01worker' }) },
    { label: 'invalid live record', pid: 78216,
      row: ordinaryProcStat(78216, { parent: 0, group: 'invalid', start: '12345' }) }
  ])('group scan still throws for a $label', ({ pid, row }) => {
    let caught;
    withProcScan({ entries: [String(pid)], rows: new Map([[`/proc/${pid}/stat`, row]]) }, () => {
      try { groupAlive(78217); } catch (error) { caught = error; }
    });
    expect(caught).toBeInstanceOf(Error);
    expect(caught.message).toBe('Unavailable process identity.');
  });

  it('group scan rejects permission errors and injected lookalikes without reading hostile properties', () => {
    const pid = 78218, permission = Object.assign(new Error('controlled permission fault'), { code: 'EACCES' });
    let traps = 0, getterCalls = 0;
    const proxy = new Proxy(new Error('proxy read failure'), {
      get() { traps++; throw new Error('proxy get trap invoked'); },
      getOwnPropertyDescriptor() { traps++; throw new Error('proxy descriptor trap invoked'); },
      getPrototypeOf() { traps++; throw new Error('proxy prototype trap invoked'); }
    });
    const accessor = new Error('accessor read failure');
    Object.defineProperty(accessor, 'code', { get() { getterCalls++; return 'ENOENT'; } });
    const lookalikes = [permission, { code: 'ENOENT' }, proxy, accessor];
    for (const error of lookalikes) {
      let caught;
      withProcScan({ entries: [String(pid)], errors: new Map([[`/proc/${pid}/stat`, error]]) }, () => {
        try { groupAlive(78219); } catch (thrown) { caught = thrown; }
      });
      expect(caught).toBe(error);
    }
    expect(traps).toBe(0);
    expect(getterCalls).toBe(0);
  });

  it('group scan refuses a stale one-shot witness after another identity begins', () => {
    const stalePid = 78220, staleError = terminalIdentityError(stalePid);
    expect(staleError).toBeInstanceOf(Error);
    expect(staleError.message).toBe('Unavailable process identity.');
    const scanPid = 78221;
    let caught;
    withProcScan({ entries: [String(scanPid)], errors: new Map([[`/proc/${scanPid}/stat`, staleError]]) }, () => {
      try { groupAlive(78222); } catch (error) { caught = error; }
    });
    expect(caught).toBe(staleError);
    expect(consumeProcStatReadWitness(staleError, stalePid)).toBeNull();
  });
});
