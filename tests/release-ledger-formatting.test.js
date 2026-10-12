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
  describe('isStrictSemver', () => {
    it.each(['2.1.0', '0.0.1', '10.20.30', '1.0.0-beta', '1.0.0-beta.2', '1.0.0-0.3.7'])(
      'accepts strict SemVer %s', version => {
        expect(isStrictSemver(version)).toBe(true);
      }
    );

    it.each([
      'v2.1.0', '2.1', '2.1.0.0', '01.2.3', '2.01.0',
      '2.1.0+build.1', '1.0.0-01', '1.0.0-alpha.01', '2.1.0-',
      '2.1.0 ; rm -rf /', '2.1.0$(whoami)', '2.1.0`id`',
      '../../etc/passwd', '2.1.0\nrm -rf /', '', undefined, null, 42
    ])('rejects malicious/malformed version %p', version => {
      expect(isStrictSemver(version)).toBe(false);
    });
  });

  // ── SHA validation ──────────────────────────────────────────────────────

  describe('isFullRevision', () => {
    it('accepts a valid 40-char lowercase hex SHA', () => {
      expect(isFullRevision(HEAD_SHA)).toBe(true);
      expect(isFullRevision('0123456789abcdef0123456789abcdef01234567')).toBe(true);
    });

    it.each([
      'a'.repeat(39), 'a'.repeat(41), 'A'.repeat(40), 'g'.repeat(40),
      '', undefined, null, 42, 'abc123'
    ])('rejects invalid revision %p', rev => {
      expect(isFullRevision(rev)).toBe(false);
    });
  });

  // ── Timestamp validation ────────────────────────────────────────────────

  describe('isValidTimestamp', () => {
    it.each([
      '2026-07-15T03:36:16.000Z',
      '2026-07-15T03:36:16Z',
      '2026-07-15T03:36:16+00:00',
      '2026-07-15T03:36:16-07:00'
    ])('accepts valid ISO 8601 timestamp %s', ts => {
      expect(isValidTimestamp(ts)).toBe(true);
    });

    it.each([
      'not-a-date', '2026-13-15T03:36:16Z', '', undefined, null, 42,
      '2026-07-15', '2026-07-15 03:36:16'
    ])('rejects invalid timestamp %p', ts => {
      expect(isValidTimestamp(ts)).toBe(false);
    });
  });

  // ── reserved_by validation ──────────────────────────────────────────────

  describe('isValidReservedBy', () => {
    it('accepts a non-empty string up to 255 chars', () => {
      expect(isValidReservedBy('operator')).toBe(true);
      expect(isValidReservedBy('x'.repeat(255))).toBe(true);
    });

    it.each([
      '', ' leading-space', 'x'.repeat(256), undefined, null, 42
    ])('rejects invalid reserved_by %p', who => {
      expect(isValidReservedBy(who)).toBe(false);
    });
  });

  // ── Entry validation ──────────────────────────────────────────────────

  describe('validateEntry', () => {
    it('accepts a valid entry', () => {
      expect(validateEntry(VALID_ENTRY)).toEqual({ valid: true, errors: [] });
    });

    it('rejects non-object entries', () => {
      expect(validateEntry(null).valid).toBe(false);
      expect(validateEntry(42).valid).toBe(false);
      expect(validateEntry([]).valid).toBe(false);
      expect(validateEntry('str').valid).toBe(false);
    });

    it('reports missing fields', () => {
      const result = validateEntry({});
      expect(result.valid).toBe(false);
      expect(result.errors).toEqual(expect.arrayContaining([
        expect.stringMatching(/Missing required field/)
      ]));
    });

    it('reports unexpected fields', () => {
      const result = validateEntry({ ...VALID_ENTRY, extra: 'nope' });
      expect(result.valid).toBe(false);
      expect(result.errors[0]).toMatch(/Unexpected fields/);
    });

    it('reports invalid field values', () => {
      const result = validateEntry({
        version: 'v1.0', revision: 'short', reserved_at: 'nope', reserved_by: ''
      });
      expect(result.valid).toBe(false);
      expect(result.errors.length).toBe(4);
    });
  });

  // ── Ledger parsing ────────────────────────────────────────────────────

  describe('parseLedgerLine', () => {
    it('parses a valid JSONL line', () => {
      const line = JSON.stringify(VALID_ENTRY);
      expect(parseLedgerLine(line, 1)).toEqual(VALID_ENTRY);
    });

    it('throws on invalid JSON', () => {
      expect(() => parseLedgerLine('{bad json', 3)).toThrow(/line 3.*not valid JSON/);
    });

    it('throws on invalid entry content', () => {
      expect(() => parseLedgerLine('{"version":"bad"}', 5)).toThrow(/line 5.*invalid entry/);
    });
  });

  describe('readLedger', () => {
    it('parses an empty string', () => {
      expect(readLedger('')).toEqual([]);
    });

    it('skips blank lines', () => {
      const content = `\n${JSON.stringify(VALID_ENTRY)}\n\n`;
      expect(readLedger(content)).toEqual([VALID_ENTRY]);
    });

    it('parses multiple entries', () => {
      const entry2 = { ...VALID_ENTRY, version: '2.2.0' };
      const content = `${JSON.stringify(VALID_ENTRY)}\n${JSON.stringify(entry2)}\n`;
      expect(readLedger(content)).toEqual([VALID_ENTRY, entry2]);
    });

    it('throws on malformed line', () => {
      expect(() => readLedger('not json\n')).toThrow(/line 1/);
    });

    it('throws on non-string input', () => {
      expect(() => readLedger(42)).toThrow(/must be a string/);
    });
  });

  // ── Uniqueness ────────────────────────────────────────────────────────

  describe('findDuplicateVersions', () => {
    it('returns empty for unique versions', () => {
      const entry2 = { ...VALID_ENTRY, version: '2.2.0' };
      expect(findDuplicateVersions([VALID_ENTRY, entry2])).toEqual([]);
    });

    it('detects duplicate versions', () => {
      expect(findDuplicateVersions([VALID_ENTRY, VALID_ENTRY])).toEqual(['2.1.0']);
    });
  });

  describe('assertLedgerIntegrity', () => {
    it('passes for unique versions', () => {
      expect(() => assertLedgerIntegrity([VALID_ENTRY])).not.toThrow();
    });

    it('throws on duplicate versions', () => {
      expect(() => assertLedgerIntegrity([VALID_ENTRY, VALID_ENTRY])).toThrow(/duplicate versions/);
    });
  });

  describe('isVersionReserved', () => {
    it('returns true for reserved versions', () => {
      expect(isVersionReserved([VALID_ENTRY], '2.1.0')).toBe(true);
    });

    it('returns false for unreserved versions', () => {
      expect(isVersionReserved([VALID_ENTRY], '3.0.0')).toBe(false);
    });

    it('returns false for empty ledger', () => {
      expect(isVersionReserved([], '2.1.0')).toBe(false);
    });
  });

  // ── Serialization ────────────────────────────────────────────────────

  describe('formatLedgerEntry', () => {
    it('serializes with deterministic field order', () => {
      const reversed = { reserved_by: 'op', reserved_at: '2026-07-15T00:00:00Z', revision: HEAD_SHA, version: '1.0.0' };
      const line = formatLedgerEntry(reversed);
      const parsed = JSON.parse(line);
      expect(Object.keys(parsed)).toEqual(REQUIRED_FIELDS);
    });

    it('round-trips a valid entry', () => {
      const line = formatLedgerEntry(VALID_ENTRY);
      expect(JSON.parse(line)).toEqual(VALID_ENTRY);
    });
  });

  // ── Atomic file write ─────────────────────────────────────────────────

  describe('fsyncDirectory', () => {
    it('opens, fsyncs, and closes the directory', () => {
      const calls = [];
      const mockFs = {
        openSync(p, f) { calls.push(['open', p, f]); return 99; },
        fsyncSync(fd) { calls.push(['fsync', fd]); },
        closeSync(fd) { calls.push(['close', fd]); }
      };
      fsyncDirectory(mockFs, '/some/dir');
      expect(calls).toEqual([['open', '/some/dir', 'r'], ['fsync', 99], ['close', 99]]);
    });

    it('closes even if fsync throws', () => {
      const closed = [];
      const mockFs = {
        openSync() { return 99; },
        fsyncSync() { throw new Error('disk error'); },
        closeSync(fd) { closed.push(fd); }
      };
      expect(() => fsyncDirectory(mockFs, '/dir')).toThrow('disk error');
      expect(closed).toEqual([99]);
    });
  });

  describe('atomicAppend', () => {
    it('writes, fsyncs, renames, and fsyncs directory', () => {
      const ops = [];
      const mockFs = {
        openSync(p, flags, mode) { ops.push(['open', p, flags, mode]); return 10; },
        writeSync(_fd, payload) { ops.push(['write']); return payload.length; },
        fsyncSync(fd) { ops.push(['fsync', fd]); },
        closeSync(fd) { ops.push(['close', fd]); },
        renameSync(from, to) { ops.push(['rename', from, to]); }
      };
      atomicAppend({ fs: mockFs, ledgerPath: '/a/ledger.jsonl', newContent: 'data\n' });
      expect(ops.map(o => o[0])).toEqual(['open', 'write', 'fsync', 'close', 'rename', 'open', 'fsync', 'close']);
      expect(ops[4][1]).toBe('/a/ledger.jsonl.tmp');
      expect(ops[4][2]).toBe('/a/ledger.jsonl');
    });

    it('throws on incomplete write', () => {
      const mockFs = {
        openSync() { return 10; },
        writeSync() { return 0; },
        fsyncSync() {},
        closeSync() {},
        renameSync() {}
      };
      expect(() => atomicAppend({ fs: mockFs, ledgerPath: '/a/l.jsonl', newContent: 'data' }))
        .toThrow(/Incomplete/);
    });

    it('closes file handle even on write error', () => {
      const closed = [];
      const mockFs = {
        openSync() { return 10; },
        writeSync() { throw new Error('io error'); },
        fsyncSync() {},
        closeSync(fd) { closed.push(fd); },
        renameSync() {}
      };
      expect(() => atomicAppend({ fs: mockFs, ledgerPath: '/a/l.jsonl', newContent: 'data' }))
        .toThrow('io error');
      expect(closed).toEqual([10]);
    });
  });

  // ── Git/GHCR existence checks ─────────────────────────────────────────

  describe('checkGitTagExists', () => {
    it('returns { exists: false } when tag is unused', () => {
      const exec = fakeExec({
        'git ls-remote --tags origin refs/tags/v2.1.0': { status: 0, stdout: '', stderr: '' }
      });
      expect(checkGitTagExists({ version: '2.1.0', exec })).toEqual({ exists: false });
    });

    it('returns { exists: true } when tag exists', () => {
      const exec = fakeExec({
        'git ls-remote --tags origin refs/tags/v2.1.0': {
          status: 0, stdout: `${HEAD_SHA}\trefs/tags/v2.1.0\n`, stderr: ''
        }
      });
      expect(checkGitTagExists({ version: '2.1.0', exec })).toEqual({ exists: true });
    });

    it('throws on non-zero exit (network/auth failure)', () => {
      const exec = fakeExec({
        'git ls-remote --tags origin refs/tags/v2.1.0': {
          status: 128, stdout: '', stderr: 'fatal: could not read from remote'
        }
      });
      expect(() => checkGitTagExists({ version: '2.1.0', exec })).toThrow(/Unable to query/);
    });

    it('throws on garbled output', () => {
      const exec = fakeExec({
        'git ls-remote --tags origin refs/tags/v2.1.0': {
          status: 0, stdout: 'garbage data here', stderr: ''
        }
      });
      expect(() => checkGitTagExists({ version: '2.1.0', exec })).toThrow(/Garbled/);
    });
  });

});
