'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { createZipStream } = require('../archive-helper');
const { writeZipEntriesToFile } = require('../backup-export-jobs');
const { getAuthorityManifestInventory, parseSelectiveManifestBytes, validateSelectiveManifest } = require('../backup-manifest-v2-validation');
const resources = require('./resources');
const { readBoundedFile, hashBoundedFile } = resources;
const { validatePointIndex, formatPointTag } = require('./descriptor');
const { MAX_PAYLOAD_FILES, MAX_TOTAL_FILES, KNOWN_CONTROL_FILES } = require('../backup-engine-restic-inspection');
const { operationalDataPathReason } = require('../source-ownership');

const MANIFEST_FILE = 'backup-manifest.json';
const CONTINUITY_FILE = 'keeper-continuity/events.json';
const UINT64 = /^(?:0|[1-9][0-9]*)$/;

function materializeError(message, code = 'RESTORE_FAILED') {
  const error = new Error(message);
  error.code = code;
  return error;
}

function normalizeRestoreLimits(input = {}) {
  const limits = resources.normalizeRecoveryLimits(input);
  return Object.freeze({ ...limits, maxZipBytes: Math.min(limits.maxTotalBytes, resources.MAX_TOTAL_BYTES) });
}

function sha256(bytes) { return crypto.createHash('sha256').update(bytes).digest('hex'); }

function assertInspectionPort() {
  if (MAX_PAYLOAD_FILES !== 5000 || MAX_TOTAL_FILES !== 5001 || !(KNOWN_CONTROL_FILES instanceof Set) ||
      KNOWN_CONTROL_FILES.size !== 1 || !KNOWN_CONTROL_FILES.has(MANIFEST_FILE)) {
    throw materializeError('Restic inspection count/control contract differs from the approved one-control bound', 'INSPECTION_PORT_INVALID');
  }
}

function validateInspection(inspection, repo, nativeId, expectedTag, limits) {
  if (!inspection || typeof inspection !== 'object' || inspection.nativeId !== nativeId || !Array.isArray(inspection.nodes) ||
      !Number.isSafeInteger(inspection.fileCount) || inspection.fileCount < 0 || !Number.isSafeInteger(inspection.totalBytes) ||
      inspection.totalBytes < 0 || !Array.isArray(inspection.tags)) throw materializeError(`Restic ${repo} inspection is incomplete`, 'INSPECTION_INVALID');
  if (!inspection.tags.includes(expectedTag)) throw materializeError(`Restic ${repo} snapshot tag does not bind to the point`, 'POINT_TAG_BINDING_MISMATCH');
  const nodes = new Map(), inodes = new Set();
  let files = 0, bytes = 0, controls = 0;
  for (const node of inspection.nodes) {
    if (!node || typeof node !== 'object' || (node.type !== 'file' && node.type !== 'dir')) throw materializeError('Restic inspection node type is invalid', 'INSPECTION_INVALID');
    validateInventoryPath(node.relativePath);
    if (nodes.has(node.relativePath)) throw materializeError(`Duplicate inspected path: ${node.relativePath}`, 'INSPECTION_INVALID');
    if (typeof node.inode !== 'string' || !UINT64.test(node.inode) || BigInt(node.inode) > 0xffffffffffffffffn) {
      throw materializeError('Restic inode is not an exact uint64 string', 'INSPECTION_INVALID');
    }
    if (typeof node.mtime !== 'string' || Number.isNaN(Date.parse(node.mtime))) throw materializeError('Restic node mtime is invalid', 'INSPECTION_INVALID');
    if (node.type === 'file') {
      if (!Number.isSafeInteger(node.size) || node.size < 0 || node.size > limits.maxFileBytes || inodes.has(node.inode)) {
        throw materializeError('Restic file size or inode is invalid', 'INSPECTION_INVALID');
      }
      inodes.add(node.inode); files += 1; bytes += node.size;
      if (repo === 'app' && KNOWN_CONTROL_FILES.has(node.relativePath)) controls += 1;
      if (repo === 'media' && KNOWN_CONTROL_FILES.has(node.relativePath)) throw materializeError('Media repository contains an app control file', 'INSPECTION_INVALID');
    } else if (node.size !== undefined && node.size !== null) throw materializeError('Restic directory node carries a size', 'INSPECTION_INVALID');
    nodes.set(node.relativePath, node);
  }
  if (files !== inspection.fileCount || bytes !== inspection.totalBytes || bytes > limits.maxTotalBytes + limits.maxFileBytes) {
    throw materializeError(`Restic ${repo} totals differ from normalized nodes`, 'INSPECTION_INVALID');
  }
  if (repo === 'app' && controls !== 1) throw materializeError('App snapshot must contain exactly one portable-manifest control', 'INSPECTION_CLOSURE_MISMATCH');
  return { nodes, files: [...nodes.values()].filter(node => node.type === 'file'),
    directories: [...nodes.values()].filter(node => node.type === 'dir'), fileCount: files, totalBytes: bytes, controlCount: controls };
}

function validateManifestBytes(bytes, point, limits) {
  if (!Buffer.isBuffer(bytes) || bytes.length > limits.maxFileBytes || sha256(bytes) !== point.manifestSha256) {
    throw materializeError('Portable manifest hash differs from the O5 point index', 'MANIFEST_HASH_MISMATCH');
  }
  let manifest;
  try { manifest = parseSelectiveManifestBytes(bytes); }
  catch (error) { throw materializeError(`Portable manifest is invalid: ${error.message}`, error.code || 'PORTABLE_MANIFEST_INVALID'); }
  if (manifest.generated_at !== point.sourceCutoff || manifest.format !== 'terrarium-tracker-backup' || manifest.version !== 2 || manifest.archive_scope !== 'selective') {
    throw materializeError('Portable manifest identity or cutoff differs from the O5 point index', 'POINT_MANIFEST_BINDING_MISMATCH');
  }
  const check = validateSelectiveManifest(manifest, null, bytes.length, { sensorAuthorityArchiveEnabled: true });
  if (!check.valid) throw materializeError(`Portable manifest is incompatible: ${check.error}`, 'PORTABLE_MANIFEST_INVALID');
  if (!manifest.sensor_authority) throw materializeError('Manual restore requires the captured sensor-authority archive', 'DLA_MANIFEST_REQUIRED');
  const authorityInventory = getAuthorityManifestInventory(manifest.sensor_authority);
  const archiveNames = [MANIFEST_FILE, ...manifest.files.map(file => file.path), ...authorityInventory.paths];
  const closure = validateSelectiveManifest(manifest, archiveNames, bytes.length, { sensorAuthorityArchiveEnabled: true });
  if (!closure.valid) throw materializeError(`Portable archive closure is invalid: ${closure.error}`, 'PORTABLE_MANIFEST_INVALID');
  return { manifest: closure.value, authorityInventory, archiveNames };
}

function classifyAppPath(relativePath, manifestFiles, authorityPaths) {
  if (relativePath === MANIFEST_FILE) return 'control';
  if (manifestFiles.has(relativePath)) return 'notes';
  if (authorityPaths.has(relativePath)) return 'sensor_authority';
  if (relativePath === CONTINUITY_FILE) return 'keeper_continuity';
  if (/^resident-profile-authority\/[^/]+\/[^/]+\.json$/.test(relativePath)) return 'resident_profiles';
  return null;
}

function validateInspectedClosure({ point, manifest, manifestBytes, appInspection, mediaInspection, limits } = {}) {
  assertInspectionPort();
  const checkedPoint = validatePointIndex(point), caps = normalizeRestoreLimits(limits);
  const cutoffMs = Date.parse(checkedPoint.sourceCutoff);
  const tag = formatPointTag({ pointId: checkedPoint.pointId, cutoffEpochMs: cutoffMs });
  const app = validateInspection(appInspection, 'app', checkedPoint.nativeIds.app, tag, caps);
  const media = validateInspection(mediaInspection, 'media', checkedPoint.nativeIds.media, tag, caps);
  const manifestNode = app.nodes.get(MANIFEST_FILE);
  if (!manifestNode || manifestNode.type !== 'file' || !Buffer.isBuffer(manifestBytes) || manifestNode.size !== manifestBytes.length) {
    throw materializeError('Portable manifest size differs from authenticated inspection', 'INSPECTION_CLOSURE_MISMATCH');
  }
  const manifestFiles = new Map(manifest.files.map(file => [file.path, file]));
  const authorityPaths = getAuthorityManifestInventory(manifest.sensor_authority).paths;
  const payloadFiles = app.fileCount - app.controlCount + media.fileCount;
  if (payloadFiles > Math.min(MAX_PAYLOAD_FILES, caps.maxEntries) || app.fileCount + media.fileCount > MAX_TOTAL_FILES) {
    throw materializeError('Restic pair exceeds exact payload/control file limits', 'RESTORE_LIMIT_EXCEEDED');
  }
  for (const node of app.files) {
    const category = classifyAppPath(node.relativePath, new Set(manifestFiles.keys()), authorityPaths);
    if (!category) throw materializeError(`Unknown app file is outside supported restore categories: ${node.relativePath}`, 'INSPECTION_CLOSURE_MISMATCH');
    if (category === 'notes' && manifestFiles.get(node.relativePath).size !== node.size) {
      throw materializeError(`Manifest size differs from inspected notes file: ${node.relativePath}`, 'INSPECTION_CLOSURE_MISMATCH');
    }
  }
  for (const file of manifest.files) if (!app.nodes.has(file.path)) throw materializeError(`Manifested notes file is missing: ${file.path}`, 'INSPECTION_CLOSURE_MISMATCH');
  for (const file of authorityPaths) if (!app.nodes.has(file)) throw materializeError(`DLA archive file is missing: ${file}`, 'INSPECTION_CLOSURE_MISMATCH');
  if (!app.nodes.has(CONTINUITY_FILE) || app.nodes.get(CONTINUITY_FILE).type !== 'file') throw materializeError('Captured continuity events are missing', 'INSPECTION_CLOSURE_MISMATCH');
  const profileNodes = app.files.filter(node => classifyAppPath(node.relativePath, new Set(manifestFiles.keys()), authorityPaths) === 'resident_profiles');
  const mediaFiles = [];
  for (const node of media.files) {
    if (!node.relativePath.startsWith('timelapse/')) throw materializeError(`Media path is outside timelapse: ${node.relativePath}`, 'INSPECTION_CLOSURE_MISMATCH');
    const relative = node.relativePath.slice('timelapse/'.length), reason = operationalDataPathReason(relative);
    if (reason) throw materializeError(`Operational media path is forbidden: ${node.relativePath}`, 'MEDIA_PATH_FORBIDDEN');
    if (!['.jpg', '.jpeg', '.mp4'].includes(path.extname(relative).toLowerCase())) throw materializeError(`Unsupported media type: ${node.relativePath}`, 'MEDIA_FORMAT_UNSUPPORTED');
    mediaFiles.push(node);
  }
  return Object.freeze({ point: checkedPoint, app, media, profileNodes, mediaFiles, payloadFiles });
}

function verifyExtractedTrees({ extractedAppDir, extractedMediaDir, closure, manifest, manifestBytes, limits, fsImpl = fs, check = () => {} }) {
  const appFiles = closure.app.files.map(node => node.relativePath), mediaFiles = closure.media.files.map(node => node.relativePath);
  const appDirs = new Set(closure.app.directories.map(node => node.relativePath)), mediaDirs = new Set(closure.media.directories.map(node => node.relativePath));
  const appTree = enumerateExactTree(extractedAppDir, appFiles, { expectedDirs: appDirs, limits, fsImpl, check });
  const mediaTree = enumerateExactTree(extractedMediaDir, mediaFiles, { expectedDirs: mediaDirs, limits, fsImpl, check });
  for (const node of [...closure.app.files, ...closure.media.files]) {
    check('restore-source-hash');
    const root = node.relativePath.startsWith('timelapse/') ? extractedMediaDir : extractedAppDir;
    const actual = hashBoundedFile({ root, relativePath: node.relativePath, maxBytes: limits.maxFileBytes, fs: fsImpl, check });
    if (actual.size !== node.size) throw materializeError(`Extracted size differs from restic inspection: ${node.relativePath}`, 'FILE_SIZE_MISMATCH');
  }
  for (const file of manifest.files) {
    const actual = hashBoundedFile({ root: extractedAppDir, relativePath: file.path, maxBytes: limits.maxFileBytes, fs: fsImpl, check });
    if (actual.size !== file.size || actual.sha256 !== file.sha256) throw materializeError(`Manifested file checksum differs: ${file.path}`, 'CHECKSUM_MISMATCH');
  }
  const manifestStat = appTree.files.get(MANIFEST_FILE);
  const authenticated = readBoundedFile({ root: extractedAppDir, relativePath: MANIFEST_FILE, maxBytes: limits.maxFileBytes, fs: fsImpl, check });
  if (!manifestStat || Number(manifestStat.size) !== manifestBytes.length || sha256(authenticated) !== closure.point.manifestSha256) {
    throw materializeError('Extracted manifest differs from the authenticated point', 'MANIFEST_HASH_MISMATCH');
  }
  return { appTree, mediaTree };
}

function validateInventoryPath(relativePath) {
  if (typeof relativePath !== 'string' || !relativePath || relativePath.length > 4096 ||
      relativePath.startsWith('/') || relativePath.includes('\\') || relativePath.includes('\0') ||
      /[\u0000-\u001f\u007f]/.test(relativePath) || relativePath.split('/').some(part => !part || part === '.' || part === '..')) {
    throw materializeError(`Inventory path is not canonical and relative: ${relativePath}`, 'RESTORE_INVENTORY_PATH_INVALID');
  }
  return relativePath;
}

function ancestors(relativePath) {
  const parts = relativePath.split('/'), result = [];
  for (let index = 1; index < parts.length; index += 1) result.push(parts.slice(0, index).join('/'));
  return result;
}

function isPathOverlap(left, right) {
  const a = path.resolve(left), b = path.resolve(right);
  return a === b || a.startsWith(`${b}${path.sep}`) || b.startsWith(`${a}${path.sep}`);
}

function assertPrivateDirectory(target, fsImpl = fs, requireEmpty = false) {
  if (typeof target !== 'string' || !path.isAbsolute(target) || path.resolve(target) !== target) {
    throw materializeError('Restore directory path must be canonical and absolute', 'RESTORE_PATH_INVALID');
  }
  const stat = fsImpl.lstatSync(target, { bigint: true });
  if (stat.isSymbolicLink() || !stat.isDirectory() || Number(BigInt(stat.mode) & 0o777n) !== 0o700 ||
      fsImpl.realpathSync(target) !== target ||
      (typeof process.getuid === 'function' && BigInt(stat.uid) !== BigInt(process.getuid()))) {
    throw materializeError(`Restore directory is not an owned private directory: ${target}`, 'RESTORE_PATH_UNSAFE');
  }
  if (requireEmpty && fsImpl.readdirSync(target).length !== 0) {
    throw materializeError('Destination root must be empty for a new restore job', 'DESTINATION_NOT_EMPTY');
  }
  return { path: target, stat, dev: String(stat.dev), ino: String(stat.ino) };
}

function validateDestinationRoot(destinationRoot, { fsImpl = fs, requireEmpty = true } = {}) {
  return assertPrivateDirectory(destinationRoot, fsImpl, requireEmpty);
}

function isSafeRegular(stat) {
  return stat.isFile() && BigInt(stat.nlink) === 1n &&
    (typeof process.getuid !== 'function' || BigInt(stat.uid) === BigInt(process.getuid()));
}

function assertSafeTreeObjects(root, fsImpl = fs) {
  const walk = dir => {
    for (const name of fsImpl.readdirSync(dir)) {
      const target = path.join(dir, name), stat = fsImpl.lstatSync(target, { bigint: true });
      if (stat.isSymbolicLink() || (!stat.isDirectory() && !isSafeRegular(stat))) {
        throw materializeError(`Unsafe object in restore tree: ${target}`, 'RESTORE_TREE_UNSAFE');
      }
      if (stat.isDirectory()) walk(target);
    }
  };
  const rootStat = fsImpl.lstatSync(root, { bigint: true });
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw materializeError('Restore tree root is unsafe', 'RESTORE_TREE_UNSAFE');
  walk(root);
}

function assertSafeContainedPath(root, relativePath, fsImpl = fs) {
  validateInventoryPath(relativePath);
  const rootInfo = assertPrivateDirectory(root, fsImpl);
  const parts = relativePath.split('/');
  let current = rootInfo.path;
  for (let index = 0; index < parts.length; index += 1) {
    current = path.join(current, parts[index]);
    const stat = fsImpl.lstatSync(current, { bigint: true });
    if (stat.isSymbolicLink() || (index < parts.length - 1 && !stat.isDirectory()) ||
        (index === parts.length - 1 && !isSafeRegular(stat))) {
      throw materializeError(`Unsafe or missing restore source path: ${relativePath}`, 'RESTORE_SOURCE_PATH_UNSAFE');
    }
  }
  return { path: current, stat: fsImpl.lstatSync(current, { bigint: true }) };
}

function enumerateExactTree(root, expectedFiles, { fsImpl = fs, limits, check = () => {}, expectedDirs = null, allowedDirs = [] } = {}) {
  const caps = normalizeRestoreLimits(limits), rootInfo = assertPrivateDirectory(root, fsImpl);
  const files = new Map(), directories = new Set();
  const visit = (dir, relativeDir = '') => {
    check('tree-entry');
    for (const name of fsImpl.readdirSync(dir)) {
      const relative = relativeDir ? `${relativeDir}/${name}` : name;
      validateInventoryPath(relative);
      const full = path.join(dir, name), stat = fsImpl.lstatSync(full, { bigint: true });
      if (stat.isSymbolicLink() || (!stat.isDirectory() && !isSafeRegular(stat))) {
        throw materializeError(`Symlink, hardlink, or special object in restore tree: ${relative}`, 'RESTORE_TREE_UNSAFE');
      }
      if (stat.isDirectory()) {
        directories.add(relative);
        visit(full, relative);
      } else {
        if (BigInt(stat.size) > BigInt(caps.maxFileBytes)) throw materializeError(`Restore file exceeds per-file limit: ${relative}`, 'RESTORE_LIMIT_EXCEEDED');
        files.set(relative, stat);
      }
    }
  };
  visit(rootInfo.path);
  const expected = new Set(expectedFiles);
  if (files.size !== expected.size || [...files.keys()].some(file => !expected.has(file))) {
    const unexpected = [...files.keys()].filter(file => !expected.has(file));
    const missing = [...expected].filter(file => !files.has(file));
    throw materializeError(`Extracted files differ from authenticated closure (unexpected=${unexpected.join(',')} missing=${missing.join(',')})`, 'RESTORE_TREE_CLOSURE_MISMATCH');
  }
  const expectedDirectorySet = new Set(expectedDirs || [...expected].flatMap(ancestors));
  for (const dir of allowedDirs) {
    validateInventoryPath(dir);
    expectedDirectorySet.add(dir);
    for (const parent of ancestors(dir)) expectedDirectorySet.add(parent);
  }
  if (directories.size !== expectedDirectorySet.size || [...directories].some(dir => !expectedDirectorySet.has(dir))) {
    throw materializeError('Extracted directories differ from the authenticated inspection closure', 'RESTORE_TREE_CLOSURE_MISMATCH');
  }
  let totalBytes = 0;
  for (const [relative, stat] of files) {
    totalBytes += Number(stat.size);
    if (totalBytes > caps.maxTotalBytes + caps.maxFileBytes) {
      throw materializeError(`Extracted tree exceeds aggregate byte bound at ${relative}`, 'RESTORE_LIMIT_EXCEEDED');
    }
  }
  return { files, directories, totalBytes };
}

function ensureOutputParents(root, relativePath, fsImpl = fs) {
  validateInventoryPath(relativePath);
  let current = root;
  for (const part of relativePath.split('/').slice(0, -1)) {
    current = path.join(current, part);
    try { fsImpl.mkdirSync(current, { mode: 0o700 }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    const stat = fsImpl.lstatSync(current, { bigint: true });
    if (stat.isSymbolicLink() || !stat.isDirectory() || Number(BigInt(stat.mode) & 0o777n) !== 0o700) {
      throw materializeError(`Restore output parent is unsafe: ${current}`, 'RESTORE_OUTPUT_UNSAFE');
    }
  }
  return current;
}

function ensurePrivateOutputDirectory(target, { fsImpl = fs, allowCreate = true, requireEmpty = false } = {}) {
  let stat;
  try { stat = fsImpl.lstatSync(target, { bigint: true }); }
  catch (error) {
    if (error.code !== 'ENOENT' || !allowCreate) throw error;
    fsImpl.mkdirSync(target, { mode: 0o700 });
    const fd = fsImpl.openSync(path.dirname(target), fsImpl.constants.O_RDONLY);
    try { fsImpl.fsyncSync(fd); } finally { fsImpl.closeSync(fd); }
    stat = fsImpl.lstatSync(target, { bigint: true });
  }
  const directory = assertPrivateDirectory(target, fsImpl);
  if (requireEmpty && fsImpl.readdirSync(target).length !== 0) {
    throw materializeError(`Owned protected restore directory must remain empty: ${target}`, 'RESTORE_OUTPUT_CONFLICT');
  }
  return { ...directory, stat: stat || directory.stat };
}

function verifyCompletedOutputClosure({ paths, manifest, profileNodes, mediaNodes, recoveryId, fsImpl = fs, limits, check = () => {} }) {
  const noteFiles = manifest.files.map(file => file.path.slice('notes/'.length));
  noteFiles.push(CONTINUITY_FILE);
  const allowedNoteDirs = [];
  for (const file of manifest.files) {
    const relative = file.path.slice('notes/'.length);
    if (/^.+\/\d{4}-\d{2}-\d{2}-observations\.jsonl$/.test(relative)) allowedNoteDirs.push(`${path.posix.dirname(relative)}/.locks`);
    if (/^.+\/enclosure_baseline\.json$/.test(relative)) allowedNoteDirs.push(`${relative}.restore-repair-journals`);
  }
  allowedNoteDirs.push('auth');
  enumerateExactTree(paths.notesDir, noteFiles, { fsImpl, limits, check, allowedDirs: allowedNoteDirs });
  assertPrivateDirectory(path.join(paths.notesDir, 'auth'), fsImpl, true);
  enumerateExactTree(paths.profileDir, profileNodes.map(node => node.relativePath.slice('resident-profile-authority/'.length)), { fsImpl, limits, check });
  enumerateExactTree(paths.timelapseDir, mediaNodes.map(node => node.relativePath.slice('timelapse/'.length)), { fsImpl, limits, check });
  if (fsImpl.readdirSync(paths.authorityDir).length !== 0) {
    throw materializeError('Future live authority root must remain empty during restore verification', 'RESTORE_OUTPUT_CLOSURE_MISMATCH');
  }
  const historyRoot = path.join(path.dirname(paths.authorityDir), 'sensor-history');
  assertPrivateDirectory(historyRoot, fsImpl);
  const historyEntries = fsImpl.readdirSync(historyRoot);
  if (historyEntries.length !== 1 || historyEntries[0] !== recoveryId) {
    throw materializeError('Sensor-history root contains an unowned recovery entry', 'RESTORE_OUTPUT_CLOSURE_MISMATCH');
  }
  assertPrivateDirectory(path.join(historyRoot, recoveryId), fsImpl);
  if (paths.historyDbPath !== path.join(historyRoot, recoveryId, 'dla.sqlite')) {
    throw materializeError('Managed history database path differs from its fixed sibling root', 'RESTORE_OUTPUT_CLOSURE_MISMATCH');
  }
  const state = fsImpl.readdirSync(paths.installationStateDir).sort();
  if (state.join('\0') !== ['app-data-format.json', 'recovery-evidence'].join('\0')) {
    throw materializeError('Installation state contains an unknown output', 'RESTORE_OUTPUT_CLOSURE_MISMATCH');
  }
  const evidence = fsImpl.readdirSync(path.join(paths.installationStateDir, 'recovery-evidence')).sort();
  if (evidence.join('\0') !== ['backup-manifest.json', 'keeper-continuity-events.json', 'sensor-authority-manifest.json'].join('\0')) {
    throw materializeError('Recovery evidence contains an unknown entry', 'RESTORE_OUTPUT_CLOSURE_MISMATCH');
  }
}

function mapInventoryOutput(relativePath) {
  if (relativePath.startsWith('resident-profile-authority/')) {
    return { rootKey: 'profile', relativePath: relativePath.slice('resident-profile-authority/'.length) };
  }
  if (relativePath.startsWith('timelapse/')) {
    return { rootKey: 'timelapse', relativePath: relativePath.slice('timelapse/'.length) };
  }
  return null;
}

function outputRootFor(paths, rootKey) {
  if (rootKey === 'profile') return paths.profileDir;
  if (rootKey === 'timelapse') return paths.timelapseDir;
  throw materializeError(`Restore output root key is invalid: ${rootKey}`, 'RESTORE_OUTPUT_PATH_INVALID');
}

function hashAbsolutePath(filePath, fsImpl = fs, maxBytes = resources.MAX_FILE_BYTES, check = () => {}) {
  const parent = path.dirname(filePath), name = path.basename(filePath);
  return resources.hashBoundedFile({ root: parent, relativePath: name, maxBytes, check, fs: fsImpl });
}

function readFile(root, relativePath, maxBytes, fsImpl = fs, check = () => {}) {
  return resources.readBoundedFile({ root, relativePath, maxBytes, fs: fsImpl, check });
}

function writePrivateFile(filePath, bytes, fsImpl = fs) {
  const fd = fsImpl.openSync(filePath, fsImpl.constants.O_WRONLY | fsImpl.constants.O_CREAT | fsImpl.constants.O_EXCL |
    fsImpl.constants.O_NOFOLLOW, 0o600);
  let error;
  try {
    fsImpl.writeFileSync(fd, bytes);
    fsImpl.fchmodSync(fd, 0o600);
    fsImpl.fsyncSync(fd);
  } catch (caught) { error = caught; throw caught; }
  finally {
    try { fsImpl.closeSync(fd); }
    catch (closeError) { if (error) throw new AggregateError([error, closeError], 'Private file write and close failed'); throw closeError; }
  }
  const dirFd = fsImpl.openSync(path.dirname(filePath), fsImpl.constants.O_RDONLY);
  try { fsImpl.fsyncSync(dirFd); } finally { fsImpl.closeSync(dirFd); }
}

function copyBoundedOutput({ sourceRoot, item, destinationRoot, relativePath, maxBytes, check, fsImpl = fs }) {
  ensureOutputParents(destinationRoot, relativePath, fsImpl);
  return resources.copyBoundedFile({ sourceRoot, sourcePath: item.relativePath, destinationRoot,
    destinationPath: relativePath, expected: { size: item.size, sha256: item.sha256 }, maxBytes, check, fs: fsImpl });
}

function verifyStoredZipManifest({ manifest, manifestBytes, entries, limits }) {
  const result = validateSelectiveManifest(manifest, entries.map(entry => entry.name), manifestBytes.length,
    { ...limits, sensorAuthorityArchiveEnabled: true });
  if (!result.valid) throw materializeError(`Selective manifest is invalid: ${result.error}`, 'PORTABLE_MANIFEST_INVALID');
  return result.value;
}

async function writeStoredArchive({ entries, tmpPath, destPath, limits, check = () => {} } = {}) {
  if (!Array.isArray(entries) || !entries.length || typeof tmpPath !== 'string' || typeof destPath !== 'string') {
    throw materializeError('File-backed archive entries and paths are required', 'ZIP_DESTINATION_REQUIRED');
  }
  const caps = normalizeRestoreLimits(limits);
  let size = 0;
  const createStream = values => {
    const stream = createZipStream(values, { zlibLevel: 0 });
    stream.on('data', chunk => {
      try { check('zip-chunk'); }
      catch (error) { stream.destroy(error); return; }
      size += chunk.length;
      if (size > caps.maxZipBytes) stream.destroy(materializeError('Stored ZIP exceeds its bounded size', 'RESTORE_LIMIT_EXCEEDED'));
    });
    return stream;
  };
  const result = await writeZipEntriesToFile({ createZipStream: createStream, entries, tmpPath, destPath });
  return { path: destPath, size: result.size, sha256: result.sha256 };
}

async function buildPortableZipFromRestoredApp({ extractedAppDir, manifest, manifestBytes, zipPath, limits, fsImpl = fs, check = () => {} } = {}) {
  if (!Buffer.isBuffer(manifestBytes) || typeof zipPath !== 'string' || !path.isAbsolute(zipPath)) {
    throw materializeError('Authenticated manifest bytes and absolute file-backed ZIP destination are required', 'ZIP_DESTINATION_REQUIRED');
  }
  const parsed = manifest || parseSelectiveManifestBytes(manifestBytes);
  const portable = validateSelectiveManifest(parsed, null, manifestBytes.length, { sensorAuthorityArchiveEnabled: true });
  if (!portable.valid) throw materializeError(`Selective manifest is invalid: ${portable.error}`, 'PORTABLE_MANIFEST_INVALID');
  const authority = getAuthorityManifestInventory(parsed.sensor_authority);
  const filePaths = [...parsed.files.map(file => file.path), ...authority.paths];
  const seen = new Set(['backup-manifest.json']);
  const entries = [{ name: 'backup-manifest.json', buffer: manifestBytes }];
  for (const relativePath of filePaths) {
    validateInventoryPath(relativePath);
    if (seen.has(relativePath)) throw materializeError(`Duplicate portable archive entry: ${relativePath}`, 'PORTABLE_MANIFEST_INVALID');
    seen.add(relativePath);
    const source = assertSafeContainedPath(extractedAppDir, relativePath, fsImpl);
    const item = parsed.files.find(file => file.path === relativePath);
    if (item) {
      const hashed = resources.hashBoundedFile({ root: extractedAppDir, relativePath, maxBytes: normalizeRestoreLimits(limits).maxFileBytes, fs: fsImpl, check });
      if (hashed.size !== item.size || hashed.sha256 !== item.sha256) throw materializeError(`Manifested file differs from its bytes: ${relativePath}`, 'CHECKSUM_MISMATCH');
    }
    entries.push({ name: relativePath, filePath: source.path });
  }
  verifyStoredZipManifest({ manifest: parsed, manifestBytes, entries, limits });
  if (existsSyncNoFollow(zipPath, fsImpl)) throw materializeError('Restore ZIP destination already exists', 'RESTORE_OUTPUT_CONFLICT');
  const tmpPath = `${zipPath}.${crypto.randomBytes(8).toString('hex')}.tmp`;
  const archive = await writeStoredArchive({ entries, tmpPath, destPath: zipPath, limits, check });
  return { ...archive, manifest: parsed };
}

function existsSyncNoFollow(filePath, fsImpl = fs) {
  try { fsImpl.lstatSync(filePath); return true; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

function unlinkOwnedFile(filePath, { dev, ino, sha256, size }, fsImpl = fs) {
  const stat = fsImpl.lstatSync(filePath, { bigint: true });
  if (!isSafeRegular(stat) || Number(BigInt(stat.mode) & 0o777n) !== 0o600 ||
      String(stat.dev) !== String(dev) || String(stat.ino) !== String(ino)) {
    throw materializeError('Refusing to remove an unowned restore partial', 'RESTORE_PARTIAL_UNSAFE');
  }
  const hashed = hashAbsolutePath(filePath, fsImpl, size);
  if (hashed.size !== size || hashed.sha256 !== sha256) throw materializeError('Restore partial differs from its durable job checkpoint', 'RESTORE_PARTIAL_INVALID');
  fsImpl.unlinkSync(filePath);
  const dirFd = fsImpl.openSync(path.dirname(filePath), fsImpl.constants.O_RDONLY);
  try { fsImpl.fsyncSync(dirFd); } finally { fsImpl.closeSync(dirFd); }
}

function asErrorRecord(error) {
  return { code: error?.code || 'RESTORE_FAILED', message: error?.message || String(error ?? 'Restore failed.') };
}

function restoreFailureWithCleanup(primary, hasPrimary, cleanupErrors) {
  if (hasPrimary && cleanupErrors.length === 0) return primary;
  if (!hasPrimary) return cleanupErrors[0];
  const aggregate = new AggregateError([primary, ...cleanupErrors], 'Restore failed and durable cleanup also failed.', { cause: primary });
  aggregate.code = primary?.code ?? 'RESTORE_FAILED';
  aggregate.cleanupErrors = cleanupErrors;
  return aggregate;
}

module.exports = {
  materializeError, normalizeRestoreLimits,
  assertInspectionPort, validateInspection, validateManifestBytes, validateInspectedClosure, verifyExtractedTrees,
  validateInventoryPath, ancestors, isPathOverlap, assertPrivateDirectory, validateDestinationRoot,
  assertSafeTreeObjects, assertSafeContainedPath, enumerateExactTree, ensureOutputParents,
  ensurePrivateOutputDirectory, verifyCompletedOutputClosure,
  mapInventoryOutput, outputRootFor, hashAbsolutePath, readFile, writePrivateFile, copyBoundedOutput,
  verifyStoredZipManifest, writeStoredArchive, buildPortableZipFromRestoredApp, existsSyncNoFollow,
  unlinkOwnedFile, asErrorRecord, restoreFailureWithCleanup
};
