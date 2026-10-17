'use strict';

const path = require('path');
const defaultFs = require('fs');
const defaultDatabase = require('better-sqlite3');

const { createRestoreApplyEngine } = require('../lib/restore-apply');
const { failApplyForJob } = require('../lib/restore-job/apply-pipeline');
const { createAtomicBaselinePersistence } = require('../lib/occupancy-persistence');
const { createRestoreLifecycleAdapter } = require('../lib/restore-lifecycle-adapter');
const { createResidentLifecycleService } = require('../lib/services/resident-lifecycle');
const { writeFileAtomicDurable } = require('../lib/atomic-write');
const { assertNotAuthProtectedPath } = require('../lib/auth-data-protection');
const { cameraConfigurationValidation } = require('../lib/camera-filename');
const { correctLegacyJsonPaths } = require('../lib/legacy-path-correction');
const { getLocalDateStr } = require('../lib/upload-delete-manager');
const { readZipEntryBuffer: readZipEntryBufferImpl, assertNoSymlinkPathComponents } = require('../lib/archive-helper');
const { RestorePreviewError, readBackupManifest, fileTargetPath } = require('../lib/restore-preview');
const { isRestoreDiskFullError, restoreJobPaths } = require('../lib/restore-jobs');
const { buildSelectiveRestorePlan } = require('../lib/restore-job/selective');
const { careSnapshots } = require('../lib/resident-care-backup');
const { createKeeperContinuityService } = require('../lib/services/keeper-continuity');
const { normalizeRecoveryProtectedRoots, validateRecoveryRoot } = require('../lib/sensor-recovery-paths');

function validateApplyRequest(input, fsImpl, DatabaseImpl) {
  const { uploadPath, notesDir, authorityDir, profileDir, timelapseDir, installationStateDir,
    job, check, jobPath, restoreStagingDir } = input;
  for (const [value, message] of [[uploadPath, 'uploadPath is required for restore apply context'],
    [notesDir, 'notesDir is required for restore apply context'], [authorityDir, 'authorityDir is required for restore apply context']]) {
    if (typeof value !== 'string' || !value) throw new Error(message);
  }
  for (const [name, value] of Object.entries({ notesDir, authorityDir, profileDir, timelapseDir, installationStateDir })) {
    if (typeof value !== 'string' || !path.isAbsolute(value) || path.resolve(value) !== value) {
      throw new Error(`${name} must be a canonical absolute restore output path`);
    }
  }
  if (!job || typeof job !== 'object') throw new Error('job object is required for restore apply context');
  if (typeof input.persistJob !== 'function') throw new Error('persistJob collaborator from the existing restore job store is required');
  if (typeof input.persistJobSafely !== 'function') throw new Error('persistJobSafely collaborator from the existing restore job store is required');
  if (typeof check !== 'function') throw new Error('check callback collaborator is required');
  if (!jobPath || typeof jobPath !== 'string' || !path.isAbsolute(jobPath) || path.resolve(jobPath) !== jobPath) {
    throw new Error('canonical existing jobPath is required');
  }
  if (!restoreStagingDir || typeof restoreStagingDir !== 'string' || !path.isAbsolute(restoreStagingDir) || path.resolve(restoreStagingDir) !== restoreStagingDir) {
    throw new Error('canonical restoreStagingDir is required');
  }
  if (restoreJobPaths(restoreStagingDir, job.id).recordPath !== jobPath) throw new Error('jobPath does not match the existing restore job ID and store');

  const activeFs = input.fs || fsImpl, activeDb = input.Database || DatabaseImpl;
  const authDir = path.join(notesDir, 'auth'), recoveryRoot = path.join(path.dirname(authorityDir), 'sensor-history');
  const protectedRoots = { authorityDir, notesDir, authDir, mediaDir: timelapseDir };
  normalizeRecoveryProtectedRoots(protectedRoots);
  for (const [name, directory, requireEmpty] of [
    ['authorityDir', authorityDir, true], ['notesDir', notesDir, false], ['authDir', authDir, true],
    ['timelapseDir', timelapseDir, false], ['profileDir', profileDir, false],
    ['installationStateDir', installationStateDir, false], ['sensor-history', recoveryRoot, false]
  ]) {
    const stat = activeFs.lstatSync(directory, { bigint: true });
    if (stat.isSymbolicLink() || !stat.isDirectory() || Number(BigInt(stat.mode) & 0o777n) !== 0o700 ||
        (typeof process.getuid === 'function' && BigInt(stat.uid) !== BigInt(process.getuid())) ||
        activeFs.realpathSync(directory) !== directory || (requireEmpty && activeFs.readdirSync(directory).length !== 0)) {
      throw new Error(`${name} must be an owned private restore directory${requireEmpty ? ' and empty' : ''}`);
    }
  }
  validateRecoveryRoot({ recoveryRoot, protectedRoots, fs: activeFs });
  return { ...input, activeFs, activeDb, authDir, recoveryRoot, protectedRoots };
}

function createRegistryDomain({ notesDir, activeFs }) {
  const registryFile = path.join(notesDir, 'terrariums.json');
  const getRegistryTerrariums = registry => Array.isArray(registry?.terrariums) ? registry.terrariums : [];
  const loadRegistry = () => {
    try {
      const raw = JSON.parse(activeFs.readFileSync(registryFile, 'utf8'));
      if (!raw || !Array.isArray(raw.terrariums)) throw new Error('Invalid candidate registry');
      return raw;
    } catch (error) {
      if (error.code === 'ENOENT') return { terrariums: [], default_terrarium: null };
      throw error;
    }
  };
  const saveRegistry = registry => writeFileAtomicDurable(activeFs, registryFile, `${JSON.stringify(registry, null, 2)}\n`, { mode: 0o600 });
  const mutateRegistryDurably = async mutate => {
    const next = await mutate(loadRegistry());
    saveRegistry(next);
    return next;
  };
  const getTerrariumPaths = id => {
    const terrarium = getRegistryTerrariums(loadRegistry()).find(item => item.id === id) || { id };
    const terrariumDir = path.join(notesDir, id);
    return { terrariumId: id, terrarium, terrariumDir,
      baselineJsonFile: path.join(terrariumDir, 'enclosure_baseline.json'), baselineFile: path.join(terrariumDir, 'enclosure_baseline.txt') };
  };
  return { registryFile, getRegistryTerrariums, loadRegistry, saveRegistry, mutateRegistryDurably, getTerrariumPaths };
}

function createRestoreApplyDomain(runtime, registry) {
  const { activeFs } = runtime;
  const lifecycleService = createResidentLifecycleService({ fs: activeFs,
    loadRegistry: registry.loadRegistry, mutateRegistryDurably: registry.mutateRegistryDurably });
  const lifecycleRestoreHooks = createRestoreLifecycleAdapter({
    fs: activeFs, lifecycleService, getTerrariumPaths: registry.getTerrariumPaths,
    getTerrariumPathsStrict: registry.getTerrariumPaths, loadRegistry: registry.loadRegistry,
    mutateRegistryDurably: registry.mutateRegistryDurably, getRegistryTerrariums: registry.getRegistryTerrariums
  });
  const restoreApplyEngine = createRestoreApplyEngine({
    readZipEntryBuffer: readZipEntryBufferImpl, correctLegacyJsonPaths, getRegistryTerrariums: registry.getRegistryTerrariums,
    isValidTrendDate: value => {
      try { return Boolean(require('../lib/trend-window').parseDate(value)); }
      catch (_) { return false; }
    },
    getLocalDateStr, RestorePreviewError, fileTargetPath, assertNoSymlinkPathComponents, assertNotAuthProtectedPath,
    writeFileAtomic: (file, content) => writeFileAtomicDurable(activeFs, file, content, { mode: 0o600 }),
    fs: activeFs, path, baselinePersistence: createAtomicBaselinePersistence({ fs: activeFs }),
    installationTimezone: 'Etc/UTC', authorityRestoreEnabled: true, lifecycleRestoreHooks
  });
  return { ...registry, restoreApplyEngine };
}

function persistRestoreSnapshots(job, preview, selective) {
  job.selectivePlan = selective.selectivePlan;
  job.selectivePublicPreview = preview;
  job.careFileSnapshots = careSnapshots(preview.files);
  job.baselineJsonSnapshots = Object.fromEntries(preview.files.filter(file => file.baseline_json_snapshot !== undefined)
    .map(file => [file.path, file.baseline_json_snapshot]));
  job.observationBaselines = Object.fromEntries(preview.files.filter(file => file.observation_baseline !== undefined)
    .map(file => [file.path, file.observation_baseline]));
}

async function buildRestoreApplyPlan(runtime, domain) {
  const { uploadPath, notesDir, limits, check, job, activeFs } = runtime;
  const engineLimits = { maxEntries: limits?.maxEntries || 5000,
    maxEntryBytes: limits?.maxFileBytes || 50 * 1024 * 1024, maxTotalBytes: limits?.maxTotalBytes || 512 * 1024 * 1024 };
  const existingRegistry = domain.loadRegistry();
  check('before-read-backup-manifest');
  const manifest = await readBackupManifest(uploadPath, { limits: engineLimits, sensorAuthorityArchiveEnabled: true });
  check('before-build-selective-restore-plan');
  const selective = await buildSelectiveRestorePlan({ source: uploadPath, manifest, notesDir, existingRegistry, limits: engineLimits,
    options: { limits: engineLimits, sensorAuthorityArchiveEnabled: true } });
  const preview = selective.publicPreview;
  persistRestoreSnapshots(job, preview, selective);
  check('before-restore-registry-archive');
  const incoming = await domain.restoreApplyEngine.restoreRegistryFromArchive(uploadPath, manifest, { logger: console });
  const merged = domain.restoreApplyEngine.mergeRegistryForRestore(existingRegistry, incoming.terrariums,
    'overwrite', incoming.default_terrarium);
  return { engineLimits, existingRegistry, manifest, preview, incoming, merged,
    continuityService: createKeeperContinuityService({ notesDir, fs: activeFs }) };
}

function assembleApplyContext(runtime, domain, plan) {
  const { activeFs, activeDb, notesDir, restoreStagingDir, job, persistJob, persistJobSafely, signal, check } = runtime;
  const context = {
    restoreJobPaths, restoreStagingDir, failApplyForJob, restoreApplyEngine: domain.restoreApplyEngine,
    authorityRestoreEnabled: true, installationTimezone: 'Etc/UTC', notesDir,
    getRegistryTerrariums: domain.getRegistryTerrariums, cameraConfigurationValidation,
    mutateRegistryDurably: domain.mutateRegistryDurably, saveRegistry: domain.saveRegistry, loadRegistry: domain.loadRegistry,
    logger: console, isRestoreDiskFullError,
    recoveryPort: { enabled: true, recoveryRoot: runtime.recoveryRoot, Database: activeDb, protectedRoots: runtime.protectedRoots },
    sensorAuthorityArchiveEnabled: true, limits: plan.engineLimits, fs: activeFs, Database: activeDb,
    persistJob, persistJobSafely, nowFn: () => Date.now(),
    beforeMutation: phase => {
      if (signal?.aborted) throw Object.assign(new Error('Restore aborted'), { code: 'ABORT_ERR' });
      check(phase || 'before-mutation');
    }
  };
  return {
    mode: 'overwrite', preview: plan.preview, manifest: plan.manifest, incomingTerrariums: plan.incoming.terrariums,
    merged: plan.merged, existingRegistry: plan.existingRegistry, legacyPathRewrites: [],
    resumedFilePaths: new Set(job.filesWritten || []), absentBaselinePaths: new Set(), context,
    continuityService: plan.continuityService
  };
}

function createApplyContextFactory({ fsImpl = defaultFs, DatabaseImpl = defaultDatabase } = {}) {
  return async function createApplyContext(input = {}) {
    const runtime = validateApplyRequest(input, fsImpl, DatabaseImpl);
    const registry = createRegistryDomain(runtime);
    const domain = createRestoreApplyDomain(runtime, registry);
    const plan = await buildRestoreApplyPlan(runtime, domain);
    return assembleApplyContext(runtime, domain, plan);
  };
}

module.exports = {
  createApplyContextFactory
};
