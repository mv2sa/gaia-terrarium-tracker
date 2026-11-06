'use strict';

const fs = require('fs');
const path = require('path');
const { sha256Hex } = require('./archive-helper');
const { withFileMutationLock } = require('./fs-mutation-lock');
const { withObservationLock } = require('./observation-lock');
const backupV2Selection = require('./backup-v2-selection');
const { classifyNotesPath } = require('./backup-v2-categories');
const manifestV2 = require('./backup-manifest-v2');
const manifestValidation = require('./backup-manifest-v2-validation');
const { MAX_FILE_ENTRIES } = manifestValidation;
const {
  BACKUP_V2_LIMIT_EXCEEDED,
  resolveQuotaLimits,
  makeQuotaError
} = require('./backup-selective-quota');
const { buildRegistrySubsetBytes } = require('./backup-registry-subset');
const { parseExactRegistryBytes } = require('./json-number-exactness');
const {
  snapshotObservationLogToFile,
  readRegularFileBuffer: defaultReadRegularFileBuffer,
  openRegularFileReadStream: defaultOpenRegularFileReadStream
} = require('./backup-observation-snapshot');
const exportJobs = require('./backup-export-jobs');
const { ensureExportScratchDir } = exportJobs;
const {
  throwCombinedExportFailure,
  assertScratchDirectoryIdentity,
  cleanupOwnedScratchDir,
  createOwnedScratchCleanup,
  cleanupScratchOnFailure
} = require('./backup-selective-dataset-scratch');
const { operationalDataPathReason } = require('./source-ownership');
const { rootExclusionReason } = require('./backup-path-policy');
const { stageBaselineAndCareFiles } = require('./backup-selective-baseline-capture');
const { stageSensorAuthorityExport } = require('./backup-sensor-authority-export');
const { checkPhaseCapacity, estimateSelectionDemand } = require('./backup-capacity-preflight');

const REGISTRY_METADATA_FILE = 'terrariums.json';
const BACKUP_MANIFEST_ENTRY = 'backup-manifest.json';
const BACKUP_V2_MANIFEST_INVALID = 'BACKUP_V2_MANIFEST_INVALID';
const BACKUP_SOURCE_CHANGED = 'BACKUP_SOURCE_CHANGED';

function posixPath(value) {
  return String(value).split(path.sep).join('/');
}

function waitForNextTurn() {
  return new Promise(resolve => setImmediate(resolve));
}

function terrariumConfigChanged(planned, captured) {
  if (!captured) return true;
  if (Boolean(planned.has_camera) !== (captured.has_camera !== false)) return true;
  if (Boolean(planned.has_sensors) !== (captured.has_sensors !== false)) return true;
  if ((planned.name || planned.id) !== (captured.name || captured.id)) return true;
  return (planned.role || 'animal') !== (captured.role || 'animal');
}

function captureExactRegistryParse(subsetBytes, parseExact = parseExactRegistryBytes) {
  try {
    return parseExact(subsetBytes);
  } catch (err) {
    if (err && err.code === 'REGISTRY_NUMBER_NOT_REPRESENTABLE') {
      throw Object.assign(new Error('A registry number cannot be restored without changing its value.'), {
        code: 'REGISTRY_NUMBER_NOT_REPRESENTABLE', pointer: err.pointer
      });
    }
    throw Object.assign(new Error('Registry changed incompatibly during export staging.'), { code: BACKUP_SOURCE_CHANGED });
  }
}

function walkSelectiveFiles(notesDir, { registry = {}, selectedTerrariums = [] } = {}) {
  const files = [];
  const excludedRoots = [];
  if (!notesDir || !fs.existsSync(notesDir)) {
    return { files, excludedRoots };
  }

  const selectedSet = new Set(selectedTerrariums);
  const registeredTerrariums = Array.isArray(registry?.terrariums) ? registry.terrariums : [];
  const registeredIdSet = new Set(registeredTerrariums.map(t => t && t.id).filter(Boolean));

  function visit(dir) {
    for (const name of fs.readdirSync(dir).sort((a, b) => a.localeCompare(b))) {
      const filePath = path.join(dir, name);
      const stat = fs.lstatSync(filePath);
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        const reason = operationalDataPathReason(path.relative(notesDir, filePath));
        if (reason) {
          excludedRoots.push({ root: `${posixPath(path.relative(notesDir, filePath))}/`, reason });
          continue;
        }
        visit(filePath);
      } else {
        const relativePath = posixPath(path.relative(notesDir, filePath));
        files.push({ filePath, relativePath, size: stat.size });
      }
    }
  }

  for (const name of fs.readdirSync(notesDir).sort((a, b) => a.localeCompare(b))) {
    const filePath = path.join(notesDir, name);
    const stat = fs.lstatSync(filePath);
    if (stat.isSymbolicLink()) {
      excludedRoots.push({ root: posixPath(name), reason: 'symbolic-link' });
      continue;
    }

    if (name === REGISTRY_METADATA_FILE && stat.isFile()) {
      files.push({ filePath, relativePath: REGISTRY_METADATA_FILE, size: stat.size });
      continue;
    }

    if (registeredIdSet.has(name)) {
      if (selectedSet.has(name) && stat.isDirectory()) {
        visit(filePath);
      }
      continue;
    }

    const reason = rootExclusionReason(name, stat.isDirectory());
    excludedRoots.push({ root: stat.isDirectory() ? `${posixPath(name)}/` : posixPath(name), reason });
  }

  return { files, excludedRoots };
}

function preflightCheckQuotas(planFiles, canonicalSelection, quotaLimits = resolveQuotaLimits()) {
  const { maxFileBytes, maxTotalBytes } = quotaLimits;
  if (planFiles.length > MAX_FILE_ENTRIES) {
    throw makeQuotaError('entry_count', { entriesTotal: planFiles.length + 1 }, canonicalSelection);
  }

  let totalBytes = 0;
  const categoryTotals = {};
  const terrariumTotals = {};

  for (const file of planFiles) {
    const size = file.size;
    const details = {
      path: file.path, size, total_bytes: totalBytes + size,
      category_totals: categoryTotals, terrarium_totals: terrariumTotals
    };
    if (size > maxFileBytes) {
      throw makeQuotaError('file_size', details, canonicalSelection);
    }
    totalBytes += size;
    categoryTotals[file.category] = (categoryTotals[file.category] || 0) + size;
    if (file.terrariumId) {
      terrariumTotals[file.terrariumId] = (terrariumTotals[file.terrariumId] || 0) + size;
    }
  }

  if (totalBytes > maxTotalBytes) {
    throw makeQuotaError('total_bytes', {
      total_bytes: totalBytes,
      category_totals: categoryTotals,
      terrarium_totals: terrariumTotals
    }, canonicalSelection);
  }
}

async function stageRegistryFile({ file, notesDir, scratchPath, canonicalSelection, plan, quotaLimits, ports = {} }) {
  const readBuffer = ports.readRegularFileBuffer || defaultReadRegularFileBuffer;
  const limits = quotaLimits || resolveQuotaLimits(ports);
  const registryFile = file.filePath;
  let stagedRecord = null;

  await withFileMutationLock(`${registryFile}.mutation-lock`, async () => {
    let registryBytes;
    try {
      registryBytes = readBuffer(registryFile, notesDir, fs, stat => {
        if (stat.size > limits.maxFileBytes) {
          throw makeQuotaError('file_size', {
            path: file.path,
            size: stat.size,
            total_bytes: stat.size
          }, canonicalSelection);
        }
        return stat.size;
      });
    } catch (err) {
      if (err && err.code === BACKUP_V2_LIMIT_EXCEEDED) throw err;
      throw Object.assign(new Error(`Failed to read registry: ${err.message}`), { code: BACKUP_SOURCE_CHANGED });
    }

    let subsetBytes;
    try {
      subsetBytes = buildRegistrySubsetBytes(registryBytes, canonicalSelection.terrariums);
    } catch (_) {
      throw Object.assign(new Error('Registry changed incompatibly during export staging.'), { code: BACKUP_SOURCE_CHANGED });
    }

    const capturedParsed = captureExactRegistryParse(subsetBytes);
    const capturedTerrariums = capturedParsed.terrariums;

    for (const plannedT of plan.terrariums) {
      const capturedT = capturedTerrariums.find(t => t.id === plannedT.id);
      if (terrariumConfigChanged(plannedT, capturedT)) {
        throw Object.assign(new Error(`Terrarium "${plannedT.id}" configuration changed during export.`), { code: BACKUP_SOURCE_CHANGED });
      }
    }

    const allSelected = subsetBytes.equals(registryBytes);
    const transform = allSelected ? 'verbatim' : 'registry-subset-v2';

    fs.writeFileSync(scratchPath, subsetBytes, { flag: 'wx', mode: 0o600 });
    const size = subsetBytes.length;
    const sha256 = sha256Hex(subsetBytes);

    stagedRecord = {
      path: file.path,
      size,
      sha256,
      transform,
      scratchPath
    };
    if (transform === 'registry-subset-v2') {
      stagedRecord.derived_from = 'registry';
    }
  });

  return stagedRecord;
}

function makeStreamingQuotaAsserter({
  file,
  runningTotals,
  quotaLimits,
  canonicalSelection,
  check
}) {
  return function assertStagedBytes(stagedSoFar) {
    if (check) check();
    const details = {
      path: file.path,
      size: stagedSoFar,
      total_bytes: runningTotals.totalBytes + stagedSoFar,
      category_totals: runningTotals.categoryTotals,
      terrarium_totals: runningTotals.terrariumTotals
    };
    if (stagedSoFar > quotaLimits.maxFileBytes) {
      throw makeQuotaError('file_size', details, canonicalSelection);
    }
    if (runningTotals.totalBytes + stagedSoFar > quotaLimits.maxTotalBytes) {
      throw makeQuotaError('total_bytes', details, canonicalSelection);
    }
  };
}

async function stageRemainingFiles({
  remainingFiles,
  plan,
  notesDir,
  scratchDir,
  fileIndexRef,
  trackStagedRecord,
  openStream,
  onProgress,
  stagedMap,
  ports = {}
}) {
  let bytesProcessed = 0;
  const bytesTotal = plan.files.reduce((acc, f) => acc + f.size, 0);
  const quotaLimits = resolveQuotaLimits(ports);
  const runningTotals = trackStagedRecord.runningTotals;
  const openFileStream = openStream || defaultOpenRegularFileReadStream;

  for (const file of remainingFiles) {
    const scratchPath = path.join(scratchDir, `${String(fileIndexRef.current++).padStart(6, '0')}.part`);
    const currentItem = file.path;
    onProgress({ phase: 'hashing', filesProcessed: stagedMap.size, filesTotal: plan.files.length, bytesProcessed, bytesTotal, currentItem });
    await waitForNextTurn();

    let stagedRecord = null;
    if (file.category === 'observations' && /(?:^|\/)observations\/\d{4}-\d{2}-\d{2}-observations\.jsonl$/.test(file.relativePath)) {
      const assertStagedBytes = makeStreamingQuotaAsserter({ file, runningTotals, quotaLimits, canonicalSelection: trackStagedRecord.canonicalSelection, check: ports.check });
      const result = await snapshotObservationLogToFile({
        filePath: file.filePath,
        notesDir,
        scratchPath,
        withLock: withObservationLock,
        onOutputBytes: assertStagedBytes,
        signal: ports.signal
      });
      if (result.empty) {
        plan.omissions.push({
          category: 'observations',
          terrarium_id: file.terrariumId,
          path: file.path,
          reason: 'no-retained-bytes'
        });
      } else {
        stagedRecord = {
          path: file.path,
          size: result.size,
          sha256: result.sha256,
          transform: 'candidate-filter-v2',
          source_size: result.source_size,
          source_sha256: result.source_sha256,
          candidate_filter: result.candidate_filter,
          scratchPath
        };
      }
    } else {
      const stream = openFileStream(file.filePath, notesDir);
      const assertStagedBytes = makeStreamingQuotaAsserter({ file, runningTotals, quotaLimits, canonicalSelection: trackStagedRecord.canonicalSelection, check: ports.check });
      const staged = await exportJobs.stageFileToScratch({ source: stream, scratchPath, onBytesWritten: assertStagedBytes, signal: ports.signal });
      stagedRecord = {
        path: file.path,
        size: staged.size,
        sha256: staged.sha256,
        transform: 'verbatim',
        scratchPath
      };
    }

    bytesProcessed += file.size;

    if (stagedRecord) {
      trackStagedRecord(stagedRecord, file.category, file.terrariumId);
    }

    onProgress({ phase: 'hashing', filesProcessed: stagedMap.size, filesTotal: plan.files.length, bytesProcessed, bytesTotal, currentItem });
  }
}

function finalizePlanFiles(plan, stagedMap, registry, canonicalSelection) {
  const finalFiles = [];
  for (const [pathKey, staged] of stagedMap.entries()) {
    let original = plan.files.find(f => f.path === pathKey);
    if (!original) {
      const rel = pathKey.slice(6);
      const classified = classifyNotesPath(rel, { registry, selectedIds: canonicalSelection.terrariums });
      original = {
        path: pathKey,
        relativePath: rel,
        category: classified.category,
        terrariumId: classified.terrariumId,
        size: staged.size
      };
    }
    finalFiles.push({
      ...original,
      size: staged.size
    });
  }
  plan.files = finalFiles;
}

async function stagePlanFiles({
  plan,
  notesDir,
  scratchDir,
  canonicalSelection,
  registry,
  onProgress,
  ports = {},
  initialRunningTotals = null
}) {
  const stagedMap = new Map();
  const archiveEntries = [];
  const runningTotals = initialRunningTotals ? {
    totalBytes: initialRunningTotals.totalBytes > 0 ? initialRunningTotals.totalBytes : 0,
    categoryTotals: { ...initialRunningTotals.categoryTotals },
    terrariumTotals: { ...initialRunningTotals.terrariumTotals }
  } : { totalBytes: 0, categoryTotals: {}, terrariumTotals: {} };
  const fileIndexRef = { current: 0 };
  const quotaLimits = resolveQuotaLimits(ports);

  const openStream = ports.openRegularFileReadStream || defaultOpenRegularFileReadStream;

  function trackStagedRecord(record, category, terrariumId) {
    const details = {
      path: record.path,
      size: record.size,
      total_bytes: runningTotals.totalBytes + record.size,
      category_totals: runningTotals.categoryTotals,
      terrarium_totals: runningTotals.terrariumTotals
    };
    if (record.size > quotaLimits.maxFileBytes) {
      throw makeQuotaError('file_size', details, canonicalSelection);
    }
    runningTotals.totalBytes += record.size;
    runningTotals.categoryTotals[category] = (runningTotals.categoryTotals[category] || 0) + record.size;
    if (terrariumId) {
      runningTotals.terrariumTotals[terrariumId] = (runningTotals.terrariumTotals[terrariumId] || 0) + record.size;
    }
    if (runningTotals.totalBytes > quotaLimits.maxTotalBytes) {
      throw makeQuotaError('total_bytes', {
        total_bytes: runningTotals.totalBytes,
        category_totals: runningTotals.categoryTotals,
        terrarium_totals: runningTotals.terrariumTotals
      }, canonicalSelection);
    }
    stagedMap.set(record.path, record);
    archiveEntries.push({ name: record.path, filePath: record.scratchPath });
  }
  trackStagedRecord.runningTotals = runningTotals;
  trackStagedRecord.canonicalSelection = canonicalSelection;

  const registryPlanFile = plan.files.find(f => f.path === `notes/${REGISTRY_METADATA_FILE}`);
  if (registryPlanFile) {
    const currentItem = registryPlanFile.path;
    onProgress({ phase: 'hashing', filesProcessed: stagedMap.size, filesTotal: plan.files.length, bytesProcessed: 0, bytesTotal: 0, currentItem });
    await waitForNextTurn();
    const scratchPath = path.join(scratchDir, `${String(fileIndexRef.current++).padStart(6, '0')}.part`);
    const regRecord = await stageRegistryFile({ file: registryPlanFile, notesDir, scratchPath, canonicalSelection, plan, quotaLimits, ports });
    trackStagedRecord(regRecord, 'core', null);
  }

  const baselineAndCare = await stageBaselineAndCareFiles({
    plan,
    notesDir,
    scratchDir,
    canonicalSelection,
    fileIndexRef,
    quotaLimits,
    ports
  });
  for (const record of baselineAndCare.stagedRecords) {
    const tid = record.relativePath.split('/')[0];
    trackStagedRecord(record, 'core', tid);
  }

  const handledPaths = new Set([
    `notes/${REGISTRY_METADATA_FILE}`,
    ...baselineAndCare.handledPaths
  ]);

  const remainingFiles = plan.files.filter(f => !handledPaths.has(f.path));

  await stageRemainingFiles({
    remainingFiles,
    plan,
    notesDir,
    scratchDir,
    fileIndexRef,
    trackStagedRecord,
    openStream,
    onProgress,
    stagedMap,
    ports
  });

  finalizePlanFiles(plan, stagedMap, registry, canonicalSelection);

  return {
    stagedMap,
    archiveEntries,
    runningTotalBytes: runningTotals.totalBytes,
    runningCategoryTotals: runningTotals.categoryTotals,
    runningTerrariumTotals: runningTotals.terrariumTotals
  };
}

async function prepareSelectiveExportPlan({
  notesDir,
  registry,
  selection,
  ports = {},
  reportProgress
}) {
  const selectionBody = (selection && selection.format_version !== undefined)
    ? selection
    : { format_version: 2, ...(selection || {}) };

  const sensorAuthorityArchiveEnabled = Boolean(ports.sensorAuthorityArchiveEnabled);
  const parsedReq = backupV2Selection.parseSelectionRequest(selectionBody, registry, { sensorAuthorityArchiveEnabled });
  if (!parsedReq.ok) {
    const err = new Error(`Backup selection invalid: ${parsedReq.code}`);
    err.code = parsedReq.code;
    throw err;
  }
  const canonicalSelection = parsedReq.selection;

  reportProgress({ phase: 'scanning', filesProcessed: 0, filesTotal: 0, bytesProcessed: 0, bytesTotal: 0 });
  await waitForNextTurn();

  const scan = walkSelectiveFiles(notesDir, { registry, selectedTerrariums: canonicalSelection.terrariums });
  const plan = backupV2Selection.buildSelectionPlan({
    scan,
    registry,
    selection: canonicalSelection,
    options: { sensorAuthorityArchiveEnabled }
  });

  if (plan.closureErrors && plan.closureErrors.length > 0) {
    const err = new Error(`Cannot build manifest with closure errors: ${JSON.stringify(plan.closureErrors)}`);
    err.code = 'BACKUP_MANIFEST_CLOSURE_ERROR';
    err.closureErrors = plan.closureErrors;
    throw err;
  }

  preflightCheckQuotas(plan.files, canonicalSelection, resolveQuotaLimits(ports));

  const demand = estimateSelectionDemand(plan);
  plan.demand = demand;
  reportProgress({
    phase: 'scanning',
    filesProcessed: 0,
    filesTotal: plan.files.length,
    bytesProcessed: 0,
    bytesTotal: plan.files.reduce((total, file) => total + file.size, 0),
    preflight: { status: demand.status, demand }
  });

  return { canonicalSelection, plan, sensorAuthorityArchiveEnabled };
}

async function stageAuthorityIfSelected({ canonicalSelection, scratchDir, registry, ports, reportProgress, plan, quotaLimits }) {
  if (!canonicalSelection.categories.includes('sensor_authority')) return null;
  const stageAuthority = ports.stageSensorAuthorityExport || stageSensorAuthorityExport;
  const authorityData = await stageAuthority({ scratchDir, canonicalSelection, registry, ports, onProgress: reportProgress });
  const plannedEntryCount = plan.files.length + authorityData.entryCount + 1;
  if (plannedEntryCount > MAX_FILE_ENTRIES + 1) {
    throw makeQuotaError('entry_count', { entriesTotal: plannedEntryCount }, canonicalSelection);
  }
  if (authorityData.totalBytes > quotaLimits.maxTotalBytes) {
    throw makeQuotaError('total_bytes', {
      total_bytes: authorityData.totalBytes,
      category_totals: { sensor_authority: authorityData.totalBytes }
    }, canonicalSelection);
  }
  plan.sensorAuthority = authorityData.sensorAuthority;
  return authorityData;
}

function finalizeManifestDataset({
  plan,
  stagedMap,
  archiveEntries,
  runningTotalBytes,
  runningCategoryTotals,
  runningTerrariumTotals,
  generatedAt,
  entryDate,
  canonicalSelection,
  quotaLimits = resolveQuotaLimits(),
  options = {}
}) {
  const { maxFileBytes, maxTotalBytes } = quotaLimits;
  const stagedEntries = archiveEntries.map(entry => ({ ...entry, date: entryDate }));

  const manifest = manifestV2.buildSelectiveManifest(plan, stagedMap, generatedAt);
  const manifestJson = JSON.stringify(manifest, null, 2);
  const manifestBytes = Buffer.byteLength(manifestJson, 'utf8');
  const entryNames = [BACKUP_MANIFEST_ENTRY, ...stagedEntries.map(e => e.name)];

  const manifestQuotaDetails = {
    path: BACKUP_MANIFEST_ENTRY,
    size: manifestBytes,
    total_bytes: runningTotalBytes + manifestBytes,
    category_totals: runningCategoryTotals,
    terrarium_totals: runningTerrariumTotals
  };
  if (manifestBytes > maxFileBytes) {
    throw makeQuotaError('file_size', manifestQuotaDetails, canonicalSelection);
  }
  if (runningTotalBytes + manifestBytes > maxTotalBytes) {
    throw makeQuotaError('total_bytes', manifestQuotaDetails, canonicalSelection);
  }

  const validation = manifestValidation.validateSelectiveManifest(manifest, entryNames, manifestBytes, options);
  if (!validation.valid) {
    const err = new Error(`Selective manifest validation failed: ${validation.error}`);
    err.code = BACKUP_V2_MANIFEST_INVALID;
    throw err;
  }

  const entries = [
    { name: BACKUP_MANIFEST_ENTRY, content: manifestJson, date: entryDate },
    ...stagedEntries
  ];

  return {
    manifest,
    manifestJson,
    manifestBytes,
    entries,
    canonicalSelection,
    runningTotalBytes: runningTotalBytes + manifestBytes,
    runningCategoryTotals,
    runningTerrariumTotals
  };
}

async function executeSelectiveStaging({
  plan,
  notesDir,
  scratchDir,
  canonicalSelection,
  registry,
  ports,
  reportProgress,
  generatedAt,
  entryDate,
  sensorAuthorityArchiveEnabled,
  quotaLimits,
  identity,
  scratchAssessment
}) {
  const authorityData = await stageAuthorityIfSelected({
    canonicalSelection, scratchDir, registry, ports, reportProgress, plan, quotaLimits
  });

  const initialRunningTotals = authorityData ? {
    totalBytes: authorityData.totalBytes,
    categoryTotals: { sensor_authority: authorityData.totalBytes },
    terrariumTotals: {}
  } : null;

  const stagedData = await stagePlanFiles({
    plan,
    notesDir,
    scratchDir,
    canonicalSelection,
    registry,
    onProgress: reportProgress,
    ports,
    initialRunningTotals
  });

  const combinedArchiveEntries = authorityData
    ? [...authorityData.archiveEntries, ...stagedData.archiveEntries]
    : stagedData.archiveEntries;

  const dataset = finalizeManifestDataset({
    plan,
    stagedMap: stagedData.stagedMap,
    archiveEntries: combinedArchiveEntries,
    runningTotalBytes: stagedData.runningTotalBytes,
    runningCategoryTotals: stagedData.runningCategoryTotals,
    runningTerrariumTotals: stagedData.runningTerrariumTotals,
    generatedAt,
    entryDate,
    canonicalSelection,
    quotaLimits,
    options: { sensorAuthorityArchiveEnabled, fs: ports.fs, path: ports.path, clock: ports.clock, effectiveUid: ports.effectiveUid }
  });

  return {
    manifest: dataset.manifest,
    entries: dataset.entries,
    scratchDir,
    canonicalSelection,
    cleanup: createOwnedScratchCleanup(scratchDir, identity),
    plan,
    manifestJson: dataset.manifestJson,
    manifestBytes: dataset.manifestBytes,
    runningTotalBytes: dataset.runningTotalBytes,
    runningCategoryTotals: dataset.runningCategoryTotals,
    runningTerrariumTotals: dataset.runningTerrariumTotals,
    preflight: scratchAssessment
  };
}

async function stageSelectiveBackupDataset({
  notesDir,
  registry,
  selection,
  scratchDir,
  ports = {},
  onProgress,
  generatedAt = new Date().toISOString()
} = {}) {
  if (!ports || typeof ports.snapshotBaselineFiles !== 'function') {
    throw new TypeError('stageSelectiveBackupDataset requires ports.snapshotBaselineFiles function');
  }

  const reportProgress = typeof onProgress === 'function' ? onProgress : () => {};
  const entryDate = new Date(generatedAt);
  if (Number.isNaN(entryDate.getTime())) {
    throw new Error(`Invalid backup export generatedAt value: ${JSON.stringify(generatedAt)} is not a valid date.`);
  }

  const { canonicalSelection, plan, sensorAuthorityArchiveEnabled } = await prepareSelectiveExportPlan({
    notesDir,
    registry,
    selection,
    ports,
    reportProgress
  });

  const stagingDir = path.dirname(scratchDir);
  const provenMinimumBytes = 1;

  const scratchAssessment = checkPhaseCapacity({
    phase: 'scratch',
    targetPath: stagingDir,
    provenMinimumBytes,
    estimateBytes: plan.demand?.estimate_bytes,
    fs: ports.fs || fs,
    path: ports.path || path,
    clock: ports.clock,
    effectiveUid: ports.effectiveUid
  });
  reportProgress({
    phase: 'hashing',
    filesProcessed: 0,
    filesTotal: plan.files.length,
    bytesProcessed: 0,
    bytesTotal: 0,
    preflight: scratchAssessment
  });

  let identity = null;

  try {
    ensureExportScratchDir(scratchDir);
    const stat = fs.statSync(scratchDir, { bigint: true });
    identity = {
      canonicalParent: fs.realpathSync(path.dirname(scratchDir)),
      dev: BigInt(stat.dev),
      ino: BigInt(stat.ino)
    };

    const quotaLimits = resolveQuotaLimits(ports);
    return await executeSelectiveStaging({
      plan,
      notesDir,
      scratchDir,
      canonicalSelection,
      registry,
      ports,
      reportProgress,
      generatedAt,
      entryDate,
      sensorAuthorityArchiveEnabled,
      quotaLimits,
      identity,
      scratchAssessment
    });
  } catch (err) {
    cleanupScratchOnFailure(scratchDir, identity, err);
  }
}

module.exports = {
  BACKUP_MANIFEST_ENTRY,
  BACKUP_V2_MANIFEST_INVALID,
  BACKUP_SOURCE_CHANGED,
  posixPath,
  waitForNextTurn,
  throwCombinedExportFailure,
  assertScratchDirectoryIdentity,
  cleanupOwnedScratchDir,
  terrariumConfigChanged,
  captureExactRegistryParse,
  walkSelectiveFiles,
  preflightCheckQuotas,
  stageRegistryFile,
  makeStreamingQuotaAsserter,
  stageRemainingFiles,
  finalizePlanFiles,
  stagePlanFiles,
  prepareSelectiveExportPlan,
  stageAuthorityIfSelected,
  finalizeManifestDataset,
  stageSelectiveBackupDataset
};
