'use strict';

const crypto = require('crypto');
const { execFileSync } = require('child_process');
const path = require('path');
const { ALL_STAGE_COMMANDS } = require('../local-ci/command-manifest');
const { EXECUTION_SOURCE_INVENTORY } = require('../../lib/source-ownership');
const residentInventory = require('../local-ci/resident-consumer-manifest.json');
const { sourceContractInventory } = require('../../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority-contract');
const { frontendAdvisory } = require('./frontend-journeys');

const CONTROLLED_GIT_ENV = Object.freeze({
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  LC_ALL: 'C',
  PATH: '/usr/bin:/bin',
  GIT_OPTIONAL_LOCKS: '0',
  GIT_TERMINAL_PROMPT: '0'
});

const CONTRACT_CATEGORIES = Object.freeze([
  'manifest',
  'inventory',
  'resident',
  'URL',
  'project',
  'care'
]);

const CATEGORY_MATCHERS = Object.freeze({
  manifest: [
    /^package\.json$/,
    /^package-lock\.json$/,
    /^scripts\/local-ci\/command-manifest\.js$/,
    /^docker-compose.*\.ya?ml$/,
    /^lib\/backup-manifest.*\.js$/
  ],
  inventory: [
    /^lib\/source-ownership\.js$/,
    /^scripts\/local-ci\/toolset-prepare\.js$/,
    /^scripts\/delivery\/source-inventory\.js$/,
    /^tests\/delivery-source-inventory\.test\.js$/,
    /^scripts\/delivery\/deploy-mount-metadata\.py$/,
    /^scripts\/delivery\/cli-worker\.js$/,
    /^scripts\/local-ci\/commit-checks\.js$/
  ],
  resident: [
    /^lib\/resident-.*\.js$/,
    /^tests\/resident-.*\.js$/
  ],
  URL: [
    /^scripts\/release-ci\/evergreen-rename-manifest\.js$/,
    /^scripts\/release-ci\/check-evergreen-rename\.js$/,
    /^docs\/projects\/.*\.md$/,
    /^docs\/features\/blue-whale-.*\.md$/,
    /^Dockerfile$/
  ],
  project: [
    /^docs\/projects\/.*\.md$/,
    /^docs\/projects\/README\.md$/,
    /^scripts\/check-project-docs\.js$/
  ],
  care: [
    /^lib\/source-ownership\.js$/,
    /^package\.json$/,
    /^lib\/resident-care-.*\.js$/,
    /^lib\/bioactive\.js$/,
    /^lib\/resident-note-ledger\.js$/,
    /^lib\/resident-weight-.*\.js$/,
    /^lib\/resident-length-.*\.js$/,
    /^lib\/resident-measurement-.*\.js$/,
    /^docs\/safety-confidence\.md$/
  ]
});

// Exact command manifest IDs from scripts/local-ci/command-manifest.js
const CATEGORY_CHECKS = Object.freeze({
  manifest: Object.freeze(['check-schema-versions', 'check-local-ci-parity', 'check-architecture']),
  inventory: Object.freeze(['check-architecture', 'check-observation-writes', 'check-resident-consumers']),
  resident: Object.freeze(['check-resident-consumers', 'check-observation-writes', 'test']),
  URL: Object.freeze(['check-evergreen-rename', 'check-project-docs', 'check-docs-size']),
  project: Object.freeze(['check-project-docs', 'check-docs-size']),
  care: Object.freeze(['check-observation-writes', 'check-resident-consumers', 'test'])
});

const CARE_SELECTIONS = Object.freeze({
  v7: { careEnabled: true },
  v8: { careEnabled: true, lengthEnabled: true },
  v9: { careEnabled: true, lengthEnabled: true, lengthPreferenceEnabled: true },
  v10: { careEnabled: true, lengthEnabled: true, lengthPreferenceEnabled: true, continuityEnabled: true, careContinuityEnabled: true },
  v11: { careEnabled: true, weightPreferenceEnabled: true }
});
const repositoryRoot = path.resolve(__dirname, '../..');
const authorityRoot = path.join(repositoryRoot, 'tools/blue-whale/bw-c20-durable-admission');
const careFiles = Object.fromEntries(Object.entries(CARE_SELECTIONS).map(([selection, options]) => [selection,
  new Set(sourceContractInventory(options).care.map(file => path.relative(repositoryRoot, path.resolve(authorityRoot, file))))]));
const executionFiles = new Set(EXECUTION_SOURCE_INVENTORY.flatMap(entry => [entry.source, entry.callsite].filter(Boolean)));
const residentFiles = new Set(residentInventory.consumers.map(entry => entry.file));
const actualCommandIds = new Set(ALL_STAGE_COMMANDS.map(command => command.id));

function defaultGitRunner(args, cwd = process.cwd(), encoding = 'utf8') {
  return execFileSync('/usr/bin/git', args, {
    cwd,
    encoding: encoding === 'buffer' ? null : 'utf8',
    env: CONTROLLED_GIT_ENV,
    timeout: 30000,
    stdio: ['ignore', 'pipe', 'pipe']
  });
}

function classifyPath(filePath) {
  const normalized = filePath.replace(/\\/g, '/');
  const matchedCategories = [];
  for (const category of CONTRACT_CATEGORIES) {
    const patterns = CATEGORY_MATCHERS[category];
    if (patterns.some(pattern => pattern.test(normalized))) {
      matchedCategories.push(category);
    }
  }
  if (executionFiles.has(normalized) && !matchedCategories.includes('inventory')) matchedCategories.push('inventory');
  if (residentFiles.has(normalized) && !matchedCategories.includes('resident')) matchedCategories.push('resident');
  if (Object.values(careFiles).some(files => files.has(normalized)) && !matchedCategories.includes('care')) matchedCategories.push('care');
  return matchedCategories;
}

function computeDigest(buffer) {
  if (!buffer) return null;
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function resolveCommitOid(ref, git, cwd) {
  if (typeof ref !== 'string' || !ref || ref.includes('\0') || ref.startsWith('-')) {
    throw new Error('INVALID_COMMIT_REF');
  }
  let output;
  try {
    output = git(['rev-parse', '--verify', `${ref}^{commit}`], cwd, 'utf8');
  } catch (_) {
    throw new Error('COMMIT_RESOLUTION_FAILED');
  }
  const oid = String(output).trim();
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(oid)) {
    throw new Error('INVALID_RESOLVED_COMMIT_OID');
  }
  return oid;
}

function diffChangedFiles(resolvedBaseOid, resolvedCommitOid, git, cwd, changedFiles) {
  if (Array.isArray(changedFiles)) return changedFiles;
  let diffRaw;
  try {
    diffRaw = git([
      'diff-tree',
      '-r',
      '--no-commit-id',
      '-z',
      '--no-ext-diff',
      '--no-textconv',
      '--name-only',
      resolvedBaseOid,
      resolvedCommitOid
    ], cwd, 'utf8');
  } catch (_) {
    throw new Error('GIT_DIFF_FAILED');
  }
  return diffRaw.split('\0').filter(Boolean);
}

function inspectFilePreimage({ file, resolvedBaseOid, resolvedCommitOid, categories, git, cwd, testPreimages }) {
  let priorBlob = null;
  let priorAvailable = false;
  let currentBlob = null;

  if (testPreimages && Object.hasOwn(testPreimages, file)) {
    priorBlob = testPreimages[file];
    priorAvailable = priorBlob !== null && priorBlob !== undefined;
  } else {
    try {
      const raw = git(['cat-file', 'blob', `${resolvedBaseOid}:${file}`], cwd, 'buffer');
      priorBlob = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
      priorAvailable = true;
    } catch (_) {
      priorAvailable = false;
      priorBlob = null;
    }
  }

  try {
    const rawCurrent = git(['cat-file', 'blob', `${resolvedCommitOid}:${file}`], cwd, 'buffer');
    currentBlob = Buffer.isBuffer(rawCurrent) ? rawCurrent : Buffer.from(rawCurrent);
  } catch (_) {
    currentBlob = null;
  }

  const oldDigest = priorAvailable ? computeDigest(priorBlob) : null;
  const newDigest = currentBlob !== null ? computeDigest(currentBlob) : null;
  const fileChecks = categories.flatMap(cat => CATEGORY_CHECKS[cat]);

  return {
    path: file,
    priorPreimageAvailable: priorAvailable,
    priorPreimageProof: priorAvailable ? 'verified' : 'unavailable',
    canProposeBinding: false, // SHA256 file hashes are NOT care contract bindings
    fileDigest: {
      algorithm: 'sha256',
      oldDigest,
      newDigest
    },
    needsReview: true,
    requiredChecks: [...new Set(fileChecks)]
  };
}

function analyzeChangeImpact({
  base,
  commit,
  cwd = process.cwd(),
  git = defaultGitRunner,
  _testOnlyAuthoritativePreimages = null,
  changedFiles = null
} = {}) {
  // Pin base and commit exact resolved commit OIDs before any diff or read; reject tree/blob/malformed
  const resolvedBaseOid = resolveCommitOid(base, git, cwd);
  const resolvedCommitOid = resolveCommitOid(commit, git, cwd);

  const files = diffChangedFiles(resolvedBaseOid, resolvedCommitOid, git, cwd, changedFiles);

  const bindings = {
    manifest: [],
    inventory: [],
    resident: [],
    URL: [],
    project: [],
    care: []
  };

  const impactedCategoriesSet = new Set();
  const unassessedPaths = [];
  const aggregateRequiredChecks = new Set();
  const preimageProofs = [];
  let overallNeedsReview = false;

  for (const file of files) {
    const categories = classifyPath(file);
    if (categories.length === 0) {
      unassessedPaths.push(file);
    } else {
      for (const cat of categories) {
        impactedCategoriesSet.add(cat);
        bindings[cat].push(file);
        for (const check of CATEGORY_CHECKS[cat]) {
          aggregateRequiredChecks.add(check);
        }
      }
    }

    const proof = inspectFilePreimage({
      file,
      resolvedBaseOid,
      resolvedCommitOid,
      categories,
      git,
      cwd,
      testPreimages: _testOnlyAuthoritativePreimages
    });
    if (proof.needsReview) {
      overallNeedsReview = true;
    }
    preimageProofs.push(proof);
  }

  const hasUnassessedImpact = unassessedPaths.length > 0;
  if (hasUnassessedImpact) {
    overallNeedsReview = true;
  }

  return {
    authority: false,
    readOnly: true,
    base: resolvedBaseOid,
    commit: resolvedCommitOid,
    changedFiles: files,
    frontendAdvisory: frontendAdvisory(files),
    impactedCategories: [...impactedCategoriesSet].sort(),
    bindings,
    unassessedPaths,
    hasUnassessedImpact,
    requiresFullGate: true,
    waivesFullGate: false,
    preimageProofs,
    aggregateRequiredChecks: [...aggregateRequiredChecks].filter(id => actualCommandIds.has(id)).sort(),
    affectedCareSelections: Object.fromEntries(Object.entries(careFiles).map(([selection, inventory]) =>
      [selection, files.filter(file => inventory.has(file))]).filter(([, affected]) => affected.length)),
    bindingRefreshRequired: files.some(file => Object.values(careFiles).some(inventory => inventory.has(file))),
    priorPreimageComparisonRequired: files.some(file => Object.values(careFiles).some(inventory => inventory.has(file))),
    needsReview: overallNeedsReview
  };
}

module.exports = {
  analyzeChangeImpact,
  CONTRACT_CATEGORIES,
  CATEGORY_MATCHERS,
  CATEGORY_CHECKS,
  classifyPath,
  resolveCommitOid,
  CONTROLLED_GIT_ENV
};
