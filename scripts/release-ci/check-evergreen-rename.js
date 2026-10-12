'use strict';

// EV-04 rename checker: verifies the evergreen-rename-manifest.js inventory against the
// candidate and tracked repository source set.
//
// BEHAVIOR
// --------
//   - Read-only and deterministic: scans candidate source files, never writes files.
//   - Source set: discovers candidate files via `git ls-files --cached --others --exclude-standard`
//     for deterministic, arbitrary-path coverage rather than a closed source-folder list.
//   - Source membership: every manifest entry path must belong to the active candidate
//     source-file set (git cached + non-ignored untracked files, or injected trackedFiles).
//   - Ignored artifacts: ignored files (.env, coverage/, cache dirs, .pyc, tests/.tmp/, etc.)
//     and non-source paths cannot be manifest entries and are strictly rejected. Ignored
//     artifacts that are not in the manifest remain completely irrelevant and are skipped by
//     both source membership and unknown-occurrence checks.
//   - Each physical old-name span is matched once using longest-token-first non-overlapping matching.
//   - Accepts injected entries and tracked files for complete fixture isolation in tests.
//
// VALIDATIONS
// -----------
//   1. Manifest structural integrity:
//      - No two entries share the same (path, literal) pair.
//      - No entry contains an unsafe path (absolute, directory traversal, wildcards, or excluded/ignored paths).
//      - Every entry's classification is a known value.
//      - Every blocked_external entry has a detailed rationale naming blocker, owner, phase, and exit evidence.
//   2. Candidate source-file membership check:
//      - Every manifest entry path must belong to the active candidate source-file set.
//      - Injected or un-tracked manifest paths outside candidate source files fail.
//   3. Present-occurrence check:
//      - Every manifest entry's literal is found in the file at the recorded path with exact expected count.
//      - Missing entries and count drift are reported as errors.
//   4. Frozen identifier check:
//      - Frozen wire identifiers cannot migrate; must be retained_internal or test_fixture.
//   5. Required semantic seam check:
//      - Semantic release/deployment validator seams exist and match required classifications.
//   6. Unknown-occurrence check:
//      - Every candidate file is scanned for old-name tokens.
//      - Any occurrence not covered by a manifest entry is reported as an unknown occurrence.
//
// EXIT CODES
//   0  All checks pass.
//   1  One or more validation errors; details written to stderr.

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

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
} = require('./evergreen-rename-manifest');

// ============================================================
// Constants
// ============================================================

const REPOSITORY_ROOT = path.resolve(__dirname, '..', '..');

// Directories excluded from the unknown-occurrence scan.
// These are build artifacts, generated output, scratch space, or external content.
const EXCLUDED_DIR_SEGMENTS = new Set([
  '.git',
  'node_modules',
  'dist',
  'coverage',
  '.local-ci-tmp',
  '.jest-tmp',
  '.pytest-vision-tmp',
  '__pycache__',
  '.ruff_cache',
  '.pytest_cache',
  '.slim',
  'test-results',
  '.resident-parity-private'
]);

// Within tests/, also exclude runtime scratch / temp directories.
// The manifest and checker files themselves are excluded from the unknown-occurrence scan
// because they intentionally contain old-name tokens as string literals in the classification
// data structures and comments.
const EXCLUDED_PATH_PREFIXES = [
  'tests/.tmp/',
  'tests/visual/.tmp/',
  'tests/server/temp_env/',
  'tests/temp_env/',
  'tests/temp_env_diag/',
  '.husky/_/',
  'scripts/release-ci/evergreen-rename-manifest.js',
  'scripts/release-ci/check-evergreen-rename.js',
  'tests/evergreen-ev04-rename.test.js',
  'tests/evergreen-ev04-rename-checks.test.js'
];

// Old-name search tokens — ordered longest-first so the most specific match is found first.
const OLD_NAME_TOKENS = [
  OLD_GITHUB_URL_PREFIX,
  OLD_GHCR,
  OLD_GITHUB_REPO,
  ...DISPLAY_NAME_TOKENS,
  OLD_REPO_NAME,
  'terrarium-monitor',
  'terrarium-app-shell-ready',
  'terrarium-app-shell-failed'
];

// ============================================================
// Token matching & Spans
// ============================================================

function tokenPattern(token) {
  const escaped = String(token).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (token === OLD_REPO_NAME) {
    return new RegExp(`(?<!gaia-)${escaped}`, 'g');
  }
  if (token === 'Terrarium Tracker') {
    return new RegExp(`(?<!Gaia )${escaped}`, 'g');
  }
  return new RegExp(escaped, 'g');
}

function lineForOffset(content, offset) {
  const lineStart = content.lastIndexOf('\n', Math.max(0, offset - 1)) + 1;
  const nextNewline = content.indexOf('\n', offset);
  return content.slice(lineStart, nextNewline === -1 ? content.length : nextNewline);
}

function entryCoversSpan(entry, content, span) {
  return entry.literal === span.literal &&
    (!entry.lineIncludes || lineForOffset(content, span.start).includes(entry.lineIncludes));
}

function countEntryOccurrences(content, entry) {
  return findSpans(content).filter(span => entryCoversSpan(entry, content, span)).length;
}

/**
 * Finds all non-overlapping physical occurrences in text using longest-token-first matching.
 * Returns array of spans: [{ start, end, token, literal }]
 */
function findSpans(text) {
  const spans = [];
  const sortedTokens = [...OLD_NAME_TOKENS].sort((a, b) => b.length - a.length);

  for (const tok of sortedTokens) {
    const regex = tokenPattern(tok);
    let match;
    while ((match = regex.exec(text)) !== null) {
      const start = match.index;
      const end = start + match[0].length;
      const overlaps = spans.some(s => !(end <= s.start || start >= s.end));
      if (!overlaps) {
        spans.push({ start, end, token: match[0], literal: tok });
      }
    }
  }

  spans.sort((a, b) => a.start - b.start);
  return spans;
}

function findTokenOccurrences(text, token) {
  return findSpans(text)
    .filter(s => s.literal === token)
    .map(s => s.start);
}

function countLiteralOccurrences(content, literal) {
  return findSpans(content).filter(s => s.literal === literal).length;
}

function lineContainsOldName(line) {
  return findSpans(line).length > 0;
}

function findOldNameLines(filePath, { readFileSyncImpl = fs.readFileSync } = {}) {
  let content;
  try {
    content = readFileSyncImpl(filePath, 'utf8');
  } catch (_) {
    return [];
  }

  const results = [];
  const lines = content.split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (lineContainsOldName(lines[i])) {
      results.push({ lineNo: i + 1, text: lines[i] });
    }
  }
  return results;
}

// ============================================================
// Path safety
// ============================================================

function normalizePath(p) {
  return String(p || '').replace(/\\/g, '/').replace(/^\.\//, '');
}

function checkPathSafety(p) {
  const normalized = normalizePath(p);
  if (!normalized) return 'empty path';
  if (path.isAbsolute(normalized)) return `absolute path not allowed: ${normalized}`;
  if (normalized.includes('..')) return `directory traversal not allowed: ${normalized}`;
  if (/[*?[\]{}]/.test(normalized)) return `glob wildcards not allowed: ${normalized}`;
  if (isExcludedPath(normalized)) {
    return `path is an excluded or ignored artifact path: ${normalized}`;
  }
  return null;
}

function isExcludedPath(normalized) {
  const p = normalizePath(normalized);
  if (!p) return false;
  const basename = path.basename(p);
  if (basename === '.env' || (basename.startsWith('.env.') && basename !== '.env.example')) {
    return true;
  }
  if (basename.endsWith('.pyc') || basename === '.coverage' || basename.startsWith('.coverage.')) {
    return true;
  }
  if (basename === '__pycache__' || basename === '.nyc_output' || basename.startsWith('.ruff_cache') || basename.startsWith('.pytest_cache')) {
    return true;
  }

  const segments = p.split('/');
  for (const seg of segments) {
    if (EXCLUDED_DIR_SEGMENTS.has(seg)) return true;
  }
  for (const prefix of EXCLUDED_PATH_PREFIXES) {
    if (p.startsWith(prefix)) return true;
  }
  return false;
}

// ============================================================
// Candidate / Tracked file listing & membership
// ============================================================

function getSourceFiles({ cwd = REPOSITORY_ROOT, execFileSyncImpl = execFileSync } = {}) {
  try {
    const output = execFileSyncImpl('git', ['ls-files', '--cached', '--others', '--exclude-standard'], {
      cwd,
      encoding: 'utf8'
    });
    return output
      .split('\n')
      .map(line => normalizePath(line.trim()))
      .filter(line => line.length > 0);
  } catch (_) {
    return [];
  }
}

const getTrackedFiles = getSourceFiles;

function checkSourceMembership(entries, candidateFiles) {
  const errors = [];
  const candidateSet = new Set(candidateFiles.map(normalizePath));
  for (const entry of entries) {
    if (!entry || typeof entry.path !== 'string' || !entry.path) continue;
    const normalized = normalizePath(entry.path);
    if (!candidateSet.has(normalized)) {
      errors.push(`Manifest entry path "${entry.path}" is not in the active candidate source-file set.`);
    }
  }
  return errors;
}

// ============================================================
// Manifest validation
// ============================================================

function validateBlockedExternalRationale(rationale) {
  if (typeof rationale !== 'string' || rationale.trim().length < 20) {
    return 'rationale too short (minimum 20 characters)';
  }
  const missing = [];
  if (!/\bblock/i.test(rationale)) missing.push('blocker');
  if (!/\bowner\b/i.test(rationale)) missing.push('owner');
  if (!/\bphase\b/i.test(rationale)) missing.push('phase');
  if (!/exit\s+evidence/i.test(rationale)) missing.push('exit evidence');

  if (missing.length > 0) {
    return `rationale must name blocker, owner, phase, and exit evidence (missing: ${missing.join(', ')})`;
  }
  return null;
}

function validateManifestStructure(entries) {
  const errors = [];
  const seen = new Map();

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const tag = `entry[${i}] (path="${entry.path}", literal="${entry.literal}")`;

    if (typeof entry.path !== 'string' || !entry.path) {
      errors.push(`${tag}: missing or empty "path"`);
      continue;
    }
    if (typeof entry.literal !== 'string' || !entry.literal) {
      errors.push(`${tag}: missing or empty "literal"`);
      continue;
    }
    if (typeof entry.classification !== 'string' || !entry.classification) {
      errors.push(`${tag}: missing or empty "classification"`);
      continue;
    }
    if (typeof entry.rationale !== 'string' || !entry.rationale) {
      errors.push(`${tag}: missing or empty "rationale"`);
      continue;
    }
    if (entry.lineIncludes !== undefined &&
        (typeof entry.lineIncludes !== 'string' || !entry.lineIncludes)) {
      errors.push(`${tag}: optional "lineIncludes" must be a non-empty string`);
    }
    if (entry.expectedCount === undefined) entry.expectedCount = 1;
    if (!Number.isInteger(entry.expectedCount) || entry.expectedCount < 1) {
      errors.push(`${tag}: expectedCount must be a positive integer`);
    }

    const pathError = checkPathSafety(entry.path);
    if (pathError) {
      errors.push(`${tag}: unsafe path — ${pathError}`);
      continue;
    }

    if (!VALID_CLASSIFICATIONS.has(entry.classification)) {
      errors.push(`${tag}: unknown classification "${entry.classification}" (valid: ${[...VALID_CLASSIFICATIONS].join(', ')})`);
    }

    if (entry.classification === 'blocked_external') {
      const rationaleError = validateBlockedExternalRationale(entry.rationale);
      if (rationaleError) {
        errors.push(`${tag}: blocked_external entry invalid rationale — ${rationaleError}`);
      }
    }

    const key = `${normalizePath(entry.path)}\0${entry.literal}\0${entry.lineIncludes || ''}`;
    if (seen.has(key)) {
      errors.push(`${tag}: duplicate (path, literal) pair — conflicts with entry[${seen.get(key)}]`);
    } else {
      seen.set(key, i);
    }
  }

  return errors;
}

// ============================================================
// Present-occurrence check
// ============================================================

function checkPresentOccurrences(entries, { cwd = REPOSITORY_ROOT, readFileSyncImpl = fs.readFileSync } = {}) {
  const errors = [];

  for (const entry of entries) {
    const filePath = path.join(cwd, entry.path);
    let content;
    try {
      content = readFileSyncImpl(filePath, 'utf8');
    } catch (_) {
      errors.push(`Missing expected occurrence: "${entry.path}" does not exist or cannot be read. ` +
        `Expected literal: "${entry.literal}" (${entry.classification})`);
      continue;
    }

    const actualCount = countEntryOccurrences(content, entry);
    const expectedCount = entry.expectedCount === undefined ? 1 : entry.expectedCount;
    if (actualCount !== expectedCount) {
      errors.push(`Occurrence count drift in "${entry.path}": literal "${entry.literal}" ` +
        `expected ${expectedCount}, found ${actualCount}. Classification: ${entry.classification}.`);
    }
  }

  return errors;
}

// ============================================================
// Frozen identifier verification
// ============================================================

function checkFrozenIdentifiers(entries, { cwd = REPOSITORY_ROOT, readFileSyncImpl = fs.readFileSync } = {}) {
  const errors = [];
  for (const identifier of FROZEN_WIRE_IDENTIFIERS) {
    const paths = FROZEN_WIRE_AUTHORITATIVE_PATHS[identifier] || [];
    if (paths.length === 0) {
      errors.push(`Frozen identifier "${identifier}" has no authoritative path binding.`);
    }
    for (const authoritativePath of paths) {
      const matches = entries.filter(entry => entry.path === authoritativePath &&
        (entry.literal === identifier ||
          (identifier.startsWith(`${OLD_REPO_NAME}`) && entry.literal === OLD_REPO_NAME))
      );
      if (matches.length === 0) {
        errors.push(`Frozen identifier "${identifier}" lacks manifest evidence at "${authoritativePath}".`);
      }
      for (const entry of matches) {
        if (!['retained_internal', 'test_fixture'].includes(entry.classification)) {
          errors.push(`Frozen identifier "${identifier}" has forbidden classification "${entry.classification}" at "${authoritativePath}".`);
        }
      }
      try {
        const content = readFileSyncImpl(path.join(cwd, authoritativePath), 'utf8');
        if (!content.includes(identifier)) {
          errors.push(`Frozen identifier "${identifier}" is absent from "${authoritativePath}".`);
        }
      } catch (_) {
        errors.push(`Frozen identifier "${identifier}" authoritative path "${authoritativePath}" cannot be read.`);
      }
    }
  }
  return errors;
}

// ============================================================
// Required semantic seam verification
// ============================================================

function checkRequiredSemanticSeams(entries, semanticSeams = REQUIRED_SEMANTIC_SEAMS, { cwd = REPOSITORY_ROOT, readFileSyncImpl = fs.readFileSync } = {}) {
  const errors = [];
  for (const seam of semanticSeams) {
    const matchingEntries = entries.filter(e =>
      normalizePath(e.path) === normalizePath(seam.path) &&
      e.literal === seam.literal &&
      (e.lineIncludes || '') === (seam.lineIncludes || '')
    );
    if (matchingEntries.length === 0) {
      errors.push(`Required semantic seam "${seam.id}" (${seam.name}) has no manifest entries for path "${seam.path}".`);
      continue;
    }
    const matchingClassification = matchingEntries.some(e => e.classification === seam.classification);
    if (!matchingClassification) {
      errors.push(`Required semantic seam "${seam.id}" (${seam.name}) expected classification "${seam.classification}" at "${seam.path}".`);
    }
    try {
      readFileSyncImpl(path.join(cwd, seam.path), 'utf8');
    } catch (_) {
      errors.push(`Required semantic seam "${seam.id}" path "${seam.path}" cannot be read.`);
    }
  }
  return errors;
}

function checkRequiredGaiaIdentitySeams(identitySeams = REQUIRED_GAIA_IDENTITY_SEAMS, {
  cwd = REPOSITORY_ROOT,
  readFileSyncImpl = fs.readFileSync
} = {}) {
  const errors = [];
  for (const seam of identitySeams) {
    let content;
    try {
      content = readFileSyncImpl(path.join(cwd, seam.path), 'utf8');
    } catch (_) {
      errors.push(`Required Gaia identity seam "${seam.id}" path "${seam.path}" cannot be read.`);
      continue;
    }
    const count = content.split(seam.literal).length - 1;
    if (count !== seam.expectedCount) {
      errors.push(`Required Gaia identity seam "${seam.id}" expected ${seam.expectedCount} occurrence(s) in "${seam.path}", found ${count}.`);
    }
  }
  return errors;
}

// ============================================================
// Unknown-occurrence check
// ============================================================

function checkUnknownOccurrences(entries, trackedFiles, { cwd = REPOSITORY_ROOT, readFileSyncImpl = fs.readFileSync } = {}) {
  const errors = [];

  const coverageByPath = new Map();
  for (const entry of entries) {
    const normalized = normalizePath(entry.path);
    if (!coverageByPath.has(normalized)) {
      coverageByPath.set(normalized, []);
    }
    coverageByPath.get(normalized).push(entry);
  }

  for (const trackedFile of trackedFiles) {
    if (isExcludedPath(trackedFile)) continue;

    const filePath = path.join(cwd, trackedFile);
    let content;
    try {
      content = readFileSyncImpl(filePath, 'utf8');
    } catch (_) {
      continue;
    }

    const spans = findSpans(content);
    if (spans.length === 0) continue;

    const coveredEntries = coverageByPath.get(trackedFile) || [];

    for (const span of spans) {
      const matches = coveredEntries.filter(entry => entryCoversSpan(entry, content, span));
      if (matches.length === 0) {
        const lineNo = content.slice(0, span.start).split('\n').length;
        const lineText = content.split('\n')[lineNo - 1] || '';
        errors.push(`Unknown old-name occurrence in "${trackedFile}" at line ${lineNo}: ${lineText.trim().slice(0, 120)}`);
      } else if (matches.length > 1) {
        const lineNo = content.slice(0, span.start).split('\n').length;
        errors.push(`Overlapping rename classifications in "${trackedFile}" at line ${lineNo}: ` +
          `${matches.map(entry => `${entry.classification}:${entry.literal}:${entry.lineIncludes || '*'}`).join(', ')}`);
      }
    }
  }

  return errors;
}

// ============================================================
// Main checker
// ============================================================

function runRenameCheck({
  cwd = REPOSITORY_ROOT,
  readFileSyncImpl = fs.readFileSync,
  execFileSyncImpl = execFileSync,
  trackedFiles = null,
  entries = null,
  semanticSeams = null
} = {}) {
  const activeEntries = entries !== null ? entries : ENTRIES;
  const activeSeams = semanticSeams !== null ? semanticSeams : (entries !== null ? [] : REQUIRED_SEMANTIC_SEAMS);
  const allErrors = [];

  const structureErrors = validateManifestStructure(activeEntries);
  allErrors.push(...structureErrors);

  const rawFiles = trackedFiles !== null
    ? trackedFiles.map(normalizePath).filter(Boolean)
    : getSourceFiles({ cwd, execFileSyncImpl });
  const candidateFiles = rawFiles.filter(f => !isExcludedPath(f));

  const membershipErrors = checkSourceMembership(activeEntries, candidateFiles);
  allErrors.push(...membershipErrors);

  if (structureErrors.length > 0) {
    return { errors: allErrors, counts: null };
  }

  const presentErrors = checkPresentOccurrences(activeEntries, { cwd, readFileSyncImpl });
  allErrors.push(...presentErrors);

  if (entries === null) {
    allErrors.push(...checkFrozenIdentifiers(activeEntries, { cwd, readFileSyncImpl }));
    allErrors.push(...checkRequiredSemanticSeams(activeEntries, activeSeams, { cwd, readFileSyncImpl }));
    allErrors.push(...checkRequiredGaiaIdentitySeams(REQUIRED_GAIA_IDENTITY_SEAMS, { cwd, readFileSyncImpl }));
  }

  const unknownErrors = checkUnknownOccurrences(activeEntries, candidateFiles, { cwd, readFileSyncImpl });
  allErrors.push(...unknownErrors);

  const counts = {};
  for (const cls of VALID_CLASSIFICATIONS) counts[cls] = 0;
  for (const entry of activeEntries) {
    if (VALID_CLASSIFICATIONS.has(entry.classification)) {
      counts[entry.classification] += entry.expectedCount === undefined ? 1 : entry.expectedCount;
    }
  }

  return { errors: allErrors, counts };
}

module.exports = {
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
  countEntryOccurrences,
  entryCoversSpan,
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
  EXCLUDED_PATH_PREFIXES,
  REQUIRED_SEMANTIC_SEAMS,
  REQUIRED_GAIA_IDENTITY_SEAMS,
  NEW_REPO_NAME,
  NEW_GHCR,
  NEW_GITHUB_REPO
};

// ============================================================
// CLI entry point
// ============================================================

if (require.main === module) {
  const { errors, counts } = runRenameCheck();

  if (counts) {
    const totalOccurrences = Object.values(counts).reduce((a, b) => a + b, 0);
    const uniquePaths = new Set(ENTRIES.map(e => e.path)).size;
    process.stdout.write('\nEV-04 rename inventory summary:\n');
    process.stdout.write(`  Unique files:        ${uniquePaths}\n`);
    process.stdout.write(`  Manifest entries:    ${ENTRIES.length}\n`);
    process.stdout.write(`  Unique occurrences:  ${totalOccurrences}\n\n`);
    process.stdout.write('Counts by classification:\n');
    for (const [cls, n] of Object.entries(counts)) {
      process.stdout.write(`  ${cls.padEnd(20)} ${n}\n`);
    }
    process.stdout.write(`  ${'total'.padEnd(20)} ${totalOccurrences}\n\n`);
  }

  if (errors.length > 0) {
    process.stderr.write(`EV-04 rename check FAILED with ${errors.length} error(s):\n\n`);
    for (const err of errors) {
      process.stderr.write(`  ERROR: ${err}\n`);
    }
    process.stderr.write('\n');
    process.exit(1);
  }

  process.stdout.write('EV-04 rename check passed.\n');
  process.exit(0);
}
