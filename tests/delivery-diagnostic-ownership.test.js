'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { spawn } = require('child_process');
const { runCandidateDiagnostic } = require('../scripts/local-ci/delivery-preflight');
const { receiptStore } = require('../scripts/local-ci/gate-receipt');

function candidate() {
  return { fingerprint: 'a'.repeat(64), candidateTree: 'b'.repeat(40), comparisonBase: 'c'.repeat(40) };
}

const isolatedResourceObservers = {
  capacity: () => ({ disk: { freeBytes: 16 * 1024 ** 3 }, inodes: { freeInodes: 100000 } }),
  storage: () => ({ status: 'available', performanceClass: 'solid-state' }),
  quota: () => ({ visibility: 'mount-options', status: 'within-limit' }),
  admission: () => ({ status: 'clear' }), processObserver: () => ({ status: 'clear' })
};
const isolatedLease = () => () => {};

describe('diagnostic snapshot exclusion ownership', () => {
  let root;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'diagnostic-ownership-'));
    fs.chmodSync(root, 0o700);
    execFileSync('/usr/bin/git', ['init', '-q'], { cwd: root });
    fs.chmodSync(path.join(root, '.git'), 0o700);
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  test('acquires existing receipt-store exclusion before capture and preserves current/run bytes', async () => {
    const store = receiptStore(root);
    store.publish({ version: 1, status: 'passed', runId: 'old-receipt', startedAt: 1, endedAt: 2 });
    const currentPath = path.join(store.directory, 'current.json');
    const runPath = path.join(store.directory, 'run.json');
    fs.writeFileSync(runPath, JSON.stringify({ version: 1, runId: 'old-run', phase: 'terminal', status: 'failed', startedAt: 1,
      endedAt: 2, terminal: true, owner: { pid: 3, startTicks: '4', bootId: '5'.repeat(8) + '-1111-4111-8111-111111111111', token: '6'.repeat(8) + '-1111-4111-8111-111111111111' },
      candidate: null, cleanupState: 'clean' }), { mode: 0o600 });
    const beforeCurrent = fs.readFileSync(currentPath);
    const beforeRun = fs.readFileSync(runPath);
    const events = [];
    const dispos = { cwd: path.join(root, 'snapshot'), verify: jest.fn(() => events.push('verify')), cleanup: jest.fn(() => events.push('cleanup')) };
    const result = await runCandidateDiagnostic({ cwd: root, mode: 'preflight', resourceObservers: isolatedResourceObservers, acquireLease: isolatedLease,
      capture: jest.fn(() => { events.push('capture'); return candidate(); }),
      snapshot: jest.fn(() => dispos),
      run: jest.fn(async ({ registerConsumer }) => {
        events.push('run');
        const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 50)']);
        await new Promise(resolve => child.once('spawn', resolve));
        const release = registerConsumer({ pid: child.pid });
        await new Promise(resolve => child.once('close', resolve));
        release();
        return { commands: [], results: [] };
      }),
      evidenceFactory: () => ({ publish: jest.fn() })
    });

    expect(result.fullRun).toBe(false);
    expect(result.receiptPublished).toBe(false);
    expect(events.indexOf('capture')).toBeLessThan(events.indexOf('verify'));
    expect(dispos.cleanup).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(currentPath)).toEqual(beforeCurrent);
    expect(fs.readFileSync(runPath)).toEqual(beforeRun);
  });

  test('existing active receipt lock refuses before candidate capture and never reclaims it', async () => {
    const store = receiptStore(root);
    const existing = store.lock();
    const capture = jest.fn(() => candidate());
    const result = await runCandidateDiagnostic({ cwd: root, capture, resourceObservers: isolatedResourceObservers, acquireLease: isolatedLease,
      snapshot: jest.fn(), run: jest.fn(), evidenceFactory: () => ({ publish: jest.fn() }) });
    expect(capture).not.toHaveBeenCalled();
    expect(result.success).toBe(false);
    expect(result.fullRun).toBe(false);
    existing();
  });

  test('cleanupUnknown retains exclusion and performs no post-run snapshot verification, report read, or cleanup', async () => {
    const calls = [];
    let survivor;
    const unlock = jest.fn(() => calls.push('unlock'));
    unlock.registerConsumer = jest.fn(() => jest.fn());
    const disposable = {
      cwd: path.join(root, 'snapshot'),
      verify: jest.fn(() => calls.push('verify')),
      cleanup: jest.fn(() => calls.push('snapshot-delete'))
    };
    const evidence = { publish: jest.fn(summary => calls.push(['metadata', summary.cleanupCertain])) };
    const run = jest.fn(async () => {
      survivor = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      await new Promise(resolve => survivor.once('spawn', resolve));
      const error = new Error('PRIVATE_CHILD_ERROR');
      error.cleanupUnknown = true;
      throw error;
    });
    const result = await runCandidateDiagnostic({ cwd: root, mode: 'preflight', resourceObservers: isolatedResourceObservers, acquireLease: isolatedLease,
      capture: () => candidate(), snapshot: () => disposable, run,
      receiptStoreImpl: () => ({ lock: options => { expect(options).toEqual({ reclaim: false }); return unlock; } }),
      evidenceFactory: () => evidence,
      gitImpl: () => path.join(root, '.git')
    });

    try {
      expect(survivor.exitCode).toBeNull();
      expect(result.cleanupUnknown).toBe(true);
      expect(disposable.verify).toHaveBeenCalledTimes(1); // before execution only
      expect(disposable.cleanup).not.toHaveBeenCalled();
      expect(unlock).not.toHaveBeenCalled();
      expect(calls).toContainEqual(['metadata', false]);
      expect(JSON.stringify(result)).not.toContain('PRIVATE_CHILD_ERROR');
    } finally {
      if (survivor.exitCode === null && survivor.signalCode === null) {
        const closed = new Promise(resolve => survivor.once('close', resolve));
        survivor.kill('SIGKILL');
        await closed;
      }
    }
  });

  test('known terminated failure may clean snapshot and release exclusion after termination', async () => {
    const events = [];
    const unlock = jest.fn(() => events.push('unlock'));
    unlock.registerConsumer = jest.fn(() => () => events.push('consumer-released'));
    const disposable = { cwd: path.join(root, 'snapshot'), verify: jest.fn(), cleanup: jest.fn(() => events.push('cleanup')) };
    const result = await runCandidateDiagnostic({ cwd: root, mode: 'preflight', resourceObservers: isolatedResourceObservers, acquireLease: isolatedLease,
      capture: () => candidate(), snapshot: () => disposable,
      run: async ({ registerConsumer }) => {
        registerConsumer({ pid: process.pid })();
        return { commands: [], results: [] };
      },
      receiptStoreImpl: () => ({ lock: () => unlock }),
      evidenceFactory: () => ({ publish: () => events.push('retain') }),
      gitImpl: () => path.join(root, '.git')
    });
    expect(result.success).toBe(false);
    expect(disposable.cleanup).toHaveBeenCalledTimes(1);
    expect(events.indexOf('consumer-released')).toBeLessThan(events.indexOf('unlock'));
    expect(events).toContain('cleanup');
  });
});
