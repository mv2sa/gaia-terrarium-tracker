'use strict';

const path = require('path');
const {
  OLD_IMAGE_REPOSITORY,
  GAIA_IMAGE_REPOSITORY
} = require('../lib/image-repository-policy');
const {
  SEMVER_PATTERN,
  FULL_SHA_PATTERN,
  ISO_8601_PATTERN,
  GHCR_UNUSED_PATTERN,
  REQUIRED_FIELDS,
  DUAL_IMAGE_REPOSITORIES,
  isStrictSemver,
  isFullRevision,
  isValidTimestamp,
  isValidReservedBy,
  validateEntry,
  parseLedgerLine,
  readLedger,
  findDuplicateVersions,
  assertLedgerIntegrity,
  isVersionReserved,
  formatLedgerEntry,
  fsyncDirectory,
  atomicAppend,
  checkGitTagExists,
  checkGhcrTagExists,
  reserveReleaseId
} = require('../lib/services/release-ledger');

const HEAD_SHA = 'a'.repeat(40);
const VALID_ENTRY = {
  version: '2.1.0',
  revision: HEAD_SHA,
  reserved_at: '2026-07-15T03:36:16.000Z',
  reserved_by: 'operator'
};

// ── fakeExec helper ─────────────────────────────────────────────────────────

function fakeExec(responses) {
  return jest.fn((cmd, args) => {
    const key = `${cmd} ${args.join(' ')}`;
    if (!(key in responses)) {
      throw new Error(`fakeExec: no canned response for "${key}"`);
    }
    return responses[key];
  });
}

// ── fakeFs helper ───────────────────────────────────────────────────────────

function fakeFs(content = '') {
  const state = { content, written: null, fsynced: false, renamed: false, dirFsynced: false };
  return {
    _state: state,
    readFileSync(_path, _enc) { return state.content; },
    openSync() { return 42; },
    writeSync(_fd, payload) {
      state.written = typeof payload === 'string' ? payload : payload.toString();
      return typeof payload === 'string' ? Buffer.byteLength(payload) : payload.length;
    },
    fsyncSync() { state.fsynced = true; },
    closeSync() {},
    renameSync() { state.renamed = true; }
  };
}

// ── SemVer validation ───────────────────────────────────────────────────────

describe('release-ledger', () => {

  describe('checkGhcrTagExists', () => {
    const repo = 'ghcr.io/mv2sa/terrarium-tracker';

    it('returns { exists: true } when tag exists', () => {
      const exec = fakeExec({
        [`docker buildx imagetools inspect ${repo}:2.1.0`]: {
          status: 0, stdout: 'manifest digest: sha256:abc', stderr: ''
        }
      });
      expect(checkGhcrTagExists({ version: '2.1.0', exec, imageRepository: repo }))
        .toEqual({ exists: true });
    });

    it('returns { exists: false } for manifest unknown', () => {
      const exec = fakeExec({
        [`docker buildx imagetools inspect ${repo}:2.1.0`]: {
          status: 1, stdout: '', stderr: 'manifest unknown'
        }
      });
      expect(checkGhcrTagExists({ version: '2.1.0', exec, imageRepository: repo }))
        .toEqual({ exists: false });
    });

    it('returns { exists: false } for no such manifest', () => {
      const exec = fakeExec({
        [`docker buildx imagetools inspect ${repo}:2.1.0`]: {
          status: 1, stdout: '', stderr: 'no such manifest'
        }
      });
      expect(checkGhcrTagExists({ version: '2.1.0', exec, imageRepository: repo }))
        .toEqual({ exists: false });
    });

    it('returns { exists: false } for manifest not found', () => {
      const exec = fakeExec({
        [`docker buildx imagetools inspect ${repo}:2.1.0`]: {
          status: 1, stdout: '', stderr: 'manifest for image not found'
        }
      });
      expect(checkGhcrTagExists({ version: '2.1.0', exec, imageRepository: repo }))
        .toEqual({ exists: false });
    });

    it.each(['', '\n', '\r\n'])('returns { exists: false } for exact authenticated not found%s', suffix => {
      const exec = fakeExec({
        [`docker buildx imagetools inspect ${repo}:2.1.0`]: {
          status: 1, stdout: '', stderr: `ERROR: ${repo}:2.1.0: not found${suffix}`
        }
      });
      expect(checkGhcrTagExists({ version: '2.1.0', exec, imageRepository: repo }))
        .toEqual({ exists: false });
    });

    it.each([
      [`ERROR: ${repo}:2.2.0: not found`, ''],
      [`prefix ERROR: ${repo}:2.1.0: not found`, ''],
      [`ERROR: ${repo}:2.1.0: not found\nextra`, ''],
      [`ERROR: ${repo}:2.1.0: not found`, 'unexpected stdout']
    ])('rejects non-exact authenticated not-found output', (stderr, stdout) => {
      const exec = fakeExec({
        [`docker buildx imagetools inspect ${repo}:2.1.0`]: { status: 1, stdout, stderr }
      });
      expect(() => checkGhcrTagExists({ version: '2.1.0', exec, imageRepository: repo }))
        .toThrow(/Unable to determine/);
    });

    it('throws on ambiguous failure (auth error)', () => {
      const exec = fakeExec({
        [`docker buildx imagetools inspect ${repo}:2.1.0`]: {
          status: 1, stdout: '', stderr: 'unauthorized: authentication required'
        }
      });
      expect(() => checkGhcrTagExists({ version: '2.1.0', exec, imageRepository: repo }))
        .toThrow(/Unable to determine/);
    });

    it('throws on ambiguous failure (network error)', () => {
      const exec = fakeExec({
        [`docker buildx imagetools inspect ${repo}:2.1.0`]: {
          status: 1, stdout: '', stderr: 'dial tcp: lookup ghcr.io: no such host'
        }
      });
      expect(() => checkGhcrTagExists({ version: '2.1.0', exec, imageRepository: repo }))
        .toThrow(/Unable to determine/);
    });

    it('throws on garbled error output', () => {
      const exec = fakeExec({
        [`docker buildx imagetools inspect ${repo}:2.1.0`]: {
          status: 1, stdout: 'random bytes', stderr: ''
        }
      });
      expect(() => checkGhcrTagExists({ version: '2.1.0', exec, imageRepository: repo }))
        .toThrow(/Unable to determine/);
    });
  });

  // ── GHCR_UNUSED_PATTERN ───────────────────────────────────────────────

  describe('GHCR_UNUSED_PATTERN', () => {
    it.each([
      'manifest unknown', 'MANIFEST UNKNOWN', 'no such manifest',
      'manifest for image not found', 'manifest not found in registry'
    ])('matches known unused patterns: %s', text => {
      expect(GHCR_UNUSED_PATTERN.test(text)).toBe(true);
    });

    it.each([
      'unauthorized', 'network error', 'timeout', ''
    ])('does not match non-unused patterns: %s', text => {
      expect(GHCR_UNUSED_PATTERN.test(text)).toBe(false);
    });
  });

  // ── reserveReleaseId integration ──────────────────────────────────────

  describe('reserveReleaseId', () => {
    const defaultOpts = {
      version: '2.1.0',
      revision: HEAD_SHA,
      reservedBy: 'operator',
      clock: () => '2026-07-15T03:36:16.000Z'
    };

    function makeLogger() {
      return { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
    }

    it('dry-run returns applied: false without writing', () => {
      const fs = fakeFs('');
      const logger = makeLogger();
      const result = reserveReleaseId({ fs, ledgerPath: '/ledger.jsonl', ...defaultOpts, logger });
      expect(result.applied).toBe(false);
      expect(result.entry.version).toBe('2.1.0');
      expect(logger.log).toHaveBeenCalledWith(expect.stringMatching(/dry-run/));
      expect(fs._state.renamed).toBe(false);
    });

    it('apply writes atomically', () => {
      const fs = fakeFs('');
      const logger = makeLogger();
      const result = reserveReleaseId({
        fs, ledgerPath: '/ledger.jsonl', ...defaultOpts, apply: true, logger
      });
      expect(result.applied).toBe(true);
      expect(fs._state.renamed).toBe(true);
      expect(fs._state.fsynced).toBe(true);
      expect(fs._state.written).toContain('"version":"2.1.0"');
    });

    it('appends to existing content with trailing newline', () => {
      const existing = JSON.stringify(VALID_ENTRY) + '\n';
      const fs = fakeFs(existing);
      const result = reserveReleaseId({
        fs, ledgerPath: '/l.jsonl',
        version: '3.0.0', revision: HEAD_SHA, reservedBy: 'op',
        clock: () => '2026-07-15T04:00:00.000Z', apply: true,
        logger: makeLogger()
      });
      expect(result.applied).toBe(true);
      // New content should start with existing and append
      expect(fs._state.written).toMatch(/^.*"version":"2\.1\.0".*\n.*"version":"3\.0\.0".*\n$/);
    });

    it('appends to existing content without trailing newline', () => {
      const existing = JSON.stringify(VALID_ENTRY);
      const fs = fakeFs(existing);
      const result = reserveReleaseId({
        fs, ledgerPath: '/l.jsonl',
        version: '3.0.0', revision: HEAD_SHA, reservedBy: 'op',
        clock: () => '2026-07-15T04:00:00.000Z', apply: true,
        logger: makeLogger()
      });
      expect(result.applied).toBe(true);
      expect(fs._state.written).toMatch(/\n.*"version":"3\.0\.0".*\n$/);
    });

    it('rejects duplicate version in ledger', () => {
      const existing = JSON.stringify(VALID_ENTRY) + '\n';
      const fs = fakeFs(existing);
      expect(() => reserveReleaseId({
        fs, ledgerPath: '/l.jsonl', ...defaultOpts, logger: makeLogger()
      })).toThrow(/already reserved/);
    });

    it('rejects invalid version', () => {
      expect(() => reserveReleaseId({
        fs: fakeFs(''), ledgerPath: '/l.jsonl',
        version: 'v1.0', revision: HEAD_SHA, reservedBy: 'op',
        clock: () => '2026-07-15T00:00:00.000Z', logger: makeLogger()
      })).toThrow(/Invalid reservation/);
    });

    it('rejects invalid revision', () => {
      expect(() => reserveReleaseId({
        fs: fakeFs(''), ledgerPath: '/l.jsonl',
        version: '1.0.0', revision: 'short', reservedBy: 'op',
        clock: () => '2026-07-15T00:00:00.000Z', logger: makeLogger()
      })).toThrow(/Invalid reservation/);
    });

    it('throws on malformed ledger content', () => {
      const fs = fakeFs('not valid json\n');
      expect(() => reserveReleaseId({
        fs, ledgerPath: '/l.jsonl', ...defaultOpts, logger: makeLogger()
      })).toThrow(/not valid JSON/);
    });

    it('throws on ledger with duplicate versions', () => {
      const dup = JSON.stringify(VALID_ENTRY) + '\n' + JSON.stringify(VALID_ENTRY) + '\n';
      const fs = fakeFs(dup);
      expect(() => reserveReleaseId({
        fs, ledgerPath: '/l.jsonl',
        version: '3.0.0', revision: HEAD_SHA, reservedBy: 'op',
        clock: () => '2026-07-15T00:00:00.000Z', logger: makeLogger()
      })).toThrow(/duplicate versions/);
    });

    it('handles missing ledger file (ENOENT)', () => {
      const fs = {
        readFileSync() { const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e; },
        openSync() { return 10; },
        writeSync(_fd, payload) { return typeof payload === 'string' ? Buffer.byteLength(payload) : payload.length; },
        fsyncSync() {},
        closeSync() {},
        renameSync() {}
      };
      const logger = makeLogger();
      const result = reserveReleaseId({
        fs, ledgerPath: '/new-ledger.jsonl', ...defaultOpts, apply: true, logger
      });
      expect(result.applied).toBe(true);
    });

    it('throws on non-ENOENT read error', () => {
      const fs = {
        readFileSync() { const e = new Error('EACCES'); e.code = 'EACCES'; throw e; }
      };
      expect(() => reserveReleaseId({
        fs, ledgerPath: '/l.jsonl', ...defaultOpts, logger: makeLogger()
      })).toThrow(/Unable to read ledger/);
    });

    it('runs git tag existence check and warns if tag exists', () => {
      const exec = fakeExec({
        'git ls-remote --tags origin refs/tags/v2.1.0': { status: 0, stdout: `${HEAD_SHA}\trefs/tags/v2.1.0\n`, stderr: '' },
        [`docker buildx imagetools inspect ${OLD_IMAGE_REPOSITORY}:2.1.0`]: { status: 1, stdout: '', stderr: 'manifest unknown' },
        [`docker buildx imagetools inspect ${GAIA_IMAGE_REPOSITORY}:2.1.0`]: { status: 1, stdout: '', stderr: 'manifest unknown' }
      });
      const logger = makeLogger();
      const result = reserveReleaseId({
        fs: fakeFs(''), ledgerPath: '/l.jsonl', ...defaultOpts, exec, logger
      });
      expect(result.applied).toBe(false);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/git tag.*already exists/));
    });

    it('runs dual GHCR tag existence checks and warns if old GHCR tag exists', () => {
      const repo = 'ghcr.io/mv2sa/terrarium-tracker';
      const exec = fakeExec({
        'git ls-remote --tags origin refs/tags/v2.1.0': { status: 0, stdout: '', stderr: '' },
        [`docker buildx imagetools inspect ${repo}:2.1.0`]: { status: 0, stdout: 'sha256:abc', stderr: '' },
        [`docker buildx imagetools inspect ${GAIA_IMAGE_REPOSITORY}:2.1.0`]: { status: 1, stdout: '', stderr: 'manifest unknown' }
      });
      const logger = makeLogger();
      reserveReleaseId({ fs: fakeFs(''), ledgerPath: '/l.jsonl', ...defaultOpts, exec, logger });
      expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(new RegExp(`GHCR tag ${repo}:2\\.1\\.0 already exists`)));
    });

    it('runs dual GHCR tag existence checks and warns if Gaia GHCR tag exists', () => {
      const exec = fakeExec({
        'git ls-remote --tags origin refs/tags/v2.1.0': { status: 0, stdout: '', stderr: '' },
        [`docker buildx imagetools inspect ${OLD_IMAGE_REPOSITORY}:2.1.0`]: { status: 1, stdout: '', stderr: 'manifest unknown' },
        [`docker buildx imagetools inspect ${GAIA_IMAGE_REPOSITORY}:2.1.0`]: { status: 0, stdout: 'sha256:xyz', stderr: '' }
      });
      const logger = makeLogger();
      reserveReleaseId({ fs: fakeFs(''), ledgerPath: '/l.jsonl', ...defaultOpts, exec, logger });
      expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(new RegExp(`GHCR tag ${GAIA_IMAGE_REPOSITORY}:2\\.1\\.0 already exists`)));
    });

    it('runs dual GHCR tag existence checks and warns if both old and Gaia tags exist', () => {
      const exec = fakeExec({
        'git ls-remote --tags origin refs/tags/v2.1.0': { status: 0, stdout: '', stderr: '' },
        [`docker buildx imagetools inspect ${OLD_IMAGE_REPOSITORY}:2.1.0`]: { status: 0, stdout: 'sha256:abc', stderr: '' },
        [`docker buildx imagetools inspect ${GAIA_IMAGE_REPOSITORY}:2.1.0`]: { status: 0, stdout: 'sha256:xyz', stderr: '' }
      });
      const logger = makeLogger();
      reserveReleaseId({ fs: fakeFs(''), ledgerPath: '/l.jsonl', ...defaultOpts, exec, logger });
      expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(new RegExp(`GHCR tag ${OLD_IMAGE_REPOSITORY}:2\\.1\\.0 already exists`)));
      expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(new RegExp(`GHCR tag ${GAIA_IMAGE_REPOSITORY}:2\\.1\\.0 already exists`)));
    });

    it('performs dual checks for every reservation', () => {
      const exec = fakeExec({
        'git ls-remote --tags origin refs/tags/v2.1.0': { status: 0, stdout: '', stderr: '' },
        [`docker buildx imagetools inspect ${OLD_IMAGE_REPOSITORY}:2.1.0`]: { status: 0, stdout: 'sha256:abc', stderr: '' },
        [`docker buildx imagetools inspect ${GAIA_IMAGE_REPOSITORY}:2.1.0`]: { status: 1, stdout: '', stderr: 'manifest unknown' }
      });
      const logger = makeLogger();
      reserveReleaseId({
        fs: fakeFs(''), ledgerPath: '/l.jsonl', ...defaultOpts,
        exec, logger
      });
      expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(new RegExp(`GHCR tag ${OLD_IMAGE_REPOSITORY}:2\\.1\\.0 already exists`)));
    });

    it('allows explicit imageRepositories array override', () => {
      const customRepo = 'ghcr.io/mv2sa/custom-override';
      const exec = fakeExec({
        'git ls-remote --tags origin refs/tags/v2.1.0': { status: 0, stdout: '', stderr: '' },
        [`docker buildx imagetools inspect ${customRepo}:2.1.0`]: { status: 0, stdout: 'sha256:custom', stderr: '' }
      });
      const logger = makeLogger();
      reserveReleaseId({
        fs: fakeFs(''), ledgerPath: '/l.jsonl', ...defaultOpts,
        exec, imageRepositories: [customRepo], logger
      });
      expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/GHCR tag ghcr\.io\/mv2sa\/custom-override:2\.1\.0 already exists/));
    });

    it('skips GHCR checks when imageRepositories is empty array', () => {
      const exec = fakeExec({
        'git ls-remote --tags origin refs/tags/v2.1.0': { status: 0, stdout: '', stderr: '' }
      });
      const logger = makeLogger();
      reserveReleaseId({
        fs: fakeFs(''), ledgerPath: '/l.jsonl', ...defaultOpts,
        exec, imageRepositories: [], logger
      });
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it('skips existence checks when exec is null', () => {
      const logger = makeLogger();
      reserveReleaseId({
        fs: fakeFs(''), ledgerPath: '/l.jsonl', ...defaultOpts, exec: null, logger
      });
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it('fails closed on git tag check error', () => {
      const exec = fakeExec({
        'git ls-remote --tags origin refs/tags/v2.1.0': {
          status: 128, stdout: '', stderr: 'fatal: could not read'
        }
      });
      expect(() => reserveReleaseId({
        fs: fakeFs(''), ledgerPath: '/l.jsonl', ...defaultOpts, exec, logger: makeLogger()
      })).toThrow(/Unable to query/);
    });

    it('fails closed on GHCR tag check error for old repository', () => {
      const repo = 'ghcr.io/mv2sa/terrarium-tracker';
      const exec = fakeExec({
        'git ls-remote --tags origin refs/tags/v2.1.0': { status: 0, stdout: '', stderr: '' },
        [`docker buildx imagetools inspect ${repo}:2.1.0`]: { status: 1, stdout: '', stderr: 'unauthorized' }
      });
      expect(() => reserveReleaseId({
        fs: fakeFs(''), ledgerPath: '/l.jsonl', ...defaultOpts,
        exec, logger: makeLogger()
      })).toThrow(/Unable to determine/);
    });

    it('fails closed on GHCR tag check error for Gaia repository', () => {
      const exec = fakeExec({
        'git ls-remote --tags origin refs/tags/v2.1.0': { status: 0, stdout: '', stderr: '' },
        [`docker buildx imagetools inspect ${OLD_IMAGE_REPOSITORY}:2.1.0`]: { status: 1, stdout: '', stderr: 'manifest unknown' },
        [`docker buildx imagetools inspect ${GAIA_IMAGE_REPOSITORY}:2.1.0`]: { status: 1, stdout: '', stderr: 'dial tcp: lookup ghcr.io: no such host' }
      });
      expect(() => reserveReleaseId({
        fs: fakeFs(''), ledgerPath: '/l.jsonl', ...defaultOpts,
        exec, logger: makeLogger()
      })).toThrow(/Unable to determine/);
    });

    it('uses default clock when none provided', () => {
      const fs = fakeFs('');
      const logger = makeLogger();
      const result = reserveReleaseId({
        fs, ledgerPath: '/l.jsonl',
        version: '1.0.0', revision: HEAD_SHA, reservedBy: 'op',
        logger
      });
      expect(result.entry.reserved_at).toMatch(ISO_8601_PATTERN);
    });

    it('uses console as default logger', () => {
      const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
      try {
        const fs = fakeFs('');
        reserveReleaseId({
          fs, ledgerPath: '/l.jsonl',
          version: '1.0.0', revision: HEAD_SHA, reservedBy: 'op',
          clock: () => '2026-07-15T00:00:00.000Z'
        });
        expect(logSpy).toHaveBeenCalledWith(expect.stringMatching(/dry-run/));
      } finally {
        logSpy.mockRestore();
      }
    });
  });

  // ── Exported patterns ─────────────────────────────────────────────────

  describe('exported patterns', () => {
    it('SEMVER_PATTERN is a RegExp', () => {
      expect(SEMVER_PATTERN).toBeInstanceOf(RegExp);
    });

    it('FULL_SHA_PATTERN matches 40-char hex', () => {
      expect(FULL_SHA_PATTERN.test('a'.repeat(40))).toBe(true);
    });

    it('REQUIRED_FIELDS lists all four fields', () => {
      expect(REQUIRED_FIELDS).toEqual(['version', 'revision', 'reserved_at', 'reserved_by']);
    });

    it('DUAL_IMAGE_REPOSITORIES lists both old and Gaia repositories as frozen array', () => {
      expect(DUAL_IMAGE_REPOSITORIES).toEqual([OLD_IMAGE_REPOSITORY, GAIA_IMAGE_REPOSITORY]);
      expect(Object.isFrozen(DUAL_IMAGE_REPOSITORIES)).toBe(true);
    });
  });
});
