'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawn } = require('child_process');
const { gateStatus } = require('../scripts/local-ci/gate-status');
const { receiptStore, bootId } = require('../scripts/local-ci/gate-receipt');
const { createDiagnosticEvidence } = require('../scripts/local-ci/diagnostic-evidence');
const { createFailureSummary } = require('../scripts/local-ci/failure-summary');
const { ALL_STAGE_COMMANDS } = require('../scripts/local-ci/command-manifest');

describe('read-only gate-status API', () => {
  let root, child;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-status-'));
    fs.chmodSync(root, 0o700);
    child = null;
    execFileSync('git', ['init', '-q'], { cwd: root });
    fs.chmodSync(path.join(root, '.git'), 0o700);
  });

  afterEach(async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      const closed = new Promise(resolve => child.once('close', resolve));
      child.kill('SIGKILL'); await closed;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  test('non-creating: returns uninitialized status without creating evidence directory or files', () => {
    const evidenceDir = path.join(root, '.git', 'ex02-full-gate');
    expect(fs.existsSync(evidenceDir)).toBe(false);

    const status = gateStatus({ cwd: root });
    expect(status).toEqual({
      run: null,
      lastPhase: 'none',
      terminal: false,
      ownerLiveness: 'none',
      cleanupUnknown: false
    });

    // Strictly read-only: directory was NOT created
    expect(fs.existsSync(evidenceDir)).toBe(false);
  });

  test('attaches only current matching failed-run summary, never historical summary to a different run', () => {
    const fingerprint = 'a'.repeat(64), candidateTree = 'b'.repeat(40);
    const store = receiptStore(root);
    const unlock = store.lock();
    store.recordRun({ runId: 'failed-current', phase: 'terminal', status: 'failed', startedAt: 1000, endedAt: 2000,
      terminal: true, candidate: { fingerprint, candidateTree }, cleanupState: 'clean' });
    unlock();
    const evidence = createDiagnosticEvidence({ directory: path.join(root, '.git', 'ex02-diagnostic-evidence') });
    const old = createFailureSummary({ runId: 'failed-old', candidate: { fingerprint, candidateTree },
      commands: ['check-design'], trustedCommands: ALL_STAGE_COMMANDS,
      results: [{ id: 'check-design', status: 'fail', exitCode: 1, signal: null, durationMs: 20 }], outcome: 'failed' });
    evidence.publish(old);
    expect(gateStatus({ cwd: root })).not.toHaveProperty('failureSummary');

    const current = { ...old, runId: 'failed-current' };
    evidence.publish(current);
    const status = gateStatus({ cwd: root });
    expect(status.failureSummary).toMatchObject({ runId: 'failed-current', failedCount: 1, notStartedCount: 0,
      failed: [{ id: 'check-design', status: 'fail', exitCode: 1 }] });
  });

  test('active run: observes alive owner, phase, and non-terminal state without writing files', () => {
    const store = receiptStore(root);
    const unlock = store.lock();
    store.setPhase('verifying');
    store.recordRun({
      runId: 'run-active',
      phase: 'verifying',
      status: 'running',
      startedAt: 1000,
      endedAt: null,
      terminal: false,
      cleanupState: 'running'
    });

    try {
      const status1 = gateStatus({ cwd: root });
      expect(status1.ownerLiveness).toBe('alive');
      expect(status1.lastPhase).toBe('verifying');
      expect(status1.terminal).toBe(false);
      expect(status1.cleanupUnknown).toBe(false);
      expect(status1.run).toEqual({
        runId: 'run-active',
        phase: 'verifying',
        status: 'running',
        startedAt: 1000,
        endedAt: null,
        terminal: false,
        cleanupState: 'running'
      });

      store.setPhase('running');
      store.recordRun({
        runId: 'run-active',
        phase: 'running',
        status: 'running',
        startedAt: 1000,
        endedAt: null,
        terminal: false
        ,cleanupState: 'running'
      });

      const status2 = gateStatus({ cwd: root });
      expect(status2.lastPhase).toBe('running');
      expect(status2.run.phase).toBe('running');
    } finally {
      unlock();
    }
  });

  test('completed terminal run: observes terminal status, receipt, and released lock', () => {
    const store = receiptStore(root);
    const unlock = store.lock();
    store.setPhase('running');
    store.publish({
      version: 1,
      status: 'passed',
      runId: 'run-terminal',
      startedAt: 2000,
      endedAt: 2500,
      bootId: bootId(),
      commands: [{ id: 'test', status: 'pass' }]
    });
    store.recordRun({
      runId: 'run-terminal',
      phase: 'terminal',
      status: 'passed',
      startedAt: 2000,
      endedAt: 2500,
      terminal: true,
      cleanupState: 'clean'
    });
    unlock();

    const status = gateStatus({ cwd: root });
    expect(status.ownerLiveness).toBe('none');
    expect(status.cleanupUnknown).toBe(false);
    expect(status.terminal).toBe(true);
    expect(status.lastPhase).toBe('terminal');
    expect(status.run).toEqual({
      runId: 'run-terminal',
      phase: 'terminal',
      status: 'passed',
      startedAt: 2000,
      endedAt: 2500,
      terminal: true
    });
    expect(status.receipt).toEqual({
      runId: 'run-terminal',
      status: 'passed',
      startedAt: 2000,
      endedAt: 2500
    });
  });

  test('after owner loss via real SIGKILL: queries dead owner, cleanup unknown, non-terminal, without inferred cause', async () => {
    const store = receiptStore(root);
    const script = `
      const { receiptStore } = require(${JSON.stringify(path.resolve(__dirname, '../scripts/local-ci/gate-receipt'))});
      const store = receiptStore(${JSON.stringify(root)});
      const unlock = store.lock();
      store.setPhase('running');
      store.recordRun({
        runId: 'run-crashed',
        phase: 'running',
        status: 'running',
        startedAt: 5000,
        endedAt: null,
        terminal: false,
        cleanupState: 'running'
      });
      process.stdout.write('locked\\n');
      setInterval(() => {}, 1000);
    `;

    child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'inherit'] });
    let output = '';
    await new Promise(resolve => {
      child.stdout.on('data', chunk => {
        output += chunk.toString('utf8');
        if (output.includes('locked\n')) resolve();
      });
    });

    // Check status while child is alive
    const liveStatus = gateStatus({ cwd: root });
    expect(liveStatus.ownerLiveness).toBe('alive');
    expect(liveStatus.cleanupUnknown).toBe(false);

    // Terminate child abruptly via SIGKILL (simulating crash / owner loss)
    const exitPromise = new Promise(resolve => child.once('exit', resolve));
    child.kill('SIGKILL');
    await exitPromise;

    // Query status after owner loss
    const deadStatus = gateStatus({ cwd: root });
    expect(deadStatus.ownerLiveness).toBe('dead');
    expect(deadStatus.cleanupUnknown).toBe(true);
    expect(deadStatus.terminal).toBe(false);
    expect(deadStatus.lastPhase).toBe('running');
    expect(deadStatus.run).toEqual({
      runId: 'run-crashed',
      phase: 'running',
      status: 'running',
      startedAt: 5000,
      endedAt: null,
      terminal: false,
      cleanupState: 'running'
    });

    // Does not invent / infer a lost cause
    expect(deadStatus.cause).toBeUndefined();
    expect(deadStatus.inferredCause).toBeUndefined();

    // Verify query was strictly read-only: lock was NOT reclaimed or modified
    const lockOwner = JSON.parse(fs.readFileSync(path.join(root, '.git/ex02-full-gate/lock/owner.json'), 'utf8'));
    expect(lockOwner.pid).toBe(child.pid);
  });

  test('safe enums: returns strictly safe types without paths or raw environment leakage', () => {
    const store = receiptStore(root);
    const unlock = store.lock();
    store.publish({
      version: 1,
      status: 'passed',
      runId: 'run-safe',
      startedAt: 3000,
      endedAt: 3200,
      bootId: bootId(),
      commands: [{ id: 'test', status: 'pass' }]
    });
    store.recordRun({
      runId: 'run-safe',
      phase: 'terminal',
      status: 'passed',
      startedAt: 3000,
      endedAt: 3200,
      terminal: true
    });
    unlock();

    const status = gateStatus({ cwd: root });
    const json = JSON.stringify(status);

    // No absolute paths leaked
    expect(json).not.toContain(root);
    expect(json).not.toContain('/home/');
    expect(json).not.toContain('/usr/');

    // No environment leaks
    expect(json).not.toContain('PATH=');
    expect(json).not.toContain('NODE_');
  });

  test('statusprivacy symlink: symlinked evidence directory fails closed as refused/unknown with no leaks', () => {
    const evidenceDir = path.join(root, '.git', 'ex02-full-gate');
    const targetDir = fs.mkdtempSync(path.join(os.tmpdir(), 'target-gate-'));
    try {
      fs.symlinkSync(targetDir, evidenceDir);
      const status = gateStatus({ cwd: root });
      expect(status.status).toBe('refused');
      expect(status.ownerLiveness).toBe('unknown');
      expect(status.cleanupUnknown).toBe(true);
      expect(status.terminal).toBe(false);
      expect(status.lastPhase).toBe('unknown');
      expect(status.run).toBeNull();

      const json = JSON.stringify(status);
      expect(json).not.toContain(targetDir);
      expect(json).not.toContain('/home/');
    } finally {
      fs.rmSync(targetDir, { recursive: true, force: true });
    }
  });

  test('run binding: does not report old terminal state when new owner is active', () => {
    const store = receiptStore(root);
    // Old terminal run record exists from previous execution
    const oldRunId = 'a1b2c3d4-1111-2222-3333-444455556666';
    const oldToken = 'b2c3d4e5-2222-3333-4444-555566667777';
    fs.writeFileSync(path.join(root, '.git/ex02-full-gate/run.json'), JSON.stringify({
      version: 1,
      runId: oldRunId,
      phase: 'terminal',
      status: 'passed',
      startedAt: 1000,
      endedAt: 2000,
      terminal: true,
      owner: { pid: process.pid, startTicks: require('../scripts/local-ci/gate-receipt').startTicks(process.pid), bootId: bootId(), token: oldToken },
      candidate: null,
      cleanupState: 'clean'
    }), { mode: 0o600 });

    // New owner is currently running
    const unlock = store.lock();
    store.setPhase('running');
    try {
      const status = gateStatus({ cwd: root });
      expect(status.ownerLiveness).toBe('alive');
      expect(status.terminal).toBe(false); // MUST NOT infer terminal from old record
      expect(status.lastPhase).toBe('running');
      expect(status.cleanupUnknown).toBe(true);
    } finally {
      unlock();
    }
  });
});
