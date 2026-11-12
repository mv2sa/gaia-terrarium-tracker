const guard = require('../scripts/check-coverage-ignores');

function msgs(violations) {
  return violations.map(v => v.message).join('\n');
}

describe('coverage-ignore guard', () => {
  describe('findFileViolations', () => {
    it('flags a whole-file ignore', () => {
      const v = guard.findFileViolations('lib/a.js', '/* istanbul ignore file */\nmodule.exports = {};');
      expect(msgs(v)).toContain('whole-file/range coverage ignore');
    });

    it('flags a c8/v8 range start ignore', () => {
      const v = guard.findFileViolations('lib/a.js', '/* c8 ignore start */\nfoo();\n/* c8 ignore stop */');
      expect(v.filter(x => /whole-file\/range/.test(x.message))).toHaveLength(1); // start flagged, stop skipped
    });

    it('flags an ignore before a named function declaration (whole-function/factory gaming)', () => {
      const v = guard.findFileViolations('lib/services/x.js', '/* istanbul ignore next -- reason */\nfunction createXService(deps) { return {}; }');
      expect(msgs(v)).toContain('precedes a function/class declaration');
    });

    it('flags an ignore before a class or a = function expression', () => {
      expect(msgs(guard.findFileViolations('lib/a.js', '/* istanbul ignore next -- r */\nclass Foo {}'))).toContain('function/class');
      expect(msgs(guard.findFileViolations('lib/a.js', '/* istanbul ignore next -- r */\nconst f = function () {};'))).toContain('function/class');
      expect(msgs(guard.findFileViolations('lib/a.js', '/* istanbul ignore next -- r */\nmodule.exports = function () {};'))).toContain('function/class');
      expect(msgs(guard.findFileViolations('lib/a.js', '/* istanbul ignore next -- r */\nexports.createX = function (d) {};'))).toContain('function/class');
      expect(msgs(guard.findFileViolations('lib/a.js', '/* istanbul ignore next -- r */\nmodule.exports.createX = async function (d) {};'))).toContain('function/class');
    });

    it('flags an ignore before an arrow function assignment (closing whole-function loophole)', () => {
      const v = guard.findFileViolations('lib/services/x.js', '/* istanbul ignore next -- default is defensive */\nconst expectValue = (a, b, points = 5) => a + points;');
      expect(msgs(v)).toContain('precedes a function/class declaration');
      const v2 = guard.findFileViolations('lib/services/x.js', '/* istanbul ignore next -- reason */\nexports.fn = (a) => a;');
      expect(msgs(v2)).toContain('precedes a function/class declaration');
      const v3 = guard.findFileViolations('lib/services/x.js', '/* istanbul ignore next -- reason */\nlet fn = async (a) => a;');
      expect(msgs(v3)).toContain('precedes a function/class declaration');
    });

    it('does NOT flag a narrow default-param ignore inside the parameter list', () => {
      const v = guard.findFileViolations('lib/services/x.js', 'const expectValue = (a, b, /* istanbul ignore next -- default is defensive */ points = 5) => a + points;');
      expect(v).toEqual([]);
    });

    it('does NOT flag a narrow, justified branch ignore', () => {
      expect(guard.findFileViolations('lib/a.js', 'const x = a || /* istanbul ignore next -- defensive */ b;')).toEqual([]);
      expect(guard.findFileViolations('lib/a.js', '} else /* istanbul ignore next -- only remaining branch */ if (c) {')).toEqual([]);
      expect(guard.findFileViolations('lib/a.js', '/* istanbul ignore if -- traversal already rejected */\nif (bad) return;')).toEqual([]);
    });

    it('accepts both -- and : justification separators', () => {
      expect(guard.findFileViolations('lib/a.js', '/* istanbul ignore next -- because reasons */\nreturn null;')).toEqual([]);
      expect(guard.findFileViolations('lib/a.js', '/* istanbul ignore next: because reasons */\nreturn null;')).toEqual([]);
    });

    it('flags an unjustified ignore', () => {
      expect(msgs(guard.findFileViolations('lib/a.js', '/* istanbul ignore next */\nreturn null;'))).toContain('no justification');
      expect(msgs(guard.findFileViolations('lib/a.js', '/* istanbul ignore else */\nif (x) {}'))).toContain('no justification');
    });

    it('handles the line-comment ignore form', () => {
      expect(msgs(guard.findFileViolations('lib/a.js', '// istanbul ignore next -- r\nfunction createX(d) {}'))).toContain('function/class');
      expect(msgs(guard.findFileViolations('lib/a.js', '// istanbul ignore next\nreturn 1;'))).toContain('no justification');
    });

    it('reports the line number of the ignore', () => {
      const v = guard.findFileViolations('lib/a.js', 'const a = 1;\nconst b = 2;\n/* istanbul ignore file */');
      expect(v[0].line).toBe(3);
    });
  });

  describe('scannedFiles', () => {
    it('scans only lib/ and routes/ JS files', () => {
      expect(guard.scannedFiles(['lib/a.js', 'routes/b.js', 'server.js', 'public/app/c.js', 'lib/d.json', 'tests/e.js']))
        .toEqual(['lib/a.js', 'routes/b.js']);
    });
  });

  describe('checkCoverageIgnores', () => {
    it('passes on clean files', () => {
      const r = guard.checkCoverageIgnores({ files: ['lib/a.js'], readFile: () => 'const x = 1;' });
      expect(r).toEqual({ ok: true, violations: [] });
    });

    it('aggregates violations across files', () => {
      const r = guard.checkCoverageIgnores({
        files: ['lib/a.js', 'routes/b.js', 'public/app/skip.js'],
        readFile: f => (f === 'lib/a.js' ? '/* istanbul ignore file */' : f === 'routes/b.js' ? '/* istanbul ignore next */\nfunction createY() {}' : '/* istanbul ignore file */')
      });
      expect(r.ok).toBe(false);
      expect(r.violations.length).toBeGreaterThanOrEqual(2);
      // the public/app file must not be scanned
      expect(msgs(r.violations)).not.toContain('public/app');
    });

    it('enforces ratcheted ceiling on total JS ignores', () => {
      const files = [];
      const content = '/* istanbul ignore next -- reason */\nconst x = 1;\n';
      // Create content with 126 ignores
      let text = '';
      for (let i = 0; i < 126; i++) {
        text += `/* istanbul ignore next -- reason ${i} */\nconst x${i} = 1;\n`;
      }
      const r = guard.checkCoverageIgnores({
        files: ['lib/a.js'],
        readFile: () => text
      });
      expect(r.ok).toBe(false);
      expect(msgs(r.violations)).toContain('exceeds ratcheted ceiling (125)');
    });

    it('enforces Python pragma checks and ceiling', () => {
      // Clean python files with justified pragmas
      const cleanPython = 'try:\n  import foo\nexcept ImportError:  # pragma: no cover\n  import bar\n';
      const cleanResult = guard.checkCoverageIgnores({
        files: ['sensors/a.py', 'vision/b.py'],
        readFile: () => cleanPython
      });
      expect(cleanResult.ok).toBe(true);
      expect(cleanResult.counts.pythonPragmas).toBe(2);

      // Unjustified pragma
      const unjustifiedPy = 'x = 1  # pragma: no cover\n';
      const unResult = guard.checkCoverageIgnores({
        files: ['sensors/bad.py'],
        readFile: () => unjustifiedPy
      });
      expect(unResult.ok).toBe(false);
      expect(msgs(unResult.violations)).toContain('has no justification');

      // Pragma before function def (whole-function ignore)
      const funcPy = 'def compute():  # pragma: no cover -- why\n  return 1\n';
      const funcResult = guard.checkCoverageIgnores({
        files: ['sensors/func.py'],
        readFile: () => funcPy
      });
      expect(funcResult.ok).toBe(false);
      expect(msgs(funcResult.violations)).toContain('whole-function ignore');

      // Exceeding Python ceiling (10)
      let manyPragmas = '';
      for (let i = 0; i < 11; i++) {
        manyPragmas += `try:\n  import f${i}\nexcept ImportError:  # pragma: no cover\n  import b${i}\n`;
      }
      const manyResult = guard.checkCoverageIgnores({
        files: ['sensors/many.py'],
        readFile: () => manyPragmas
      });
      expect(manyResult.ok).toBe(false);
      expect(msgs(manyResult.violations)).toContain('exceeds ratcheted ceiling (10)');
    });
  });

  describe('main', () => {
    it('exits 0 and logs pass when clean', () => {
      const logger = { log: jest.fn(), error: jest.fn() };
      const exit = jest.fn();
      guard.main({ logger, exit, trackedFilesImpl: () => ['lib/a.js'], readFile: () => 'const x = 1;' });
      expect(exit).toHaveBeenCalledWith(0);
      expect(logger.log).toHaveBeenCalledWith(expect.stringContaining('passed'));
    });

    it('exits 1 and reports violations when a factory is blanket-ignored', () => {
      const logger = { log: jest.fn(), error: jest.fn() };
      const exit = jest.fn();
      guard.main({ logger, exit, trackedFilesImpl: () => ['lib/services/x.js'], readFile: () => '/* istanbul ignore next -- r */\nfunction createXService(d) { return {}; }' });
      expect(exit).toHaveBeenCalledWith(1);
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('FAILED'));
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('backend coverage gate (95%)'));
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('Backend core requires 95%'));
    });
  });

  describe('defaultTrackedFiles', () => {
    it('splits the NUL-delimited git output and normalizes paths', () => {
      const files = guard.defaultTrackedFiles({ execImpl: () => 'lib/a.js\0routes/b.js\0' });
      expect(files).toEqual(['lib/a.js', 'routes/b.js']);
    });
  });
});
