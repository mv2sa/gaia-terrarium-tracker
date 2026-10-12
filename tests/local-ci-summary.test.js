'use strict';

const path = require('path');
const summary = require('../scripts/local-ci/summary');

describe('local-ci summary', () => {
  describe('getCommitSha', () => {
    it('trims the git output', () => {
      expect(summary.getCommitSha({ execImpl: () => 'abc123\n' })).toBe('abc123');
    });

    it('returns "unknown" instead of throwing when git fails', () => {
      expect(summary.getCommitSha({ execImpl: () => { throw new Error('not a repo'); } })).toBe('unknown');
    });
  });

  describe('buildRunSummary', () => {
    const commandsById = new Map([['check-design', { id: 'check-design', run: { cmd: 'npm', args: ['run', 'check:design'] } }]]);

    it('matches the designed schema and resolves exactCommand from the manifest', () => {
      const result = summary.buildRunSummary({
        commitSha: 'abc123',
        invokedAt: '2024-01-01T00:00:00.000Z',
        args: ['structure'],
        stageResults: [{ stage: 'structure', status: 'pass', commands: [{ label: 'check-design', status: 'pass', durationMs: 42, blocking: true }] }],
        commandsById
      });
      expect(result).toEqual({
        commitSha: 'abc123',
        invokedAt: '2024-01-01T00:00:00.000Z',
        args: ['structure'],
        stages: [
          {
            name: 'structure',
            status: 'pass',
            commands: [{ name: 'check-design', status: 'pass', blocking: true, durationMs: 42, exactCommand: 'npm run check:design' }]
          }
        ]
      });
    });

    it('falls back to the raw label when a command id is not found in commandsById', () => {
      const result = summary.buildRunSummary({
        commitSha: 'abc',
        invokedAt: 'now',
        args: [],
        stageResults: [{ stage: 'python', status: 'fail', commands: [{ label: 'unknown-id', status: 'fail', durationMs: 1, blocking: true }] }],
        commandsById: new Map()
      });
      expect(result.stages[0].commands[0].exactCommand).toBe('unknown-id');
    });

    it('defaults blocking to true when the stage-runner result omits it', () => {
      const result = summary.buildRunSummary({
        commitSha: 'abc',
        invokedAt: 'now',
        args: [],
        stageResults: [{ stage: 'node', status: 'pass', commands: [{ label: 'test', status: 'pass', durationMs: 1 }] }],
        commandsById: new Map()
      });
      expect(result.stages[0].commands[0].blocking).toBe(true);
    });
  });

  describe('formatHumanSummary', () => {
    it('includes the commit SHA, a copy-pasteable invocation line, and an overall PASS rollup', () => {
      const text = summary.formatHumanSummary({
        commitSha: 'abc123',
        invokedAt: '2024-01-01T00:00:00.000Z',
        args: ['structure', 'lint'],
        stages: [{ name: 'structure', status: 'pass', commands: [{ name: 'check-design', status: 'pass', blocking: true, durationMs: 10, exactCommand: 'npm run check:design' }] }]
      });
      expect(text).toContain('abc123');
      expect(text).toContain('node scripts/local-ci.js structure lint');
      expect(text).toContain('PASS');
      expect(text).toMatch(/overall: PASS/);
    });

    it('reports a non-blocking failed command as WARN, and the overall rollup still says PASS', () => {
      const text = summary.formatHumanSummary({
        commitSha: 'abc123',
        invokedAt: 'now',
        args: [],
        stages: [{ name: 'visual', status: 'warn', commands: [{ name: 'test-visual', status: 'fail', blocking: false, durationMs: 10, exactCommand: 'npm run test:visual' }] }]
      });
      expect(text).toContain('WARN');
      expect(text).not.toMatch(/\bFAIL\b.*test-visual/);
      expect(text).toMatch(/overall: PASS/);
    });

    it('reports a blocking failed command as FAIL, and the overall rollup says FAIL', () => {
      const text = summary.formatHumanSummary({
        commitSha: 'abc123',
        invokedAt: 'now',
        args: [],
        stages: [{ name: 'lint', status: 'fail', commands: [{ name: 'lint-js', status: 'fail', blocking: true, durationMs: 10, exactCommand: 'npm run lint:js' }] }]
      });
      expect(text).toContain('FAIL');
      expect(text).toMatch(/overall: FAIL/);
    });

    it('renders a skipped-by-fail-fast stage label verbatim (no commands to list)', () => {
      const text = summary.formatHumanSummary({
        commitSha: 'abc123',
        invokedAt: 'now',
        args: [],
        stages: [{ name: 'browser', status: 'skipped-by-fail-fast', commands: [] }]
      });
      expect(text).toContain('SKIPPED-BY-FAIL-FAST');
    });
  });

  describe('writeSummary', () => {
    it('creates the scratch dir and writes parseable, pretty-printed JSON to last-run.json', () => {
      const writeFileImpl = jest.fn();
      const mkdirImpl = jest.fn();
      const runSummary = { commitSha: 'abc', invokedAt: 'now', args: [], stages: [] };
      const target = summary.writeSummary(runSummary, { writeFileImpl, mkdirImpl, opts: { root: '/fake/root' } });
      expect(target).toBe(path.join('/fake/root', '.local-ci-tmp', 'last-run.json'));
      expect(mkdirImpl).toHaveBeenCalledWith(path.join('/fake/root', '.local-ci-tmp'), { recursive: true });
      expect(writeFileImpl).toHaveBeenCalledWith(target, expect.stringContaining('"commitSha": "abc"'));
      expect(() => JSON.parse(writeFileImpl.mock.calls[0][1])).not.toThrow();
    });

    it('checks scratch-root safety before creating or writing the summary', () => {
      const writeFileImpl = jest.fn();
      const mkdirImpl = jest.fn();
      const assertSafeImpl = jest.fn(() => {
        throw new Error('scratch root is a symlink');
      });

      expect(() => summary.writeSummary(
        { commitSha: 'abc', invokedAt: 'now', args: [], stages: [] },
        { writeFileImpl, mkdirImpl, assertSafeImpl, opts: { root: '/fake/root' } }
      )).toThrow('scratch root is a symlink');
      expect(mkdirImpl).not.toHaveBeenCalled();
      expect(writeFileImpl).not.toHaveBeenCalled();
    });
  });

  describe('readLastRun', () => {
    it('returns null when no last-run.json exists yet', () => {
      expect(summary.readLastRun({ existsSyncImpl: () => false, opts: {} })).toBeNull();
    });

    it('returns the parsed summary when the file exists and is valid JSON', () => {
      const parsed = summary.readLastRun({
        existsSyncImpl: () => true,
        readFileImpl: () => JSON.stringify({ commitSha: 'abc', stages: [] }),
        opts: {}
      });
      expect(parsed).toEqual({ commitSha: 'abc', stages: [] });
    });

    it('returns null (never throws) when the file contains invalid JSON', () => {
      const parsed = summary.readLastRun({ existsSyncImpl: () => true, readFileImpl: () => '{not json', opts: {} });
      expect(parsed).toBeNull();
    });
  });

  describe('buildFailureSummary', () => {
    it('matches the designed schema for an early-exit failure (no stage results at all)', () => {
      const result = summary.buildFailureSummary({
        commitSha: 'abc123',
        invokedAt: '2024-01-01T00:00:00.000Z',
        args: ['--only'],
        phase: 'argv',
        messages: ['--only requires a non-empty value.']
      });
      expect(result).toEqual({
        commitSha: 'abc123',
        invokedAt: '2024-01-01T00:00:00.000Z',
        args: ['--only'],
        phase: 'argv',
        messages: ['--only requires a non-empty value.']
      });
    });
  });

  describe('formatFailureSummary', () => {
    it('includes the commit SHA, a copy-pasteable invocation line, the phase, and every message, with an overall FAIL rollup', () => {
      const text = summary.formatFailureSummary({
        commitSha: 'abc123',
        invokedAt: '2024-01-01T00:00:00.000Z',
        args: ['bogus-stage'],
        phase: 'stage-resolution',
        messages: ['Unknown stage(s): bogus-stage. Valid stages: structure, lint (or "all").']
      });
      expect(text).toContain('abc123');
      expect(text).toContain('node scripts/local-ci.js bogus-stage');
      expect(text).toContain('phase: stage-resolution');
      expect(text).toContain('Unknown stage(s): bogus-stage');
      expect(text).toMatch(/overall: FAIL/);
    });

    it('renders every message in a multi-message failure (e.g. several preflight errors plus the summary sentence)', () => {
      const text = summary.formatFailureSummary({
        commitSha: 'abc123',
        invokedAt: 'now',
        args: ['lint'],
        phase: 'preflight',
        messages: ['ruff was not found on PATH.', 'yamllint was not found on PATH.', 'preflight failed; see errors above.']
      });
      expect(text).toContain('ruff was not found on PATH.');
      expect(text).toContain('yamllint was not found on PATH.');
      expect(text).toContain('preflight failed; see errors above.');
    });
  });

  describe('writeFailureSummary', () => {
    it('creates the scratch dir and writes parseable, pretty-printed JSON to last-failure.json (not last-run.json)', () => {
      const writeFileImpl = jest.fn();
      const mkdirImpl = jest.fn();
      const failureSummary = { commitSha: 'abc', invokedAt: 'now', args: [], phase: 'argv', messages: ['bad arg'] };
      const target = summary.writeFailureSummary(failureSummary, { writeFileImpl, mkdirImpl, opts: { root: '/fake/root' } });
      expect(target).toBe(path.join('/fake/root', '.local-ci-tmp', 'last-failure.json'));
      expect(mkdirImpl).toHaveBeenCalledWith(path.join('/fake/root', '.local-ci-tmp'), { recursive: true });
      expect(writeFileImpl).toHaveBeenCalledWith(target, expect.stringContaining('"phase": "argv"'));
      expect(() => JSON.parse(writeFileImpl.mock.calls[0][1])).not.toThrow();
    });

    it('checks scratch-root safety before writing an early-failure record', () => {
      const writeFileImpl = jest.fn();
      const mkdirImpl = jest.fn();
      const assertSafeImpl = jest.fn(() => {
        throw new Error('scratch root is a symlink');
      });

      expect(() => summary.writeFailureSummary(
        { commitSha: 'abc', invokedAt: 'now', args: [], phase: 'argv', messages: ['bad args'] },
        { writeFileImpl, mkdirImpl, assertSafeImpl, opts: { root: '/fake/root' } }
      )).toThrow('scratch root is a symlink');
      expect(mkdirImpl).not.toHaveBeenCalled();
      expect(writeFileImpl).not.toHaveBeenCalled();
    });
  });
});
