'use strict';

const fs = require('fs');
const path = require('path');
const { extractBuildFlagLines } = require('../scripts/release-ci/local-script-lines');
const { BUILD_PARAMETERS, localLines } = require('../scripts/release-ci/command-manifest');

const FIXTURES_DIR = path.join(__dirname, 'fixtures', 'release-ci');

function readFixture(name) {
  return fs.readFileSync(path.join(FIXTURES_DIR, name), 'utf8');
}

describe('release-ci/local-script-lines', () => {
  describe('extractBuildFlagLines — valid fixture', () => {
    it('extracts every manifest localLine from the valid fixture', () => {
      const script = readFixture('valid-local-script.sh');
      const result = extractBuildFlagLines(script);
      expect(result).not.toBeNull();
      const expected = localLines();
      for (const line of expected) {
        expect(result).toContain(line);
      }
    });

    it('extracts exactly the expected number of lines (no extras)', () => {
      const script = readFixture('valid-local-script.sh');
      const result = extractBuildFlagLines(script);
      expect(result).toHaveLength(BUILD_PARAMETERS.length);
    });

    it('handles CRLF line endings in the valid fixture', () => {
      const script = readFixture('valid-local-script.sh').replace(/\n/g, '\r\n');
      const result = extractBuildFlagLines(script);
      expect(result).not.toBeNull();
      expect(result).toHaveLength(BUILD_PARAMETERS.length);
    });
  });

  describe('extractBuildFlagLines — drift fixtures', () => {
    it('detects missing provenance flag in drift-local-missing-provenance fixture', () => {
      const script = readFixture('drift-local-missing-provenance.sh');
      const result = extractBuildFlagLines(script);
      expect(result).not.toBeNull();
      expect(result).not.toContain('--attest type=provenance,mode=max');
    });

    it('detects extra --no-cache flag in drift-local-extra-flag fixture', () => {
      const script = readFixture('drift-local-extra-flag.sh');
      const result = extractBuildFlagLines(script);
      expect(result).not.toBeNull();
      expect(result).toContain('--no-cache');
      expect(result.length).toBe(BUILD_PARAMETERS.length + 1);
    });
  });

  describe('extractBuildFlagLines — malformed fixtures', () => {
    it('returns null when no docker buildx build invocation exists', () => {
      const script = readFixture('malformed-no-buildx.sh');
      expect(extractBuildFlagLines(script)).toBeNull();
    });

    it('returns null when docker buildx build has no closing . context', () => {
      const script = readFixture('malformed-no-context-dot.sh');
      expect(extractBuildFlagLines(script)).toBeNull();
    });
  });

  describe('extractBuildFlagLines — edge cases', () => {
    it('returns null for non-string input', () => {
      expect(extractBuildFlagLines(undefined)).toBeNull();
      expect(extractBuildFlagLines(null)).toBeNull();
      expect(extractBuildFlagLines(42)).toBeNull();
    });

    it('returns null for an empty string', () => {
      expect(extractBuildFlagLines('')).toBeNull();
    });

    it('handles docker buildx build on its own line without trailing backslash', () => {
      const script = 'docker buildx build\n  --push \\\n  .';
      const result = extractBuildFlagLines(script);
      expect(result).toEqual(['--push', '.']);
    });

    it('strips trailing backslash continuations from flag lines', () => {
      const script = 'docker buildx build \\\n  --push \\\n  --tag foo \\\n  .';
      const result = extractBuildFlagLines(script);
      expect(result).toEqual(['--push', '--tag foo', '.']);
    });

    it('skips blank lines between flags', () => {
      const script = 'docker buildx build \\\n  --push \\\n\n  .';
      const result = extractBuildFlagLines(script);
      expect(result).toEqual(['--push', '.']);
    });
  });
});
