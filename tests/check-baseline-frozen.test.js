const guard = require('../scripts/check-baseline-frozen');

function filesize(files) {
  return JSON.stringify({ files });
}

function knip(findings) {
  return JSON.stringify({ findings });
}

function quietLogger() {
  return { log: jest.fn(), error: jest.fn() };
}

describe('baseline-freeze guard', () => {
  describe('compareFilesize', () => {
    it('flags an added entry', () => {
      const v = guard.compareFilesize({ files: { 'a.js': 1300 } }, { files: { 'a.js': 1300, 'b.js': 1400 } });
      expect(v).toHaveLength(1);
      expect(v[0]).toContain('added entry "b.js"');
    });

    it('flags an increased number', () => {
      const v = guard.compareFilesize({ files: { 'a.js': 1300 } }, { files: { 'a.js': 1350 } });
      expect(v).toHaveLength(1);
      expect(v[0]).toContain('grew 1300 -> 1350');
    });

    it('allows removals and decreases', () => {
      expect(guard.compareFilesize({ files: { 'a.js': 1300, 'b.js': 1400 } }, { files: { 'a.js': 1200 } })).toEqual([]);
    });

    it('treats a missing files object as empty', () => {
      expect(guard.compareFilesize({}, {})).toEqual([]);
    });
  });

  describe('compareKnip', () => {
    it('flags an added finding', () => {
      const v = guard.compareKnip({ findings: ['lib/a.js::exports::x'] }, { findings: ['lib/a.js::exports::x', 'lib/b.js::exports::y'] });
      expect(v).toHaveLength(1);
      expect(v[0]).toContain('lib/b.js::exports::y');
    });

    it('allows removals', () => {
      expect(guard.compareKnip({ findings: ['a', 'b'] }, { findings: ['a'] })).toEqual([]);
    });
  });

  describe('compareComplexity', () => {
    it('flags an added or grown function and allows shrink/removal', () => {
      expect(guard.compareComplexity({ functions: { 'f::a': 200 } }, { functions: { 'f::a': 200, 'f::b': 130 } })[0]).toContain('added function "f::b"');
      expect(guard.compareComplexity({ functions: { 'f::a': 200 } }, { functions: { 'f::a': 250 } })[0]).toContain('grew 200 -> 250');
      expect(guard.compareComplexity({ functions: { 'f::a': 200, 'f::b': 130 } }, { functions: { 'f::a': 150 } })).toEqual([]);
    });
  });

  describe('resolveBaseRef', () => {
    it('prefers the CI base branch, then origin/master, then master', () => {
      expect(guard.resolveBaseRef({ env: { GITHUB_BASE_REF: 'release' }, refExists: r => r === 'origin/release' })).toBe('origin/release');
      expect(guard.resolveBaseRef({ env: {}, refExists: r => r === 'origin/master' })).toBe('origin/master');
      expect(guard.resolveBaseRef({ env: {}, refExists: r => r === 'master' })).toBe('master');
    });

    it('returns null when no candidate ref exists', () => {
      expect(guard.resolveBaseRef({ env: {}, refExists: () => false })).toBeNull();
    });
  });

  describe('checkBaselineFrozen', () => {
    const readers = (current, base) => ({
      readCurrent: file => current[file] ?? null,
      readBase: (_ref, file) => base[file] ?? null
    });

    it('skips when there is no base ref', () => {
      expect(guard.checkBaselineFrozen({ baseRef: null })).toEqual({ ok: true, skipped: true, violations: [] });
    });

    it('passes when baselines are unchanged', () => {
      const files = filesize({ 'public/index.html': 1514 });
      const findings = knip([]);
      const r = guard.checkBaselineFrozen({
        baseRef: 'origin/master',
        ...readers({ '.filesize-baseline.json': files, '.knip-baseline.json': findings }, { '.filesize-baseline.json': files, '.knip-baseline.json': findings })
      });
      expect(r).toEqual({ ok: true, skipped: false, violations: [] });
    });

    it('fails when an entry is added to either baseline', () => {
      const r = guard.checkBaselineFrozen({
        baseRef: 'origin/master',
        ...readers(
          { '.filesize-baseline.json': filesize({ 'public/index.html': 1514, 'server.js': 1300 }), '.knip-baseline.json': knip(['x']) },
          { '.filesize-baseline.json': filesize({ 'public/index.html': 1514 }), '.knip-baseline.json': knip([]) }
        )
      });
      expect(r.ok).toBe(false);
      expect(r.violations).toHaveLength(2);
    });

    it('skips a baseline that did not exist at base, and one removed in the working tree', () => {
      const r = guard.checkBaselineFrozen({
        baseRef: 'origin/master',
        ...readers(
          { '.filesize-baseline.json': filesize({ 'a.js': 9999 }) }, // current has it, base lacks it -> skipped (nothing to freeze against)
          { '.knip-baseline.json': knip([]) } // base has knip, current lacks it -> removal allowed
        )
      });
      expect(r).toEqual({ ok: true, skipped: false, violations: [] });
    });

    it('flags invalid JSON in the working-tree baseline', () => {
      const r = guard.checkBaselineFrozen({
        baseRef: 'origin/master',
        ...readers({ '.filesize-baseline.json': '{ not json' }, { '.filesize-baseline.json': filesize({}) })
      });
      expect(r.ok).toBe(false);
      expect(r.violations[0]).toContain('invalid JSON');
    });

    it('does not fail when the base copy is unparseable', () => {
      const r = guard.checkBaselineFrozen({
        baseRef: 'origin/master',
        ...readers({ '.filesize-baseline.json': filesize({ 'a.js': 1300 }) }, { '.filesize-baseline.json': 'garbage' })
      });
      expect(r).toEqual({ ok: true, skipped: false, violations: [] });
    });
  });

  describe('main', () => {
    it('exits 0 and logs a skip when there is no base ref (local, not CI)', () => {
      const logger = quietLogger();
      const exit = jest.fn();
      guard.main({ env: {}, resolveBaseRefImpl: () => null, logger, exit });
      expect(exit).toHaveBeenCalledWith(0);
      expect(logger.log).toHaveBeenCalledWith(expect.stringContaining('skipped'));
    });

    it('exits 1 when the base ref is unavailable in CI (tamper-evident, no fail-open)', () => {
      const logger = quietLogger();
      const exit = jest.fn();
      guard.main({ env: { GITHUB_ACTIONS: 'true' }, resolveBaseRefImpl: () => null, logger, exit });
      expect(exit).toHaveBeenCalledWith(1);
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('no base ref available in CI'));
    });

    it('exits 0 when the baselines are frozen', () => {
      const logger = quietLogger();
      const exit = jest.fn();
      const files = filesize({ 'public/index.html': 1514 });
      guard.main({
        resolveBaseRefImpl: () => 'origin/master',
        readCurrent: () => files,
        readBase: () => files,
        logger,
        exit
      });
      expect(exit).toHaveBeenCalledWith(0);
      expect(logger.log).toHaveBeenCalledWith(expect.stringContaining('passed'));
    });

    it('exits 1 and reports violations when an entry is added', () => {
      const logger = quietLogger();
      const exit = jest.fn();
      guard.main({
        resolveBaseRefImpl: () => 'origin/master',
        readCurrent: file => (file === '.filesize-baseline.json' ? filesize({ 'a.js': 1300 }) : null),
        readBase: (_ref, file) => (file === '.filesize-baseline.json' ? filesize({}) : null),
        logger,
        exit
      });
      expect(exit).toHaveBeenCalledWith(1);
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('FAILED'));
    });
  });

  describe('default git helpers', () => {
    it('reports ref existence via the injected exec impl', () => {
      expect(guard.defaultGitRefExists('origin/master', { execImpl: () => '' })).toBe(true);
      expect(guard.defaultGitRefExists('nope', { execImpl: () => { throw new Error('bad ref'); } })).toBe(false);
    });

    it('returns file contents or null via the injected exec impl', () => {
      expect(guard.defaultGitShow('origin/master', '.filesize-baseline.json', { execImpl: () => 'content' })).toBe('content');
      expect(guard.defaultGitShow('origin/master', 'missing', { execImpl: () => { throw new Error('no file'); } })).toBeNull();
    });
  });
});
