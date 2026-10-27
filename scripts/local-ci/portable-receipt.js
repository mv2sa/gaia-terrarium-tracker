'use strict';

const fs = require('fs');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { ALL_STAGE_COMMANDS } = require('./command-manifest');
const { receiptStore, reusableReceipt, bootId } = require('./gate-receipt');

const MAX_RECEIPT_BYTES = 64 * 1024;
const MAX_TTL_MS = 24 * 60 * 60 * 1000;
const RECEIPT_KIND = 'owner-reported local evidence consistency';
const COMMIT_PATTERN = /^[0-9a-f]{40}$/i;
const TREE_PATTERN = /^[0-9a-f]{40}$/i;
const HASH64_PATTERN = /^[0-9a-f]{64}$/i;
const POLICY_FILE_PATTERN = /^(?:scripts\/|\.husky\/|\.github\/|package(?:-lock)?\.json$)|(?:config|rc)(?:\.|$)/;

const ALLOWED_TOP_KEYS = Object.freeze(new Set([
  'kind',
  'version',
  'targetCommit',
  'targetTree',
  'targetParent',
  'comparisonBase',
  'startedAt',
  'endedAt',
  'ttlMs',
  'sourceDigest',
  'policyDigest',
  'dependencyDigest',
  'commands',
  'trustModel',
  'toolchainNote'
]));

const ALLOWED_TRUST_KEYS = Object.freeze(new Set([
  'assertionType',
  'isCryptographicProof',
  'isHostedExecutionReceipt',
  'disclaimer'
]));

const ALLOWED_COMMAND_KEYS = Object.freeze(new Set(['id', 'status']));

const FORBIDDEN_PATH_SEGMENTS = Object.freeze(new Set([
  'node_modules',
  '.git',
  '.local-ci-tmp',
  'coverage',
  '.slim',
  'test-results',
  'playwright-report'
]));

function defaultGit(args, cwd = process.cwd(), options = {}) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
    maxBuffer: 256 * 1024 * 1024,
    ...options
  });
}

function defaultGitBuffer(args, cwd = process.cwd()) {
  return execFileSync('git', args, {
    cwd,
    encoding: null,
    stdio: ['pipe', 'pipe', 'pipe'],
    maxBuffer: 256 * 1024 * 1024
  });
}

function digest(content) {
  return crypto.createHash('sha256').update(content).digest('hex');
}

function validateSafeRelativePath(name) {
  if (typeof name !== 'string' || !name || name.startsWith('/') || name.includes('\0')) {
    throw new Error('UNSAFE_CANDIDATE_PATH: Path must be a non-empty relative string without null bytes.');
  }
  const parts = name.split('/');
  if (parts.some(p => p === '..' || p === '.' || FORBIDDEN_PATH_SEGMENTS.has(p))) {
    throw new Error('UNSAFE_CANDIDATE_PATH: Path references parent or forbidden generated/dependency directory.');
  }
}

function enforceStrictAllowlist(obj, allowedKeys, label) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new Error(`INVALID_RECEIPT_SHAPE: ${label} must be a JSON object.`);
  }
  for (const key of Object.keys(obj)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      throw new Error(`PROTOTYPE_POLLUTION: Dangerous key detected in ${label}.`);
    }
    if (!allowedKeys.has(key)) {
      throw new Error(`DISALLOWED_FIELD: Unknown field in ${label}.`);
    }
  }
}

function reconstructTreeIdentities(treeRef, gitTextCall, gitBufferCall) {
  let treeListRaw;
  try {
    treeListRaw = gitTextCall(['ls-tree', '-r', '-z', treeRef]).trim();
  } catch (err) {
    throw new Error(`UNABLE_TO_READ_TREE: Failed to list tree: ${err.message}`);
  }

  if (!treeListRaw) return { entries: [], policyEntries: [], sourceDigest: digest('[]'), policyDigest: digest('[]') };

  const entries = treeListRaw.split('\0').filter(Boolean).map(line => {
    const match = /^(\d+) (\w+) ([a-f0-9]+)\t([\s\S]+)$/.exec(line);
    if (!match) throw new Error('MALFORMED_TREE_ENTRY: Unable to parse git ls-tree line.');
    const [, mode, type, oid, name] = match;

    if (!['100644', '100755', '120000'].includes(mode)) {
      throw new Error(`UNEXPECTED_TREE_MODE: Mode '${mode}' for '${name}' is not supported (submodules/trees forbidden).`);
    }
    if (type !== 'blob') {
      throw new Error(`UNEXPECTED_TREE_TYPE: Entry '${name}' has non-blob type '${type}'.`);
    }

    validateSafeRelativePath(name);

    let bytes;
    try {
      bytes = gitBufferCall(['cat-file', 'blob', oid]);
    } catch (err) {
      throw new Error(`UNABLE_TO_READ_BLOB: Failed to retrieve blob: ${err.message}`);
    }

    if (mode === '120000') {
      const target = bytes.toString('utf8');
      if (target.startsWith('/') || target.split('/').some(p => p === '..')) {
        throw new Error('UNSAFE_SYMLINK_TARGET: Symlink escapes candidate checkout boundary.');
      }
    }

    const sha256 = digest(bytes);
    return { path: name, mode, oid, sha256 };
  });

  entries.sort((a, b) => Buffer.compare(Buffer.from(a.path, 'utf8'), Buffer.from(b.path, 'utf8')));
  const sourceDigest = digest(JSON.stringify(entries));
  const policyEntries = entries.filter(entry => POLICY_FILE_PATTERN.test(entry.path));
  const policyDigest = digest(JSON.stringify(policyEntries));

  return { entries, policyEntries, sourceDigest, policyDigest };
}

function validateReceiptShapeAndSchema(parsed, receiptJson, targetCommit, now) {
  if (JSON.stringify(parsed) !== receiptJson.trim()) {
    throw new Error('NON_CANONICAL_JSON: Receipt must be canonically formatted minified JSON without duplicate keys.');
  }

  enforceStrictAllowlist(parsed, ALLOWED_TOP_KEYS, 'receipt');
  enforceStrictAllowlist(parsed.trustModel, ALLOWED_TRUST_KEYS, 'trustModel');

  if (parsed.kind !== RECEIPT_KIND) throw new Error('INVALID_RECEIPT_KIND: Unexpected receipt kind.');
  if (parsed.version !== 1) throw new Error('UNSUPPORTED_RECEIPT_VERSION: Expected version 1.');

  const commit = (targetCommit || parsed.targetCommit || '').trim();
  if (!COMMIT_PATTERN.test(commit)) throw new Error('INVALID_TARGET_COMMIT: Target commit must be a 40-character hexadecimal SHA.');
  if (parsed.targetCommit && parsed.targetCommit !== commit) {
    throw new Error('TARGET_COMMIT_MISMATCH: Input target commit does not match receipt targetCommit.');
  }

  if (!TREE_PATTERN.test(parsed.targetTree)) throw new Error('INVALID_TARGET_TREE: Receipt targetTree must be a 40-character hexadecimal SHA.');

  for (const field of ['sourceDigest', 'policyDigest', 'dependencyDigest']) {
    if (typeof parsed[field] !== 'string' || !HASH64_PATTERN.test(parsed[field])) {
      throw new Error(`INVALID_DIGEST_FORMAT: Field '${field}' must be a 64-character hexadecimal SHA-256.`);
    }
  }

  if (!Number.isSafeInteger(parsed.startedAt) || parsed.startedAt < 0 ||
      !Number.isSafeInteger(parsed.endedAt) || parsed.endedAt < 0 ||
      parsed.startedAt > parsed.endedAt) {
    throw new Error('INVALID_TIMESTAMPS: Receipt startedAt and endedAt must be non-negative ascending timestamps.');
  }

  if (parsed.endedAt > now + 60000) throw new Error('FUTURE_TIMESTAMP: Receipt endedAt is in the future.');
  if (now - parsed.startedAt > MAX_TTL_MS) throw new Error('RECEIPT_EXPIRED: Receipt age exceeds 24-hour maximum TTL.');

  return commit;
}

function validateGitCommitAndTree(commit, expectedTree, gitTextCall) {
  let actualTree;
  try {
    gitTextCall(['rev-parse', '--verify', `${commit}^{commit}`]);
    actualTree = gitTextCall(['rev-parse', '--verify', `${commit}^{tree}`]).trim();
  } catch (_) {
    throw new Error('TARGET_COMMIT_NOT_FOUND: Target commit not found in repository object database.');
  }

  if (actualTree !== expectedTree) {
    throw new Error('TARGET_TREE_MISMATCH: Target commit tree does not match receipt targetTree.');
  }
  return actualTree;
}

function validateCommandClosure(commands) {
  const expectedCommands = ALL_STAGE_COMMANDS.map(c => ({ id: c.id, status: 'pass' }));
  if (!Array.isArray(commands) || commands.length !== expectedCommands.length) {
    throw new Error('INCOMPLETE_COMMAND_CLOSURE: Receipt commands count does not match canonical stage commands closure.');
  }

  for (let i = 0; i < commands.length; i++) {
    const cmd = commands[i];
    enforceStrictAllowlist(cmd, ALLOWED_COMMAND_KEYS, `commands[${i}]`);
    if (cmd.id !== expectedCommands[i].id || cmd.status !== 'pass') {
      throw new Error('INCOMPLETE_COMMAND_CLOSURE: Command entry does not match canonical order or status is not pass.');
    }
  }
}

function validateComparisonBase(comparisonBase, commit, gitTextCall) {
  if (!comparisonBase) return;
  if (!COMMIT_PATTERN.test(comparisonBase)) {
    throw new Error('INVALID_COMPARISON_BASE: Comparison base must be an exact 40-character hexadecimal commit SHA.');
  }
  try {
    gitTextCall(['rev-parse', '--verify', `${comparisonBase}^{commit}`]);
  } catch (_) {
    throw new Error('COMPARISON_BASE_NOT_FOUND: Comparison base commit not found in repository.');
  }

  try {
    gitTextCall(['merge-base', '--is-ancestor', comparisonBase, commit]);
  } catch (_) {
    throw new Error('COMPARISON_BASE_NOT_ANCESTOR: Comparison base must be an ancestor of target commit.');
  }
}

function validatePolicyDigests(targetCommit, parsedPolicyDigest, gitTextCall, gitBufferCall) {
  let trustedPolicyDigest;
  try {
    const trusted = reconstructTreeIdentities('HEAD^{tree}', gitTextCall, gitBufferCall);
    trustedPolicyDigest = trusted.policyDigest;
  } catch (err) {
    throw new Error(`TRUSTED_TREE_UNAVAILABLE: Failed to read trusted tree: ${err.message}`);
  }

  if (parsedPolicyDigest !== trustedPolicyDigest) {
    throw new Error('TARGET_POLICY_DRIFT: Target commit modifies gate policy files; policy updates must merge through trusted default first.');
  }
}

function exportPortableReceipt({
  cwd = process.cwd(),
  receipt = null,
  commit = null,
  bypassCandidateCheck = false,
  execGit = null
} = {}) {
  const root = fs.realpathSync(cwd);
  const gitCall = args => (execGit ? execGit(args) : defaultGit(args, root).trim());

  let localReceipt = receipt;
  if (!localReceipt) {
    const store = receiptStore(root);
    localReceipt = store.read();
  }

  if (!localReceipt || localReceipt.status !== 'passed') {
    throw new Error('NO_PASSED_RECEIPT: A completed, passing local gate run is required to export a portable receipt.');
  }

  if (!bypassCandidateCheck) {
    const { captureCandidate } = require('./candidate-inputs');
    const candidate = captureCandidate({ cwd: root });
    const isReusable = reusableReceipt(localReceipt, candidate, {
      now: Date.now(),
      boot: bootId(),
      commands: ALL_STAGE_COMMANDS.map(c => c.id)
    });
    if (!isReusable) {
      throw new Error('STALE_OR_INVALID_GATE_RECEIPT: Local receipt does not match current candidate state or has expired.');
    }
  }

  for (const field of ['candidateTree', 'sourceDigest', 'policyDigest', 'dependencyDigest']) {
    if (typeof localReceipt[field] !== 'string' || !localReceipt[field]) {
      throw new Error(`MISSING_RECEIPT_DIGEST: Required field '${field}' is absent from local gate receipt.`);
    }
  }

  const targetCommit = commit ? commit.trim() : gitCall(['rev-parse', '--verify', 'HEAD']);
  if (!COMMIT_PATTERN.test(targetCommit)) throw new Error('INVALID_TARGET_COMMIT: Commit must be a valid 40-character hexadecimal SHA.');

  const targetTree = gitCall(['rev-parse', '--verify', `${targetCommit}^{tree}`]);
  if (!TREE_PATTERN.test(targetTree)) throw new Error('INVALID_TARGET_TREE: Unable to resolve tree object for commit.');
  if (localReceipt.candidateTree !== targetTree) throw new Error('COMMIT_TREE_MISMATCH: Target commit tree does not match local gate receipt candidateTree.');

  let targetParent = null;
  try {
    targetParent = gitCall(['rev-parse', '--verify', `${targetCommit}^`]);
  } catch (_) {
    targetParent = null;
  }

  const comparisonBase = localReceipt.comparisonBase ? localReceipt.comparisonBase.trim() : null;
  if (comparisonBase && !COMMIT_PATTERN.test(comparisonBase)) {
    throw new Error('INVALID_COMPARISON_BASE: Comparison base must be an exact 40-character hexadecimal commit SHA.');
  }

  const expectedCommands = ALL_STAGE_COMMANDS.map(c => ({ id: c.id, status: 'pass' }));
  const receiptCommands = Array.isArray(localReceipt.commands) ? localReceipt.commands : [];
  if (JSON.stringify(receiptCommands) !== JSON.stringify(expectedCommands)) {
    throw new Error('INCOMPLETE_COMMAND_CLOSURE: Local receipt commands do not match canonical stage commands closure.');
  }

  const portable = {
    kind: RECEIPT_KIND,
    version: 1,
    targetCommit,
    targetTree,
    targetParent,
    comparisonBase,
    startedAt: localReceipt.startedAt,
    endedAt: localReceipt.endedAt,
    ttlMs: MAX_TTL_MS,
    sourceDigest: localReceipt.sourceDigest,
    policyDigest: localReceipt.policyDigest,
    dependencyDigest: localReceipt.dependencyDigest,
    commands: receiptCommands,
    trustModel: {
      assertionType: RECEIPT_KIND,
      isCryptographicProof: false,
      isHostedExecutionReceipt: false,
      disclaimer: 'This document is an owner-submitted assertion of local testing consistency. It does not constitute independent or cryptographic execution proof.'
    },
    toolchainNote: 'Local toolchain digests are hardware/distribution-bound and cannot be recomputed on hosted runners.'
  };

  const json = JSON.stringify(portable);
  if (Buffer.byteLength(json, 'utf8') > MAX_RECEIPT_BYTES) {
    throw new Error('RECEIPT_EXCEEDS_SIZE_LIMIT: Exported portable receipt exceeds 64KB bound.');
  }

  return { object: portable, json };
}

function verifyPortableReceipt({
  receiptJson,
  targetCommit,
  trustedRoot = process.cwd(),
  now = Date.now(),
  execGitText = null,
  execGitBuffer = null
} = {}) {
  const root = fs.realpathSync(trustedRoot);
  const gitTextCall = args => (execGitText ? execGitText(args) : defaultGit(args, root).trim());
  const gitBufferCall = args => (execGitBuffer ? execGitBuffer(args) : defaultGitBuffer(args, root));

  if (typeof receiptJson !== 'string' || !receiptJson.trim()) throw new Error('MISSING_RECEIPT_JSON: Portable receipt JSON input is required.');
  if (Buffer.byteLength(receiptJson, 'utf8') > MAX_RECEIPT_BYTES) throw new Error('RECEIPT_EXCEEDS_SIZE_LIMIT: Receipt JSON exceeds 64KB bound.');

  let parsed;
  try {
    parsed = JSON.parse(receiptJson);
  } catch (_) {
    throw new Error('MALFORMED_RECEIPT_JSON: Receipt is not valid JSON.');
  }

  const commit = validateReceiptShapeAndSchema(parsed, receiptJson, targetCommit, now);
  validateComparisonBase(parsed.comparisonBase, commit, gitTextCall);
  const actualTree = validateGitCommitAndTree(commit, parsed.targetTree, gitTextCall);
  validateCommandClosure(parsed.commands);

  const { sourceDigest: recomputedSourceDigest, policyDigest: recomputedPolicyDigest } =
    reconstructTreeIdentities(`${commit}^{tree}`, gitTextCall, gitBufferCall);

  if (recomputedSourceDigest !== parsed.sourceDigest) {
    throw new Error('SOURCE_DIGEST_MISMATCH: Recomputed sourceDigest from raw git objects does not match receipt.');
  }
  if (recomputedPolicyDigest !== parsed.policyDigest) {
    throw new Error('POLICY_DIGEST_MISMATCH: Recomputed policyDigest from raw git objects does not match receipt.');
  }

  validatePolicyDigests(commit, recomputedPolicyDigest, gitTextCall, gitBufferCall);

  return { ok: true, kind: RECEIPT_KIND, targetCommit: commit, targetTree: actualTree, commandCount: parsed.commands.length };
}

function main() {
  const args = process.argv.slice(2);
  if (args.includes('--export')) {
    const commitArg = args.find(a => a.startsWith('--commit='))?.slice('--commit='.length);
    try {
      const result = exportPortableReceipt({ commit: commitArg });
      process.stdout.write(result.json + '\n');
      process.exitCode = 0;
    } catch (error) {
      console.error(`[portable-receipt] Export failed: ${error.message}`);
      process.exitCode = 1;
    }
    return;
  }

  if (args.includes('--verify')) {
    const receiptJson = process.env.RECEIPT_JSON || args.find(a => a.startsWith('--receipt='))?.slice('--receipt='.length);
    const targetCommit = process.env.TARGET_COMMIT || args.find(a => a.startsWith('--commit='))?.slice('--commit='.length);
    try {
      const result = verifyPortableReceipt({ receiptJson, targetCommit });
      console.log(`[portable-receipt] Verified ${result.kind} for commit ${result.targetCommit} (${result.commandCount} commands passed).`);
      process.exitCode = 0;
    } catch (error) {
      console.error(`[portable-receipt] Verification failed: ${error.message}`);
      process.exitCode = 1;
    }
    return;
  }

  console.error('Usage: node scripts/local-ci/portable-receipt.js --export [--commit=<sha>] | --verify [--commit=<sha>] [--receipt=<json>]');
  process.exitCode = 1;
}

if (require.main === module) {
  main();
}

module.exports = {
  MAX_RECEIPT_BYTES,
  MAX_TTL_MS,
  RECEIPT_KIND,
  COMMIT_PATTERN,
  TREE_PATTERN,
  HASH64_PATTERN,
  exportPortableReceipt,
  verifyPortableReceipt,
  reconstructTreeIdentities,
  validateSafeRelativePath,
  enforceStrictAllowlist
};
