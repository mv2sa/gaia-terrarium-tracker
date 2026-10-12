'use strict';

const gate = require('../scripts/check-observation-writes');

describe('observation-write inventory gate', () => {
  test('isScannedFile targets production Node/Python source, not tests/fixtures/allowlist', () => {
    expect(gate.isScannedFile('lib/services/uploads.js')).toBe(true);
    expect(gate.isScannedFile('routes/uploads.js')).toBe(true);
    expect(gate.isScannedFile('server.js')).toBe(true);
    expect(gate.isScannedFile('scripts/backfill-caretaker-insights.js')).toBe(true);
    expect(gate.isScannedFile('vision/runtime.py')).toBe(true);
    // Excluded:
    expect(gate.isScannedFile('lib/observation-log-store.js')).toBe(false); // allowlisted primitive
    expect(gate.isScannedFile('vision/observation_log_store.py')).toBe(true); // retired Python writers cannot be reintroduced via the allowlist
    expect(gate.isScannedFile('tests/services-uploads-residents.test.js')).toBe(false);
    expect(gate.isScannedFile('vision/tests/test_runtime.py')).toBe(false);
    expect(gate.isScannedFile('tests/fixtures/backup-export/2026-06-01-observations.jsonl')).toBe(false);
    expect(gate.isScannedFile('public/app/features/uploads/index.js')).toBe(false); // not a scan root
    expect(gate.isScannedFile('docs/notes.md')).toBe(false);
  });

  test('lineViolatesJs flags a mutator on an observation path but not reads or comments', () => {
    expect(gate.lineViolatesJs("fs.appendFileSync(obsFile, JSON.stringify(entry) + '\\n', 'utf8');")).toBe(true);
    expect(gate.lineViolatesJs("writeFileAtomic(obsFile, remaining.join('\\n'));")).toBe(true);
    expect(gate.lineViolatesJs("fs.writeFileSync(path.join(OBSERVATIONS_DIR, name), body);")).toBe(true);
    expect(gate.lineViolatesJs("fs.renameSync(tmp, observationJsonlPath(dir, date));")).toBe(true);
    // Not violations:
    expect(gate.lineViolatesJs('const lines = fs.readFileSync(obsFile, "utf8").split("\\n");')).toBe(false);
    expect(gate.lineViolatesJs("files.filter(f => f.endsWith('-observations.jsonl'));")).toBe(false);
    expect(gate.lineViolatesJs("fs.writeFileSync(configFile, body); // obsFile handled elsewhere")).toBe(false);
    expect(gate.lineViolatesJs("// fs.appendFileSync(obsFile, x)")).toBe(false);
  });

  test('lineViolatesPy flags a raw O_APPEND open or a write to a named observation log', () => {
    expect(gate.lineViolatesPy('descriptor = os.open(destination, os.O_APPEND | os.O_CREAT | os.O_WRONLY, 0o600)')).toBe(true);
    expect(gate.lineViolatesPy('(observations / "2026-07-01-observations.jsonl").write_text(payload)')).toBe(true);
    // Not violations:
    expect(gate.lineViolatesPy('for path in (root / "observations").glob("*-observations.jsonl")')).toBe(false);
    expect(gate.lineViolatesPy('with path.open(encoding="utf-8") as history_file:')).toBe(false);
    expect(gate.lineViolatesPy('# os.open(destination, os.O_APPEND)')).toBe(false);
  });

  test('findObservationWriteViolations reports offending file:line and skips excluded files', () => {
    const files = [
      'lib/services/rogue.js',
      'vision/rogue.py',
      'lib/observation-log-store.js', // allowlisted — ignored even though it writes
      'tests/x.test.js'
    ];
    const sources = {
      'lib/services/rogue.js': "'use strict';\nfs.appendFileSync(obsFile, line);\n",
      'vision/rogue.py': 'import os\nos.open(dest, os.O_APPEND | os.O_WRONLY)\n',
      'lib/observation-log-store.js': 'fs.appendFileSync(obsFile, line);\n',
      'tests/x.test.js': 'fs.appendFileSync(obsFile, line);\n'
    };
    const violations = gate.findObservationWriteViolations(files, f => sources[f]);
    expect(violations).toEqual([
      { file: 'lib/services/rogue.js', line: 2, text: 'fs.appendFileSync(obsFile, line);' },
      { file: 'vision/rogue.py', line: 2, text: 'os.open(dest, os.O_APPEND | os.O_WRONLY)' }
    ]);
  });

  test('findObservationWriteViolations skips files that cannot be read', () => {
    const violations = gate.findObservationWriteViolations(['lib/broken.js'], () => { throw new Error('ENOENT'); });
    expect(violations).toEqual([]);
  });

  test('run passes with zero violations and fails (exit 1) when a violation is present', () => {
    const passLogger = { log: jest.fn(), error: jest.fn() };
    expect(gate.run({ files: ['lib/clean.js'], readFile: () => 'const x = 1;\n', logger: passLogger })).toBe(0);
    expect(passLogger.log).toHaveBeenCalledWith(expect.stringContaining('passed'));

    const failLogger = { log: jest.fn(), error: jest.fn() };
    const code = gate.run({ files: ['lib/rogue.js'], readFile: () => 'fs.appendFileSync(obsFile, x);\n', logger: failLogger });
    expect(code).toBe(1);
    expect(failLogger.error).toHaveBeenCalledWith(expect.stringContaining('FAILED'));
    expect(failLogger.error).toHaveBeenCalledWith(expect.stringContaining('lib/rogue.js:1'));
  });

  test('defaultTrackedFiles parses NUL-separated git ls-files output', () => {
    const execImpl = jest.fn(() => 'lib/a.js\0routes/b.js\0\0./scripts/c.js\0');
    expect(gate.defaultTrackedFiles({ execImpl })).toEqual(['lib/a.js', 'routes/b.js', 'scripts/c.js']);
    expect(execImpl).toHaveBeenCalledWith('git', ['ls-files', '-z'], { encoding: 'utf8' });
  });

  test('the real repository tree has no direct observation-log writes outside the store', () => {
    expect(gate.run({ logger: { log: jest.fn(), error: jest.fn() } })).toBe(0);
  });
});
