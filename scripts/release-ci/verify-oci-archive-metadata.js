#!/usr/bin/env node
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { verifyImageMetadata } = require('./release-source');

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

function parse(argv) {
  const flags = Object.create(null);
  const seenFlags = new Set();

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--archive' || arg === '--version' || arg === '--revision') {
      if (seenFlags.has(arg)) {
        throw new Error('Usage: --archive <tar> --version <semver> --revision <sha>.');
      }
      seenFlags.add(arg);
      if (i + 1 >= argv.length) {
        throw new Error('Usage: --archive <tar> --version <semver> --revision <sha>.');
      }
      const val = argv[++i];
      if (val.startsWith('--')) {
        throw new Error('Usage: --archive <tar> --version <semver> --revision <sha>.');
      }
      flags[arg.slice(2)] = val;
    } else {
      throw new Error('Usage: --archive <tar> --version <semver> --revision <sha>.');
    }
  }

  if (!flags.archive || !flags.version || !flags.revision) {
    throw new Error('Usage: --archive <tar> --version <semver> --revision <sha>.');
  }

  return {
    archive: flags.archive,
    version: flags.version,
    revision: flags.revision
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

function readAndVerifyBlob(root, digest, size, fsImpl, label = 'blob') {
  if (typeof digest !== 'string' || !DIGEST_PATTERN.test(digest)) {
    throw new Error(`Invalid digest for ${label}: ${String(digest)}.`);
  }
  if (typeof size !== 'number' || !Number.isInteger(size) || size <= 0) {
    throw new Error(`Invalid size for ${label}: ${String(size)}.`);
  }
  const hex = digest.slice(7);
  const blobPath = path.join(root, 'blobs', 'sha256', hex);
  let bytes;
  try {
    bytes = fsImpl.readFileSync(blobPath);
  } catch (err) {
    throw new Error(`Missing OCI descriptor blob for ${digest}: ${err.message}`);
  }
  if (typeof bytes === 'string') {
    bytes = Buffer.from(bytes, 'utf8');
  } else if (!Buffer.isBuffer(bytes)) {
    bytes = Buffer.from(bytes);
  }
  if (bytes.length !== size) {
    throw new Error(`OCI descriptor blob size mismatch for ${digest}: expected ${size}, got ${bytes.length}.`);
  }
  const actualDigest = 'sha256:' + crypto.createHash('sha256').update(bytes).digest('hex');
  if (actualDigest !== digest) {
    throw new Error(`OCI child descriptor blob hash mismatch: ${digest}.`);
  }
  return bytes;
}

function readRootIndex(root, fsImpl) {
  let indexRaw;
  try {
    indexRaw = fsImpl.readFileSync(path.join(root, 'index.json'), 'utf8');
  } catch (err) {
    throw new Error(`Unable to read OCI archive index.json: ${err.message}`);
  }
  if (Buffer.isBuffer(indexRaw)) {
    indexRaw = indexRaw.toString('utf8');
  }

  const rootIndex = parseStrictJson(indexRaw, 'index.json');
  if (rootIndex.schemaVersion !== undefined && rootIndex.schemaVersion !== 2) {
    throw new Error(`Invalid image index schemaVersion: expected 2, got ${rootIndex.schemaVersion}.`);
  }
  if (!Array.isArray(rootIndex.manifests) || rootIndex.manifests.length === 0) {
    throw new Error('Invalid image index: manifests must be a non-empty array.');
  }
  return rootIndex;
}

function resolveTargetIndex(root, rootIndex, fsImpl) {
  const hasIndexDescriptor = rootIndex.manifests.some(
    m => m && typeof m === 'object' && ALLOWED_INDEX_MEDIA_TYPES.has(m.mediaType)
  );

  if (hasIndexDescriptor) {
    if (rootIndex.manifests.length !== 1) {
      throw new Error('Ambiguous root index descriptors: multiple descriptors containing image index.');
    }
    const rootDesc = rootIndex.manifests[0];
    if (!rootDesc || typeof rootDesc !== 'object' || Array.isArray(rootDesc)) {
      throw new Error('Invalid root index descriptor: must be an object.');
    }
    if (typeof rootDesc.digest !== 'string' || !DIGEST_PATTERN.test(rootDesc.digest)) {
      throw new Error(`Invalid digest in root index descriptor: ${String(rootDesc.digest)}.`);
    }
    if (typeof rootDesc.size !== 'number' || !Number.isInteger(rootDesc.size) || rootDesc.size <= 0) {
      throw new Error(`Invalid size in root index descriptor: ${String(rootDesc.size)}.`);
    }
    if (typeof rootDesc.mediaType !== 'string' || !ALLOWED_INDEX_MEDIA_TYPES.has(rootDesc.mediaType)) {
      throw new Error(`Unsupported root index descriptor mediaType: ${String(rootDesc.mediaType)}.`);
    }

    const childIndexBytes = readAndVerifyBlob(root, rootDesc.digest, rootDesc.size, fsImpl, 'child image index');
    const targetIndex = parseStrictJson(childIndexBytes.toString('utf8'), 'child image index');
    if (targetIndex.schemaVersion !== 2) {
      throw new Error(`Invalid child image index schemaVersion: expected 2, got ${targetIndex.schemaVersion}.`);
    }
    if (typeof targetIndex.mediaType !== 'string' || !ALLOWED_INDEX_MEDIA_TYPES.has(targetIndex.mediaType)) {
      throw new Error(`Unsupported child image index mediaType: ${String(targetIndex.mediaType)}.`);
    }
    if (!Array.isArray(targetIndex.manifests) || targetIndex.manifests.length === 0) {
      throw new Error('Invalid child image index: manifests must be a non-empty array.');
    }
    return targetIndex;
  }

  const targetIndex = rootIndex;
  if (targetIndex.schemaVersion !== undefined && targetIndex.schemaVersion !== 2) {
    throw new Error(`Invalid image index schemaVersion: expected 2, got ${targetIndex.schemaVersion}.`);
  }
  if (targetIndex.mediaType !== undefined && !ALLOWED_INDEX_MEDIA_TYPES.has(targetIndex.mediaType)) {
    throw new Error(`Unsupported index mediaType: ${String(targetIndex.mediaType)}.`);
  }
  return targetIndex;
}

function validateIndexManifestDescriptors(targetIndex) {
  let amd64Desc = null;
  let arm64Desc = null;
  const attestations = [];

  for (let i = 0; i < targetIndex.manifests.length; i++) {
    const m = targetIndex.manifests[i];
    const descTag = `manifest descriptor ${i}`;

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
      throw new Error(`Unsupported platform descriptor: extra platform qualifiers or invalid fields in ${descTag}.`);
    }

    const { os: osName, architecture } = m.platform;
    if (osName === 'linux' && architecture === 'amd64') {
      if (!ALLOWED_RUNNABLE_MEDIA_TYPES.has(m.mediaType)) {
        throw new Error(`Unsupported mediaType for runnable manifest in ${descTag}: ${m.mediaType}.`);
      }
      if (amd64Desc !== null) {
        throw new Error('Duplicate linux/amd64 platform descriptor found in OCI archive.');
      }
      amd64Desc = m;
    } else if (osName === 'linux' && architecture === 'arm64') {
      if (!ALLOWED_RUNNABLE_MEDIA_TYPES.has(m.mediaType)) {
        throw new Error(`Unsupported mediaType for runnable manifest in ${descTag}: ${m.mediaType}.`);
      }
      if (arm64Desc !== null) {
        throw new Error('Duplicate linux/arm64 platform descriptor found in OCI archive.');
      }
      arm64Desc = m;
    } else if (osName === 'unknown' && architecture === 'unknown') {
      if (!ALLOWED_ATTESTATION_MEDIA_TYPES.has(m.mediaType)) {
        throw new Error(`Unsupported mediaType for attestation manifest in ${descTag}: ${m.mediaType}.`);
      }
      const annotations = m.annotations;
      if (!annotations || typeof annotations !== 'object' || Array.isArray(annotations)) {
        throw new Error(`Descriptor with unknown/unknown platform lacks required annotations in ${descTag}.`);
      }
      if (annotations['vnd.docker.reference.type'] !== ATTESTATION_REFERENCE_TYPE) {
        throw new Error(`Descriptor has unrecognized attestation type: ${String(annotations['vnd.docker.reference.type'])} in ${descTag}.`);
      }
      if (
        typeof annotations['vnd.docker.reference.digest'] !== 'string' ||
        !DIGEST_PATTERN.test(annotations['vnd.docker.reference.digest'])
      ) {
        throw new Error(`Descriptor has invalid attestation reference digest in ${descTag}.`);
      }
      attestations.push({ descriptor: m, referenceDigest: annotations['vnd.docker.reference.digest'] });
    } else {
      throw new Error(`Unsupported platform descriptor in OCI archive: ${osName}/${architecture}. Only linux/amd64, linux/arm64, and standard BuildKit attestations are permitted.`);
    }
  }

  if (!amd64Desc) {
    throw new Error('Image index is missing required runnable platform: linux/amd64.');
  }
  if (!arm64Desc) {
    throw new Error('Image index is missing required runnable platform: linux/arm64.');
  }
  if (amd64Desc.digest === arm64Desc.digest) {
    throw new Error('OCI archive platform descriptor digests are missing or not distinct.');
  }
  for (const attestation of attestations) {
    if (![amd64Desc.digest, arm64Desc.digest].includes(attestation.referenceDigest)) {
      throw new Error('Descriptor in OCI archive references an unknown runnable manifest digest.');
    }
  }

  return { amd64Desc, arm64Desc, attestations };
}

function verifyRunnablePlatform(root, platform, desc, version, revision, fsImpl) {
  const manifestBytes = readAndVerifyBlob(root, desc.digest, desc.size, fsImpl, `runnable manifest for ${platform}`);
  const manifest = parseStrictJson(manifestBytes.toString('utf8'), `manifest for ${platform}`);
  if (manifest.schemaVersion !== 2) {
    throw new Error(`Invalid manifest schemaVersion for ${platform}: expected 2, got ${manifest.schemaVersion}.`);
  }
  if (manifest.mediaType !== undefined && !ALLOWED_RUNNABLE_MEDIA_TYPES.has(manifest.mediaType)) {
    throw new Error(`Unsupported manifest mediaType for ${platform}: ${manifest.mediaType}.`);
  }
  if (!manifest.config || typeof manifest.config !== 'object' || Array.isArray(manifest.config)) {
    throw new Error(`Missing or invalid config descriptor in manifest for ${platform}.`);
  }
  if (typeof manifest.config.digest !== 'string' || !DIGEST_PATTERN.test(manifest.config.digest)) {
    throw new Error(`Invalid config digest in manifest for ${platform}: ${String(manifest.config.digest)}.`);
  }
  if (typeof manifest.config.size !== 'number' || !Number.isInteger(manifest.config.size) || manifest.config.size <= 0) {
    throw new Error(`Invalid config size in manifest for ${platform}: ${String(manifest.config.size)}.`);
  }

  const configBytes = readAndVerifyBlob(root, manifest.config.digest, manifest.config.size, fsImpl, `config for ${platform}`);
  const imageConfig = parseStrictJson(configBytes.toString('utf8'), `config for ${platform}`);

  const [osName, architecture] = platform.split('/');
  if (imageConfig.os !== osName || imageConfig.architecture !== architecture) {
    throw new Error(`OCI child platform mismatch for ${platform}.`);
  }

  const labels = (imageConfig.config && imageConfig.config.Labels) || {};
  const envList = (imageConfig.config && imageConfig.config.Env) || [];
  const env = Object.fromEntries(
    envList.map(item => (typeof item === 'string' ? item.split(/=(.*)/s).slice(0, 2) : []))
  );

  verifyImageMetadata({
    metadata: {
      version: labels['org.opencontainers.image.version'],
      revision: labels['org.opencontainers.image.revision'],
      appDataFormatVersion: Number(env.APP_DATA_FORMAT_VERSION)
    },
    version,
    revision
  });
}

function verify({ archive, version, revision, exec = execFileSync, fsImpl = fs }) {
  if (!archive || typeof archive !== 'string') {
    throw new Error('Archive path is required and must be a string.');
  }
  if (!version || typeof version !== 'string') {
    throw new Error('Version is required and must be a string.');
  }
  if (!revision || typeof revision !== 'string') {
    throw new Error('Revision is required and must be a string.');
  }

  const root = fsImpl.mkdtempSync(path.join(os.tmpdir(), 'oci-metadata-'));
  try {
    exec('tar', ['-xf', archive, '-C', root]);

    const rootIndex = readRootIndex(root, fsImpl);
    const targetIndex = resolveTargetIndex(root, rootIndex, fsImpl);
    const { amd64Desc, arm64Desc, attestations } = validateIndexManifestDescriptors(targetIndex);

    for (const attestation of attestations) {
      readAndVerifyBlob(root, attestation.descriptor.digest, attestation.descriptor.size, fsImpl, 'attestation manifest');
    }

    verifyRunnablePlatform(root, 'linux/amd64', amd64Desc, version, revision, fsImpl);
    verifyRunnablePlatform(root, 'linux/arm64', arm64Desc, version, revision, fsImpl);

    return true;
  } finally {
    fsImpl.rmSync(root, { recursive: true, force: true });
  }
}

function main(argv = process.argv.slice(2), io = process, verifyFn = verify) {
  try {
    verifyFn(parse(argv));
    io.stdout.write('OCI archive metadata verified.\n');
    return 0;
  } catch (error) {
    io.stderr.write(`OCI archive metadata verification failed: ${error.message}\n`);
    return 1;
  }
}

if (require.main === module) process.exitCode = main();

module.exports = {
  DIGEST_PATTERN,
  ATTESTATION_REFERENCE_TYPE,
  ALLOWED_INDEX_MEDIA_TYPES,
  ALLOWED_RUNNABLE_MEDIA_TYPES,
  ALLOWED_ATTESTATION_MEDIA_TYPES,
  checkDuplicateJsonKeys,
  parseStrictJson,
  readAndVerifyBlob,
  parse,
  verify,
  main
};
