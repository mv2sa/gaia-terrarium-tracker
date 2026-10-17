'use strict';

const jsoncParser = require('jsonc-parser');

const MAX_MANIFEST_BYTES = 50 * 1024 * 1024; // 50 MiB
const MAX_INSPECT_FILE_SIZE = 50 * 1024 * 1024; // 50 MiB
const MAX_INSPECT_TOTAL_BYTES = 512 * 1024 * 1024; // 512 MiB
const MAX_PAYLOAD_FILES = 5000;
const MAX_TOTAL_FILES = 5001;
const KNOWN_CONTROL_FILES = new Set(['backup-manifest.json']);
const FIXED_MANIFEST_PATH = '/backup-manifest.json';
const ISO_DATE_REGEX = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
const GAIA_B_TAG_REGEX = /^gaia-b-([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})-(\d+)$/;
const UINT64_MAX = 18446744073709551615n;

function createError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function parseHeaderTags(tags) {
  if (tags === undefined || tags === null) {
    return [];
  }
  if (!Array.isArray(tags)) {
    throw createError('ERR_RESTIC_METADATA_INVALID', 'Snapshot header tags must be an array');
  }
  const seen = new Set();
  const matched = [];
  for (const tag of tags) {
    if (typeof tag !== 'string' || !tag.trim()) {
      throw createError('ERR_RESTIC_METADATA_INVALID', 'Snapshot header tag must be a non-empty string');
    }
    if (seen.has(tag)) {
      throw createError('ERR_RESTIC_METADATA_INVALID', `Duplicate tag in snapshot header: ${tag}`);
    }
    seen.add(tag);

    if (tag.startsWith('gaia-b-')) {
      const match = GAIA_B_TAG_REGEX.exec(tag);
      if (!match) {
        throw createError('ERR_RESTIC_METADATA_INVALID', `Malformed gaia-b tag in snapshot header: ${tag}`);
      }
      const epochStr = match[2];
      const epoch = Number(epochStr);
      if (!Number.isSafeInteger(epoch) || epoch < 0 || String(epoch) !== epochStr) {
        throw createError('ERR_RESTIC_METADATA_INVALID', `Invalid epoch in gaia-b tag: ${tag}`);
      }
      matched.push(tag);
    }
  }
  return matched;
}

function extractRawInode(tree, line) {
  for (const prop of tree.children) {
    if (prop.children[0].value === 'inode') {
      const valNode = prop.children[1];
      if (valNode && valNode.type === 'number') {
        const raw = line.slice(valNode.offset, valNode.offset + valNode.length);
        if (/^\d+$/.test(raw)) {
          const val = BigInt(raw);
          if (val <= UINT64_MAX) {
            return raw;
          }
        }
      }
    }
  }
  return null;
}

function assertSafeRelativePath(nodePath) {
  if (typeof nodePath !== 'string' || !nodePath.startsWith('/') || nodePath.startsWith('//')) {
    throw createError('ERR_RESTIC_UNSAFE_PATH', `Path must have exactly one leading slash: ${nodePath}`);
  }
  if (nodePath.endsWith('/')) {
    throw createError('ERR_RESTIC_UNSAFE_PATH', `Path must not have trailing slash: ${nodePath}`);
  }
  const relPath = nodePath.slice(1);
  if (/[\x00-\x1f\x7f]/.test(relPath)) {
    throw createError('ERR_RESTIC_UNSAFE_PATH', `Path contains control characters: ${relPath}`);
  }
  if (relPath.includes('\\')) {
    throw createError('ERR_RESTIC_UNSAFE_PATH', `Path contains backslash: ${relPath}`);
  }
  const segments = relPath.split('/');
  for (const seg of segments) {
    if (seg === '.' || seg === '..' || seg === '') {
      throw createError('ERR_RESTIC_UNSAFE_PATH', `Path contains invalid segments: ${relPath}`);
    }
  }
  return relPath;
}

function parseRecordJson(trimmed) {
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch (_) {
    throw createError('ERR_RESTIC_MALFORMED_JSON', 'Failed to parse restic ls line as JSON');
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw createError('ERR_RESTIC_MALFORMED_JSON', 'Malformed JSON record in restic ls output');
  }

  const tree = jsoncParser.parseTree(trimmed);
  const seenKeys = new Set();
  for (const prop of tree.children) {
    const key = prop.children[0].value;
    if (seenKeys.has(key)) {
      throw createError('ERR_RESTIC_MALFORMED_JSON', `Duplicate key in JSON record: ${key}`);
    }
    seenKeys.add(key);
  }

  return { parsed, tree };
}

function validateSnapshotHeader(parsed, nativeId) {
  if (parsed.struct_type !== 'snapshot' || parsed.message_type !== 'snapshot') {
    throw createError(
      'ERR_RESTIC_METADATA_INVALID',
      'First record in restic ls must have struct_type snapshot and message_type snapshot'
    );
  }
  if (typeof parsed.id !== 'string' || parsed.id !== nativeId) {
    throw createError('ERR_RESTIC_METADATA_INVALID', `Snapshot header ID does not match nativeId: ${parsed.id}`);
  }
  return parseHeaderTags(parsed.tags);
}

function validateNodeRecord({ parsed, tree, trimmed, seenPaths, seenFileInodes }) {
  if (parsed.struct_type === 'snapshot' || parsed.message_type === 'snapshot') {
    throw createError('ERR_RESTIC_METADATA_INVALID', 'Unexpected repeated snapshot header in restic ls output');
  }
  if (parsed.struct_type !== 'node' || parsed.message_type !== 'node') {
    throw createError('ERR_RESTIC_METADATA_INVALID', 'Record must have struct_type node and message_type node');
  }

  const inodeRaw = extractRawInode(tree, trimmed);
  if (inodeRaw === null) {
    throw createError('ERR_RESTIC_METADATA_INVALID', 'Missing or invalid inode in node record');
  }

  const nodeType = parsed.type;
  if (nodeType === 'symlink') {
    throw createError('ERR_RESTIC_UNSUPPORTED_TYPE', `Forbidden symlink node in snapshot: ${parsed.path}`);
  }
  if (nodeType !== 'file' && nodeType !== 'dir') {
    throw createError('ERR_RESTIC_UNSUPPORTED_TYPE', `Unsupported node type (${nodeType}) in snapshot: ${parsed.path}`);
  }

  const relPath = assertSafeRelativePath(parsed.path);

  if (seenPaths.has(relPath)) {
    throw createError('ERR_RESTIC_DUPLICATE_PATH', `Duplicate path in snapshot: ${relPath}`);
  }
  seenPaths.add(relPath);

  if (nodeType === 'file') {
    if (seenFileInodes.has(inodeRaw)) {
      throw createError(
        'ERR_RESTIC_HARDLINK_FORBIDDEN',
        `Duplicate file inode detected (hardlink forbidden): ${inodeRaw} at ${relPath}`
      );
    }
    seenFileInodes.add(inodeRaw);
  }

  if (
    typeof parsed.mtime !== 'string' ||
    !ISO_DATE_REGEX.test(parsed.mtime) ||
    Number.isNaN(Date.parse(parsed.mtime))
  ) {
    throw createError('ERR_RESTIC_METADATA_INVALID', `Invalid mtime timestamp in node record: ${parsed.mtime}`);
  }

  let nodeSize = 0;
  if (nodeType === 'file') {
    if (typeof parsed.size !== 'number' || !Number.isInteger(parsed.size) || parsed.size < 0) {
      throw createError('ERR_RESTIC_METADATA_INVALID', `Invalid file size in node record: ${parsed.size}`);
    }
    if (parsed.size > MAX_INSPECT_FILE_SIZE) {
      throw createError('ERR_RESTIC_SIZE_EXCEEDED', `File size (${parsed.size}) exceeds 50 MiB bound: ${relPath}`);
    }
    nodeSize = parsed.size;
  }

  return {
    relativePath: relPath,
    type: nodeType,
    size: nodeSize,
    mtime: parsed.mtime,
    inode: inodeRaw
  };
}

function createResticInspection({
  runCmd,
  repositoryDir,
  scratchDir,
  validateNativeId
}) {
  async function inspectSnapshot(options = {}) {
    if (!options || typeof options !== 'object' || Array.isArray(options)) {
      throw createError('ERR_RESTIC_CONFIG', 'Inspect options must be a non-null object');
    }
    const { nativeId, signal } = options;
    validateNativeId(nativeId);

    const execResult = await runCmd({
      args: ['ls', '--json', '--long', '--repo', repositoryDir, nativeId],
      cwd: scratchDir,
      signal
    });

    const lines = execResult.stdout.split('\n');
    let headerSeen = false;
    let headerTags = [];
    const seenPaths = new Set();
    const seenFileInodes = new Set();
    const nodes = [];
    let fileCount = 0;
    let payloadFileCount = 0;
    let totalBytes = 0;

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;

      const { parsed, tree } = parseRecordJson(trimmed);

      if (!headerSeen) {
        headerTags = validateSnapshotHeader(parsed, nativeId);
        headerSeen = true;
        continue;
      }

      const node = validateNodeRecord({ parsed, tree, trimmed, seenPaths, seenFileInodes });
      if (node.type === 'file') {
        if (!KNOWN_CONTROL_FILES.has(node.relativePath)) {
          payloadFileCount++;
          if (payloadFileCount > MAX_PAYLOAD_FILES) {
            throw createError('ERR_RESTIC_COUNT_EXCEEDED', `Snapshot payload file count exceeds maximum ${MAX_PAYLOAD_FILES} files`);
          }
        }
        fileCount++;

        totalBytes += node.size;
        if (totalBytes > MAX_INSPECT_TOTAL_BYTES) {
          throw createError('ERR_RESTIC_SIZE_EXCEEDED', `Snapshot total bytes exceeds 512 MiB bound: ${totalBytes}`);
        }
      }

      nodes.push(node);
    }

    if (!headerSeen) {
      throw createError('ERR_RESTIC_METADATA_INVALID', 'No snapshot header found in restic ls output');
    }

    return {
      nativeId,
      tags: headerTags,
      nodes,
      fileCount,
      totalBytes
    };
  }

  async function readAppManifest(options = {}) {
    if (!options || typeof options !== 'object' || Array.isArray(options)) {
      throw createError('ERR_RESTIC_CONFIG', 'Manifest options must be a non-null object');
    }
    const { nativeId, maxBytes: rawMaxBytes, signal } = options;
    validateNativeId(nativeId);

    let effectiveMaxBytes = MAX_MANIFEST_BYTES;
    if (rawMaxBytes !== undefined) {
      if (typeof rawMaxBytes !== 'number' || !Number.isInteger(rawMaxBytes) || rawMaxBytes <= 0) {
        throw createError('ERR_RESTIC_CONFIG', `maxBytes must be a positive integer <= ${MAX_MANIFEST_BYTES}`);
      }
      effectiveMaxBytes = Math.min(rawMaxBytes, MAX_MANIFEST_BYTES);
    }

    const execResult = await runCmd({
      args: ['dump', '--repo', repositoryDir, nativeId, FIXED_MANIFEST_PATH],
      cwd: scratchDir,
      signal,
      maxOutputBytesOverride: effectiveMaxBytes
    });

    return execResult.stdoutBuffer;
  }

  return {
    inspectSnapshot,
    readAppManifest
  };
}

module.exports = {
  createResticInspection,
  MAX_INSPECT_FILE_SIZE,
  MAX_INSPECT_TOTAL_BYTES,
  MAX_PAYLOAD_FILES,
  MAX_TOTAL_FILES,
  KNOWN_CONTROL_FILES
};
