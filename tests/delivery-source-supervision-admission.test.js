'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, fork } = require('child_process');
const { acquireSourceSupervisionAdmission, assertSourceSupervisionAdmission, assertSourceSupervisionCapacity,
  registerSourceSupervision } =
  require('../scripts/delivery/source-supervision-admission');
const { waitForChildMessage, waitForChildClose } = require('./helpers/delivery-waits');
const { createSourceRetentionTestRepository } = require('../scripts/delivery/source-history-isolation');
const historyControl = require('../scripts/delivery/source-history-control');
const admissionApi = require('../scripts/delivery/source-supervision-admission');

describe('source supervision admission fence', () => {
  let temp, cwd;
  beforeEach(() => {
    temp = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-admission-'));
    cwd = path.join(temp, 'repo'); fs.mkdirSync(cwd, { mode: 0o700 });
    execFileSync('git', ['init', cwd], { stdio: 'ignore' });
    fs.chmodSync(path.join(cwd, '.git'), 0o700);
  });
  afterEach(() => fs.rmSync(temp, { recursive: true, force: true }));
  it('holds an exclusive durable lease for the common Git directory', () => {
    const lease = acquireSourceSupervisionAdmission(cwd, 'source');
    expect(assertSourceSupervisionAdmission(lease, cwd, 'source')).toBe(execFileSync('git',
      ['-C', cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' }).trim());
    expect(() => acquireSourceSupervisionAdmission(cwd, 'maintenance')).toThrow();
    lease.release();
    const next = acquireSourceSupervisionAdmission(cwd, 'maintenance');
    next.release();
  });
  it('rejects a changed or released lease', () => {
    const lease = acquireSourceSupervisionAdmission(cwd, 'source');
    lease.release();
    expect(() => assertSourceSupervisionAdmission(lease, cwd, 'source')).toThrow();
  });
  it('leaves a substituted owner proof and lock untouched', () => {
    const requestId = 'c'.repeat(32);
    const lease = acquireSourceSupervisionAdmission(cwd, 'source', requestId);
    const common = assertSourceSupervisionAdmission(lease, cwd, 'source');
    const lock = path.join(common, 'delivery-supervision-admission-v1', 'writers', requestId);
    fs.unlinkSync(path.join(lock, 'owner.json'));
    fs.writeFileSync(path.join(lock, 'owner.json'), '{}', { mode: 0o600 });
    expect(() => lease.release()).toThrow();
    expect(fs.existsSync(lock)).toBe(true);
  });
  it('counts only a bounded exact native registry and reports a full registry', () => {
    const common = execFileSync('git', ['-C', cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir'],
      { encoding: 'utf8' }).trim();
    const root = path.join(common, 'delivery-supervision-v1');
    fs.mkdirSync(root, { mode: 0o700 });
    for (let i = 0; i < 256; i++) fs.mkdirSync(path.join(root, i.toString(16).padStart(32, '0')), { mode: 0o700 });
    expect(assertSourceSupervisionCapacity(cwd)).toEqual({ available: true });
    for (let i = 256; i < 272; i++) fs.mkdirSync(path.join(root, i.toString(16).padStart(32, '0')), { mode: 0o700 });
    expect(admissionApi.inspectSourceSupervisionCapacity(cwd)).toEqual({ limit: 272, live: 272, pending: 0 });
    expect(assertSourceSupervisionCapacity(cwd)).toEqual({ available: false });
  });
  it('counts an earlier writer reservation even before the native record exists', () => {
    const root = path.join(cwd, '.git', 'delivery-supervision-v1');
    fs.mkdirSync(root, { mode: 0o700 });
    for (let i = 0; i < 271; i++) fs.mkdirSync(path.join(root, i.toString(16).padStart(32, '0')), { mode: 0o700 });
    const first = 'a'.repeat(32), second = 'b'.repeat(32);
    const winner = acquireSourceSupervisionAdmission(cwd, 'source', first);
    expect(assertSourceSupervisionCapacity(cwd, first)).toEqual({ available: true });
    const contender = acquireSourceSupervisionAdmission(cwd, 'source', second);
    expect(assertSourceSupervisionCapacity(cwd, second)).toEqual({ available: false });
    contender.release(); winner.release();
    expect(fs.readdirSync(root)).toHaveLength(271);
  });
  it('a pre-record refusal releases registration, but a partial native directory retains it', () => {
    const id = 'a'.repeat(32);
    const a = acquireSourceSupervisionAdmission(cwd, 'source', id);
    const b = acquireSourceSupervisionAdmission(cwd, 'source');
    expect(() => registerSourceSupervision(a, cwd, () => { throw new Error('refused before allocating'); }))
      .toThrow('refused before allocating');
    expect(registerSourceSupervision(b, cwd, () => 1)).toBe(1);
    expect(() => registerSourceSupervision(a, cwd, () => {
      const live = path.join(cwd, '.git', 'delivery-supervision-v1');
      fs.mkdirSync(live, { mode: 0o700 });
      fs.mkdirSync(path.join(live, id), { mode: 0o700 });
      throw new Error('partial native record');
    }))
      .toThrow('partial native record');
    const persist = jest.fn();
    expect(() => registerSourceSupervision(b, cwd, persist)).toThrow();
    expect(persist).not.toHaveBeenCalled();
    a.release(); b.release();
    expect(() => acquireSourceSupervisionAdmission(cwd, 'maintenance')).toThrow();
  });
  it('a competing process waits for the real initial-registration fence and then proceeds', async () => {
    const script = require.resolve('./helpers/source-supervision-admission-race');
    const spawn = role => fork(script, [role], { cwd, execArgv: [], stdio: ['pipe', 'ignore', 'ignore', 'ipc'] });
    const first = spawn('first'), firstClosed = waitForChildClose(first);
    firstClosed.catch(() => {});
    let second, secondClosed;
    try {
      await waitForChildMessage(first, { accept: value => value.phase === 'holding' });
      second = spawn('contender'); secondClosed = waitForChildClose(second);
      secondClosed.catch(() => {});
      await waitForChildMessage(second, { accept: value => value.phase === 'contended' });
      first.stdin.end(Buffer.from([1]));
      expect(await Promise.all([firstClosed, secondClosed])).toEqual([{ code: 0, signal: null }, { code: 0, signal: null }]);
    } finally {
      first.stdin.destroy();
      for (const child of [first, second]) {
        if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      }
      await Promise.allSettled([firstClosed, secondClosed]);
    }
    const maintenance = acquireSourceSupervisionAdmission(cwd, 'maintenance');
    maintenance.release();
  }, 20000);
  it('shares admission across linked worktrees', () => {
    const linked = path.join(temp, 'linked');
    execFileSync('git', ['-C', cwd, '-c', 'user.name=Admission fixture', '-c', 'user.email=fixture@example.invalid',
      'commit', '--allow-empty', '-m', 'fixture'], { stdio: 'ignore' });
    execFileSync('git', ['-C', cwd, 'worktree', 'add', '-b', 'admission-test', linked], { stdio: 'ignore' });
    const lease = acquireSourceSupervisionAdmission(cwd, 'source');
    expect(() => acquireSourceSupervisionAdmission(linked, 'maintenance')).toThrow();
    const concurrent = acquireSourceSupervisionAdmission(linked, 'source');
    lease.release();
    expect(() => acquireSourceSupervisionAdmission(cwd, 'maintenance')).toThrow();
    concurrent.release();
    const maintenance = acquireSourceSupervisionAdmission(cwd, 'maintenance');
    expect(() => acquireSourceSupervisionAdmission(linked, 'source')).toThrow();
    maintenance.release();
    execFileSync('git', ['-C', cwd, 'worktree', 'remove', linked], { stdio: 'ignore' });
  });
  it('requires current isolated IDs and grants one synchronous exact publication permit', () => {
    const isolated = createSourceRetentionTestRepository();
    try {
      historyControl.initializeSourceHistoryControl(isolated);
      const id = admissionApi.proposeSourceSupervisionRequestId(isolated.cwd);
      expect(id).toMatch(/^[a-f0-9]{32}$/);
      expect(() => acquireSourceSupervisionAdmission(isolated.cwd, 'source', 'f'.repeat(32))).toThrow();
      const lease = acquireSourceSupervisionAdmission(isolated.cwd, 'source', id);
      expect(() => admissionApi.assertSourceHistoryPublication(isolated.common, id)).toThrow();
      expect(() => registerSourceSupervision(lease, isolated.cwd, () => true)).toThrow();
      admissionApi.claimSourceHistoryRequest(lease, isolated.cwd);
      registerSourceSupervision(lease, isolated.cwd, () => {
        expect(() => admissionApi.assertSourceHistoryPublication(isolated.common, 'e'.repeat(32))).toThrow();
        expect(admissionApi.assertSourceHistoryPublication(isolated.common, id)).toBeUndefined();
        expect(() => admissionApi.assertSourceHistoryPublication(isolated.common, id)).toThrow();
        return true;
      });
      lease.release();
      expect(admissionApi.proposeSourceSupervisionRequestId(isolated.cwd)).not.toBe(id);
    } finally { isolated.cleanup(); }
  });
  it('pending history refuses capacity observation and admission before publishing a marker', () => {
    const isolated = createSourceRetentionTestRepository();
    try {
      historyControl.initializeSourceHistoryControl(isolated);
      const requestId = admissionApi.proposeSourceSupervisionRequestId(isolated.cwd);
      const pending = path.join(isolated.common, historyControl.SOURCE_HISTORY_ROOT, historyControl.SOURCE_HISTORY_PENDING);
      fs.writeFileSync(pending, JSON.stringify({ version: 2, action: 'archive', requestId }), { flag: 'wx', mode: 0o600 });
      expect(() => acquireSourceSupervisionAdmission(isolated.cwd, 'source', requestId)).toThrow();
      expect(() => acquireSourceSupervisionAdmission(isolated.cwd, 'maintenance')).toThrow();
      expect(() => admissionApi.inspectSourceSupervisionCapacity(isolated.cwd)).toThrow();
      expect(fs.existsSync(path.join(isolated.common, 'delivery-supervision-admission-v1'))).toBe(false);
    } finally { isolated.cleanup(); }
  });
});
