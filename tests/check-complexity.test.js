const guard = require('../scripts/check-complexity');

// Build a named function whose own body has `n` statement lines.
function namedFn(name, n) {
  const body = Array.from({ length: n }, (_, i) => `  const v${i} = ${i};`).join('\n');
  return `function ${name}(a) {\n${body}\n  return a;\n}`;
}

describe('complexity cap guard', () => {
  describe('isScannedSource', () => {
    it('scans source and skips tests/dist/entry', () => {
      expect(guard.isScannedSource('lib/services/x.js')).toBe(true);
      expect(guard.isScannedSource('routes/x.js')).toBe(true);
      expect(guard.isScannedSource('scripts/x.js')).toBe(true);
      expect(guard.isScannedSource('public/app/features/x/index.js')).toBe(true);
      expect(guard.isScannedSource('server.js')).toBe(true);
      expect(guard.isScannedSource('tests/x.test.js')).toBe(false);
      expect(guard.isScannedSource('tests/frontend/x.vitest.js')).toBe(false);
      expect(guard.isScannedSource('dist/frontend/app.js')).toBe(false);
      expect(guard.isScannedSource('public/app/module-entry.js')).toBe(false);
      expect(guard.isScannedSource('lib/x.json')).toBe(false);
    });
  });

  describe('collectFunctions', () => {
    it('computes self-length excluding nested functions and derives names', () => {
      const src = `
        function createService(deps) {
          function inner() { return 1; }
          const helper = () => 2;
          return { inner, helper };
        }
      `;
      const fns = guard.collectFunctions(src, guard.parse(src, 'lib/services/x.js'));
      const outer = fns.find(f => f.name === 'createService');
      expect(outer.selfLines).toBeLessThan(6); // its own lines, not the ~7 total incl. children
      expect(fns.map(f => f.name)).toEqual(expect.arrayContaining(['createService', 'inner', 'helper']));
    });

    it('counts parameters and marks anonymous callbacks with null name', () => {
      const src = `arr.forEach(function (x, y, z) { return x + y + z; });`;
      const fns = guard.collectFunctions(src, guard.parse(src, 'lib/x.js'));
      expect(fns[0].name).toBeNull();
      expect(fns[0].params).toBe(3);
    });
  });

  describe('checkComplexity', () => {
    const baseline = { maxSelfLines: 120, maxParams: 8, functions: { 'lib/a.js::grandpa': 200 } };
    const run = (file, src, bl = baseline) => guard.checkComplexity({ files: [file], readFile: () => src, baseline: bl });

    it('flags a new named function over the cap', () => {
      const r = run('lib/a.js', namedFn('bigNew', 130));
      expect(r.ok).toBe(false);
      expect(r.violations[0]).toContain('lib/a.js::bigNew');
    });

    it('allows a grandfathered function at or below its baselined length', () => {
      const r = run('lib/a.js', namedFn('grandpa', 130)); // 130 <= baselined 200
      expect(r).toEqual({ ok: true, violations: [] });
    });

    it('flags a grandfathered function that grew beyond its baseline', () => {
      const r = run('lib/a.js', namedFn('grandpa', 130), { maxSelfLines: 120, maxParams: 8, functions: { 'lib/a.js::grandpa': 125 } });
      expect(r.ok).toBe(false);
      expect(r.violations[0]).toContain('grew to');
    });

    it('does not flag anonymous functions over the cap (unstable keys)', () => {
      const anon = `arr.map(function (x) {\n${Array.from({ length: 130 }, (_, i) => `  const v${i}=${i};`).join('\n')}\n  return x;\n});`;
      expect(run('lib/a.js', anon)).toEqual({ ok: true, violations: [] });
    });

    it('flags too many parameters', () => {
      const r = run('lib/a.js', 'function wide(a, b, c, d, e, f, g, h, i) { return a; }');
      expect(r.ok).toBe(false);
      expect(r.violations[0]).toContain('9 parameters');
    });

    it('passes a small function', () => {
      expect(run('lib/a.js', 'function small(a) { return a + 1; }')).toEqual({ ok: true, violations: [] });
    });

    it('ignores any max-cap knob in the baseline (cap is a code constant, not weakenable)', () => {
      const r = run('lib/a.js', namedFn('bigNew', 130), { maxSelfLines: 100000, maxParams: 100, functions: {} });
      expect(r.ok).toBe(false);
      expect(r.violations[0]).toContain(`max ${guard.MAX_SELF_LINES}`);
    });

    it('disambiguates two same-named functions so a grandfathered entry cannot mask the other', () => {
      const src = `${namedFn('handler', 130)}\nconst obj = { other() {\n${namedFn('handler', 130)}\n} };`;
      // first `handler` grandfathered at 200; the second (nested, `handler#2`) is a new over-cap violation
      const r = run('lib/a.js', src, { functions: { 'lib/a.js::handler': 200 } });
      expect(r.ok).toBe(false);
      expect(r.violations.some(v => v.includes('handler#2'))).toBe(true);
    });
  });

  describe('loadBaseline', () => {
    it('falls back to defaults when the baseline is missing/invalid', () => {
      expect(guard.loadBaseline(() => { throw new Error('nope'); })).toEqual({ functions: {} });
    });
  });

  describe('main', () => {
    it('exits 0 when clean', () => {
      const logger = { log: jest.fn(), error: jest.fn() };
      const exit = jest.fn();
      guard.main({ logger, exit, trackedFilesImpl: () => ['lib/a.js'], readFile: () => 'function small(a){return a;}' });
      expect(exit).toHaveBeenCalledWith(0);
    });

    it('exits 1 on a violation', () => {
      const logger = { log: jest.fn(), error: jest.fn() };
      const exit = jest.fn();
      guard.main({ logger, exit, trackedFilesImpl: () => ['lib/a.js'], readFile: () => namedFn('bigNew', 130) });
      expect(exit).toHaveBeenCalledWith(1);
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('FAILED'));
    });
  });
});
