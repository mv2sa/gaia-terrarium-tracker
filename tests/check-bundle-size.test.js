const guard = require('../scripts/check-bundle-size');

function quietLogger() {
  return { log: jest.fn(), error: jest.fn() };
}

describe('bundle-size budget guard', () => {
  describe('globToRegExp', () => {
    it('matches a single-* filename glob and nothing else', () => {
      const re = guard.globToRegExp('app-*.js');
      expect(re.test('app-Blsrv07H.js')).toBe(true);
      expect(re.test('app.js')).toBe(false);
      expect(re.test('app-Blsrv07H.js.map')).toBe(false);
      expect(re.test('vendor-abc.js')).toBe(false);
    });
  });

  describe('defaultSizeOfGlob', () => {
    const statImpl = {
      readdirSync: () => ['app-AAA.js', 'app-BBB.js', 'vendor.js'],
      statSync: name => ({ size: /app-/.test(name) ? 100 : 999 })
    };
    it('sums the bytes of files matching the glob under dist', () => {
      const r = guard.defaultSizeOfGlob('assets/app-*.js', { distDir: 'dist/frontend', statImpl, existsImpl: () => true });
      expect(r).toEqual({ bytes: 200, matched: 2 });
    });
    it('returns zero matches when the directory is absent', () => {
      expect(guard.defaultSizeOfGlob('assets/app-*.js', { existsImpl: () => false })).toEqual({ bytes: 0, matched: 0 });
    });
  });

  describe('checkBundleBudgets', () => {
    const budgets = [
      { label: 'main app JS chunk', glob: 'assets/app-*.js', maxBytes: 440000 },
      { label: 'bundled CSS', glob: 'index.css', maxBytes: 165000 }
    ];

    it('passes when every payload is within budget', () => {
      const sizeOfGlob = g => ({ bytes: g.includes('app') ? 389069 : 143919, matched: 1 });
      const r = guard.checkBundleBudgets(budgets, { sizeOfGlob });
      expect(r.ok).toBe(true);
      expect(r.measured).toHaveLength(2);
    });

    it('fails when a payload exceeds its budget', () => {
      const sizeOfGlob = g => ({ bytes: g.includes('app') ? 500000 : 143919, matched: 1 });
      const r = guard.checkBundleBudgets(budgets, { sizeOfGlob });
      expect(r.ok).toBe(false);
      expect(r.violations[0]).toContain('over the 440000-byte budget');
      expect(r.violations[0]).toContain('Investigate accidental bloat');
    });

    it('fails when nothing matched (build did not run)', () => {
      const r = guard.checkBundleBudgets(budgets, { sizeOfGlob: () => ({ bytes: 0, matched: 0 }) });
      expect(r.ok).toBe(false);
      expect(r.violations[0]).toContain('did `npm run build:frontend` run');
    });
  });

  describe('distBuilt', () => {
    it('is true when assets/ or index.css exists', () => {
      expect(guard.distBuilt(p => p.endsWith('assets'))).toBe(true);
      expect(guard.distBuilt(p => p.endsWith('index.css'))).toBe(true);
      expect(guard.distBuilt(() => false)).toBe(false);
    });
  });

  describe('main', () => {
    it('skips locally (exit 0) when dist is not built', () => {
      const logger = quietLogger();
      const exit = jest.fn();
      guard.main({ env: {}, existsImpl: () => false, logger, exit });
      expect(exit).toHaveBeenCalledWith(0);
      expect(logger.log).toHaveBeenCalledWith(expect.stringContaining('skipped locally'));
    });

    it('fails in CI (exit 1) when dist is not built', () => {
      const logger = quietLogger();
      const exit = jest.fn();
      guard.main({ env: { GITHUB_ACTIONS: 'true' }, existsImpl: () => false, logger, exit });
      expect(exit).toHaveBeenCalledWith(1);
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('missing in CI'));
    });

    it('passes when payloads are within budget', () => {
      const logger = quietLogger();
      const exit = jest.fn();
      guard.main({
        env: {},
        existsImpl: () => true,
        readFile: () => JSON.stringify({ budgets: [{ label: 'x', glob: 'assets/app-*.js', maxBytes: 999999 }] }),
        sizeOfGlob: () => ({ bytes: 100, matched: 1 }),
        logger,
        exit
      });
      expect(exit).toHaveBeenCalledWith(0);
      expect(logger.log).toHaveBeenCalledWith(expect.stringContaining('passed'));
    });

    it('fails when a payload exceeds budget', () => {
      const logger = quietLogger();
      const exit = jest.fn();
      guard.main({
        env: {},
        existsImpl: () => true,
        readFile: () => JSON.stringify({ budgets: [{ label: 'x', glob: 'assets/app-*.js', maxBytes: 10 }] }),
        sizeOfGlob: () => ({ bytes: 100, matched: 1 }),
        logger,
        exit
      });
      expect(exit).toHaveBeenCalledWith(1);
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('FAILED'));
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('Optimize accidental waste first'));
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('never cut required UX, accessibility, features, safety behavior, or tests'));
    });
  });
});
