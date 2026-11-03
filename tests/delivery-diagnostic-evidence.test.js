'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createDiagnosticEvidence } = require('../scripts/local-ci/diagnostic-evidence');
const { createFailureSummary } = require('../scripts/local-ci/failure-summary');
const { ALL_STAGE_COMMANDS } = require('../scripts/local-ci/command-manifest');

function summary(runId, byte = 'a') {
  return createFailureSummary({ runId, candidate: { fingerprint: byte.repeat(64), candidateTree: byte.repeat(40) },
    commands: ['check-design', 'check-size'], trustedCommands: ALL_STAGE_COMMANDS,
    results: [{ id: 'check-design', status: 'fail', exitCode: 1, signal: null, durationMs: 20 }], outcome: 'failed' });
}

describe('fixed diagnostic evidence slots', () => {
  let root, directory;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'diagnostic-evidence-'));
    fs.chmodSync(root, 0o700);
    directory = path.join(root, 'git', 'worktree', 'ex02-diagnostic-evidence');
    fs.mkdirSync(path.dirname(directory), { recursive: true, mode: 0o700 });
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  test('independent instances observe the same persistent bounded current/previous slots', () => {
    const first = createDiagnosticEvidence({ directory });
    const second = createDiagnosticEvidence({ directory });
    const one = summary('run-one', '1');
    const two = summary('run-two', '2');
    first.publish(one);
    second.publish(two);

    expect(first.read()).toEqual({ current: two, previous: one });
    expect(second.read()).toEqual({ current: two, previous: one });
    const names = fs.readdirSync(directory).sort();
    expect(names).toEqual(['current.json', 'failure-a.json', 'failure-b.json']);
    for (const name of names) {
      const stat = fs.lstatSync(path.join(directory, name));
      expect(stat.mode & 0o777).toBe(0o600);
      expect(stat.nlink).toBe(1);
    }
    expect(fs.lstatSync(directory).mode & 0o777).toBe(0o700);
  });

  test('failed export preserves previously selected current evidence', () => {
    const evidence = createDiagnosticEvidence({ directory });
    const previous = summary('retained-run', '3');
    evidence.publish(previous);

    const invalid = { ...summary('bad-run', '4'), failed: [{ raw: 'not an allowed schema' }], commands: Array(257).fill({}) };
    expect(() => evidence.publish(invalid)).toThrow();
    expect(evidence.read().current).toEqual(previous);
  });

  test('persistent budget rejects an oversized record before changing current evidence', () => {
    const evidence = createDiagnosticEvidence({ directory });
    const previous = summary('retained-run', '5');
    evidence.publish(previous);
    const tooLarge = { ...summary('large-run', '6'), diagnostic: {
      version: 1, outcome: 'failed', exitCode: 1, signal: null, failedFiles: [],
      testCases: [], repro: { cmd: 'node', args: ['x'.repeat(130000)] }
    } };
    expect(() => evidence.publish(tooLarge)).toThrow(/Invalid diagnostic repro|record budget|Invalid diagnostic summary/);
    expect(evidence.read().current).toEqual(previous);
  });

  test('read-only mode does not create missing evidence directory', () => {
    const missing = path.join(root, 'missing', 'evidence');
    const evidence = createDiagnosticEvidence({ directory: missing, createIfMissing: false });
    expect(evidence.read()).toEqual({ current: null, previous: null });
    expect(fs.existsSync(missing)).toBe(false);
    expect(() => evidence.publish(summary('x', '7'))).toThrow(/absent/);
  });

  test('incomplete fixed pending slot does not hide prior current evidence and blocks replacement', () => {
    const evidence = createDiagnosticEvidence({ directory });
    const prior = summary('prior-run', '8');
    evidence.publish(prior);
    fs.writeFileSync(path.join(directory, 'pending.json'), '{"incomplete":', { mode: 0o600 });
    expect(evidence.read().current).toEqual(prior);
    expect(() => evidence.publish(summary('new-run', '9'))).toThrow(/pending slot/);
    expect(evidence.read().current).toEqual(prior);
  });

  test('pointer export failure preserves both prior evidence generations', () => {
    const evidence = createDiagnosticEvidence({ directory });
    const first = summary('first-run', '1');
    const second = summary('second-run', '2');
    evidence.publish(first);
    evidence.publish(second);

    const io = new Proxy(fs, {
      get(target, property) {
        if (property === 'renameSync') return (source, targetPath) => {
          if (targetPath === path.join(directory, 'current.json')) throw new Error('injected pointer replacement failure');
          return fs.renameSync(source, targetPath);
        };
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      }
    });
    const failing = createDiagnosticEvidence({ directory, fsImpl: io });
    expect(() => failing.publish(summary('uncommitted-run', '3'))).toThrow(/pointer replacement failure/);
    expect(evidence.read()).toEqual({ current: second, previous: first });
  });
});
