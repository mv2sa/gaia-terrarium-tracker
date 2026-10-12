'use strict';

const fs = require('fs');
const path = require('path');
const { withFileMutationLock } = require('./fs-mutation-lock');
const { createZipBuffer, createZipStream, sha256Hex } = require('./archive-helper');
const { isAuthProtectedPath } = require('./auth-data-protection');
const { operationalDataPathReason } = require('./source-ownership');
const {
  ensureExportScratchDir,
  removeScratchDir,
  unlinkExportJobFile,
  stageFileToScratch,
  writeZipEntriesToFile,
  combineExportFailures
} = require('./backup-export-jobs');
const {
  isReservedOperationalRootName,
  rootExclusionReason: pathPolicyRootExclusionReason
} = require('./backup-path-policy');
const {
  readRegularFileBuffer,
  openRegularFileReadStream
} = require('./backup-observation-snapshot');
const { createSelectiveBackupArchiveToFile } = require('./backup-selective-export');
const { shouldKeepObservationLine, createObservationLineFilterTransform } = require('./backup-export-line-filter');
const { RESIDENT_CARE_NAMES, residentCareTerrarium } = require('./resident-care-backup');

const BACKUP_MANIFEST_ENTRY = 'backup-manifest.json';
const BACKUP_FORMAT_VERSION = 1;
const REGISTRY_METADATA_FILE = 'terrariums.json';
const BACKUP_EXPORT_SOURCE_UNSAFE_CODE = 'BACKUP_EXPORT_SOURCE_UNSAFE';

function posixPath(value) {
  return String(value).split(path.sep).join('/');
}

function terrariumById(registry = {}) {
  return new Map((Array.isArray(registry.terrariums) ? registry.terrariums : [])
    .filter(item => item && typeof item.id === 'string')
    .map(item => [item.id, item]));
}

function registryRootNames(registry = {}) {
  return new Set([...terrariumById(registry).keys()]
    .filter(id => id && !posixPath(id).includes('/') && id !== '.' && id !== '..'));
}

function capabilityEnabled(terrarium = {}, capability) {
  const key = capability === 'camera' ? 'has_camera' : 'has_sensors';
  return terrarium[key] !== false;
}

function includeNotesRelativePath(relativePath, registry = {}) {
  if (relativePath === 'terrariums.json.publication-journal') return false;
  const parts = posixPath(relativePath).split('/');
  if (parts.includes('.feedback-transactions')) return false;
  if (operationalDataPathReason(relativePath)) return false;
  if (parts.length < 2) return parts[0] === REGISTRY_METADATA_FILE;
  const terrarium = terrariumById(registry).get(parts[0]);
  if (!terrarium) return false;
  if (parts[1] === 'photos') return capabilityEnabled(terrarium, 'camera');
  if (parts[1] === 'sensors') return capabilityEnabled(terrarium, 'sensors');
  return true;
}

function rootExclusionReason(name, stat) {
  return pathPolicyRootExclusionReason(name, stat && typeof stat.isDirectory === 'function' ? stat.isDirectory() : Boolean(stat));
}

function rootScopeDecision(rootDir, name, filePath, stat, registry) {
  if (isAuthProtectedPath(rootDir, filePath)) return { include: false, reason: 'auth-safety-checklist-state' };
  if (stat.isSymbolicLink()) return { include: false, reason: 'symbolic-link' };
  if (name === REGISTRY_METADATA_FILE && stat.isFile()) return { include: true };
  if (isReservedOperationalRootName(name)) return { include: false, reason: rootExclusionReason(name, stat) };
  if (stat.isDirectory() && registryRootNames(registry).has(name)) return { include: true };
  return { include: false, reason: rootExclusionReason(name, stat) };
}

function excludedRootName(name, stat) {
  return stat.isDirectory() ? `${posixPath(name)}/` : posixPath(name);
}

function recordExcludedRoot(excludedRoots, root, reason) {
  if (Array.isArray(excludedRoots)) excludedRoots.push({ root, reason });
}

function walkFiles(rootDir, options = {}) {
  const out = [];
  if (!rootDir || !fs.existsSync(rootDir)) return out;
  const registry = options.registry || {};
  const excludedRoots = options.excludedRoots;
  function visit(dir) {
    for (const name of fs.readdirSync(dir).sort((a, b) => a.localeCompare(b))) {
      const filePath = path.join(dir, name);
      const stat = fs.lstatSync(filePath);
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        const reason = operationalDataPathReason(path.relative(rootDir, filePath));
        if (reason) {
          recordExcludedRoot(excludedRoots, `${posixPath(path.relative(rootDir, filePath))}/`, reason);
          continue;
        }
        visit(filePath);
        continue;
      }
      /* istanbul ignore next -- special device/FIFO files are not created by this app and are OS-specific to test. */
      if (!stat.isFile()) continue;
      const relativePath = path.relative(rootDir, filePath);
      if (!includeNotesRelativePath(relativePath, registry)) continue;
      out.push({ filePath, relativePath: posixPath(relativePath), size: stat.size });
    }
  }
  for (const name of fs.readdirSync(rootDir).sort((a, b) => a.localeCompare(b))) {
    const filePath = path.join(rootDir, name);
    const stat = fs.lstatSync(filePath);
    const decision = rootScopeDecision(rootDir, name, filePath, stat, registry);
    if (!decision.include) {
      recordExcludedRoot(excludedRoots, excludedRootName(name, stat), decision.reason);
      continue;
    }
    if (stat.isDirectory()) {
      visit(filePath);
      continue;
    }
    /* istanbul ignore next -- special device/FIFO files are not created by this app and are OS-specific to test. */
    if (!stat.isFile()) continue;
    out.push({ filePath, relativePath: posixPath(name), size: stat.size });
  }
  return out;
}

function buildBackupManifest({ files = [], registry = {}, excludedRoots = [], generatedAt = new Date().toISOString() } = {}) {
  return {
    format: 'terrarium-tracker-backup',
    version: BACKUP_FORMAT_VERSION,
    generated_at: generatedAt,
    default_terrarium: registry.default_terrarium || null,
    terrariums: (Array.isArray(registry.terrariums) ? registry.terrariums : []).map(item => ({
      id: item.id,
      name: item.name || item.id,
      has_camera: capabilityEnabled(item, 'camera'),
      has_sensors: capabilityEnabled(item, 'sensors'),
      role: item.role || 'animal'
    })),
    exclusions: [
      'auth-protected-paths',
      'disabled-camera-artifacts',
      'disabled-sensor-cache',
      'live-pi-service-state',
      'non-registry-root-paths',
      'environment-secrets'
    ],
    excluded_roots: (Array.isArray(excludedRoots) ? excludedRoots : []).map(item => ({
      root: item.root,
      reason: item.reason
    })),
    files: files.map(file => ({
      path: `notes/${file.relativePath}`,
      size: file.size,
      sha256: file.sha256
    }))
  };
}

function archiveRelativePath(file) {
  return `notes/${file.relativePath}`;
}

function isObservationLogPath(relativePath = '') {
  return /(?:^|\/)observations\/\d{4}-\d{2}-\d{2}-observations\.jsonl$/.test(posixPath(relativePath));
}

function backupContentForFile(file) {
  const content = file.buffer !== undefined ? file.buffer : fs.readFileSync(file.filePath);
  if (!isObservationLogPath(file.relativePath)) return content;
  // Delegates the keep/drop decision to shouldKeepObservationLine() -- the same predicate the
  // bounded-memory streaming transform (createObservationLineFilterTransform(), used by
  // createBackupArchiveToFile() below) applies one line at a time -- so both paths can never
  // silently diverge. The whole-buffer split/join here is otherwise unchanged from the frozen v1
  // behavior this function has always had.
  const kept = content.toString('utf8').split('\n').filter(shouldKeepObservationLine);
  return kept.length ? Buffer.from(`${kept.join('\n')}\n`, 'utf8') : null;
}

const BASELINE_NAMES = new Set(['enclosure_baseline.json', 'enclosure_baseline.txt', 'enclosure_baseline.txt.regeneration-required']);

// Baseline JSON is authoritative. Read all three siblings while holding the same lock used by
// occupancy persistence, then expose only a coherent generation to the archive. A marker is kept
// as an operational signal; its presence deliberately suppresses the derived Markdown.
async function snapshotBaselineFiles(files, notesDir, { buffer, stageBaseline, registry, readRegularFileBuffer: boundedReader } = {}) {
  const readFile = typeof boundedReader === 'function' ? boundedReader : readRegularFileBuffer;
  const grouped = new Set();
  // Enumerate registered, existing roots independently of the file scan: care files
  // may be created after the scan but before this lock is acquired.
  for (const id of registryRootNames(registry)) {
    const dir = path.join(notesDir, id);
    let stat;
    try { stat = fs.lstatSync(dir); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    if (rootScopeDecision(notesDir, id, dir, stat, registry).include && stat.isDirectory()) grouped.add(id);
  }
  const ordinary = [];
  for (const file of files) {
    const parts = file.relativePath.split('/');
    if ((parts.length === 2 && BASELINE_NAMES.has(parts[1])) || residentCareTerrarium(`notes/${file.relativePath}`)) {
      grouped.add(parts[0]);
    } else ordinary.push(file);
  }
  const snapshots = [];
  for (const terrarium of grouped.keys()) {
    const dir = path.join(notesDir, terrarium);
    const jsonFile = path.join(dir, 'enclosure_baseline.json');
    const markdownFile = path.join(dir, 'enclosure_baseline.txt');
    const markerFile = `${markdownFile}.regeneration-required`;
    await withFileMutationLock(`${jsonFile}.mutation-lock`, async () => {
      const jsonExists = fs.existsSync(jsonFile);
      const markerBefore = fs.existsSync(markerFile);
      const json = jsonExists && buffer ? readFile(jsonFile, notesDir) : (jsonExists ? true : null);
      const markdown = !markerBefore && fs.existsSync(markdownFile) ? (buffer ? readFile(markdownFile, notesDir) : true) : null;
      const markerAfter = fs.existsSync(markerFile);
      // A marker transition while the lock is held means this snapshot did not observe one
      // generation. Do not guess which JSON/Markdown pair is authoritative.
      if (markerBefore !== markerAfter) {
        throw Object.assign(new Error('Baseline regeneration state changed during export.'), { code: 'FILE_LOCK_BUSY' });
      }
      const add = (name, buffer) => {
        snapshots.push({ relativePath: `${terrarium}/${name}`, size: buffer.length, buffer });
      };
      const currentFile = (name, filePath) => ({ relativePath: `${terrarium}/${name}`, filePath, size: fs.statSync(filePath).size });
      for (const name of RESIDENT_CARE_NAMES) {
        const relative = `care/${name}`, filePath = path.join(dir, relative);
        let stat;
        try { stat = fs.lstatSync(filePath); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
        // Match the generic walk's symlink exclusion, including the care directory.
        if (fs.lstatSync(path.dirname(filePath)).isSymbolicLink() || stat.isSymbolicLink()) continue;
        if (buffer) add(relative, readFile(filePath, notesDir));
        else snapshots.push(await stageBaseline(currentFile(relative, filePath)));
      }
      if (json !== null) {
        if (buffer) add('enclosure_baseline.json', json);
        else snapshots.push(await stageBaseline(currentFile('enclosure_baseline.json', jsonFile)));
        if (!markerBefore && !markerAfter && markdown !== null) {
          if (buffer) add('enclosure_baseline.txt', markdown);
          else snapshots.push(await stageBaseline(currentFile('enclosure_baseline.txt', markdownFile)));
        }
      } else {
        // Legacy Markdown-only archives remain readable and retain v1 behavior.
        if (!markerBefore && markdown !== null) {
          if (buffer) add('enclosure_baseline.txt', markdown);
          else snapshots.push(await stageBaseline(currentFile('enclosure_baseline.txt', markdownFile)));
        }
      }
      // The marker is operational state, not product data. Its presence is represented by the
      // authoritative JSON alone: importing that JSON must remain fail-closed until Markdown is
      // regenerated, without archiving a machine-local marker file.
    });
  }
  return [...ordinary, ...snapshots].sort((a, b) => a.relativePath.localeCompare(b.relativePath));
}

function waitForNextTurn() {
  return new Promise(resolve => setImmediate(resolve));
}

// Validates a candidate `generatedAt` archive-entry timestamp before createBackupArchiveToFile()
// creates any private scratch directory or does any staging work. The ZIP-writing library
// (compress-commons' dateToDos()) silently clamps out-of-range years into the DOS date format's
// representable bounds rather than throwing, and does not itself reject an Invalid Date (whose
// NaN fields would otherwise silently coerce into 0 through the DOS-encoding bitwise
// operations) -- so an invalid generatedAt would otherwise only ever surface as corrupted-but-
// non-throwing archive metadata deep inside the archiving phase, well after scratch files had
// already been staged. Returns the parsed Date so callers don't need to construct it twice.
function assertValidZipEntryDate(generatedAt) {
  const date = new Date(generatedAt);
  if (Number.isNaN(date.getTime())) {
    throw new Error(`Invalid backup export generatedAt value: ${JSON.stringify(generatedAt)} is not a valid date.`);
  }
  return date;
}

async function createBackupArchive({ notesDir, registry, generatedAt = new Date().toISOString(), onProgress } = {}) {
  const reportProgress = typeof onProgress === 'function' ? onProgress : () => {};
  const excludedRoots = [];
  reportProgress({ phase: 'scanning', filesProcessed: 0, filesTotal: 0, bytesProcessed: 0, bytesTotal: 0 });
  await waitForNextTurn();
  const files = await snapshotBaselineFiles(walkFiles(notesDir, { registry, excludedRoots }), notesDir, { buffer: true, registry });
  const bytesTotal = files.reduce((total, file) => total + file.size, 0);
  reportProgress({
    phase: 'hashing',
    filesProcessed: 0,
    filesTotal: files.length,
    bytesProcessed: 0,
    bytesTotal,
    currentItem: null,
    excludedRoots
  });
  await waitForNextTurn();
  let bytesProcessed = 0;
  const hashedFiles = [];
  for (const file of files) {
    const currentItem = archiveRelativePath(file);
    reportProgress({
      phase: 'hashing',
      filesProcessed: hashedFiles.length,
      filesTotal: files.length,
      bytesProcessed,
      bytesTotal,
      currentItem,
      excludedRoots
    });
    await waitForNextTurn();
    const content = backupContentForFile(file);
    if (!content) {
      reportProgress({
        phase: 'hashing',
        filesProcessed: hashedFiles.length + 1,
        filesTotal: files.length,
        bytesProcessed: bytesProcessed + file.size,
        bytesTotal,
        currentItem,
        excludedRoots
      });
      bytesProcessed += file.size;
      await waitForNextTurn();
      continue;
    }
    const hashedFile = { ...file, size: content.length, sha256: sha256Hex(content), buffer: content };
    hashedFiles.push(hashedFile);
    bytesProcessed += file.size;
    reportProgress({
      phase: 'hashing',
      filesProcessed: hashedFiles.length,
      filesTotal: files.length,
      bytesProcessed,
      bytesTotal,
      currentItem,
      excludedRoots
    });
    await waitForNextTurn();
  }
  reportProgress({
    phase: 'archiving',
    filesProcessed: hashedFiles.length,
    filesTotal: hashedFiles.length,
    bytesProcessed,
    bytesTotal,
    currentItem: BACKUP_MANIFEST_ENTRY,
    excludedRoots
  });
  await waitForNextTurn();
  const manifest = buildBackupManifest({ files: hashedFiles, registry, excludedRoots, generatedAt });
  const entries = [
    { name: BACKUP_MANIFEST_ENTRY, content: JSON.stringify(manifest, null, 2) },
    ...hashedFiles.map(file => ({ name: archiveRelativePath(file), buffer: file.buffer }))
  ];
  const archive = await createZipBuffer(entries);
  return { ...archive, manifest };
}

// Returns the readable a source file's bytes should be staged from for the file-backed export
// job path (createBackupArchiveToFile). An observation JSONL log is piped through the same
// bounded-memory candidate-row filter backupContentForFile() applies as a whole buffer
// (createObservationLineFilterTransform(), from ./backup-export-line-filter), so it is never
// held in memory as one Buffer even for an arbitrarily large file; every other file is streamed
// verbatim. The raw read stream and transform share a bidirectional lifecycle: a source error
// destroys the transform, while destroying the returned transform tears down the fd-owning source
// stream. That keeps a staging writer error from leaving an observation-log descriptor open.
// Source files are opened via openRegularFileReadStream() (below), which reopens with O_NOFOLLOW
// and fstat-verifies the resulting descriptor, closing the symlink/device-swap TOCTOU window
// between the directory walk's lstat-based symlink skip and this later read.
function sourceReadableForFile(file, notesDir) {
  const readStream = openRegularFileReadStream(file.filePath, notesDir);
  if (!isObservationLogPath(file.relativePath)) return readStream;
  const transform = createObservationLineFilterTransform();
  readStream.on('error', err => transform.destroy(err));
  transform.on('close', () => {
    if (!readStream.destroyed) readStream.destroy();
  });
  return readStream.pipe(transform);
}

function scratchFilePath(scratchDir, index) {
  return path.join(scratchDir, `${String(index).padStart(6, '0')}.part`);
}

async function stageBaselineSnapshot(scannedFiles, notesDir, scratchDir, registry) {
  let baselineIndex = 0;
  return snapshotBaselineFiles(scannedFiles, notesDir, {
    buffer: false,
    registry,
    stageBaseline: async file => {
      const scratchPath = path.join(scratchDir, `baseline-${String(baselineIndex++).padStart(6, '0')}.part`);
      const staged = await stageFileToScratch({ source: sourceReadableForFile(file, notesDir), scratchPath });
      return { ...file, size: staged.size, sha256: staged.sha256, scratchPath };
    }
  });
}

async function stageExportFiles(files, notesDir, scratchDir, reportProgress, bytesTotal) {
  const manifestFiles = [], archiveEntries = [];
  let bytesProcessed = 0;
  for (let index = 0; index < files.length; index += 1) {
    const file = files[index];
    const currentItem = archiveRelativePath(file);
    reportProgress({ phase: 'hashing', filesProcessed: manifestFiles.length, filesTotal: files.length, bytesProcessed, bytesTotal, currentItem });
    await waitForNextTurn();
    const staged = file.scratchPath ? file : await stageArchiveFile({ file, notesDir, scratchPath: scratchFilePath(scratchDir, index) });
    bytesProcessed += file.size;
    if (staged) {
      manifestFiles.push({ relativePath: staged.relativePath, size: staged.size, sha256: staged.sha256 });
      archiveEntries.push({ name: archiveRelativePath(file), filePath: staged.scratchPath });
    }
    reportProgress({ phase: 'hashing', filesProcessed: manifestFiles.length, filesTotal: files.length, bytesProcessed, bytesTotal, currentItem });
  }
  return { manifestFiles, archiveEntries, bytesProcessed };
}

// Reads `file` exactly once, staging its bytes (candidate-filtered, for an observation JSONL log)
// into a private, immutable scratch file via stageFileToScratch() -- closing the hash/archive
// TOCTOU window, since the eventual zip entry is later streamed from that scratch copy, never
// re-read from the (mutable) source path. Returns null, and removes the now-empty scratch file,
// when an observation log's filtered content has zero surviving lines (matching
// backupContentForFile()'s null-when-nothing-survives behavior); every other file is kept even
// if it happens to be genuinely empty.
async function stageArchiveFile({ file, notesDir, scratchPath }) {
  const staged = await stageFileToScratch({ source: sourceReadableForFile(file, notesDir), scratchPath });
  if (isObservationLogPath(file.relativePath) && staged.size === 0) {
    unlinkExportJobFile(scratchPath);
    return null;
  }
  return { relativePath: file.relativePath, size: staged.size, sha256: staged.sha256, scratchPath };
}

// Throws the combined outcome of a staging/write failure (`primaryErr`) and this call's own
// attempt to remove `scratchDir` afterward (`cleanupErr`, `null` when that removal succeeded).
// The combined error is annotated with `backupExportOwnedScratchDir = scratchDir` *only* when
// `cleanupErr` is non-null: that is the one condition under which this job both (a) genuinely
// owns scratchDir -- it only ever reaches this point after its own exclusive-create
// ensureExportScratchDir() call below already succeeded -- and (b) may have left it behind on
// disk, since the removal that was supposed to clean it up just failed. A caller (routes/backup.js)
// uses that annotation as the *only* signal authorizing it to ever retry deleting a scratch
// directory later; this keeps that authorization strictly scoped to directories this job created
// and failed to remove, never to a directory ensureExportScratchDir() refused to create in the
// first place (see below), and never to one this call already removed successfully.
function throwCombinedExportFailure(primaryErr, cleanupErr, scratchDir) {
  const combined = combineExportFailures(primaryErr, cleanupErr);
  if (cleanupErr) combined.backupExportOwnedScratchDir = scratchDir;
  throw combined;
}

// File-backed, bounded-memory sibling of createBackupArchive() for the export job queue
// (Project Blue Whale BW-01). Produces the exact same manifest, candidate-filtering, and
// exclusion semantics, but never assembles the whole archive -- or any single source file's full
// content -- in memory at once: every included file is staged into its own scratch file under
// `scratchDir` one at a time via stageArchiveFile(), and the finished zip is streamed straight to
// `destPath` (from those immutable scratch files, never from source) through an atomic
// temp-file-then-rename write handled by writeZipEntriesToFile(). Every zip entry (the manifest
// and every staged file) is dated `generatedAt`, so a source file's mtime never leaks into the
// archive. `scratchDir` is always removed, on both success and failure, before this function
// settles; any cleanup failure is combined with (never masks) a staging/write failure via
// throwCombinedExportFailure() above, which also annotates ownership of a scratch directory this
// call may have left behind. Returns { path, size, sha256, manifest } instead of a Buffer.
// Delegates to the selective v2 exporter, merging the caller-supplied (composed) ports over the
// default file-reader ports. Extracted so createBackupArchiveToFile stays under the complexity cap.
function delegateSelectiveArchive(args, activeSelection, ports) {
  return createSelectiveBackupArchiveToFile({
    ...args,
    selection: activeSelection,
    ports: {
      readRegularFileBuffer,
      openRegularFileReadStream,
      snapshotBaselineFiles,
      // Composed sensor-authority recovery ports are threaded through only when supplied. Absent
      // (the default-off baseline), the selective exporter behaves exactly as before, so the
      // reserved category stays unavailable and no snapshot provider is invoked.
      ...(ports && typeof ports === 'object' ? ports : {})
    }
  });
}

async function createBackupArchiveToFile({
  notesDir,
  registry,
  generatedAt = new Date().toISOString(),
  onProgress,
  tmpPath,
  destPath,
  scratchDir,
  selectionPlan = null,
  selection = null,
  ports = null
} = {}) {
  const activeSelection = selectionPlan !== null && selectionPlan !== undefined
    ? selectionPlan
    : (selection !== null && selection !== undefined ? selection : null);
  if (activeSelection !== null) {
    return delegateSelectiveArchive(
      { notesDir, registry, generatedAt, onProgress, tmpPath, destPath, scratchDir },
      activeSelection,
      ports
    );
  }

  // Validated before any other work (including the read-only scanning phase below) so a bad
  // generatedAt fails immediately and never causes a private scratch directory to be created.
  const entryDate = assertValidZipEntryDate(generatedAt);
  const reportProgress = typeof onProgress === 'function' ? onProgress : () => {};
  const excludedRoots = [];
  reportProgress({ phase: 'scanning', filesProcessed: 0, filesTotal: 0, bytesProcessed: 0, bytesTotal: 0 });
  await waitForNextTurn();
  const scannedFiles = walkFiles(notesDir, { registry, excludedRoots });
  const bytesTotal = scannedFiles.reduce((total, file) => total + file.size, 0);
  reportProgress({
    phase: 'hashing',
    filesProcessed: 0,
    filesTotal: scannedFiles.length,
    bytesProcessed: 0,
    bytesTotal,
    currentItem: null,
    excludedRoots
  });
  await waitForNextTurn();

  // ensureExportScratchDir() is deliberately left unguarded here: if it throws (most notably
  // EEXIST, when scratchDir is already occupied -- a pre-existing directory left over from
  // something else, or one an attacker planted at a predictable path), this job never actually
  // created, and therefore never owns, scratchDir. That raw, unannotated error propagates
  // straight to the caller so it is never mistaken for authorization to delete that path.
  ensureExportScratchDir(scratchDir);
  let files;
  try {
    files = await stageBaselineSnapshot(scannedFiles, notesDir, scratchDir, registry);
  } catch (err) {
    let cleanupErr = null;
    try { removeScratchDir(scratchDir); } catch (cleanup) { cleanupErr = cleanup; }
    throwCombinedExportFailure(err, cleanupErr, scratchDir);
  }
  let bytesProcessed = 0;
  let manifestFiles = [];
  let archiveEntries = [];
  let stagingErr = null;
  try {
    ({ manifestFiles, archiveEntries, bytesProcessed } = await stageExportFiles(files, notesDir, scratchDir, reportProgress, bytesTotal));
    archiveEntries.forEach(entry => { entry.date = entryDate; });
  } catch (err) {
    stagingErr = err;
  }

  if (stagingErr) {
    let cleanupErr = null;
    try {
      removeScratchDir(scratchDir);
    } catch (err) {
      cleanupErr = err;
    }
    throwCombinedExportFailure(stagingErr, cleanupErr, scratchDir);
  }

  reportProgress({
    phase: 'archiving',
    filesProcessed: manifestFiles.length,
    filesTotal: manifestFiles.length,
    bytesProcessed,
    bytesTotal,
    currentItem: BACKUP_MANIFEST_ENTRY,
    excludedRoots
  });
  await waitForNextTurn();
  const manifest = buildBackupManifest({ files: manifestFiles, registry, excludedRoots, generatedAt });
  const entries = [
    { name: BACKUP_MANIFEST_ENTRY, content: JSON.stringify(manifest, null, 2), date: entryDate },
    ...archiveEntries
  ];

  let written;
  let writeErr = null;
  try {
    written = await writeZipEntriesToFile({ createZipStream, entries, tmpPath, destPath });
  } catch (err) {
    writeErr = err;
  }
  let cleanupErr = null;
  try {
    removeScratchDir(scratchDir);
  } catch (err) {
    cleanupErr = err;
  }
  if (writeErr || cleanupErr) throwCombinedExportFailure(writeErr, cleanupErr, scratchDir);
  return { path: destPath, size: written.size, sha256: written.sha256, manifest };
}

module.exports = {
  BACKUP_MANIFEST_ENTRY,
  BACKUP_FORMAT_VERSION,
  BACKUP_EXPORT_SOURCE_UNSAFE_CODE,
  posixPath,
  terrariumById,
  registryRootNames,
  isReservedOperationalRootName,
  capabilityEnabled,
  includeNotesRelativePath,
  rootExclusionReason,
  walkFiles,
  buildBackupManifest,
  archiveRelativePath,
  isObservationLogPath,
  backupContentForFile,
  createBackupArchive,
  createBackupArchiveToFile,
  snapshotBaselineFiles
};
