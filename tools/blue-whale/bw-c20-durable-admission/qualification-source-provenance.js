'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PROVENANCE_ALGORITHM = 'sha256-root-relative-v2+scope';

const DEFAULT_BOUNDED_ROOTS = Object.freeze([
  'lib',
  'package-lock.json',
  'package.json',
  'tests/helpers',
  'tools/blue-whale/bw-c20-durable-admission',
  'tools/blue-whale/bw-c20-source-proof',
  'tools/blue-whale/bw-c20-synthetic-evaluation'
]);

const ALLOWED_EXTENSIONS = Object.freeze(new Set(['.js', '.json', '.sql']));

const IGNORED_DIRECTORY_NAMES = Object.freeze(new Set([
  'node_modules',
  'vendor',
  'generated',
  'rawdata',
  'evidence',
  '.git',
  '.local-ci-tmp',
  'coverage',
  'dist',
  'build'
]));

const DEFAULT_MAX_FILES = 10000;
const DEFAULT_MAX_FILE_SIZE = 20 * 1024 * 1024; // 20 MB per file
const DEFAULT_MAX_TOTAL_BYTES = 100 * 1024 * 1024; // 100 MB total

const CANONICAL_REPO_ROOT = path.resolve(__dirname, '../../..');

function normalizeRelativePath(p) {
  if (typeof p !== 'string' || p.length === 0) {
    throw new TypeError('Path must be a non-empty string');
  }
  if (p.includes('\0')) {
    throw new Error('Null byte in path rejected');
  }
  const normalized = p.split(path.sep).join('/');
  if (normalized.startsWith('/') || normalized.startsWith('\\') || /^[a-zA-Z]:/.test(normalized)) {
    throw new Error(`Absolute path rejected in relative context: ${p}`);
  }
  const segments = normalized.split('/');
  for (const seg of segments) {
    if (seg === '..') {
      throw new Error(`Parent directory traversal rejected: ${p}`);
    }
  }
  return normalized;
}

function assertNoRootEscape(repoRoot, fullPath, label) {
  const resolvedRoot = path.resolve(repoRoot);
  const resolvedFull = path.resolve(fullPath);
  if (resolvedFull !== resolvedRoot && !resolvedFull.startsWith(resolvedRoot + path.sep)) {
    throw new Error(`Root escape detected for ${label}: ${resolvedFull} escapes ${resolvedRoot}`);
  }
}

function assertNoSymlinkAncestors(repoRoot, relativePath) {
  const segments = relativePath.split('/').filter(Boolean);
  let currentPath = repoRoot;
  for (const seg of segments) {
    currentPath = path.join(currentPath, seg);
    if (!fs.existsSync(currentPath)) {
      return;
    }
    const st = fs.lstatSync(currentPath);
    if (st.isSymbolicLink()) {
      const relComponent = path.relative(repoRoot, currentPath).split(path.sep).join('/');
      throw new Error(`Symbolic link rejected in path component: ${relComponent}`);
    }
    const realCurrent = fs.realpathSync(currentPath);
    if (realCurrent !== repoRoot && !realCurrent.startsWith(repoRoot + path.sep)) {
      throw new Error(`Realpath containment violation: ${currentPath} escapes repository root`);
    }
  }
}

function captureSourceProvenance(options = {}) {
  const repoRoot = path.resolve(options.repoRoot || CANONICAL_REPO_ROOT);
  if (!fs.existsSync(repoRoot)) {
    throw new Error(`Repository root does not exist: ${repoRoot}`);
  }
  const realRepoRoot = fs.realpathSync.native ? fs.realpathSync.native(repoRoot) : fs.realpathSync(repoRoot);
  if (realRepoRoot !== repoRoot) {
    throw new Error(`Repository root contains symbolic link components: ${repoRoot} !== ${realRepoRoot}`);
  }
  const rootStat = fs.lstatSync(repoRoot);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error(`Repository root must be a concrete directory: ${repoRoot}`);
  }

  const rawScope = options.scope || DEFAULT_BOUNDED_ROOTS;
  if (!Array.isArray(rawScope) || rawScope.length === 0) {
    throw new TypeError('Provenance scope must be a non-empty array of root-relative paths');
  }

  const normalizedScope = rawScope.map(normalizeRelativePath);
  const sortedScope = Object.freeze([...new Set(normalizedScope)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));

  const maxFiles = Number.isInteger(options.maxFiles) ? options.maxFiles : DEFAULT_MAX_FILES;
  const maxFileSize = Number.isInteger(options.maxFileSize) ? options.maxFileSize : DEFAULT_MAX_FILE_SIZE;
  const maxTotalBytes = Number.isInteger(options.maxTotalBytes) ? options.maxTotalBytes : DEFAULT_MAX_TOTAL_BYTES;
  const allowMissing = Boolean(options.allowMissing);

  const fileRecords = [];
  let totalBytes = 0;

  for (const rootItem of sortedScope) {
    assertNoSymlinkAncestors(repoRoot, rootItem);

    const itemFullPath = path.resolve(repoRoot, rootItem);
    assertNoRootEscape(repoRoot, itemFullPath, rootItem);

    if (!fs.existsSync(itemFullPath)) {
      if (!allowMissing) {
        throw new Error(`Missing required provenance root: ${rootItem}`);
      }
      continue;
    }

    const itemStat = fs.lstatSync(itemFullPath);
    if (itemStat.isSymbolicLink()) {
      throw new Error(`Symbolic link rejected: ${rootItem}`);
    }
    const realItem = fs.realpathSync(itemFullPath);
    if (realItem !== realRepoRoot && !realItem.startsWith(realRepoRoot + path.sep)) {
      throw new Error(`Realpath containment violation: ${itemFullPath} escapes repository root`);
    }

    if (itemStat.isFile()) {
      const ext = path.extname(rootItem).toLowerCase();
      if (ext === '.svg') {
        throw new Error(`Protected SVG files are forbidden in source provenance: ${rootItem}`);
      }
      if (!ALLOWED_EXTENSIONS.has(ext)) {
        throw new Error(`Unsupported file type in explicit provenance root: ${rootItem}`);
      }
      if (itemStat.size > maxFileSize) {
        throw new Error(`File size budget exceeded for ${rootItem}: ${itemStat.size} > ${maxFileSize}`);
      }
      totalBytes += itemStat.size;
      if (totalBytes > maxTotalBytes) {
        throw new Error(`Total content size budget exceeded: ${totalBytes} > ${maxTotalBytes}`);
      }
      const content = fs.readFileSync(itemFullPath);
      const sha256 = crypto.createHash('sha256').update(content).digest('hex');
      const mode = (itemStat.mode & 0o777).toString(8).padStart(4, '0');
      fileRecords.push({
        path: rootItem,
        size: itemStat.size,
        mode,
        sha256
      });
      if (fileRecords.length > maxFiles) {
        throw new Error(`File count budget exceeded: ${fileRecords.length} > ${maxFiles}`);
      }
    } else if (itemStat.isDirectory()) {
      const walk = (dirFullPath, dirRelPath) => {
        const entries = fs.readdirSync(dirFullPath, { withFileTypes: true });
        entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

        for (const entry of entries) {
          if (entry.name.startsWith('.')) {
            continue;
          }
          if (IGNORED_DIRECTORY_NAMES.has(entry.name)) {
            continue;
          }

          const childFullPath = path.join(dirFullPath, entry.name);
          const childRelPath = `${dirRelPath}/${entry.name}`;
          assertNoRootEscape(repoRoot, childFullPath, childRelPath);

          const childStat = fs.lstatSync(childFullPath);
          if (childStat.isSymbolicLink()) {
            throw new Error(`Symbolic link rejected: ${childRelPath}`);
          }
          const realChild = fs.realpathSync(childFullPath);
          if (realChild !== realRepoRoot && !realChild.startsWith(realRepoRoot + path.sep)) {
            throw new Error(`Realpath containment violation: ${childRelPath}`);
          }

          if (childStat.isDirectory()) {
            walk(childFullPath, childRelPath);
          } else if (childStat.isFile()) {
            const ext = path.extname(entry.name).toLowerCase();
            if (ext === '.svg') {
              // Never include SVGs in source provenance
              continue;
            }
            if (ALLOWED_EXTENSIONS.has(ext)) {
              if (childStat.size > maxFileSize) {
                throw new Error(`File size budget exceeded for ${childRelPath}: ${childStat.size} > ${maxFileSize}`);
              }
              totalBytes += childStat.size;
              if (totalBytes > maxTotalBytes) {
                throw new Error(`Total content size budget exceeded: ${totalBytes} > ${maxTotalBytes}`);
              }
              const content = fs.readFileSync(childFullPath);
              const sha256 = crypto.createHash('sha256').update(content).digest('hex');
              const mode = (childStat.mode & 0o777).toString(8).padStart(4, '0');
              fileRecords.push({
                path: childRelPath,
                size: childStat.size,
                mode,
                sha256
              });
              if (fileRecords.length > maxFiles) {
                throw new Error(`File count budget exceeded: ${fileRecords.length} > ${maxFiles}`);
              }
            }
          }
        }
      };

      walk(itemFullPath, rootItem);
    } else {
      throw new Error(`Unsupported filesystem entry type: ${rootItem}`);
    }
  }

  // Deduplicate and deterministic codepoint sort
  fileRecords.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const seenPaths = new Set();
  const uniqueRecords = [];
  for (const record of fileRecords) {
    if (!seenPaths.has(record.path)) {
      seenPaths.add(record.path);
      uniqueRecords.push(record);
    }
  }

  const hasher = crypto.createHash('sha256');
  hasher.update(`algorithm:${PROVENANCE_ALGORITHM}\n`);
  hasher.update(`scope:${sortedScope.join(',')}\n`);
  for (const record of uniqueRecords) {
    hasher.update(`${record.path}\0${record.sha256}\0${record.size}\0${record.mode}\n`);
  }
  const sourceDigest = hasher.digest('hex');

  const frozenFiles = Object.freeze(uniqueRecords.map(r => Object.freeze({ ...r })));
  const manifest = Object.freeze({
    format: 'bw-c20-source-manifest',
    version: 1,
    algorithm: PROVENANCE_ALGORITHM,
    scope: sortedScope,
    sourceDigest,
    fileCount: uniqueRecords.length,
    totalBytes,
    files: frozenFiles
  });

  return Object.freeze({
    algorithm: PROVENANCE_ALGORITHM,
    scope: sortedScope,
    sourceDigest,
    fileCount: uniqueRecords.length,
    manifest
  });
}

function computeSourceDigest(options = {}) {
  const provenance = captureSourceProvenance(options);
  return provenance.sourceDigest;
}

function computeLegacyHarnessDigest(harnessDir) {
  const dir = harnessDir || path.resolve(__dirname);
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const jsFiles = entries
    .filter(e => e.isFile() && e.name.endsWith('.js'))
    .map(e => e.name)
    .sort();

  const lines = jsFiles.map(name => {
    const fullPath = path.join(dir, name);
    const content = fs.readFileSync(fullPath);
    const fileHash = crypto.createHash('sha256').update(content).digest('hex');
    return `${name}\0${fileHash}`;
  });

  return crypto.createHash('sha256').update(lines.join('\n')).digest('hex');
}

function computeHarnessDigest(harnessDir, options = {}) {
  if (harnessDir) {
    return computeLegacyHarnessDigest(harnessDir);
  }
  const provenance = (options.captureSourceProvenance || captureSourceProvenance)(options);
  return provenance.sourceDigest;
}

function writeSourceManifest(manifestPath, manifest) {
  if (!manifestPath || typeof manifestPath !== 'string') {
    throw new TypeError('manifestPath must be a non-empty string');
  }
  if (!manifest || typeof manifest !== 'object') {
    throw new TypeError('manifest must be an object');
  }
  const serialized = JSON.stringify(manifest, null, 2) + '\n';
  fs.writeFileSync(manifestPath, serialized, { mode: 0o600, flag: 'wx' });
  const fd = fs.openSync(manifestPath, 'r');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

module.exports = {
  PROVENANCE_ALGORITHM,
  DEFAULT_BOUNDED_ROOTS,
  ALLOWED_EXTENSIONS,
  IGNORED_DIRECTORY_NAMES,
  captureSourceProvenance,
  computeSourceDigest,
  computeLegacyHarnessDigest,
  computeHarnessDigest,
  writeSourceManifest
};
