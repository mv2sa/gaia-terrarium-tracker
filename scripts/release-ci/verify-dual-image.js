'use strict';

// EV-04A read-only dual GHCR index verifier.
//
// Verifies OCI image indexes across old and Gaia repository namespaces for an existing
// release reservation without publishing or modifying any ledger or image state.
//
// Usage:
//   node scripts/release-ci/verify-dual-image.js \
//     --version <reserved-semver> \
//     --expected-digest <sha256:64-hex> \
//     [--ledger <path-to-release-ledger.jsonl>]

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const {
  OLD_IMAGE_REPOSITORY,
  GAIA_IMAGE_REPOSITORY
} = require('../../lib/image-repository-policy');
const {
  readLedger,
  assertLedgerIntegrity,
  isStrictSemver,
  isFullRevision
} = require('../../lib/services/release-ledger');

const SCHEMA_VERSION = 1;
const DIGEST_PATTERN = /^sha256:[a-f0-9]{64}$/;
const ATTESTATION_REFERENCE_TYPE = 'attestation-manifest';

const ALLOWED_INDEX_MEDIA_TYPES = new Set([
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json'
]);

const ALLOWED_RUNNABLE_MEDIA_TYPES = new Set([
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json'
]);

const ALLOWED_ATTESTATION_MEDIA_TYPES = new Set([
  'application/vnd.oci.image.manifest.v1+json'
]);

function sanitizeLedgerErrorMessage(err) {
  const msg = err && typeof err.message === 'string' ? err.message : '';
  const jsonMatch = msg.match(/^Ledger line (\d+) is not valid JSON/);
  if (jsonMatch) {
    return `Release ledger integrity check failed: malformed JSON at line ${jsonMatch[1]}.`;
  }
  const schemaMatch = msg.match(/^Ledger line (\d+) has invalid entry/);
  if (schemaMatch) {
    return `Release ledger integrity check failed: invalid entry schema at line ${schemaMatch[1]}.`;
  }
  if (msg.startsWith('Ledger contains duplicate versions')) {
    return 'Release ledger integrity check failed: duplicate version entries detected.';
  }
  if (msg.includes('Ledger content must be a string')) {
    return 'Release ledger integrity check failed: invalid content format.';
  }
  return 'Release ledger integrity check failed.';
}

function parseCliArgs(argv) {
  const flags = Object.create(null);
  const seenFlags = new Set();

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--version' || arg === '--expected-digest' || arg === '--ledger') {
      if (seenFlags.has(arg)) {
        throw new Error(`Duplicate flag: ${arg}`);
      }
      seenFlags.add(arg);
      if (i + 1 >= argv.length) {
        throw new Error(`Missing value for flag: ${arg}`);
      }
      const val = argv[++i];
      if (val.startsWith('--')) {
        throw new Error(`Missing value for flag: ${arg}`);
      }
      flags[arg.slice(2)] = val;
    } else if (arg.startsWith('--')) {
      throw new Error(`Unknown flag: ${arg}`);
    } else {
      throw new Error(`Unexpected argument: ${arg}`);
    }
  }

  if (!flags.version) {
    throw new Error('Missing required flag: --version');
  }
  if (!flags['expected-digest']) {
    throw new Error('Missing required flag: --expected-digest');
  }

  return {
    version: flags.version,
    expectedDigest: flags['expected-digest'],
    ledgerPath: flags.ledger
  };
}

function checkDuplicateJsonKeys(text) {
  let pos = 0;
  const len = text.length;

  function skipWhitespace() {
    while (pos < len) {
      const code = text.charCodeAt(pos);
      if (code === 32 || code === 9 || code === 10 || code === 13) {
        pos++;
      } else {
        break;
      }
    }
  }

  function parseString() {
    pos++;
    let str = '';
    while (pos < len) {
      const ch = text[pos];
      if (ch === '\\') {
        pos++;
        if (pos >= len) throw new Error('Unterminated string in JSON.');
        const esc = text[pos];
        pos++;
        if (esc === 'u') {
          const hex = text.slice(pos, pos + 4);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
            throw new Error('Invalid \\uXXXX escape in JSON string.');
          }
          str += String.fromCharCode(parseInt(hex, 16));
          pos += 4;
        } else {
          const escMap = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };
          str += (esc in escMap) ? escMap[esc] : esc;
        }
      } else if (ch === '"') {
        pos++;
        return str;
      } else {
        str += ch;
        pos++;
      }
    }
    throw new Error('Unterminated string in JSON.');
  }

  function parseValue() {
    skipWhitespace();
    if (pos >= len) throw new Error('Unexpected end of JSON input.');
    const ch = text[pos];
    if (ch === '{') {
      parseObject();
    } else if (ch === '[') {
      parseArray();
    } else if (ch === '"') {
      parseString();
    } else if (ch === 't' && text.startsWith('true', pos)) {
      pos += 4;
    } else if (ch === 'f' && text.startsWith('false', pos)) {
      pos += 5;
    } else if (ch === 'n' && text.startsWith('null', pos)) {
      pos += 4;
    } else {
      const start = pos;
      if (text[pos] === '-') pos++;
      while (pos < len && /[0-9.eE+-]/.test(text[pos])) pos++;
      if (pos === start) {
        throw new Error(`Unexpected character in JSON: "${text[pos]}" at position ${pos}`);
      }
    }
  }

  function parseArray() {
    pos++;
    skipWhitespace();
    if (pos < len && text[pos] === ']') {
      pos++;
      return;
    }
    while (pos < len) {
      parseValue();
      skipWhitespace();
      if (pos < len && text[pos] === ']') {
        pos++;
        return;
      }
      if (pos < len && text[pos] === ',') {
        pos++;
        continue;
      }
      throw new Error('Expected "," or "]" in JSON array.');
    }
    throw new Error('Unterminated JSON array.');
  }

  function parseObject() {
    pos++;
    skipWhitespace();
    if (pos < len && text[pos] === '}') {
      pos++;
      return;
    }
    const keys = new Set();
    while (pos < len) {
      skipWhitespace();
      if (pos >= len || text[pos] !== '"') {
        throw new Error('Expected string key in JSON object.');
      }
      const key = parseString();
      if (keys.has(key)) {
        throw new Error(`Duplicate JSON key: "${key}"`);
      }
      keys.add(key);
      skipWhitespace();
      if (pos >= len || text[pos] !== ':') {
        throw new Error('Expected ":" in JSON object.');
      }
      pos++;
      parseValue();
      skipWhitespace();
      if (pos < len && text[pos] === '}') {
        pos++;
        return;
      }
      if (pos < len && text[pos] === ',') {
        pos++;
        continue;
      }
      throw new Error('Expected "," or "}" in JSON object.');
    }
    throw new Error('Unterminated JSON object.');
  }

  skipWhitespace();
  if (pos >= len) throw new Error('Empty JSON input.');
  parseValue();
  skipWhitespace();
  if (pos < len) {
    throw new Error('Unexpected trailing data after JSON.');
  }
}

function parseStrictJson(text, refName = 'payload') {
  if (typeof text !== 'string') {
    throw new Error(`Invalid JSON for ${refName}: expected string.`);
  }
  try {
    checkDuplicateJsonKeys(text);
  } catch (err) {
    throw new Error(`Invalid JSON for ${refName}: ${err.message}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(`Invalid JSON for ${refName}: ${err.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Invalid JSON for ${refName}: root must be an object.`);
  }
  return parsed;
}

function validateManifestPlatform(m, descTag, refName) {
  if (!m || typeof m !== 'object' || Array.isArray(m)) {
    throw new Error(`Invalid ${descTag}: must be an object.`);
  }
  if (typeof m.digest !== 'string' || !DIGEST_PATTERN.test(m.digest)) {
    throw new Error(`Invalid digest in ${descTag}: ${String(m.digest)}.`);
  }
  if (typeof m.mediaType !== 'string' || !m.mediaType) {
    throw new Error(`Missing or invalid mediaType in ${descTag}.`);
  }
  if (typeof m.size !== 'number' || !Number.isInteger(m.size) || m.size <= 0) {
    throw new Error(`Invalid size in ${descTag}: ${String(m.size)}.`);
  }
  if (!m.platform || typeof m.platform !== 'object' || Array.isArray(m.platform)) {
    throw new Error(`Missing or invalid platform in ${descTag}.`);
  }

  const platformKeys = Object.keys(m.platform);
  const hasOnlyStandardPlatformKeys =
    platformKeys.length === 2 &&
    platformKeys.includes('os') &&
    platformKeys.includes('architecture');

  if (!hasOnlyStandardPlatformKeys) {
    throw new Error(`Unsupported platform descriptor in ${refName}: extra platform qualifiers or invalid fields in ${descTag}.`);
  }
}

function parseAttestationDescriptor(m, descTag, refName) {
  if (!ALLOWED_ATTESTATION_MEDIA_TYPES.has(m.mediaType)) {
    throw new Error(`Unsupported mediaType for attestation manifest in ${descTag}: ${m.mediaType}.`);
  }
  const annotations = m.annotations;
  if (!annotations || typeof annotations !== 'object' || Array.isArray(annotations)) {
    throw new Error(`Descriptor with unknown/unknown platform in ${refName} lacks required annotations.`);
  }
  if (annotations['vnd.docker.reference.type'] !== ATTESTATION_REFERENCE_TYPE) {
    throw new Error(`Descriptor in ${refName} has unrecognized attestation type: ${String(annotations['vnd.docker.reference.type'])}.`);
  }
  if (
    typeof annotations['vnd.docker.reference.digest'] !== 'string' ||
    !DIGEST_PATTERN.test(annotations['vnd.docker.reference.digest'])
  ) {
    throw new Error(`Descriptor in ${refName} has invalid attestation reference digest.`);
  }
  return { descriptor: m, referenceDigest: annotations['vnd.docker.reference.digest'] };
}

function validateImageIndex(index, refName) {
  if (!index || typeof index !== 'object' || Array.isArray(index)) {
    throw new Error(`Invalid image index structure for ${refName}: root must be an object.`);
  }
  if (index.schemaVersion !== 2) {
    throw new Error(`Invalid image index schemaVersion for ${refName}: expected 2, got ${index.schemaVersion}.`);
  }
  if (typeof index.mediaType !== 'string' || !ALLOWED_INDEX_MEDIA_TYPES.has(index.mediaType)) {
    throw new Error(`Unsupported index mediaType for ${refName}: ${String(index.mediaType)}.`);
  }
  if (!Array.isArray(index.manifests) || index.manifests.length === 0) {
    throw new Error(`Invalid image index for ${refName}: manifests must be a non-empty array.`);
  }

  let amd64Digest = null;
  let arm64Digest = null;
  const attestations = [];

  for (let i = 0; i < index.manifests.length; i++) {
    const m = index.manifests[i];
    const descTag = `manifest descriptor ${i} in ${refName}`;
    validateManifestPlatform(m, descTag, refName);

    const { os, architecture } = m.platform;
    if (os === 'linux' && architecture === 'amd64') {
      if (!ALLOWED_RUNNABLE_MEDIA_TYPES.has(m.mediaType)) {
        throw new Error(`Unsupported mediaType for runnable manifest in ${descTag}: ${m.mediaType}.`);
      }
      if (amd64Digest !== null) {
        throw new Error(`Duplicate linux/amd64 platform descriptor found in ${refName}.`);
      }
      amd64Digest = m.digest;
    } else if (os === 'linux' && architecture === 'arm64') {
      if (!ALLOWED_RUNNABLE_MEDIA_TYPES.has(m.mediaType)) {
        throw new Error(`Unsupported mediaType for runnable manifest in ${descTag}: ${m.mediaType}.`);
      }
      if (arm64Digest !== null) {
        throw new Error(`Duplicate linux/arm64 platform descriptor found in ${refName}.`);
      }
      arm64Digest = m.digest;
    } else if (os === 'unknown' && architecture === 'unknown') {
      attestations.push(parseAttestationDescriptor(m, descTag, refName));
    } else {
      throw new Error(`Unsupported platform descriptor in ${refName}: ${os}/${architecture}. Only linux/amd64, linux/arm64, and standard BuildKit attestations are permitted.`);
    }
  }

  if (!amd64Digest) {
    throw new Error(`Image index for ${refName} is missing required runnable platform: linux/amd64.`);
  }
  if (!arm64Digest) {
    throw new Error(`Image index for ${refName} is missing required runnable platform: linux/arm64.`);
  }
  for (const attestation of attestations) {
    if (![amd64Digest, arm64Digest].includes(attestation.referenceDigest)) {
      throw new Error(`Descriptor in ${refName} references an unknown runnable manifest digest.`);
    }
  }

  return {
    amd64Digest,
    arm64Digest,
    attestationCount: attestations.length
  };
}

function defaultExec(cmd, args) {
  try {
    const stdout = execFileSync(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    return { status: 0, stdout, stderr: '' };
  } catch (err) {
    return {
      status: typeof err.status === 'number' ? err.status : 1,
      stdout: err.stdout || '',
      stderr: err.stderr ? String(err.stderr) : (err.message || '')
    };
  }
}

function verifyReleaseLedgerReservation({ version, ledgerPath, fsImpl }) {
  const resolvedLedgerPath = ledgerPath
    ? path.resolve(ledgerPath)
    : path.resolve(__dirname, '..', '..', 'release-ledger.jsonl');

  let ledgerContent;
  try {
    ledgerContent = fsImpl.readFileSync(resolvedLedgerPath, 'utf8');
  } catch (_err) {
    throw new Error('Unable to read release ledger: file unreadable or not found.');
  }

  let entries;
  try {
    entries = readLedger(ledgerContent);
    assertLedgerIntegrity(entries);
  } catch (err) {
    throw new Error(sanitizeLedgerErrorMessage(err));
  }

  const reservation = entries.find(e => e.version === version);
  if (!reservation) {
    throw new Error(`Version ${version} is not reserved in release ledger.`);
  }

  const revision = reservation.revision;
  if (!isFullRevision(revision)) {
    throw new Error(`Reserved entry for version ${version} has invalid revision SHA.`);
  }
  return revision;
}

function inspectAndValidateImageRef(ref, expectedDigest, exec) {
  const execResult = exec('docker', ['buildx', 'imagetools', 'inspect', '--raw', ref]);
  if (!execResult || execResult.status !== 0) {
    throw new Error(`Failed to inspect image reference: ${ref}`);
  }

  const rawBytes = Buffer.isBuffer(execResult.stdout)
    ? execResult.stdout
    : Buffer.from(typeof execResult.stdout === 'string' ? execResult.stdout : '', 'utf8');

  if (rawBytes.length === 0) {
    throw new Error(`Inspection returned empty output for image reference: ${ref}`);
  }

  const computedDigest = 'sha256:' + crypto.createHash('sha256').update(rawBytes).digest('hex');
  if (computedDigest !== expectedDigest) {
    throw new Error(`Root digest mismatch for image reference ${ref}: expected ${expectedDigest}, got ${computedDigest}`);
  }

  const parsedJson = parseStrictJson(rawBytes.toString('utf8'), ref);
  const indexDetails = validateImageIndex(parsedJson, ref);
  return { ref, details: indexDetails };
}

function verifyDualImage({
  version,
  expectedDigest,
  ledgerPath,
  fs: fsImpl = fs,
  exec = defaultExec,
  logger = console
} = {}) {
  if (!version || typeof version !== 'string') {
    throw new Error('Version is required and must be a string.');
  }
  if (!isStrictSemver(version)) {
    throw new Error('Invalid version: expected strict SemVer format.');
  }
  if (!expectedDigest || typeof expectedDigest !== 'string') {
    throw new Error('Expected digest is required and must be a string.');
  }
  if (!DIGEST_PATTERN.test(expectedDigest)) {
    throw new Error('Invalid expected digest: expected sha256:<64 lowercase hex>.');
  }

  const revision = verifyReleaseLedgerReservation({ version, ledgerPath, fsImpl });

  const oldTagRef = `${OLD_IMAGE_REPOSITORY}:${version}`;
  const gaiaTagRef = `${GAIA_IMAGE_REPOSITORY}:${version}`;
  const oldDigestRef = `${OLD_IMAGE_REPOSITORY}@${expectedDigest}`;
  const gaiaDigestRef = `${GAIA_IMAGE_REPOSITORY}@${expectedDigest}`;

  const targetRefs = [oldTagRef, gaiaTagRef, oldDigestRef, gaiaDigestRef];
  const validatedIndexes = targetRefs.map(ref => inspectAndValidateImageRef(ref, expectedDigest, exec));

  const firstDetails = validatedIndexes[0].details;
  for (let i = 1; i < validatedIndexes.length; i++) {
    const current = validatedIndexes[i];
    if (
      current.details.amd64Digest !== firstDetails.amd64Digest ||
      current.details.arm64Digest !== firstDetails.arm64Digest
    ) {
      throw new Error('Child platform digest mismatch across image references.');
    }
  }

  return {
    schema_version: SCHEMA_VERSION,
    version,
    revision,
    index_digest: expectedDigest,
    platforms: {
      'linux/amd64': firstDetails.amd64Digest,
      'linux/arm64': firstDetails.arm64Digest
    },
    old_ref: oldDigestRef,
    new_ref: gaiaDigestRef,
    cutover_target: gaiaDigestRef,
    rollback_target: oldDigestRef
  };
}

function main({
  argv = process.argv.slice(2),
  fs: fsImpl = fs,
  exec = defaultExec,
  logger = console,
  exit = process.exit
} = {}) {
  let args;
  try {
    args = parseCliArgs(argv);
  } catch (err) {
    logger.error(`Error: ${err.message}`);
    return exit(1);
  }

  try {
    const result = verifyDualImage({
      version: args.version,
      expectedDigest: args.expectedDigest,
      ledgerPath: args.ledgerPath,
      fs: fsImpl,
      exec,
      logger
    });
    logger.log(JSON.stringify(result, null, 2));
    return exit(0);
  } catch (err) {
    logger.error(`Error: ${err.message}`);
    return exit(1);
  }
}

if (require.main === module) {
  main();
}

module.exports = {
  SCHEMA_VERSION,
  DIGEST_PATTERN,
  ATTESTATION_REFERENCE_TYPE,
  ALLOWED_INDEX_MEDIA_TYPES,
  ALLOWED_RUNNABLE_MEDIA_TYPES,
  ALLOWED_ATTESTATION_MEDIA_TYPES,
  sanitizeLedgerErrorMessage,
  parseCliArgs,
  checkDuplicateJsonKeys,
  parseStrictJson,
  validateImageIndex,
  defaultExec,
  verifyDualImage,
  main
};
