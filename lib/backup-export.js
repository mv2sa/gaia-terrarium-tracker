'use strict';

const fs = require('fs');
const path = require('path');
const { withFileMutationLock } = require('./fs-mutation-lock');
const { isAuthProtectedPath } = require('./auth-data-protection');
const { operationalDataPathReason } = require('./source-ownership');
const { createBufferedBackupArchive } = require('./backup-buffered-adapter');
const { fullSelectionRequest } = require('./backup-v2-selection');
const {
  isReservedOperationalRootName,
  rootExclusionReason: pathPolicyRootExclusionReason
} = require('./backup-path-policy');
const { readRegularFileBuffer, openRegularFileReadStream } = require('./backup-observation-snapshot');
const { createSelectiveBackupArchiveToFile } = require('./backup-selective-export');
const { prepareEncryption, projectEncryptionFailure, checkExportSignal, assertEncryptedExportPaths } = require('./backup-encrypted-zip');
const { shouldKeepObservationLine } = require('./backup-export-line-filter');
const { RESIDENT_CARE_NAMES, residentCareTerrarium } = require('./resident-care-backup');

const BACKUP_MANIFEST_ENTRY = 'backup-manifest.json';
// Historical reader/metadata compatibility, not a selector for current archive writes.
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
  // Frozen V1 characterization helper. Current archive APIs never call this normalizer:
  // the selective V2 engine preserves retained bytes through candidate-filter-v2 instead.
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

async function createBackupArchive(options = {}) {
  return createBufferedBackupArchive(options, createBackupArchiveToFile);
}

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
  ports = null,
  encryption,
  signal
} = {}) {
  const activeSelection = selectionPlan !== null && selectionPlan !== undefined
    ? selectionPlan
    : (selection !== null && selection !== undefined ? selection : null);
  const resolved = activeSelection === null ? fullSelectionRequest(registry) : { ok: true, selection: activeSelection };
  if (!resolved.ok) {
    throw Object.assign(new Error('Invalid backup selection request.'), { code: resolved.code });
  }
  const encrypted = prepareEncryption(encryption, signal);
  const check = () => { checkExportSignal(signal); if (ports && ports.check) ports.check(); };
  const activePorts = signal ? { ...ports, signal, check } : ports;
  try {
    if (encrypted) assertEncryptedExportPaths({ notesDir, tmpPath, destPath, scratchDir });
    const result = await delegateSelectiveArchive(
      { notesDir, registry, generatedAt, onProgress, tmpPath, destPath, scratchDir, encrypted, signal },
      resolved.selection,
      activePorts
    );
    if (encrypted) result.encryption = encrypted.mode;
    return result;
  } catch (error) {
    if (encrypted) throw projectEncryptionFailure(error);
    throw error;
  } finally { if (encrypted) encrypted.release(); }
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
