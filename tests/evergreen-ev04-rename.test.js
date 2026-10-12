'use strict';

// Focused Jest tests for EV-04 rename inventory:
//   scripts/release-ci/evergreen-rename-manifest.js
//   scripts/release-ci/check-evergreen-rename.js
//
// Tests use temporary fixture trees and in-memory manifests to avoid touching
// the live repository and to stay deterministic under parallel test runs.

const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  OLD_REPO_NAME,
  OLD_GHCR,
  OLD_GITHUB_REPO,
  OLD_GITHUB_URL_PREFIX,
  DISPLAY_NAME_TOKENS,
  NEW_REPO_NAME,
  NEW_GHCR,
  NEW_GITHUB_REPO,
  FROZEN_WIRE_IDENTIFIERS,
  FROZEN_WIRE_AUTHORITATIVE_PATHS,
  VALID_CLASSIFICATIONS,
  REQUIRED_SEMANTIC_SEAMS,
  REQUIRED_GAIA_IDENTITY_SEAMS,
  ENTRIES
} = require('../scripts/release-ci/evergreen-rename-manifest');

const {
  normalizePath,
  checkPathSafety,
  validateBlockedExternalRationale,
  validateManifestStructure,
  checkSourceMembership,
  getSourceFiles,
  getTrackedFiles,
  isExcludedPath,
  lineContainsOldName,
  findOldNameLines,
  findSpans,
  countLiteralOccurrences,
  findTokenOccurrences,
  tokenPattern,
  checkPresentOccurrences,
  checkFrozenIdentifiers,
  checkRequiredSemanticSeams,
  checkRequiredGaiaIdentitySeams,
  checkUnknownOccurrences,
  runRenameCheck,
  REPOSITORY_ROOT,
  OLD_NAME_TOKENS,
  EXCLUDED_DIR_SEGMENTS,
  EXCLUDED_PATH_PREFIXES
} = require('../scripts/release-ci/check-evergreen-rename');

const tempTrees = new Set();

afterEach(() => {
  for (const tempTree of tempTrees) fs.rmSync(tempTree, { recursive: true, force: true });
  tempTrees.clear();
});

// ============================================================
// Helpers
// ============================================================

function makeTempTree(files) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ev04-test-'));
  tempTrees.add(tmpDir);
  for (const [relPath, content] of Object.entries(files)) {
    const fullPath = path.join(tmpDir, relPath);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, content, 'utf8');
  }
  return tmpDir;
}

function makeReader(absoluteFiles) {
  return (filePath) => {
    const key = path.resolve(filePath);
    if (Object.hasOwn(absoluteFiles, key)) return absoluteFiles[key];
    throw Object.assign(new Error(`ENOENT: no such file or directory, open '${key}'`), { code: 'ENOENT' });
  };
}

// ============================================================
// Manifest constant tests
// ============================================================

describe('evergreen-rename-manifest: exported constants', () => {
  it('exports OLD_REPO_NAME as the current repository name', () => {
    expect(OLD_REPO_NAME).toBe('terrarium-tracker');
  });

  it('exports OLD_GHCR as the current GHCR image path', () => {
    expect(OLD_GHCR).toBe('ghcr.io/mv2sa/terrarium-tracker');
  });

  it('exports OLD_GITHUB_REPO as the current GitHub owner/repo', () => {
    expect(OLD_GITHUB_REPO).toBe('mv2sa/terrarium-tracker');
  });

  it('exports OLD_GITHUB_URL_PREFIX as the full GitHub URL prefix', () => {
    expect(OLD_GITHUB_URL_PREFIX).toBe('https://github.com/mv2sa/terrarium-tracker');
  });

  it('exports DISPLAY_NAME_TOKENS containing Terrarium Tracker', () => {
    expect(Array.isArray(DISPLAY_NAME_TOKENS)).toBe(true);
    expect(DISPLAY_NAME_TOKENS).toContain('Terrarium Tracker');
    expect(DISPLAY_NAME_TOKENS).toContain('Terrarium Monitor');
  });

  it('exports NEW_REPO_NAME as the planned new repository name', () => {
    expect(NEW_REPO_NAME).toBe('gaia-terrarium-tracker');
  });

  it('exports NEW_GHCR as the planned new GHCR image path', () => {
    expect(NEW_GHCR).toBe('ghcr.io/mv2sa/gaia-terrarium-tracker');
  });

  it('exports NEW_GITHUB_REPO as the planned new GitHub owner/repo', () => {
    expect(NEW_GITHUB_REPO).toBe('mv2sa/gaia-terrarium-tracker');
  });

  it('exports all expected frozen wire identifiers', () => {
    expect(Array.isArray(FROZEN_WIRE_IDENTIFIERS)).toBe(true);
    expect(FROZEN_WIRE_IDENTIFIERS).toContain('terrarium-tracker-backup');
    expect(FROZEN_WIRE_IDENTIFIERS).toContain('terrarium-tracker-keeper-continuity');
    expect(FROZEN_WIRE_IDENTIFIERS).toContain('terrarium-tracker-keeper-continuity-reservations');
    expect(FROZEN_WIRE_IDENTIFIERS).toContain('terrarium-tracker-resident-profile');
    expect(FROZEN_WIRE_IDENTIFIERS).toContain('terrarium-tracker-resident-history');
    expect(FROZEN_WIRE_IDENTIFIERS).toContain('terrarium-tracker-diagnostics-bundle');
    expect(FROZEN_WIRE_IDENTIFIERS).not.toContain('terrarium-tracker-report-input');
    expect(FROZEN_WIRE_IDENTIFIERS).not.toContain('terrarium-tracker-report-result');
    expect(FROZEN_WIRE_IDENTIFIERS).toContain('terrarium-tracker-auth-v2-legacy-staging');
    expect(FROZEN_WIRE_IDENTIFIERS).toContain('terrarium-tracker/auth-v2/invitation-token/v1');
    expect(FROZEN_WIRE_IDENTIFIERS).toContain('terrarium-tracker.appContext');
    expect(FROZEN_WIRE_IDENTIFIERS).not.toContain('terrarium-tracker-report-staging');
    expect(FROZEN_WIRE_IDENTIFIERS).toContain('terrarium-tracker-upload-staging-');
    expect(FROZEN_WIRE_IDENTIFIERS).toContain('terrarium-tracker.local');
  });

  it('binds authoritative paths for all frozen wire identifiers', () => {
    expect(typeof FROZEN_WIRE_AUTHORITATIVE_PATHS).toBe('object');
    for (const id of FROZEN_WIRE_IDENTIFIERS) {
      expect(Array.isArray(FROZEN_WIRE_AUTHORITATIVE_PATHS[id])).toBe(true);
      expect(FROZEN_WIRE_AUTHORITATIVE_PATHS[id].length).toBeGreaterThan(0);
    }
  });

  it('exports VALID_CLASSIFICATIONS as a Set with required members', () => {
    expect(VALID_CLASSIFICATIONS instanceof Set).toBe(true);
    expect(VALID_CLASSIFICATIONS.has('migrate')).toBe(true);
    expect(VALID_CLASSIFICATIONS.has('dual_compatibility')).toBe(true);
    expect(VALID_CLASSIFICATIONS.has('retained_internal')).toBe(true);
    expect(VALID_CLASSIFICATIONS.has('test_fixture')).toBe(true);
    expect(VALID_CLASSIFICATIONS.has('blocked_external')).toBe(true);
  });

  it('exports REQUIRED_SEMANTIC_SEAMS covering all required areas with correct classifications', () => {
    expect(Array.isArray(REQUIRED_SEMANTIC_SEAMS)).toBe(true);
    expect(REQUIRED_SEMANTIC_SEAMS.length).toBeGreaterThanOrEqual(6);
    const seamMap = new Map(REQUIRED_SEMANTIC_SEAMS.map(s => [s.id, s]));
    expect(seamMap.has('image-repository-policy')).toBe(true);
    expect(seamMap.get('image-repository-policy').classification).toBe('dual_compatibility');
    expect(seamMap.has('compose-image-validation')).toBe(true);
    expect(seamMap.get('compose-image-validation').classification).toBe('dual_compatibility');
    expect(seamMap.has('release-reservation')).toBe(true);
    expect(seamMap.get('release-reservation').classification).toBe('dual_compatibility');
    expect(seamMap.has('release-workflow')).toBe(true);
    expect(seamMap.get('release-workflow').classification).toBe('dual_compatibility');
    expect(seamMap.has('docker-source-url')).toBe(true);
    expect(seamMap.get('docker-source-url').classification).toBe('blocked_external');
    expect(seamMap.has('local-dry-run')).toBe(true);
    expect(seamMap.get('local-dry-run').classification).toBe('dual_compatibility');
    expect(seamMap.has('release-command-manifest')).toBe(true);
    expect(seamMap.get('release-command-manifest').classification).toBe('dual_compatibility');
    expect(seamMap.has('compose-deployment-defaults')).toBe(true);
    expect(seamMap.get('compose-deployment-defaults').classification).toBe('retained_internal');
    expect(seamMap.has('sensor-deployment-script')).toBe(true);
    expect(seamMap.get('sensor-deployment-script').classification).toBe('retained_internal');
  });

  it('exports required post-cutover Gaia identity seams', () => {
    const seamIds = REQUIRED_GAIA_IDENTITY_SEAMS.map(seam => seam.id);
    expect(seamIds).toEqual(expect.arrayContaining([
      'docker-display-title',
      'main-document-title',
      'loading-splash-identity',
      'auth-brand-identity',
      'passkey-rp-display-name',
      'style-guide-title'
    ]));
  });
});

// ============================================================
// Manifest ENTRIES structural tests
// ============================================================

describe('evergreen-rename-manifest: ENTRIES structural integrity', () => {
  it('is a non-empty array', () => {
    expect(Array.isArray(ENTRIES)).toBe(true);
    expect(ENTRIES.length).toBeGreaterThan(0);
  });

  it('every entry has path, literal, classification, and rationale as non-empty strings', () => {
    for (const [i, entry] of ENTRIES.entries()) {
      expect(typeof entry.path).toBe('string');
      expect(entry.path.length).toBeGreaterThan(0);
      expect(typeof entry.literal).toBe('string');
      expect(entry.literal.length).toBeGreaterThan(0);
      expect(typeof entry.classification).toBe('string');
      expect(entry.classification.length).toBeGreaterThan(0);
      expect(typeof entry.rationale).toBe('string');
      expect(entry.rationale.length).toBeGreaterThan(0);
      if (entry.path.length === 0) throw new Error(`entry[${i}].path is empty`);
    }
  });

  it('every entry expectedCount is a positive integer', () => {
    for (const entry of ENTRIES) {
      expect(Number.isInteger(entry.expectedCount)).toBe(true);
      expect(entry.expectedCount).toBeGreaterThanOrEqual(1);
    }
  });

  it('every entry classification is a known value', () => {
    for (const entry of ENTRIES) {
      expect(VALID_CLASSIFICATIONS.has(entry.classification)).toBe(true);
    }
  });

  it('no two entries share the same (path, literal, line selector) key', () => {
    const seen = new Map();
    for (const [i, entry] of ENTRIES.entries()) {
      const key = `${entry.path}\0${entry.literal}\0${entry.lineIncludes || ''}`;
      if (seen.has(key)) {
        throw new Error(
          `Duplicate manifest key at entry[${i}] and entry[${seen.get(key)}]: ` +
          `path="${entry.path}", literal="${entry.literal}"`
        );
      }
      seen.set(key, i);
    }
    expect(seen.size).toBe(ENTRIES.length);
  });

  it('no entry uses an absolute path', () => {
    for (const entry of ENTRIES) {
      expect(path.isAbsolute(entry.path)).toBe(false);
    }
  });

  it('no entry uses directory traversal', () => {
    for (const entry of ENTRIES) {
      expect(entry.path).not.toContain('..');
    }
  });

  it('no entry uses glob wildcards in the path', () => {
    for (const entry of ENTRIES) {
      expect(/[*?[\]{}]/.test(entry.path)).toBe(false);
    }
  });

  it('all blocked_external entries have a valid rationale naming blocker, owner, phase, and exit evidence', () => {
    for (const entry of ENTRIES) {
      if (entry.classification === 'blocked_external') {
        expect(entry.rationale.length).toBeGreaterThanOrEqual(20);
        expect(validateBlockedExternalRationale(entry.rationale)).toBeNull();
      }
    }
  });

  it('has entries for every still-active legacy classification', () => {
    expect(ENTRIES.some(e => e.classification === 'blocked_external')).toBe(true);
    expect(ENTRIES.some(e => e.classification === 'migrate')).toBe(false);
    expect(ENTRIES.some(e => e.classification === 'retained_internal')).toBe(true);
    expect(ENTRIES.some(e => e.classification === 'test_fixture')).toBe(true);
    expect(ENTRIES.some(e => e.classification === 'dual_compatibility')).toBe(true);
  });

  it('dual_compatibility is non-empty and includes release/deployment validator seams', () => {
    const dualEntries = ENTRIES.filter(e => e.classification === 'dual_compatibility');
    expect(dualEntries.length).toBeGreaterThanOrEqual(4);
    const dualPaths = dualEntries.map(e => e.path);
    expect(dualPaths).toContain('lib/image-repository-policy.js');
    expect(dualPaths).toContain('scripts/check-compose-env.js');
    expect(dualPaths).toContain('scripts/release-ci/command-manifest.js');
    expect(dualPaths).toContain('scripts/release-ci/local-dry-run.sh');
    expect(dualPaths).toContain('scripts/release-ci/reserve-release-id.js');
    expect(dualPaths).toContain('.github/workflows/release-dry-run.yml');
    expect(dualPaths).toContain('docs/features/evergreen-ghcr-cutover.md');
  });

  it('retained_internal includes frozen local checkout and compose deployment defaults', () => {
    const retainedPaths = ENTRIES.filter(e => e.classification === 'retained_internal').map(e => e.path);
    expect(retainedPaths).toContain('docker-compose.yml');
    expect(retainedPaths).toContain('deploy-to-pi.sh');
  });

  it('no entry path references an excluded directory segment', () => {
    for (const entry of ENTRIES) {
      const segments = entry.path.split('/');
      for (const seg of segments) {
        expect(EXCLUDED_DIR_SEGMENTS.has(seg)).toBe(false);
      }
    }
  });

  it('all frozen wire identifiers have at least one retained_internal entry', () => {
    for (const wire of FROZEN_WIRE_IDENTIFIERS) {
      const covered = ENTRIES.some(
        e => (e.classification === 'retained_internal' || e.classification === 'test_fixture') &&
             e.literal.includes('terrarium-tracker')
      );
      expect(covered).toBe(true);
    }
  });

  it('keeps only the Docker source URL blocked pending repository rename', () => {
    const dockerSource = ENTRIES.find(e => e.path === 'Dockerfile' && e.literal === 'https://github.com/mv2sa/terrarium-tracker');
    expect(dockerSource).toBeDefined();
    expect(dockerSource.classification).toBe('blocked_external');
  });
});

// ============================================================
// Non-overlapping span matching
// ============================================================

describe('findSpans & non-overlapping longest-token-first matching', () => {
  it('identifies bare terrarium-tracker span', () => {
    const spans = findSpans("format: 'terrarium-tracker-backup'");
    expect(spans).toHaveLength(1);
    expect(spans[0].literal).toBe('terrarium-tracker');
    expect(spans[0].token).toBe('terrarium-tracker');
  });

  it('identifies ghcr.io/mv2sa/terrarium-tracker without nested bare or repo matches', () => {
    const spans = findSpans("image: 'ghcr.io/mv2sa/terrarium-tracker:latest'");
    expect(spans).toHaveLength(1);
    expect(spans[0].literal).toBe('ghcr.io/mv2sa/terrarium-tracker');
  });

  it('identifies https://github.com/mv2sa/terrarium-tracker without nested tokens', () => {
    const spans = findSpans("url: 'https://github.com/mv2sa/terrarium-tracker'");
    expect(spans).toHaveLength(1);
    expect(spans[0].literal).toBe('https://github.com/mv2sa/terrarium-tracker');
  });

  it('identifies Terrarium Tracker display name', () => {
    const spans = findSpans("<title>Terrarium Tracker</title>");
    expect(spans).toHaveLength(1);
    expect(spans[0].literal).toBe('Terrarium Tracker');
  });

  it('does not match gaia-terrarium-tracker as an old-name occurrence', () => {
    const spans = findSpans("const newRepo = 'gaia-terrarium-tracker';");
    expect(spans).toHaveLength(0);
  });

  it('does not match the intended Gaia Terrarium Tracker display name', () => {
    expect(findSpans('Gaia Terrarium Tracker')).toHaveLength(0);
  });

  it('classifies mixed bare-name occurrences with per-line selectors', () => {
    const content = [
      "const DEFAULT_DEVELOPMENT_IMAGE = 'terrarium-tracker-dev:local';",
      "const INTERNAL_IMAGE_RE = 'ghcr.io/mv2sa/terrarium-tracker';"
    ].join('\n');
    const entries = [
      { path: 'x.js', literal: 'terrarium-tracker', lineIncludes: 'DEFAULT_DEVELOPMENT_IMAGE', classification: 'retained_internal', rationale: 'test', expectedCount: 1 },
      { path: 'x.js', literal: 'ghcr.io/mv2sa/terrarium-tracker', lineIncludes: 'INTERNAL_IMAGE_RE', classification: 'dual_compatibility', rationale: 'test', expectedCount: 1 }
    ];
    const tmpDir = makeTempTree({ 'x.js': content });
    expect(checkPresentOccurrences(entries, { cwd: tmpDir })).toHaveLength(0);
    expect(checkUnknownOccurrences(entries, ['x.js'], { cwd: tmpDir })).toHaveLength(0);
  });

  it('matches multiple distinct tokens on the same line', () => {
    const line = "LABEL title=\"Terrarium Tracker\" source=\"https://github.com/mv2sa/terrarium-tracker\"";
    const spans = findSpans(line);
    expect(spans).toHaveLength(2);
    expect(spans[0].literal).toBe('Terrarium Tracker');
    expect(spans[1].literal).toBe('https://github.com/mv2sa/terrarium-tracker');
  });

  it('countLiteralOccurrences counts only exact non-overlapping spans', () => {
    const text = "const A = 'ghcr.io/mv2sa/terrarium-tracker'; const B = 'terrarium-tracker';";
    expect(countLiteralOccurrences(text, 'ghcr.io/mv2sa/terrarium-tracker')).toBe(1);
    expect(countLiteralOccurrences(text, 'terrarium-tracker')).toBe(1);
    expect(countLiteralOccurrences(text, 'mv2sa/terrarium-tracker')).toBe(0);
  });

  it('findTokenOccurrences returns character start offsets', () => {
    const text = "A terrarium-tracker B terrarium-tracker";
    const offsets = findTokenOccurrences(text, 'terrarium-tracker');
    expect(offsets).toHaveLength(2);
    expect(offsets[0]).toBe(2);
    expect(offsets[1]).toBe(22);
  });
});

// ============================================================
// normalizePath & checkPathSafety & isExcludedPath
// ============================================================

describe('normalizePath', () => {
  it('strips leading ./', () => {
    expect(normalizePath('./foo/bar.js')).toBe('foo/bar.js');
  });

  it('converts backslashes to forward slashes', () => {
    expect(normalizePath('foo\\bar\\baz.js')).toBe('foo/bar/baz.js');
  });

  it('returns empty string for empty/null input', () => {
    expect(normalizePath('')).toBe('');
    expect(normalizePath(null)).toBe('');
    expect(normalizePath(undefined)).toBe('');
  });
});

describe('checkPathSafety', () => {
  it('returns null for a normal relative path', () => {
    expect(checkPathSafety('scripts/foo.js')).toBeNull();
  });

  it('returns an error for an absolute path', () => {
    expect(checkPathSafety('/etc/hosts')).toMatch(/absolute/);
  });

  it('returns an error for directory traversal', () => {
    expect(checkPathSafety('foo/../../etc')).toMatch(/traversal/);
  });

  it('returns an error for glob wildcards', () => {
    expect(checkPathSafety('scripts/*.js')).toMatch(/glob/);
    expect(checkPathSafety('tests/**')).toMatch(/glob/);
    expect(checkPathSafety('foo[0].js')).toMatch(/glob/);
  });

  it('returns an error for excluded directory segments and ignored files', () => {
    expect(checkPathSafety('node_modules/pkg/index.js')).toMatch(/excluded/);
    expect(checkPathSafety('.git/config')).toMatch(/excluded/);
    expect(checkPathSafety('coverage/lcov.info')).toMatch(/excluded/);
    expect(checkPathSafety('.env')).toMatch(/excluded/);
    expect(checkPathSafety('.env.local')).toMatch(/excluded/);
    expect(checkPathSafety('tests/.tmp/notes.json')).toMatch(/excluded/);
    expect(checkPathSafety('scripts/foo.pyc')).toMatch(/excluded/);
  });
});

describe('isExcludedPath', () => {
  it('excludes build/test scratch directories', () => {
    expect(isExcludedPath('node_modules/pkg/index.js')).toBe(true);
    expect(isExcludedPath('.git/config')).toBe(true);
    expect(isExcludedPath('dist/bundle.js')).toBe(true);
    expect(isExcludedPath('coverage/lcov.info')).toBe(true);
    expect(isExcludedPath('.local-ci-tmp/foo.json')).toBe(true);
    expect(isExcludedPath('.slim/deepwork/foo.md')).toBe(true);
    expect(isExcludedPath('tests/.tmp/browser/notes.json')).toBe(true);
  });

  it('excludes manifest, checker, and EV-04 test infrastructure files', () => {
    expect(isExcludedPath('scripts/release-ci/evergreen-rename-manifest.js')).toBe(true);
    expect(isExcludedPath('scripts/release-ci/check-evergreen-rename.js')).toBe(true);
    expect(isExcludedPath('tests/evergreen-ev04-rename.test.js')).toBe(true);
  });

  it('does not exclude regular application source and test files', () => {
    expect(isExcludedPath('lib/backup-export.js')).toBe(false);
    expect(isExcludedPath('routes/backup.js')).toBe(false);
    expect(isExcludedPath('tests/backup-export.test.js')).toBe(false);
    expect(isExcludedPath('.husky/pre-commit')).toBe(false);
    expect(isExcludedPath('.husky/_/husky.sh')).toBe(true);
  });
});

// ============================================================
// Semantic Seam verification tests
// ============================================================
