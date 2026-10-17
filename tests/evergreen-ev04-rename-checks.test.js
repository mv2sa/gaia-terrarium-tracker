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
describe('checkRequiredSemanticSeams', () => {
  it('passes when all required semantic seams are present in manifest', () => {
    const errors = checkRequiredSemanticSeams(ENTRIES, REQUIRED_SEMANTIC_SEAMS);
    expect(errors).toHaveLength(0);
  });

  it('detects missing semantic seam', () => {
    const customSeams = [{
      id: 'custom-missing-seam',
      name: 'Custom Missing Seam',
      path: 'nonexistent/seam.js',
      classification: 'dual_compatibility',
      description: 'Missing seam test.'
    }];
    const errors = checkRequiredSemanticSeams(ENTRIES, customSeams);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors[0]).toMatch(/no manifest entries/);
  });

  it('detects classification mismatch on a semantic seam', () => {
    const customSeams = [{
      ...REQUIRED_SEMANTIC_SEAMS.find(item => item.id === 'compose-image-validation'),
      classification: 'blocked_external'
    }];
    const errors = checkRequiredSemanticSeams(ENTRIES, customSeams);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors[0]).toMatch(/expected classification "blocked_external"/);
  });

  it('binds semantic seams to literal and line selector, not only path', () => {
    const seam = REQUIRED_SEMANTIC_SEAMS.find(item => item.id === 'compose-image-validation');
    const swapped = ENTRIES.map(entry => {
      if (entry.path !== seam.path || entry.literal !== seam.literal) return entry;
      if (entry.lineIncludes === 'INTERNAL_IMAGE_RE') {
        return { ...entry, classification: 'retained_internal' };
      }
      if (entry.lineIncludes === 'DEFAULT_DEVELOPMENT_IMAGE') {
        return { ...entry, classification: 'dual_compatibility' };
      }
      return entry;
    });
    expect(checkRequiredSemanticSeams(swapped, [seam]))
      .toEqual(expect.arrayContaining([expect.stringMatching(/expected classification/)]));
  });
});

describe('checkRequiredGaiaIdentitySeams', () => {
  it('passes against the integrated Gaia identity surfaces', () => {
    expect(checkRequiredGaiaIdentitySeams()).toHaveLength(0);
  });

  it('fails when a required Gaia identity literal is missing', () => {
    const seams = [{ id: 'test-identity', path: 'surface.html', literal: 'Gaia Terrarium Tracker', expectedCount: 1 }];
    const readFileSyncImpl = jest.fn(() => '<title>Wrong name</title>');
    expect(checkRequiredGaiaIdentitySeams(seams, { cwd: '/repo', readFileSyncImpl }))
      .toEqual(expect.arrayContaining([expect.stringMatching(/expected 1 occurrence/)]));
  });
});

// ============================================================
// Frozen Identifiers verification tests
// ============================================================

describe('checkFrozenIdentifiers', () => {
  it('passes against the actual repository and manifest', () => {
    const errors = checkFrozenIdentifiers(ENTRIES);
    expect(errors).toHaveLength(0);
  });

  it('fails if a frozen identifier has forbidden migrate classification', () => {
    const badEntries = [{
      path: 'lib/backup-export.js',
      literal: 'terrarium-tracker',
      classification: 'migrate', // forbidden for frozen wire identifier
      rationale: 'Invalid migration of frozen wire identifier.',
      expectedCount: 1
    }];
    const errors = checkFrozenIdentifiers(badEntries);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.some(e => e.includes('forbidden classification "migrate"'))).toBe(true);
  });
});

// ============================================================
// Manifest Structure Validation Tests
// ============================================================

describe('validateManifestStructure', () => {
  function validEntry(overrides = {}) {
    return {
      path: 'lib/backup-export.js',
      literal: 'terrarium-tracker',
      classification: 'retained_internal',
      rationale: 'Retained internal wire identifier.',
      expectedCount: 1,
      ...overrides
    };
  }

  it('passes for valid entries', () => {
    const errors = validateManifestStructure([validEntry()]);
    expect(errors).toHaveLength(0);
  });

  it('rejects missing or empty path', () => {
    expect(validateManifestStructure([validEntry({ path: '' })]).length).toBeGreaterThan(0);
    expect(validateManifestStructure([validEntry({ path: null })]).length).toBeGreaterThan(0);
  });

  it('rejects missing or empty literal', () => {
    expect(validateManifestStructure([validEntry({ literal: '' })]).length).toBeGreaterThan(0);
    expect(validateManifestStructure([validEntry({ literal: null })]).length).toBeGreaterThan(0);
  });

  it('rejects missing or empty classification', () => {
    expect(validateManifestStructure([validEntry({ classification: '' })]).length).toBeGreaterThan(0);
    expect(validateManifestStructure([validEntry({ classification: null })]).length).toBeGreaterThan(0);
  });

  it('rejects missing or empty rationale', () => {
    expect(validateManifestStructure([validEntry({ rationale: '' })]).length).toBeGreaterThan(0);
    expect(validateManifestStructure([validEntry({ rationale: null })]).length).toBeGreaterThan(0);
  });

  it('rejects invalid expectedCount', () => {
    expect(validateManifestStructure([validEntry({ expectedCount: 0 })]).length).toBeGreaterThan(0);
    expect(validateManifestStructure([validEntry({ expectedCount: -1 })]).length).toBeGreaterThan(0);
    expect(validateManifestStructure([validEntry({ expectedCount: '1' })]).length).toBeGreaterThan(0);
  });

  it('rejects unknown classification', () => {
    const errors = validateManifestStructure([validEntry({ classification: 'invalid_classification' })]);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors[0]).toMatch(/unknown classification/);
  });

  it('rejects duplicate (path, literal) pairs', () => {
    const errors = validateManifestStructure([validEntry(), validEntry()]);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors[0]).toMatch(/duplicate/);
  });

  it('rejects blocked_external with short rationale (< 20 chars)', () => {
    const errors = validateManifestStructure([validEntry({
      classification: 'blocked_external',
      rationale: 'Too short.'
    })]);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors[0]).toMatch(/invalid rationale/);
  });

  it('rejects blocked_external with long-but-vague rationale missing semantic markers', () => {
    const errors = validateManifestStructure([validEntry({
      classification: 'blocked_external',
      rationale: 'This is a sufficiently long rationale string that passes length checks but omits required semantic markers.'
    })]);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors[0]).toMatch(/invalid rationale.*missing:/);
  });

  it('rejects manifest entries targeting ignored or excluded paths', () => {
    const errors = validateManifestStructure([validEntry({ path: '.env' })]);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors[0]).toMatch(/unsafe path/);
  });
});

// ============================================================
// Blocked-external rationale & Source membership unit tests
// ============================================================

describe('validateBlockedExternalRationale', () => {
  it('returns null for rationale containing blocker, owner, phase, and exit evidence', () => {
    const valid = 'Blocked on GitHub repo rename by repository owner in Phase 4; exit evidence: verified clone.';
    expect(validateBlockedExternalRationale(valid)).toBeNull();
  });

  it('rejects rationale shorter than 20 characters', () => {
    expect(validateBlockedExternalRationale('Short rationale')).toMatch(/too short/i);
  });

  it('rejects long-but-vague rationale missing semantic markers', () => {
    const vague = 'This is a sufficiently long rationale describing why this cannot be migrated now.';
    expect(validateBlockedExternalRationale(vague)).toMatch(/must name blocker, owner, phase, and exit evidence/i);
  });

  it('rejects rationale missing individual required markers', () => {
    const noBlocker = 'Waiting on repository owner in Phase 4; exit evidence: verified clone.';
    expect(validateBlockedExternalRationale(noBlocker)).toMatch(/missing: blocker/i);

    const noOwner = 'Blocked on repository rename in Phase 4; exit evidence: verified clone.';
    expect(validateBlockedExternalRationale(noOwner)).toMatch(/missing: owner/i);

    const noPhase = 'Blocked on repository rename by repository owner; exit evidence: verified clone.';
    expect(validateBlockedExternalRationale(noPhase)).toMatch(/missing: phase/i);

    const noExitEvidence = 'Blocked on repository rename by repository owner in Phase 4 with no verification.';
    expect(validateBlockedExternalRationale(noExitEvidence)).toMatch(/missing: exit evidence/i);
  });
});

describe('checkSourceMembership', () => {
  it('returns empty array when all manifest entries are in candidate files', () => {
    const entries = [{ path: 'lib/foo.js', literal: 'terrarium-tracker', classification: 'retained_internal', rationale: 'r' }];
    const errors = checkSourceMembership(entries, ['lib/foo.js', 'lib/bar.js']);
    expect(errors).toHaveLength(0);
  });

  it('detects manifest entries missing from candidate files', () => {
    const entries = [{ path: 'lib/missing.js', literal: 'terrarium-tracker', classification: 'retained_internal', rationale: 'r' }];
    const errors = checkSourceMembership(entries, ['lib/foo.js']);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors[0]).toMatch(/not in the active candidate source-file set/);
  });
});

// ============================================================
// Occurrence checking with fixture trees
// ============================================================

describe('lineContainsOldName & findOldNameLines', () => {
  it('lineContainsOldName detects old name presence correctly', () => {
    expect(lineContainsOldName("const x = 'terrarium-tracker';")).toBe(true);
    expect(lineContainsOldName("const x = 'Terrarium Tracker';")).toBe(true);
    expect(lineContainsOldName("const x = 'gaia';")).toBe(false);
    expect(lineContainsOldName("const x = 'gaia-terrarium-tracker';")).toBe(false);
  });

  it('findOldNameLines returns matching lines with 1-based line numbers', () => {
    const tmpDir = makeTempTree({
      'test.js': "line 1\nconst name = 'Terrarium Tracker';\nline 3\n"
    });
    const results = findOldNameLines(path.join(tmpDir, 'test.js'));
    expect(results).toHaveLength(1);
    expect(results[0].lineNo).toBe(2);
    expect(results[0].text).toContain('Terrarium Tracker');
  });

  it('findOldNameLines returns empty array for nonexistent file', () => {
    expect(findOldNameLines('/nonexistent/path/file.js')).toEqual([]);
  });
});

describe('getSourceFiles error handling', () => {
  it('returns empty array when git execution fails', () => {
    const failingExec = () => { throw new Error('git command failed'); };
    const files = getSourceFiles({ execFileSyncImpl: failingExec });
    expect(files).toEqual([]);
  });

  it('getTrackedFiles is an alias for getSourceFiles', () => {
    expect(getTrackedFiles).toBe(getSourceFiles);
  });
});

describe('Occurrence checking helpers', () => {
  it('checkPresentOccurrences detects matching literals and exact counts', () => {
    const tmpDir = makeTempTree({
      'lib/foo.js': "const A = 'terrarium-tracker';\nconst B = 'terrarium-tracker';\n"
    });
    const entries = [{
      path: 'lib/foo.js',
      literal: 'terrarium-tracker',
      classification: 'retained_internal',
      rationale: 'Test.',
      expectedCount: 2
    }];
    const errors = checkPresentOccurrences(entries, { cwd: tmpDir });
    expect(errors).toHaveLength(0);
  });

  it('checkPresentOccurrences detects count drift', () => {
    const tmpDir = makeTempTree({
      'lib/foo.js': "const A = 'terrarium-tracker';\n"
    });
    const entries = [{
      path: 'lib/foo.js',
      literal: 'terrarium-tracker',
      classification: 'retained_internal',
      rationale: 'Test.',
      expectedCount: 2 // expects 2, but only 1 exists
    }];
    const errors = checkPresentOccurrences(entries, { cwd: tmpDir });
    expect(errors.length).toBeGreaterThan(0);
    expect(errors[0]).toMatch(/Occurrence count drift/);
  });

  it('checkUnknownOccurrences detects unclassified old-name spans', () => {
    const tmpDir = makeTempTree({
      'lib/uncovered.js': "const X = 'ghcr.io/mv2sa/terrarium-tracker';\n"
    });
    const errors = checkUnknownOccurrences([], ['lib/uncovered.js'], { cwd: tmpDir });
    expect(errors.length).toBeGreaterThan(0);
    expect(errors[0]).toMatch(/Unknown old-name occurrence in "lib\/uncovered\.js" at line 1/);
  });

  it('checkUnknownOccurrences rejects a span covered by more than one entry', () => {
    const tmpDir = makeTempTree({
      'lib/overlap.js': "const INTERNAL_IMAGE_RE = 'terrarium-tracker';\n"
    });
    const entries = [
      { path: 'lib/overlap.js', literal: 'terrarium-tracker', classification: 'retained_internal', rationale: 'Test.', expectedCount: 1 },
      { path: 'lib/overlap.js', literal: 'terrarium-tracker', lineIncludes: 'INTERNAL_IMAGE_RE', classification: 'dual_compatibility', rationale: 'Test.', expectedCount: 1 }
    ];
    expect(checkUnknownOccurrences(entries, ['lib/overlap.js'], { cwd: tmpDir }))
      .toEqual(expect.arrayContaining([expect.stringMatching(/Overlapping rename classifications/)]));
  });
});

// ============================================================
// runRenameCheck fixture integration (injected entries & files)
// ============================================================

describe('runRenameCheck: fixture integration', () => {
  it('passes completely with a clean source fixture and empty injected entries', () => {
    const tmpDir = makeTempTree({
      'lib/clean.js': "const x = 'gaia';\n"
    });
    const { errors, counts } = runRenameCheck({
      cwd: tmpDir,
      trackedFiles: ['lib/clean.js'],
      entries: []
    });
    expect(errors).toHaveLength(0);
    expect(counts).not.toBeNull();
    expect(counts.migrate).toBe(0);
  });

  it('passes completely when all occurrences in fixture files are classified in injected entries', () => {
    const tmpDir = makeTempTree({
      'lib/sample.js': "const name = 'Terrarium Tracker';\nconst id = 'terrarium-tracker';\n"
    });
    const testEntries = [
      { path: 'lib/sample.js', literal: 'Terrarium Tracker', classification: 'migrate', rationale: 'Test migrate.', expectedCount: 1 },
      { path: 'lib/sample.js', literal: 'terrarium-tracker', classification: 'retained_internal', rationale: 'Test retained.', expectedCount: 1 }
    ];
    const { errors, counts } = runRenameCheck({
      cwd: tmpDir,
      trackedFiles: ['lib/sample.js'],
      entries: testEntries
    });
    expect(errors).toHaveLength(0);
    expect(counts).not.toBeNull();
    expect(counts.migrate).toBe(1);
    expect(counts.retained_internal).toBe(1);
  });

  it('fails when an injected entry targets an ignored file like .env even if readable', () => {
    const tmpDir = makeTempTree({
      '.env': 'NAME=terrarium-tracker\n'
    });
    const { errors } = runRenameCheck({
      cwd: tmpDir,
      trackedFiles: ['.env'],
      entries: [
        { path: '.env', literal: 'terrarium-tracker', classification: 'retained_internal', rationale: 'Test .env failure.', expectedCount: 1 }
      ]
    });
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.some(e => e.includes('unsafe path') || e.includes('active candidate source-file set'))).toBe(true);
  });

  it('fails when a manifest entry path is omitted from candidate trackedFiles', () => {
    const tmpDir = makeTempTree({
      'lib/clean.js': "const x = 'gaia';\n",
      'lib/omitted.js': "const x = 'terrarium-tracker';\n"
    });
    const { errors } = runRenameCheck({
      cwd: tmpDir,
      trackedFiles: ['lib/clean.js'],
      entries: [
        { path: 'lib/omitted.js', literal: 'terrarium-tracker', classification: 'retained_internal', rationale: 'Test omission.', expectedCount: 1 }
      ]
    });
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.some(e => e.includes('not in the active candidate source-file set'))).toBe(true);
  });

  it('reports failure when an unknown occurrence exists in an injected source file', () => {
    const tmpDir = makeTempTree({
      'lib/sample.js': "const name = 'Terrarium Tracker';\nconst unclassified = 'ghcr.io/mv2sa/terrarium-tracker';\n"
    });
    const testEntries = [
      { path: 'lib/sample.js', literal: 'Terrarium Tracker', classification: 'migrate', rationale: 'Test migrate.', expectedCount: 1 }
    ];
    const { errors } = runRenameCheck({
      cwd: tmpDir,
      trackedFiles: ['lib/sample.js'],
      entries: testEntries
    });
    expect(errors.length).toBeGreaterThan(0);
    expect(errors[0]).toMatch(/Unknown old-name occurrence/);
  });

  it('ignored artifact addition (.env, coverage/, node_modules/) does not alter check result', () => {
    const tmpDir = makeTempTree({
      'lib/clean.js': "const app = 'gaia';\n",
      '.env': "APP_NAME=terrarium-tracker\n",
      'node_modules/pkg/index.js': "const ref = 'ghcr.io/mv2sa/terrarium-tracker';\n",
      'coverage/report.json': '{"name":"terrarium-tracker"}\n',
      'tests/.tmp/browser.json': '{"path":"terrarium-tracker"}\n'
    });
    const { errors } = runRenameCheck({
      cwd: tmpDir,
      trackedFiles: [
        'lib/clean.js',
        '.env',
        'node_modules/pkg/index.js',
        'coverage/report.json',
        'tests/.tmp/browser.json'
      ],
      entries: []
    });
    // Ignored / excluded paths are skipped by the checker
    expect(errors).toHaveLength(0);
  });

  it('returns null counts when manifest structure is invalid', () => {
    const badEntries = [{ path: '', literal: 'x', classification: 'retained_internal', rationale: 'r' }];
    const { errors, counts } = runRenameCheck({
      entries: badEntries,
      trackedFiles: []
    });
    expect(errors.length).toBeGreaterThan(0);
    expect(counts).toBeNull();
  });
});

// ============================================================
// Full live repository check
// ============================================================

describe('runRenameCheck: live repository check', () => {
  it('passes cleanly against the real repository with complete source set coverage', () => {
    const { errors, counts } = runRenameCheck();
    if (errors.length > 0) {
      throw new Error(`Live EV-04 check failed with ${errors.length} errors:\n${errors.slice(0, 10).join('\n')}`);
    }
    expect(errors).toHaveLength(0);
    expect(counts).not.toBeNull();

    // Verify all classifications are populated
    expect(counts.migrate).toBe(0);
    expect(counts.dual_compatibility).toBeGreaterThan(0);
    expect(counts.retained_internal).toBeGreaterThan(0);
    expect(counts.test_fixture).toBeGreaterThan(0);
    expect(counts.blocked_external).toBeGreaterThan(0);

    // Dynamic drift protection: generated totals match manifest entries
    const totalOccurrences = Object.values(counts).reduce((a, b) => a + b, 0);
    const manifestExpectedTotal = ENTRIES.reduce((sum, e) => sum + (e.expectedCount === undefined ? 1 : e.expectedCount), 0);
    expect(totalOccurrences).toBe(manifestExpectedTotal);

    for (const cls of VALID_CLASSIFICATIONS) {
      const expectedClsCount = ENTRIES
        .filter(e => e.classification === cls)
        .reduce((sum, e) => sum + (e.expectedCount === undefined ? 1 : e.expectedCount), 0);
      expect(counts[cls]).toBe(expectedClsCount);
    }
  });

  it('live source set covers all live manifest entries', () => {
    const sourceFiles = getSourceFiles();
    const candidateFiles = sourceFiles.filter(f => !isExcludedPath(f));
    const errors = checkSourceMembership(ENTRIES, candidateFiles);
    expect(errors).toHaveLength(0);
  });

  it('manifest contains no structural errors', () => {
    const errors = validateManifestStructure(ENTRIES);
    expect(errors).toHaveLength(0);
  });
});

describe('EV-04 protocol compatibility regression tests for backup-recovery wire identifiers', () => {
  it('confirms all newly registered backup-recovery files are classified as retained_internal or test_fixture', () => {
    const targetPaths = [
      'lib/backup-recovery/capture.js',
      'lib/backup-recovery/completed-job.js',
      'lib/backup-recovery/materialize-files.js',
      'lib/backup-recovery/materialize.js',
      'tests/backup-recovery-capture.test.js',
      'tests/backup-recovery-completed-job.test.js',
      'tests/backup-recovery-manual.test.js',
      'tests/backup-recovery-materialize-files-safety.test.js',
      'tests/backup-recovery-materialize-safety.test.js',
      'tests/backup-selective-dataset.test.js',
      'tests/helpers/backup-recovery-evidence-fixture.js',
      'tests/helpers/backup-recovery-installation.js',
      'tests/materialize-edges.test.js'
    ];

    for (const relPath of targetPaths) {
      const entries = ENTRIES.filter(e => e.path === relPath);
      expect(entries.length).toBeGreaterThan(0);
      for (const entry of entries) {
        expect(['retained_internal', 'test_fixture']).toContain(entry.classification);
        expect(entry.literal).toBe('terrarium-tracker');
      }
    }
  });

  it('rejects an unrelated new old-brand string in a registered file when unexpected count occurs', () => {
    const samplePath = 'lib/backup-recovery/capture.js';
    const originalContent = fs.readFileSync(path.join(REPOSITORY_ROOT, samplePath), 'utf8');
    const injectedContent = `${originalContent}\n// injected extra brand string: terrarium-tracker\n`;

    const fakeReader = filePath => {
      if (normalizePath(path.relative(REPOSITORY_ROOT, filePath)) === samplePath) {
        return injectedContent;
      }
      return fs.readFileSync(filePath, 'utf8');
    };

    const { errors } = runRenameCheck({
      readFileSyncImpl: fakeReader
    });

    expect(errors.length).toBeGreaterThan(0);
    expect(errors.some(e => e.includes('Occurrence count drift in "lib/backup-recovery/capture.js"') ||
      e.includes('Unknown old-name occurrence in "lib/backup-recovery/capture.js"'))).toBe(true);
  });

  it('rejects an unrelated new old-brand string in an uncatalogued new file', () => {
    const tmpDir = makeTempTree({
      'lib/backup-recovery/unknown-new-file.js': "const brand = 'terrarium-tracker';\n"
    });
    const { errors } = runRenameCheck({
      cwd: tmpDir,
      trackedFiles: ['lib/backup-recovery/unknown-new-file.js'],
      entries: ENTRIES
    });
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.some(e => e.includes('Unknown old-name occurrence in "lib/backup-recovery/unknown-new-file.js"'))).toBe(true);
  });

  it('rejects mutation of frozen wire identifier format literals', () => {
    const badEntries = ENTRIES.map(e => {
      if (e.path === 'lib/backup-export.js' && e.literal === 'terrarium-tracker') {
        return { ...e, classification: 'migrate' };
      }
      return e;
    });
    const errors = checkFrozenIdentifiers(badEntries);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.some(e => e.includes('has forbidden classification "migrate"'))).toBe(true);
  });
});
