const path = require('path');

const sizeGate = require('../scripts/check-file-size');

function lines(count) {
  return Array.from({ length: count }, (_, index) => `line ${index + 1}`).join('\n');
}

function fixtureReader(fixtures) {
  return (filePath) => {
    const normalized = filePath.replace(/\\/g, '/').replace(/^\/repo\//, '');
    if (!Object.prototype.hasOwnProperty.call(fixtures, normalized)) {
      throw new Error(`missing fixture for ${normalized}`);
    }
    return fixtures[normalized];
  };
}

function quietLogger() {
  return { log: jest.fn(), error: jest.fn() };
}

describe('file-size ratchet gate', () => {
  it('fails a new file over the hard cap', () => {
    const result = sizeGate.checkFileSizes(['src/new.js'], { files: {} }, {
      cwd: '/repo',
      readFileSyncImpl: fixtureReader({ 'src/new.js': lines(sizeGate.HARD_LINE_CAP + 1) })
    });

    expect(result.ok).toBe(false);
    expect(result.failures).toEqual([{
      type: 'new-hard-cap',
      file: 'src/new.js',
      lines: sizeGate.HARD_LINE_CAP + 1,
      hardCap: sizeGate.HARD_LINE_CAP
    }]);
  });

  it('passes an allowlisted file at its baseline count', () => {
    const result = sizeGate.checkFileSizes(['src/legacy.js'], {
      files: { 'src/legacy.js': sizeGate.HARD_LINE_CAP + 3 }
    }, {
      cwd: '/repo',
      readFileSyncImpl: fixtureReader({ 'src/legacy.js': lines(sizeGate.HARD_LINE_CAP + 3) })
    });

    expect(result.ok).toBe(true);
    expect(result.allowlisted).toEqual([{
      file: 'src/legacy.js',
      lines: sizeGate.HARD_LINE_CAP + 3,
      baselineLines: sizeGate.HARD_LINE_CAP + 3
    }]);
  });

  it('fails an allowlisted file that grew beyond its baseline', () => {
    const result = sizeGate.checkFileSizes(['src/legacy.js'], {
      files: { 'src/legacy.js': sizeGate.HARD_LINE_CAP + 3 }
    }, {
      cwd: '/repo',
      readFileSyncImpl: fixtureReader({ 'src/legacy.js': lines(sizeGate.HARD_LINE_CAP + 4) })
    });

    expect(result.ok).toBe(false);
    expect(result.failures).toEqual([{
      type: 'baseline-growth',
      file: 'src/legacy.js',
      lines: sizeGate.HARD_LINE_CAP + 4,
      baselineLines: sizeGate.HARD_LINE_CAP + 3
    }]);
  });

  it('warns without failing when a file only crosses the soft cap', () => {
    const result = sizeGate.checkFileSizes(['src/warn.js'], { files: {} }, {
      cwd: '/repo',
      readFileSyncImpl: fixtureReader({ 'src/warn.js': lines(sizeGate.SOFT_LINE_CAP + 1) })
    });

    expect(result.ok).toBe(true);
    expect(result.failures).toEqual([]);
    expect(result.warnings).toEqual([{ file: 'src/warn.js', lines: sizeGate.SOFT_LINE_CAP + 1 }]);
  });

  it('ignores excluded paths and non-code extensions', () => {
    const readFileSyncImpl = jest.fn(() => {
      throw new Error('excluded files should not be read');
    });
    const result = sizeGate.checkFileSizes([
      'node_modules/pkg/index.js',
      'dist/bundle.js',
      'coverage/lcov-report/index.html',
      'timelapse/render.py',
      '.git/hooks/pre-commit',
      'docs/example.js',
      'public/vendor.min.js',
      'src/data.json',
      'package-lock.json',
      'public/resident-photo.jpg',
      'public/index.css',
      'public/index.html'
    ], { files: {} }, { cwd: '/repo', readFileSyncImpl });

    expect(result.checkedFiles).toEqual([]);
    expect(readFileSyncImpl).not.toHaveBeenCalled();
  });

  it('parses baseline files and rejects malformed entries', () => {
    expect(sizeGate.parseBaseline('{"files":{"src/legacy.js":1205}}')).toEqual({
      files: { 'src/legacy.js': 1205 }
    });
    expect(sizeGate.parseBaseline('{"src\\\\windows.js":1206}')).toEqual({
      files: { 'src/windows.js': 1206 }
    });
    expect(() => sizeGate.parseBaseline('{')).toThrow(/Unable to parse/);
    expect(() => sizeGate.parseBaseline('[]')).toThrow(/must contain/);
    expect(() => sizeGate.parseBaseline('{"files":{"src/bad.js":1.5}}')).toThrow(/invalid line count/);
  });

  it('reports baseline cleanup opportunities when files shrink below the hard cap', () => {
    const result = sizeGate.checkFileSizes(['src/legacy.js'], {
      files: { 'src/legacy.js': sizeGate.HARD_LINE_CAP + 2, 'src/deleted.js': sizeGate.HARD_LINE_CAP + 2 }
    }, {
      cwd: '/repo',
      readFileSyncImpl: fixtureReader({ 'src/legacy.js': lines(sizeGate.HARD_LINE_CAP) })
    });

    expect(result.ok).toBe(true);
    expect(result.baselineNotes).toEqual([
      {
        type: 'missing-or-excluded',
        file: 'src/deleted.js',
        baselineLines: sizeGate.HARD_LINE_CAP + 2
      },
      {
        type: 'below-hard-cap',
        file: 'src/legacy.js',
        lines: sizeGate.HARD_LINE_CAP,
        baselineLines: sizeGate.HARD_LINE_CAP + 2
      }
    ]);
  });

  it('builds a baseline from current hard-cap violations', () => {
    const baseline = sizeGate.baselineForFiles(['src/small.js', 'src/large.py'], {
      cwd: '/repo',
      readFileSyncImpl: fixtureReader({
        'src/small.js': lines(sizeGate.HARD_LINE_CAP),
        'src/large.py': lines(sizeGate.HARD_LINE_CAP + 1)
      })
    });

    expect(baseline).toEqual({ 'src/large.py': sizeGate.HARD_LINE_CAP + 1 });
  });

  it('runs the CLI entrypoint with injectable git, filesystem, logger, and exit', () => {
    const logger = quietLogger();
    const exit = jest.fn();
    const execImpl = jest.fn(() => 'src/warn.js\0');
    const readFileSyncImpl = fixtureReader({
      [path.posix.join('.filesize-baseline.json')]: '{"files":{}}',
      'src/warn.js': lines(sizeGate.SOFT_LINE_CAP + 1)
    });

    sizeGate.main({ cwd: '/repo', execImpl, readFileSyncImpl, logger, exit });

    expect(execImpl).toHaveBeenCalledWith('git', ['ls-files', '-z'], { cwd: '/repo', encoding: 'utf8' });
    expect(logger.log).toHaveBeenCalledWith(expect.stringContaining('File-size ratchet passed'));
    expect(exit).toHaveBeenCalledWith(0);
  });

  it('exits non-zero when the CLI cannot parse the baseline', () => {
    const logger = quietLogger();
    const exit = jest.fn();

    sizeGate.main({
      cwd: '/repo',
      execImpl: () => 'src/app.js\0',
      readFileSyncImpl: fixtureReader({ '.filesize-baseline.json': '{' }),
      logger,
      exit
    });

    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('File-size ratchet failed to run'));
    expect(exit).toHaveBeenCalledWith(1);
  });
});
