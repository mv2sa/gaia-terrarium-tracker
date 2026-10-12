'use strict';

const {
  BUDGETS,
  RATCHETED,
  SCOPED_INSTRUCTIONS,
  BASELINE_FILE,
  countLines,
  evaluate,
  evaluateScoped,
  measure,
  measureScoped,
  parseBaseline,
  run
} = require('../scripts/check-docs-size');

const path = require('path');

function baselineAt(sizes) {
  const files = {};
  for (const file of RATCHETED) files[file] = sizes[file];
  return { files };
}

function readerFor(sizes, baseline) {
  return filePath => {
    const name = path.basename(filePath);
    if (name === BASELINE_FILE) return JSON.stringify(baseline);
    const key = Object.keys(sizes).find(candidate => filePath.endsWith(candidate));
    return 'x\n'.repeat(sizes[key]);
  };
}

const NOMINAL = {
  'AGENTS.md': 10,
  '.github/copilot-instructions.md': 10,
  'docs/README.md': 10,
  'docs/agent/review-planning-guide.md': 10,
  'README.md': 20,
  'DESIGN.md': 20,
  'docs/backend-architecture.md': 20,
  'docs/frontend-architecture.md': 20
};

describe('documentation context-budget gate', () => {
  test('counts lines with mixed and missing terminators', () => {
    expect(countLines('')).toBe(0);
    expect(countLines('a\n')).toBe(1);
    expect(countLines('a\nb')).toBe(2);
    expect(countLines('a\r\nb\r\n')).toBe(2);
    expect(countLines('a\rb')).toBe(2);
  });

  test('parses a baseline and rejects malformed input', () => {
    expect(parseBaseline('{"files":{"README.md":5}}')).toEqual({ files: { 'README.md': 5 } });
    expect(parseBaseline('{"README.md":5}')).toEqual({ files: { 'README.md': 5 } });
    expect(() => parseBaseline('{')).toThrow('Unable to parse');
    expect(() => parseBaseline('[]')).toThrow('must contain a "files" object');
    expect(() => parseBaseline('{"files":{"README.md":-1}}')).toThrow('invalid line count');
    expect(() => parseBaseline('{"files":{"README.md":1.5}}')).toThrow('invalid line count');
  });

  test('passes when every document is within budget and at baseline', () => {
    const result = evaluate(NOMINAL, baselineAt(NOMINAL));
    expect(result.budgetFailures).toEqual([]);
    expect(result.ratchetFailures).toEqual([]);
    expect(result.shrunk).toEqual([]);
  });

  test('fails an always-loaded document that exceeds its budget', () => {
    const sizes = { ...NOMINAL, 'AGENTS.md': BUDGETS['AGENTS.md'] + 1 };
    const { budgetFailures } = evaluate(sizes, baselineAt(sizes));
    expect(budgetFailures).toEqual([
      { file: 'AGENTS.md', actual: BUDGETS['AGENTS.md'] + 1, budget: BUDGETS['AGENTS.md'] }
    ]);
  });

  test('fails a routed reference document that grew past its baseline', () => {
    const baseline = baselineAt(NOMINAL);
    const sizes = { ...NOMINAL, 'DESIGN.md': NOMINAL['DESIGN.md'] + 1 };
    const { ratchetFailures } = evaluate(sizes, baseline);
    expect(ratchetFailures).toEqual([
      { file: 'DESIGN.md', actual: 21, recorded: 20, reason: 'grew' }
    ]);
  });

  test('allows shrinking and reports it', () => {
    const baseline = baselineAt(NOMINAL);
    const sizes = { ...NOMINAL, 'DESIGN.md': NOMINAL['DESIGN.md'] - 5 };
    const { ratchetFailures, shrunk } = evaluate(sizes, baseline);
    expect(ratchetFailures).toEqual([]);
    expect(shrunk).toEqual([{ file: 'DESIGN.md', actual: 15, recorded: 20 }]);
  });

  test('fails a missing baseline entry so removal cannot escape the ratchet', () => {
    const baseline = baselineAt(NOMINAL);
    delete baseline.files['DESIGN.md'];
    const { ratchetFailures } = evaluate(NOMINAL, baseline);
    expect(ratchetFailures).toEqual([
      { file: 'DESIGN.md', actual: 20, recorded: null, reason: 'missing baseline entry' }
    ]);
  });

  test('measures every governed document', () => {
    const sizes = measure({ cwd: '/repo', readFileSyncImpl: readerFor(NOMINAL, baselineAt(NOMINAL)) });
    expect(Object.keys(sizes).sort()).toEqual([...Object.keys(BUDGETS), ...RATCHETED].sort());
  });

  test('run reports pass, failure, and baseline refresh', () => {
    const logger = { log: jest.fn(), error: jest.fn() };

    expect(run({
      cwd: '/repo',
      readFileSyncImpl: readerFor(NOMINAL, baselineAt(NOMINAL)),
      logger
    })).toBe(true);
    expect(logger.log).toHaveBeenCalledWith('\nDocumentation context-budget gate passed.');

    const grew = { ...NOMINAL, 'DESIGN.md': NOMINAL['DESIGN.md'] + 3 };
    expect(run({
      cwd: '/repo',
      readFileSyncImpl: readerFor(grew, baselineAt(NOMINAL)),
      logger
    })).toBe(false);
    expect(logger.error).toHaveBeenCalledWith('\nFAIL: routed reference document(s) grew:');

    const overBudget = { ...NOMINAL, 'docs/README.md': BUDGETS['docs/README.md'] + 2 };
    expect(run({
      cwd: '/repo',
      readFileSyncImpl: readerFor(overBudget, baselineAt(NOMINAL)),
      logger
    })).toBe(false);
    expect(logger.error).toHaveBeenCalledWith('\nFAIL: always-loaded document(s) over budget:');

    const shrunk = { ...NOMINAL, 'README.md': NOMINAL['README.md'] - 4 };
    expect(run({
      cwd: '/repo',
      readFileSyncImpl: readerFor(shrunk, baselineAt(NOMINAL)),
      logger
    })).toBe(true);

    const writeFileSyncImpl = jest.fn();
    expect(run({
      cwd: '/repo',
      write: true,
      readFileSyncImpl: readerFor(NOMINAL, baselineAt(NOMINAL)),
      writeFileSyncImpl,
      logger
    })).toBe(true);
    const [, written] = writeFileSyncImpl.mock.calls[0];
    expect(JSON.parse(written).files).toEqual(baselineAt(NOMINAL).files);
  });

  test('bootstraps a baseline without requiring an existing file', () => {
    const logger = { log: jest.fn(), error: jest.fn() };
    const writeFileSyncImpl = jest.fn();
    const readFileSyncImpl = filePath => {
      if (path.basename(filePath) === BASELINE_FILE) {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      }
      const key = Object.keys(NOMINAL).find(candidate => filePath.endsWith(candidate));
      return 'x\n'.repeat(NOMINAL[key]);
    };
    expect(run({ cwd: '/repo', write: true, readFileSyncImpl, writeFileSyncImpl, logger })).toBe(true);
    expect(writeFileSyncImpl).toHaveBeenCalled();
  });
});

function scopedExists(names) {
  return filePath => names.some(name => filePath.endsWith(`/${name}`));
}

function scopedReader(sizes) {
  return filePath => {
    const name = Object.keys(SCOPED_INSTRUCTIONS).find(
      candidate => filePath.endsWith(`/${candidate}`)
    );
    if (name === undefined || !Object.hasOwn(sizes, name)) {
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    }
    return 'x\n'.repeat(sizes[name]);
  };
}

function combinedReader(scopedSizes) {
  const base = readerFor(NOMINAL, baselineAt(NOMINAL));
  const scoped = scopedReader(scopedSizes);
  return filePath => {
    const name = Object.keys(SCOPED_INSTRUCTIONS).find(
      candidate => filePath.endsWith(`/${candidate}`)
    );
    return name !== undefined ? scoped(filePath) : base(filePath);
  };
}

describe('scoped instruction guides', () => {
  test('skips absent guides and measures only present ones', () => {
    const driven = { 'lib/AGENTS.md': 30, 'routes/AGENTS.md': 12 };
    const { sizes, missing } = measureScoped({
      cwd: '/repo',
      existsSyncImpl: scopedExists(Object.keys(driven)),
      readFileSyncImpl: scopedReader(driven)
    });
    expect(sizes).toEqual(driven);
    expect(missing).toEqual([
      'public/AGENTS.md',
      'sensors/AGENTS.md',
      'vision/AGENTS.md',
      'docs/projects/AGENTS.md'
    ]);
  });

  test('fails only over-budget guides and advises on over-target ones', () => {
    const { budgetFailures, overTarget } = evaluateScoped({
      'lib/AGENTS.md': SCOPED_INSTRUCTIONS['lib/AGENTS.md'].budget + 1,
      'routes/AGENTS.md': SCOPED_INSTRUCTIONS['routes/AGENTS.md'].target + 1,
      'public/AGENTS.md': SCOPED_INSTRUCTIONS['public/AGENTS.md'].target
    });
    expect(budgetFailures).toEqual([{ file: 'lib/AGENTS.md', actual: 61, budget: 60 }]);
    expect(overTarget).toEqual([{ file: 'routes/AGENTS.md', actual: 41, target: 40 }]);
  });

  test('governs the projects instruction guide but still exempts project trackers', () => {
    expect(Object.keys(SCOPED_INSTRUCTIONS)).toContain('docs/projects/AGENTS.md');
    const governed = [
      ...Object.keys(BUDGETS),
      ...RATCHETED,
      ...Object.keys(SCOPED_INSTRUCTIONS)
    ];
    expect(governed.some(file => /^docs\/projects\/project-/.test(file))).toBe(false);
  });

  test('fails a run when a present scoped guide exceeds its hard budget', () => {
    const logger = { log: jest.fn(), error: jest.fn() };
    const scopedSizes = { 'routes/AGENTS.md': SCOPED_INSTRUCTIONS['routes/AGENTS.md'].budget + 2 };
    expect(run({
      cwd: '/repo',
      readFileSyncImpl: combinedReader(scopedSizes),
      existsSyncImpl: scopedExists(Object.keys(scopedSizes)),
      logger
    })).toBe(false);
    expect(logger.error).toHaveBeenCalledWith('\nFAIL: scoped instruction guide(s) over budget:');
  });

  test('passes a run with an at-target guide while other guides are absent', () => {
    const logger = { log: jest.fn(), error: jest.fn() };
    const scopedSizes = { 'lib/AGENTS.md': SCOPED_INSTRUCTIONS['lib/AGENTS.md'].target };
    expect(run({
      cwd: '/repo',
      readFileSyncImpl: combinedReader(scopedSizes),
      existsSyncImpl: scopedExists(Object.keys(scopedSizes)),
      logger
    })).toBe(true);
    expect(logger.log).toHaveBeenCalledWith('\nDocumentation context-budget gate passed.');
  });

  test('passes above the soft target and reports its advisory', () => {
    const logger = { log: jest.fn(), error: jest.fn() };
    const scopedSizes = { 'lib/AGENTS.md': SCOPED_INSTRUCTIONS['lib/AGENTS.md'].target + 1 };
    expect(run({
      cwd: '/repo',
      readFileSyncImpl: combinedReader(scopedSizes),
      existsSyncImpl: scopedExists(Object.keys(scopedSizes)),
      logger
    })).toBe(true);
    expect(logger.log).toHaveBeenCalledWith(
      '\nScoped instruction guide(s) over target (soft, not failing):'
    );
    expect(logger.error).not.toHaveBeenCalled();
  });
});
