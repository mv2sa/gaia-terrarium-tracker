'use strict';

const { createObservationLogStore } = require('./observation-log-store');
const { observeRestoreRename } = require('./restore-job/publication-progress');
const { sha256Hex } = require('./archive-helper');
const { createAtomicBaselinePersistence } = require('./occupancy-persistence');
const { canonicalizeBaseline } = require('./legacy-baseline-classifier');
const { bioactiveState } = require('./bioactive');
const { residentCareTerrarium, careSnapshots, assertCarePreimages, validateCareRestorePlan } = require('./resident-care-backup');
const { readSelectiveArchivedRegistry } = require('./restore-selective-registry');
const { readRestoreEntryBuffer } = require('./restore-archive-source');
const { isEncryptedRestoreDataset } = require('./restore-encrypted-dataset');
const { checkDatasetSignal } = require('./restore-encrypted-dataset-io');
const { getAtomicStreamCleanup } = require('./atomic-write');
const { comparePreparedEntryToTarget } = require('./restore-stream-comparison');
const { correctRestorePaths } = require('./restore-job/legacy-corrections');
const { requiresRestoreBaseline } = require('./restore-job/zone-policy');
const { reviewTargets, isLedger, verifyExistingLedger, publishReviewedFile, settlePublishedLedger, inspectTarget,
  requiresMarkdownPreimage, targetSnapshotSync } = require('./restore-job/target-review');

const OBSERVATION_FILE_RE = /^\d{4}-\d{2}-\d{2}-observations\.jsonl$/;
const OBSERVATION_PATH_RE = /^notes\/[^/.][^/]*\/observations\/\d{4}-\d{2}-\d{2}-observations\.jsonl$/;

function isObservationPath(manifestPath) {
  return OBSERVATION_PATH_RE.test(String(manifestPath).replace(/\\/g, '/'));
}

// Restore-apply domain logic shared by the synchronous `/api/backup/restore/apply` endpoint and
// the Project Blue Whale BW-02 job-based `/api/backup/restore/jobs/:id/apply` endpoint
// (`routes/backup.js`). Extracted so both entry points share exactly one registry-merge,
// legacy-path-correction, file-write, and restore-audit implementation -- per
// `.github/instructions/backend.instructions.md` ("Move helpers rather than copying them. Live
// requests, scheduled work, catch-up, and backfills must share one implementation."), the same
// rule that already governs export's live/scheduled/catch-up paths.
//
// `buffer` throughout this module (matching lib/restore-preview.js's own naming) may be either an
// in-memory Buffer (the legacy endpoint's independently-uploaded archive) or a file path string
// pointing at an immutable staged upload (the BW-02 job endpoint's one-time upload) -- both are
// accepted transparently by lib/archive-helper.js's zip reader, so this module never needs to care
// which one it was given.

// Parses the optional `legacyPathRewrites` request field (JSON array, or a JSON-encoded string
// for a multipart form field) shared by the legacy sync apply endpoint and the BW-02 job preview
// endpoint. Pure/request-shape-only, so it needs no injected collaborator and can be a plain
// export rather than living inside createRestoreApplyEngine().
function restoreLegacyPathRewritesFromRequest(req) {
  const raw = req.body?.legacyPathRewrites;
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    return JSON.parse(raw);
  }
  return [];
}

function collectBaselineGroups(writes) {
  const baselineGroups = new Map();
  for (const file of writes) {
    const normalized = String(file.path).replace(/\\/g, '/');
    const match = normalized.match(/^notes\/([^/]+)\/enclosure_baseline\.(?:json|txt(?:\.regeneration-required)?)$/);
    if (match) {
      if (!baselineGroups.has(match[1])) baselineGroups.set(match[1], []);
      baselineGroups.get(match[1]).push(file);
    }
  }
  return baselineGroups;
}

function orderRestoreWrites(writes, baselineGroups) {
  const orderedWrites = [];
  const emittedGroups = new Set();
  for (const file of writes) {
    const normalized = String(file.path).replace(/\\/g, '/');
    const match = normalized.match(/^notes\/([^/]+)\/enclosure_baseline\.(?:json|txt(?:\.regeneration-required)?)$/);
    if (!match) orderedWrites.push(file);
    else if (!emittedGroups.has(match[1])) {
      emittedGroups.add(match[1]);
      orderedWrites.push(baselineGroups.get(match[1])[0]);
    }
  }
  return orderedWrites;
}

function requiresLegacyPathCorrections(manifestPath, rewrites) {
  return !residentCareTerrarium(manifestPath) && Array.isArray(rewrites) && rewrites.length > 0 &&
    /\.(?:json|jsonl)$/i.test(manifestPath);
}

function canStreamPreparedRestoreFile(manifestPath, rewrites) {
  const normalized = String(manifestPath).replace(/\\/g, '/');
  const isRegistry = normalized === 'notes/terrariums.json';
  const isBaseline = /^notes\/[^/]+\/enclosure_baseline\.(?:json|txt(?:\.regeneration-required)?)$/.test(normalized);
  return !isRegistry && !isBaseline && !residentCareTerrarium(manifestPath) &&
    !requiresLegacyPathCorrections(manifestPath, rewrites);
}

function createRestoreApplyEngine({
  readZipEntryBuffer: plainReadZipEntryBuffer,
  correctLegacyJsonPaths,
  getRegistryTerrariums,
  isValidTrendDate,
  getLocalDateStr,
  RestorePreviewError,
  fileTargetPath,
  assertNoSymlinkPathComponents,
  assertNotAuthProtectedPath,
  writeFileAtomic,
  writeFileAtomicFromStream,
  fs,
  path,
  baselinePersistence,
  generateBaselineMarkdown,
  installationTimezone = 'Etc/UTC',
  authorityRestoreEnabled = false,
  lifecycleRestoreHooks = null
}) {
  const readZipEntryBuffer = (source, name, options) => readRestoreEntryBuffer(source, name, options, plainReadZipEntryBuffer);
  const persistBaseline = baselinePersistence || createAtomicBaselinePersistence({ fs });
  const reviewRestoreTargets = (notesDir, preview, manifest) =>
    reviewTargets({ fs, notesDir, preview, manifest, fileTargetPath, assertNoSymlinkPathComponents });
  const joinPath = typeof path.join === 'function' ? path.join : (...parts) => parts.join('/');
  async function preflightRestoreLifecycle({ terrariumIds = [], restoredEpochs = {} } = {}) {
    if (!lifecycleRestoreHooks?.preflightRestore) return null;
    return lifecycleRestoreHooks.preflightRestore({ terrariumIds: [...new Set(terrariumIds)], restoredEpochs });
  }
  async function applyRestoreLifecycle({ terrariumIds = [], restoredEpochs = {}, context = null, incomingTerrariums = [], lockHeld = new Set(), assertBaselineLocksOwned } = {}) {
    if (!lifecycleRestoreHooks?.applyRestore) return null;
    return lifecycleRestoreHooks.applyRestore({ terrariumIds: [...new Set(terrariumIds)], restoredEpochs, context, incomingTerrariums, baselineLocksHeld: lockHeld, assertBaselineLocksOwned });
  }
  async function prepareRestoreLifecycle({ terrariumIds = [], restoredEpochs = {}, incomingTerrariums = [], preparedPlan = null, registryPlan = null, expectedRegistry = null, lockHeld = new Set(), assertBaselineLocksOwned, registryRestoreBinding } = {}) {
    if (!lifecycleRestoreHooks?.prepareRestore) return null;
    return lifecycleRestoreHooks.prepareRestore({ terrariumIds: [...new Set(terrariumIds)], restoredEpochs, incomingTerrariums, preparedPlan, registryPlan, expectedRegistry, baselineLocksHeld: lockHeld, assertBaselineLocksOwned, ...(registryRestoreBinding === undefined ? {} : { registryRestoreBinding }) });
  }
  function inspectRegistryRestoreRepairIntents(options = {}) {
    if (typeof lifecycleRestoreHooks?.inspectRegistryRestoreRepairIntents === 'function') {
      return lifecycleRestoreHooks.inspectRegistryRestoreRepairIntents(options);
    }
    if (options.registryRestoreBinding !== undefined) {
      throw Object.assign(new Error('Restore registry publication proof is required.'), { code: 'RESTORE_REGISTRY_PROOF_REQUIRED' });
    }
    return null;
  }
  async function finalizeRestoreLifecycle({ terrariumIds = [], restoredEpochs = {}, incomingTerrariums = [], registryPlan = null, expectedRegistry = null, lockHeld = new Set(), verifyRegistry, assertBaselineLocksOwned, verifyRegistryRestoreReceipt, registryRestoreCleanup } = {}) {
    if (!lifecycleRestoreHooks?.finalizeRestore) return null;
    return lifecycleRestoreHooks.finalizeRestore({ terrariumIds: [...new Set(terrariumIds)], restoredEpochs, incomingTerrariums, registryPlan, expectedRegistry, baselineLocksHeld: lockHeld, verifyRegistry, assertBaselineLocksOwned, ...(verifyRegistryRestoreReceipt === undefined ? {} : { verifyRegistryRestoreReceipt }), ...(registryRestoreCleanup === undefined ? {} : { registryRestoreCleanup }) });
  }
  async function markRestorePublicationCompleted({ terrariumIds = [], incomingTerrariums = [], lockHeld = new Set(), expectedRegistry = null, assertBaselineLocksOwned, verifyRegistryRestoreReceipt } = {}) {
    if (!lifecycleRestoreHooks?.markRestorePublicationCompleted) return null;
    return lifecycleRestoreHooks.markRestorePublicationCompleted({ terrariumIds: [...new Set(terrariumIds)], incomingTerrariums, expectedRegistry, baselineLocksHeld: lockHeld, assertBaselineLocksOwned, ...(verifyRegistryRestoreReceipt === undefined ? {} : { verifyRegistryRestoreReceipt }) });
  }
  async function abandonRestoreLifecycle({ terrariumIds = [], incomingTerrariums = [], lockHeld = new Set() } = {}) {
    if (!lifecycleRestoreHooks?.abandonRestore) return null;
    return lifecycleRestoreHooks.abandonRestore({ terrariumIds: [...new Set(terrariumIds)], incomingTerrariums, baselineLocksHeld: lockHeld });
  }
  async function withRestoreLocks(options, callback) {
    if (!lifecycleRestoreHooks?.withRestoreLocks) return callback({ baselineLocksHeld: new Set() });
    return lifecycleRestoreHooks.withRestoreLocks(options, callback);
  }
  async function withRegistryRestoreAbortLocks(options, callback) {
    if (typeof lifecycleRestoreHooks?.withRegistryRestoreAbortLocks !== 'function') {
      throw Object.assign(new Error('Restore abort proof is required.'), { code: 'RESTORE_REGISTRY_PROOF_REQUIRED', status: 409 });
    }
    return lifecycleRestoreHooks.withRegistryRestoreAbortLocks(options, callback);
  }
  async function withOrderedRestoreApplyLocks(options, callback, publishDla) {
    const { signal, ...lockOptions } = options;
    const prepare = async () => {
      checkDatasetSignal(signal);
      if (publishDla) await publishDla();
      checkDatasetSignal(signal);
    };
    if (lifecycleRestoreHooks == null) {
      await prepare();
      return callback({ baselineLocksHeld: new Set() });
    }
    if (typeof lifecycleRestoreHooks.withOrderedRestoreApplyLocks === 'function') {
      const requireBaselineLeaseFence = Boolean(publishDla);
      return lifecycleRestoreHooks.withOrderedRestoreApplyLocks({ ...lockOptions, requireBaselineLeaseFence }, context => {
        if (requireBaselineLeaseFence && typeof context?.assertBaselineLocksOwned !== 'function') {
          throw Object.assign(new Error('Restore baseline lock ownership was lost.'), { code: 'RESTORE_BASELINE_LOCK_LOST' });
        }
        return callback(context);
      }, prepare);
    }
    if (publishDla) throw Object.assign(new Error('Ordered DLA restore is unavailable.'), { code: 'RESTORE_DLA_ORDERING_REQUIRED' });
    await prepare();
    return withRestoreLocks(lockOptions, callback);
  }
  function mergeRegistryForRestore(existingRegistry, incomingTerrariums, mode, incomingDefaultTerrarium) {
    const currentTerrariums = getRegistryTerrariums(existingRegistry);
    const byId = new Map(currentTerrariums.map(terrarium => [terrarium.id, terrarium]));
    const created = [];
    const updated = [];
    for (const incoming of incomingTerrariums.filter(t => t && t.id)) {
      const existing = byId.get(incoming.id);
      if (!existing) {
        byId.set(incoming.id, incoming);
        created.push(incoming.id);
        continue;
      }
      if (mode === 'overwrite') {
        if ((existing.role || 'animal') !== (incoming.role || 'animal')) {
          const err = new RestorePreviewError(`Restore role conflict for terrarium "${incoming.id}".`, 'RESTORE_ROLE_CONFLICT');
          err.status = 409;
          throw err;
        }
        byId.set(incoming.id, { ...existing, ...incoming });
        updated.push(incoming.id);
      }
    }
    const terrariums = [...byId.values()];
    return {
      registry: {
        ...existingRegistry,
        default_terrarium: existingRegistry.default_terrarium ||
          (incomingDefaultTerrarium && terrariums.some(t => t.id === incomingDefaultTerrarium) ? incomingDefaultTerrarium : null) ||
          terrariums.find(t => t.role !== 'reference')?.id ||
          terrariums[0]?.id ||
          null,
        terrariums
      },
      created,
      updated
    };
  }

  async function restoreRegistryFromArchive(buffer, manifest, { logger = console } = {}) {
    if (manifest.version === 2 && manifest.archive_scope === 'selective') {
      return readSelectiveArchivedRegistry(buffer, manifest);
    }
    const manifestTerrariums = Array.isArray(manifest.terrariums) ? manifest.terrariums : [];
    const manifestIds = new Set(manifestTerrariums.map(item => item && item.id).filter(Boolean));
    const hasRegistryFile = Array.isArray(manifest.files) && manifest.files.some(file => file && file.path === 'notes/terrariums.json');
    if (!hasRegistryFile) return { terrariums: manifestTerrariums };
    try {
      const raw = await readZipEntryBuffer(buffer, 'notes/terrariums.json');
      const registry = JSON.parse(raw.toString('utf8'));
      const fullTerrariums = getRegistryTerrariums(registry).filter(item => item && manifestIds.has(item.id));
      if (!fullTerrariums.length) return { terrariums: manifestTerrariums };
      return {
        default_terrarium: typeof registry.default_terrarium === 'string' && manifestIds.has(registry.default_terrarium)
          ? registry.default_terrarium
          : manifest.default_terrarium,
        terrariums: fullTerrariums
      };
    } catch (err) {
      logger.error('[backup/restore/apply] Failed to read archived terrariums.json metadata:', err.message);
      return { terrariums: manifestTerrariums };
    }
  }

  function createRestoreAudit(incomingTerrariums) {
    return {
      terrarium_count: incomingTerrariums.filter(item => item && item.id).length,
      observation_count: 0,
      report_count: 0,
      uploaded_image_count: 0,
      sensor_history_day_count: 0,
      earliest_restored_date: null,
      latest_restored_date: null,
      latest_data_date: null,
      view_latest_data_date: null
    };
  }

  function addRestoreAuditDate(audit, dateStr) {
    if (!audit || !isValidTrendDate(dateStr)) return;
    if (!audit.earliest_restored_date || dateStr < audit.earliest_restored_date) audit.earliest_restored_date = dateStr;
    if (!audit.latest_restored_date || dateStr > audit.latest_restored_date) {
      audit.latest_restored_date = dateStr;
      audit.latest_data_date = dateStr;
    }
  }

  function restoreAuditDateFromPath(manifestPath) {
    const uploaded = String(manifestPath).match(/(?:^|\/)uploaded_(\d{4}-\d{2}-\d{2})(?:T|[_-]|\.)/);
    if (uploaded && isValidTrendDate(uploaded[1])) return uploaded[1];
    const match = String(manifestPath).match(/(?:^|\/)(\d{4}-\d{2}-\d{2})(?:-|\.|\/)/);
    if (match && isValidTrendDate(match[1])) return match[1];
    const monthly = String(manifestPath).match(/(?:^|\/)(\d{4}-\d{2})-monthly-report\.json$/);
    if (monthly && isValidTrendDate(`${monthly[1]}-01`)) return `${monthly[1]}-01`;
    const quarterly = String(manifestPath).match(/(?:^|\/)(\d{4})-Q([1-4])-quarterly-report\.json$/);
    if (quarterly) {
      const month = String((Number(quarterly[2]) - 1) * 3 + 1).padStart(2, '0');
      const date = `${quarterly[1]}-${month}-01`;
      /* istanbul ignore else -- the quarterly regex only ever captures a 4-digit year and a 1-4
         quarter digit, which always maps to a valid YYYY-MM-01 shape; this check can't fail. */
      if (isValidTrendDate(date)) return date;
    }
    const yearly = String(manifestPath).match(/(?:^|\/)(\d{4})-yearly-report\.json$/);
    if (yearly && isValidTrendDate(`${yearly[1]}-01-01`)) return `${yearly[1]}-01-01`;
    return null;
  }

  function recordRestoreAuditFile(audit, manifestPath, buffer) {
    /* istanbul ignore next -- restore apply always creates an audit object before recording files. */
    if (!audit) return;
    const pathValue = String(manifestPath);
    const normalized = pathValue.replace(/\\/g, '/');
    if (/^notes\/[^/]+\/observations\/\d{4}-\d{2}-\d{2}-observations\.jsonl$/.test(normalized)) {
      audit.observation_count += buffer.toString('utf8').split('\n').filter(line => line.trim()).length;
      addRestoreAuditDate(audit, restoreAuditDateFromPath(normalized));
    } else if (/^notes\/[^/]+\/observations\/.+-report\.json$/.test(normalized)) {
      audit.report_count += 1;
      addRestoreAuditDate(audit, restoreAuditDateFromPath(normalized));
    } else if (/^notes\/[^/]+\/photos\/[^/]+$/i.test(normalized)) {
      audit.uploaded_image_count += 1;
      addRestoreAuditDate(audit, restoreAuditDateFromPath(normalized));
    } else if (/^notes\/[^/]+\/sensors\/\d{4}-\d{2}-\d{2}-sensors\.jsonl$/.test(normalized)) {
      audit.sensor_history_day_count += 1;
      addRestoreAuditDate(audit, restoreAuditDateFromPath(normalized));
    }
  }

  function finalizeRestoreAudit(audit) {
    /* istanbul ignore next -- restore apply always creates an audit object before finalizing. */
    if (!audit) return audit;
    const today = getLocalDateStr();
    if (audit.latest_data_date && audit.latest_data_date < today) {
      audit.view_latest_data_date = audit.latest_data_date;
    }
    return audit;
  }

  function applyLegacyPathCorrectionsToBuffer(buffer, manifestPath, rewrites) {
    // Exact evidence/config bytes, including malformed UTF-8, are never path-normalized.
    if (!requiresLegacyPathCorrections(manifestPath, rewrites)) return { buffer, corrections: [] };
    return correctRestorePaths(buffer, manifestPath, rewrites, correctLegacyJsonPaths);
  }

  async function preparedRestoreFile({ buffer, notesDir, manifestPath, legacyPathRewrites }) {
    const targetPath = fileTargetPath(notesDir, manifestPath);
    assertNoSymlinkPathComponents(notesDir, targetPath);
    assertNotAuthProtectedPath(notesDir, targetPath);
    const corrected = applyLegacyPathCorrectionsToBuffer(
      await readZipEntryBuffer(buffer, manifestPath),
      manifestPath,
      legacyPathRewrites
    );
    corrected.targetPath = targetPath;
    return corrected;
  }

  async function restoredFileMatches({ buffer, notesDir, manifestPath, legacyPathRewrites, preparedBuffer, preparedEntry, runAtomicWrite, strictTarget = false, allowObservationAppend = false }) {
    if (preparedEntry && typeof preparedEntry.openReadStream === 'function') {
      const canonicalTarget = strictTarget ? fileTargetPath(notesDir, manifestPath) : null;
      const targetPath = preparedEntry.targetPath || canonicalTarget || fileTargetPath(notesDir, manifestPath);
      const compare = async () => {
        if (strictTarget) {
          if (targetPath !== canonicalTarget) return false;
          assertNoSymlinkPathComponents(notesDir, canonicalTarget);
          assertNotAuthProtectedPath(notesDir, canonicalTarget);
        }
        const matches = await comparePreparedEntryToTarget({
          fs, targetPath, preparedEntry,
          allowObservationAppend: strictTarget && allowObservationAppend && isObservationPath(manifestPath)
        });
        if (strictTarget && matches) {
          assertNoSymlinkPathComponents(notesDir, canonicalTarget);
          assertNotAuthProtectedPath(notesDir, canonicalTarget);
        }
        return matches;
      };
      return typeof runAtomicWrite === 'function' ? runAtomicWrite(compare) : compare();
    }

    const prepared = preparedBuffer === undefined
      ? await preparedRestoreFile({ buffer, notesDir, manifestPath, legacyPathRewrites })
      : { targetPath: fileTargetPath(notesDir, manifestPath), buffer: preparedBuffer };
    const { targetPath, buffer: restoredBuffer } = prepared;
    let existingBuffer;
    try {
      if (strictTarget) {
        const canonicalTarget = fileTargetPath(notesDir, manifestPath);
        if (targetPath !== canonicalTarget) return false;
        assertNoSymlinkPathComponents(notesDir, canonicalTarget);
        assertNotAuthProtectedPath(notesDir, canonicalTarget);
        const noFollow = fs.constants?.O_NOFOLLOW;
        if (!Number.isInteger(noFollow) || !noFollow) {
          throw Object.assign(new Error('Safe restore target read is unavailable.'), { code: 'RESTORE_DATASET_IO_FAILED' });
        }
        const append = allowObservationAppend && isObservationPath(manifestPath);
        const checked = await inspectTarget(fs, canonicalTarget, { size: restoredBuffer.length, sha256: sha256Hex(restoredBuffer) });
        assertNoSymlinkPathComponents(notesDir, canonicalTarget);
        return checked.ledger === 'identical' || (append && checked.ledger === 'local_append');
      } else existingBuffer = fs.readFileSync(targetPath);
    } catch (err) {
      if (err && (err.code === 'ENOENT' || (strictTarget && ['ELOOP', 'EACCES', 'EPERM'].includes(err.code)))) return false;
      throw err;
    }
    return existingBuffer.equals(restoredBuffer);
  }

  // Compare-and-swap gate for an observation-log restore. Returns a `revalidate(current)` predicate for
  // observationLog.replaceObservationFile: it permits the replace ONLY when the file still holds the
  // exact bytes the restore plan was authorized against (`baseline` existence+sha256), or already holds
  // the exact bytes we are about to write (idempotent resume / crash-after-replace-before-checkpoint).
  // Any other state means a concurrent live/Python append landed after the plan was captured, so the
  // predicate returns false and the append is preserved instead of being overwritten.
  function observationRevalidator(baseline, preparedBuffer) {
    return current => {
      if (current && current.equals(preparedBuffer)) return true;
      if (!baseline) return false; // fail closed: an observation target must carry a captured baseline
      if (!baseline.exists) return current === null;
      return current !== null && sha256Hex(current) === baseline.sha256;
    };
  }

  async function preflightBaselineGroups({
    baselineGroups, buffer, notesDir, legacyPathRewrites, preparedPlan, validatedBaselineJson, checkMarkdown, keptBaselinePaths
  }) {
    for (const [terrarium, group] of baselineGroups) {
      const json = group.find(file => String(file.path).replace(/\\/g, '/').endsWith('enclosure_baseline.json'));
      if (json) {
        const prepared = preparedPlan?.entries?.[json.path] || await preparedRestoreFile({ buffer, notesDir, manifestPath: json.path, legacyPathRewrites });
        let value;
        try { value = JSON.parse(prepared.buffer.toString('utf8')); }
        catch (_) { throw Object.assign(new Error('Baseline JSON is malformed.'), { code: 'BASELINE_MALFORMED' }); }
        if (value && !bioactiveState(value).valid) throw Object.assign(new Error('Baseline Bioactive must be a boolean.'), { code: 'BASELINE_BIOACTIVE_INVALID', status: 400 });
        validatedBaselineJson.set(json.path, prepared);
      }
      // Preflight every legacy Markdown-only baseline before touching any unrelated destination.
      // This keeps sync and resumable job applies fail-closed with RESTORE_CONFLICT rather than
      // allowing an earlier ordinary file write to leak through the conflict.
      const markdown = group.find(file => file.path.endsWith('enclosure_baseline.txt'));
      if (markdown && !group.some(file => file.path.endsWith('.regeneration-required'))) checkMarkdown(markdown.path);
      if (!json && markdown && !keptBaselinePaths.has(markdown.path.replace(/\.txt$/, '.json'))) {
        const existingJson = joinPath(notesDir, terrarium, 'enclosure_baseline.json');
        if (typeof fs.existsSync === 'function' && fs.existsSync(existingJson)) {
          throw Object.assign(new Error(`Restore conflict: Markdown-only baseline for ${terrarium} cannot replace existing JSON.`), {
            code: 'RESTORE_CONFLICT', status: 409, fileConflicts: group.filter(file => String(file.path).endsWith('enclosure_baseline.txt')).map(file => file.path),
            filesWritten: [], legacyPathCorrections: []
          });
        }
      }
    }
  }

  async function writeBaselineGroup({
    terrarium, group, buffer, notesDir, legacyPathRewrites, preparedPlan,
    validatedBaselineJson, resumedBaselinePaths, absentBaselinePaths,
    baselineJsonSnapshots, checkpointedBaselinePaths, baselineLocksHeld,
    filesWritten, legacyPathCorrections, audit, onFileWritten, assertBaselineLocksOwned, checkMarkdown, keptBaselinePaths
  }) {
    const prepared = [];
    for (const sibling of group) {
      // An authority planner is the sole source of baseline bytes once enabled.  In
      // particular, do not re-read archive siblings here: that would write legacy JSON and
      // archived Markdown after preflight canonicalized/regenerated them.
      const planned = preparedPlan?.entries?.[sibling.path];
      if (authorityRestoreEnabled && !planned) {
        throw Object.assign(new Error(`Missing prepared authority baseline entry for ${sibling.path}.`), { code: 'BASELINE_PLAN_MISSING' });
      }
      const corrected = authorityRestoreEnabled ? planned : planned || validatedBaselineJson.get(sibling.path) || await preparedRestoreFile({
        buffer, notesDir, manifestPath: sibling.path, legacyPathRewrites
      });
      prepared.push({ file: sibling, corrected });
    }
    // Baseline siblings are one generation: marker -> authoritative JSON -> derived Markdown.
    // A JSON-only archive leaves the marker behind, making the missing Markdown explicit.
    const json = prepared.find(item => item.file.path.endsWith('enclosure_baseline.json'));
    const markdownCandidate = prepared.find(item => item.file.path.endsWith('enclosure_baseline.txt'));
    const marker = prepared.find(item => item.file.path.endsWith('.regeneration-required'));
    // A marker is proof that derived Markdown is not trustworthy. Keep it active and do not
    // allow stale Markdown from the archive to clear it.
    const markdown = marker ? undefined : markdownCandidate;
    const jsonResumed = resumedBaselinePaths.has(json?.file.path);
    const jsonWritten = checkpointedBaselinePaths.has(json?.file.path);
    if ((!json || jsonWritten) && (!markdown || checkpointedBaselinePaths.has(markdown.file.path))) return;
    const jsonExpectedAbsent = absentBaselinePaths.has(json?.file.path);
    const jsonPreviewedAbsent = json?.file.action === 'write';
    // A matching Room Reference JSON stays outside the publication set. Its
    // reviewed digest still authorizes only the missing Markdown sibling.
    const keptJson = !json && markdown && keptBaselinePaths.has(markdown.file.path.replace(/\.txt$/, '.json'));
    const previewSnapshot = baselineJsonSnapshots?.[keptJson ? markdown.file.path.replace(/\.txt$/, '.json') : json?.file.path];
    const jsonPath = joinPath(notesDir, terrarium, 'enclosure_baseline.json');
    const markerPath = `${joinPath(notesDir, terrarium, 'enclosure_baseline.txt')}.regeneration-required`;
    const mark = item => {
      filesWritten.push(item.file.path);
      recordRestoreAuditFile(audit, item.file.path, item.corrected.buffer);
      legacyPathCorrections.push(...item.corrected.corrections);
      if (!checkpointedBaselinePaths.has(item.file.path) && typeof onFileWritten === 'function') onFileWritten(item.file.path);
    };
    if (!json && !markdown) return;
    try {
      // Durable job applies must use only the snapshot persisted with the job before the first
      // write.  The apply-time preview is intentionally not an authorization source: falling back
      // to its snapshot would silently absorb changes made while the job was interrupted.
      assertBaselineLocksOwned?.();
      persistBaseline({
        jsonFile: jsonPath,
        markdownFile: marker ? markerPath.replace('.regeneration-required', '') : joinPath(notesDir, terrarium, 'enclosure_baseline.txt'),
        jsonContent: json?.corrected.buffer,
        markdown: markdown?.corrected.buffer,
        expectedJson: jsonResumed ? json.corrected.buffer : (previewSnapshot || ((jsonExpectedAbsent || jsonPreviewedAbsent) ? null : undefined)),
        // The JSON checkpoint was verified under this lock. Complete only
        // its pending derived sibling, retaining the existing JSON inode.
        legacyMarkdownOnly: Boolean(markdown && (!json || jsonWritten)),
        lockHeld: baselineLocksHeld.has(terrarium),
        beforeWrite: ({ jsonExists }) => {
          assertBaselineLocksOwned?.();
          if (markdown) checkMarkdown(markdown.file.path);
          if (markdown && !json && jsonExists && !keptJson) {
            throw Object.assign(new Error(`Restore conflict: Markdown-only baseline for ${terrarium} cannot replace existing JSON.`), {
              code: 'RESTORE_CONFLICT', status: 409, fileConflicts: [markdown.file.path], filesWritten: [...filesWritten],
              legacyPathCorrections: [...legacyPathCorrections]
            });
          }
        }
      });
    } catch (error) {
      if (json && error.authoritativeCommitted === true) mark(json);
      if (error.code === 'BASELINE_EPOCH_CONFLICT') {
        error.code = 'RESTORE_CONFLICT'; error.status = 409;
        error.fileConflicts = [json?.file.path].filter(Boolean);
        error.filesWritten = [...filesWritten]; error.legacyPathCorrections = [...legacyPathCorrections];
      }
      throw error;
    }
    if (json) mark(json);
    if (markdown) mark(markdown);
  }

  // Writes every accepted file for a restore apply, one at a time, from the (buffer- or
  // path-backed) archive. `onFileWritten(manifestPath)` -- optional -- is called synchronously
  // right after each file's write+audit bookkeeping lands, giving a caller (the BW-02 job apply
  // handler) a checkpoint to flush its durable journal so an interrupted apply can report/resume
  // exactly which files already landed rather than only "started" vs "finished". The job verifies
  // checkpoints before selecting pending writes; never blindly replay a checkpointed overwrite.
  //
  // `observationBaselines` (optional manifestPath -> {exists,sha256}) lets the resumable BW-02 job
  // supply the baseline it PERSISTED before the first write, so every resume re-validates against the
  // originally-authorized state rather than a freshly-recomputed one (which would silently absorb a
  // concurrent append). When omitted (synchronous one-shot apply) each file's own `observation_baseline`
  // from the apply-time preview is used. A detected concurrent change throws a typed RESTORE_CONFLICT
  // fail-stop: no further files are written and the conflicting append is left intact on disk.
  async function writeRestoreFiles({ buffer, notesDir, writes, legacyPathRewrites, audit, onFileWritten, onFileVisible, onOrdinaryWriteRefused, observationBaselines,
    baselineJsonSnapshots, targetSnapshots, keptBaselinePaths = new Set(), careFileSnapshots = careSnapshots(writes), resumedBaselinePaths: resumedPaths = new Set(),
    absentBaselinePaths = new Set(), checkpointedBaselinePaths = new Set(), preparedPlan, baselineLocksHeld = new Set(),
    signal, runAtomicWrite, assertBaselineLocksOwned, observationWritesFirst = false, ledgerCleanup }) {
    validateCarePreimages({ notesDir, writes, careFileSnapshots, baselineLocksHeld, resumedPaths: checkpointedBaselinePaths, preparedPlan });
    await validateCareRestorePlan({ fs, files: writes, notesDir, fileTargetPath,
      readIncoming: name => preparedPlan?.entries?.[name]?.buffer ?? readZipEntryBuffer(buffer, name) });
    const filesWritten = [];
    const legacyPathCorrections = [];
    const validatedBaselineJson = new Map();
    const baselineGroups = collectBaselineGroups(writes);
    const checkMarkdown = name => {
      const json = name.replace(/\.txt$/, '.json');
      const kept = keptBaselinePaths.has(json);
      if (!targetSnapshots || (!kept && !requiresMarkdownPreimage(name, baselineJsonSnapshots, resumedPaths))) return;
      const expected = resumedPaths.has(name) ? sha256Hex(preparedPlan.entries[name].buffer) : targetSnapshots[name];
      try {
        const target = fileTargetPath(notesDir, name);
        assertNoSymlinkPathComponents(notesDir, target);
        if (targetSnapshotSync(fs, target) === expected && (!kept || (baselineJsonSnapshots?.[json]?.exists &&
            targetSnapshotSync(fs, fileTargetPath(notesDir, json)) === baselineJsonSnapshots[json].sha256))) return;
      } catch (_) { /* Unreadable is not absent. */ }
      throw Object.assign(new Error('Restore conflict: baseline Markdown changed or could not be verified.'), {
        code: 'RESTORE_CONFLICT', status: 409, fileConflicts: [name],
        filesWritten: [...filesWritten], legacyPathCorrections: [...legacyPathCorrections]
      });
    };
    await preflightBaselineGroups({
      baselineGroups, buffer, notesDir, legacyPathRewrites, preparedPlan, validatedBaselineJson, checkMarkdown, keptBaselinePaths
    });
    const orderedWrites = orderRestoreWrites(writes, baselineGroups);
    if (observationWritesFirst) {
      const observations = orderedWrites.filter(file => isObservationPath(file.path));
      const others = orderedWrites.filter(file => !isObservationPath(file.path));
      orderedWrites.splice(0, orderedWrites.length, ...observations, ...others);
    }

    const writeOne = async file => {
      const corrected = preparedPlan?.entries?.[file.path] || await preparedRestoreFile({
        buffer,
        notesDir,
        manifestPath: file.path,
        legacyPathRewrites
      });
      const { targetPath } = corrected;
      assertBaselineLocksOwned?.();
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });

      const isObservation = OBSERVATION_FILE_RE.test(path.basename(targetPath));
      const ledger = isLedger(file.path);
      const care = residentCareTerrarium(file.path);
      const createLedger = ledger && !isObservation && !care;
      const ordinary = !ledger && !care && targetSnapshots && Object.hasOwn(targetSnapshots, file.path);
      const createOnly = createLedger || (ordinary && targetSnapshots[file.path] === null);
      const staged = createLedger || ordinary;
      const guard = (publishing = false) => {
        checkDatasetSignal(signal);
        assertBaselineLocksOwned?.();
        assertNoSymlinkPathComponents(notesDir, targetPath);
        assertNotAuthProtectedPath(notesDir, targetPath);
        if (publishing && ordinary && !createOnly && targetSnapshotSync(fs, targetPath) !== targetSnapshots[file.path]) {
          throw Object.assign(new Error('Restore destination changed.'), { code: 'RESTORE_CONFLICT', status: 409,
            fileConflicts: [file.path], filesWritten: [...filesWritten] });
        }
      };
      const markWritten = sibling => {
        filesWritten.push(file.path);
        recordRestoreAuditFile(audit, file.path, isObservation ? corrected.buffer : undefined);
        legacyPathCorrections.push(...(corrected.corrections || []));
        if (typeof onFileWritten === 'function') {
          if (sibling) onFileWritten(file.path, sibling);
          else onFileWritten(file.path);
        }
      };
      if (care && checkpointedBaselinePaths.has(file.path)) return; // verified under the lifecycle lock
      const reconcileLink = createLedger && resumedPaths.has(file.path);
      if (reconcileLink || (ledger && file.action === 'replace_conflict')) {
        assertNoSymlinkPathComponents(notesDir, targetPath);
        await verifyExistingLedger(fs, file, corrected, filesWritten);
        if (reconcileLink) {
          assertBaselineLocksOwned?.();
          settlePublishedLedger(fs, path, targetPath, ledgerCleanup?.[file.path]);
          if (!checkpointedBaselinePaths.has(file.path)) markWritten();
          return;
        }
        // Locked care publishes a complete generation. Unlocked logs and
        // observation files can instead retain their existing inode.
        if (!care || file.ledger === 'identical') {
          // The typed protocol checkpoints every attested destination,
          // including an already-present identical log.
          if (observationWritesFirst) onFileWritten(file.path);
          return;
        }
      }
      const publish = write => staged
        ? publishReviewedFile({ fs, path, file, target: targetPath, write, filesWritten,
          onPublished: markWritten, guard: () => guard(true), createOnly })
        : write(targetPath);
      const canStream = isEncryptedRestoreDataset(buffer) &&
        Boolean(preparedPlan?.entries?.[file.path]) &&
        typeof corrected.openReadStream === 'function' &&
        canStreamPreparedRestoreFile(file.path, legacyPathRewrites) &&
        !isObservation;

      if (canStream) {
        if (typeof writeFileAtomicFromStream !== 'function') {
          throw Object.assign(new Error('Streaming restore writer is unavailable.'), { code: 'RESTORE_APPLY_FAILED' });
        }
        const readable = await corrected.openReadStream({ signal });
        try {
          try {
            assertBaselineLocksOwned?.();
          } catch (error) {
            readable.destroy();
            throw error;
          }
          // Only track the actual stream writer. Once it settles, a sibling
          // link or cleanup failure is not an unsettled encrypted stream.
          await publish(destination => {
            const doWrite = () => writeFileAtomicFromStream(destination, readable, {
              expectedSize: corrected.size,
              expectedSha256: corrected.sha256,
              signal,
              validateBeforeCommit: guard,
              // Preserve the writer's immediate lock hook. Staged files also
              // recheck the signal, lock and path before the live link/rename.
              assertBeforeCommit: assertBaselineLocksOwned,
              mode: 0o600
            });
            return typeof runAtomicWrite === 'function' ? runAtomicWrite(doWrite) : doWrite();
          });
        } catch (error) {
          const cleanup = getAtomicStreamCleanup(error);
          if (cleanup?.published === true && !staged) {
            markWritten();
          }
          throw error;
        }
        // The success and published-failure branches are disjoint. Keep the
        // checkpoint callback outside the writer catch so it cannot mark twice.
        if (!staged) markWritten();
        return;
      }

      const restoredBuffer = corrected.buffer;
      // Observation logs are replaced under the shared cross-process observation lock so a concurrent
      // live/Python writer cannot interleave with (and be lost by) the restore's wholesale rewrite.
      if (isObservation) {
        const baseline = observationBaselines ? observationBaselines[file.path] : file.observation_baseline;
        const revalidate = observationRevalidator(baseline, restoredBuffer);
        const observationLog = createObservationLogStore({ fs: observeRestoreRename(fs, targetPath, onFileVisible) });
        const outcome = await observationLog.replaceObservationFile(
          path.dirname(targetPath),
          path.basename(targetPath),
          restoredBuffer,
          { revalidate: current => {
            assertBaselineLocksOwned?.();
            if (file.action && current && !current.equals(restoredBuffer)) return false;
            return revalidate(current);
          } }
        );
        if (outcome && outcome.conflict) {
          assertBaselineLocksOwned?.();
          throw Object.assign(new Error(`Restore conflict: ${file.path} changed since it was previewed.`), {
            code: 'RESTORE_CONFLICT',
            status: 409,
            fileConflicts: [file.path],
            filesWritten: [...filesWritten],
            legacyPathCorrections: [...legacyPathCorrections]
          });
        }
      } else {
        guard();
        try { await publish(destination => writeFileAtomic(destination, restoredBuffer)); }
        catch (error) {
          // A refused ordinary write is distinct from a failed barrier after
          // publication. Linked ledgers have their own publication callback.
          if (!staged && !error?.replacementVisible) onOrdinaryWriteRefused?.();
          throw error;
        }
      }
      if (!staged) markWritten();
    };

    for (const file of orderedWrites) {
      checkDatasetSignal(signal);
      assertBaselineLocksOwned?.();
      const normalized = String(file.path).replace(/\\/g, '/');
      const baselineMatch = normalized.match(/^notes\/([^/]+)\/enclosure_baseline\.(?:json|txt(?:\.regeneration-required)?)$/);
      if (!baselineMatch) {
        await writeOne(file);
        continue;
      }
      await writeBaselineGroup({
        terrarium: baselineMatch[1],
        group: baselineGroups.get(baselineMatch[1]),
        buffer, notesDir, legacyPathRewrites, preparedPlan, validatedBaselineJson,
        resumedBaselinePaths: resumedPaths, absentBaselinePaths, baselineJsonSnapshots,
        checkpointedBaselinePaths, baselineLocksHeld, filesWritten, legacyPathCorrections,
        audit, onFileWritten, assertBaselineLocksOwned, checkMarkdown, keptBaselinePaths
      });
    }
    assertBaselineLocksOwned?.();
    return { filesWritten, legacyPathCorrections };
  }

  // Validate and fully decode every destination before the registry can be published.  In
  // particular, assertNoSymlinkPathComponents must run before the registry CAS: a symlinked
  // terrarium directory must not leave a registry entry behind when the subsequent file write
  // is rejected.
  async function preflightRestoreFiles({ buffer, notesDir, writes, legacyPathRewrites, incomingTerrariums = [], requireBaselineFor, migrationInstant, installationTimezone: timezone = installationTimezone, preparedStore, comparisonOnly = false, verifiedCheckpoints }) {
    const entries = {};
    const groups = new Map();
    const streamEntries = isEncryptedRestoreDataset(buffer) && typeof preparedStore?.putStream === 'function'
      ? new Map(buffer.entries.map(entry => [entry.name, entry]))
      : null;
    for (const file of writes) {
      if (streamEntries && canStreamPreparedRestoreFile(file.path, legacyPathRewrites)) {
        const targetPath = fileTargetPath(notesDir, file.path);
        assertNoSymlinkPathComponents(notesDir, targetPath);
        assertNotAuthProtectedPath(notesDir, targetPath);
        const archived = streamEntries.get(file.path);
        if (!archived) throw Object.assign(new Error('Restore archive is invalid.'), { code: 'RESTORE_ARCHIVE_INVALID' });
        const readable = await buffer.openEntryReadStream(file.path);
        const entry = await preparedStore.putStream(file.path, readable, {
          expectedSize: archived.uncompressedSize,
          expectedSha256: archived.sha256
        });
        entry.targetPath = targetPath;
        entry.corrections = [];
        entries[file.path] = entry;
      } else {
      const prepared = await preparedRestoreFile({
        buffer,
        notesDir,
        manifestPath: file.path,
        legacyPathRewrites
      });
      if (preparedStore) {
        const entry = await preparedStore.put(file.path, prepared.buffer);
        entry.targetPath = prepared.targetPath;
        entry.corrections = prepared.corrections;
        entries[file.path] = entry;
        // The owned prepared file is now authoritative. Do not retain the last
        // plaintext input through later awaits alongside its next disk read.
        prepared.buffer = undefined;
      } else entries[file.path] = prepared;
      }
      const match = String(file.path).replace(/\\/g, '/').match(/^notes\/([^/]+)\/enclosure_baseline\.(json|txt(?:\.regeneration-required)?)$/);
      if (match) {
        if (match[2] === 'json') {
          let value;
          try { value = JSON.parse(entries[file.path].buffer.toString('utf8')); }
          catch (_) { throw Object.assign(new Error('Baseline JSON is malformed.'), { code: 'BASELINE_MALFORMED' }); }
          if (value && !bioactiveState(value).valid) throw Object.assign(new Error('Baseline Bioactive must be a boolean.'), { code: 'BASELINE_BIOACTIVE_INVALID', status: 400 });
        }
        if (!groups.has(match[1])) groups.set(match[1], {}); groups.get(match[1])[match[2]] = file;
      }
    }
    await validateCareRestorePlan({ fs, files: writes, notesDir, fileTargetPath, readIncoming: name => entries[name].buffer });
    if (!comparisonOnly) {
      for (const file of writes) {
        if (isLedger(file.path) && file.action === 'replace_conflict' && !verifiedCheckpoints?.has(file.path)) {
          await verifyExistingLedger(fs, file, entries[file.path]);
        }
      }
    }
    if (!authorityRestoreEnabled) return { entries };
    for (const [id, group] of groups) {
      if (!group.json) continue;
      const incoming = incomingTerrariums.find(item => item.id === id);
      const retained = group.json.action === 'keep' && incoming?.role === 'reference';
      if (retained && !group.txt) continue;
      const value = JSON.parse(entries[group.json.path].buffer.toString('utf8'));
      // Room-only settings may have no occupancy record to migrate. For a
      // legacy roster, derive its canonical form with the job's frozen clock.
      const roomOnly = retained && value.schema_version === undefined && value.residents === undefined && value.resident === undefined;
      const authority = roomOnly ? value : canonicalizeBaseline(value, { installationTimezone: timezone, migrationInstant });
      const replacePrepared = async (name, bytes) => {
        if (!preparedStore) { entries[name].buffer = bytes; return; }
        const previous = entries[name];
        const replacement = await preparedStore.replace(name, bytes);
        replacement.targetPath = previous.targetPath;
        replacement.corrections = previous.corrections;
        entries[name] = replacement;
      };
      if (!retained) await replacePrepared(group.json.path, Buffer.from(JSON.stringify(authority, null, 2)));
      if (group.txt) {
        const markdown = typeof generateBaselineMarkdown === 'function'
          ? generateBaselineMarkdown(authority, incoming || { id })
          : entries[group.txt.path].buffer;
        await replacePrepared(group.txt.path, Buffer.isBuffer(markdown) ? markdown : Buffer.from(String(markdown)));
      }
      if (retained) {
        // Registry aliases and lifecycle epochs come only from published JSON.
        if (!comparisonOnly) delete entries[group.json.path];
        continue;
      }
      const primary = authority.primary_resident_id
        ? authority.residents.find(resident => resident.id === authority.primary_resident_id)
        : null;
      if (incoming) { if (primary) { incoming.resident = primary.name || primary.id; incoming.species = primary.species || ''; } else { delete incoming.resident; delete incoming.species; } }
    }
    const required = incomingTerrariums.filter(item => requiresRestoreBaseline(item, requireBaselineFor));
    for (const item of required) if (!groups.get(item.id)?.json) throw Object.assign(new Error(`Terrarium ${item.id} is missing enclosure_baseline.json.`), { code: 'BASELINE_MISSING' });
    return { entries };
  }

  function validateCarePreimages({ notesDir, writes, careFileSnapshots, baselineLocksHeld, resumedPaths, preparedPlan }) {
    assertCarePreimages({ fs, notesDir, files: writes, fileTargetPath, snapshots: careFileSnapshots,
      baselineLocksHeld, resumedPaths, preparedPlan });
  }

  async function validateCarePlan({ notesDir, writes, preparedPlan }) {
    await validateCareRestorePlan({ fs, files: writes, notesDir, fileTargetPath, readIncoming: name => preparedPlan.entries[name].buffer });
  }

  return {
    mergeRegistryForRestore,
    restoreRegistryFromArchive,
    reviewRestoreTargets,
    createRestoreAudit,
    finalizeRestoreAudit,
    applyLegacyPathCorrectionsToBuffer,
    preparedRestoreFile,
    restoredFileMatches,
    recordRestoreAuditFile,
    preflightRestoreFiles,
    validateCarePreimages,
    validateCarePlan,
    writeRestoreFiles,
    preflightRestoreLifecycle,
    applyRestoreLifecycle
    ,prepareRestoreLifecycle
    ,inspectRegistryRestoreRepairIntents
    ,finalizeRestoreLifecycle
    ,markRestorePublicationCompleted
    ,abandonRestoreLifecycle
    ,withRestoreLocks
    ,withRegistryRestoreAbortLocks
    ,withOrderedRestoreApplyLocks
  };
}

module.exports = { createRestoreApplyEngine, restoreLegacyPathRewritesFromRequest };
