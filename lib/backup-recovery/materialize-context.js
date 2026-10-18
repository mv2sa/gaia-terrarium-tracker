'use strict';

const path = require('path');
const { normalizeRecoveryProtectedRoots } = require('../sensor-recovery-paths');
const { materializeError, isPathOverlap } = require('./materialize-files');
const HISTORY_ROOT = 'sensor-history';

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (!value || typeof value !== 'object') return JSON.stringify(value);
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`;
}

function historyRootFor(paths) {
  return path.join(path.dirname(paths.authorityDir), HISTORY_ROOT);
}

function validateApplyContext(result, paths, expectedManifest, jobBinding) {
  const required = ['mode', 'preview', 'manifest', 'incomingTerrariums', 'merged', 'existingRegistry', 'legacyPathRewrites',
    'resumedFilePaths', 'absentBaselinePaths', 'context', 'continuityService'];
  if (!result || typeof result !== 'object' || Array.isArray(result) || required.some(key => result[key] === undefined)) {
    throw materializeError('createApplyContext must supply the real restore/apply plans', 'RESTORE_APPLY_CONTEXT_REQUIRED');
  }
  const context = result.context;
  const engineMethods = ['createRestoreAudit', 'preflightRestoreFiles', 'withRestoreLocks', 'validateCarePreimages',
    'validateCarePlan', 'prepareRestoreLifecycle', 'writeRestoreFiles', 'applyRestoreLifecycle',
    'markRestorePublicationCompleted', 'finalizeRestoreLifecycle', 'finalizeRestoreAudit'];
  const contextMethods = ['failApplyForJob', 'getRegistryTerrariums', 'cameraConfigurationValidation', 'mutateRegistryDurably',
    'saveRegistry', 'loadRegistry', 'isRestoreDiskFullError'];
  if (!context || context.notesDir !== paths.notesDir || engineMethods.some(key => typeof context.restoreApplyEngine?.[key] !== 'function') ||
      contextMethods.some(key => typeof context[key] !== 'function') || typeof context.logger?.error !== 'function') {
    throw materializeError('createApplyContext omitted a real apply engine/lifecycle/registry collaborator', 'RESTORE_APPLY_CONTEXT_INVALID');
  }
  if (context.restoreStagingDir !== jobBinding.restoreStagingDir || typeof context.restoreJobPaths !== 'function' ||
      context.persistJob !== jobBinding.persistJob || context.persistJobSafely !== jobBinding.persistJobSafely) {
    throw materializeError('createApplyContext must use the existing durable restore-job paths and callbacks', 'RESTORE_APPLY_CONTEXT_INVALID');
  }
  const actualJobPaths = context.restoreJobPaths(context.restoreStagingDir, jobBinding.jobId);
  if (actualJobPaths.uploadPath !== jobBinding.uploadPath || actualJobPaths.recordPath !== jobBinding.jobPath) {
    throw materializeError('createApplyContext restore-job paths differ from the existing job record', 'RESTORE_APPLY_CONTEXT_INVALID');
  }
  const recoveryRoot = historyRootFor(paths);
  if (context.sensorAuthorityArchiveEnabled !== true || context.recoveryPort?.recoveryRoot !== recoveryRoot ||
      typeof context.recoveryPort?.Database !== 'function' || !context.recoveryPort.protectedRoots || typeof context.recoveryPort.protectedRoots !== 'object') {
    throw materializeError('createApplyContext omitted the separate managed-history DLA port', 'RESTORE_DLA_PORT_REQUIRED');
  }
  let dlaRoots;
  try { dlaRoots = normalizeRecoveryProtectedRoots(context.recoveryPort.protectedRoots); }
  catch (_) { throw materializeError('createApplyContext did not supply genuine typed DLA protected roots', 'RESTORE_DLA_PORT_REQUIRED'); }
  const expectedDlaRoots = { authorityDir: paths.authorityDir, notesDir: paths.notesDir,
    authDir: path.join(paths.notesDir, 'auth'), mediaDir: paths.timelapseDir };
  if (dlaRoots.length !== Object.keys(expectedDlaRoots).length || dlaRoots.some(root =>
      expectedDlaRoots[root.name] !== root.path || isPathOverlap(recoveryRoot, root.path))) {
    throw materializeError('Managed DLA port does not protect the actual destination/live storage roots', 'RESTORE_DLA_PORT_REQUIRED');
  }
  if (!Array.isArray(result.preview?.files) || !Array.isArray(result.incomingTerrariums) ||
      typeof result.continuityService?.previewMerge !== 'function' || typeof result.continuityService?.applyMergeAtBoundary !== 'function') {
    throw materializeError('createApplyContext omitted preview, registry input, or continuity service', 'RESTORE_APPLY_CONTEXT_INVALID');
  }
  if (stableJson(result.manifest) !== stableJson(expectedManifest)) {
    throw materializeError('Apply plan manifest differs from authenticated portable manifest', 'RESTORE_APPLY_CONTEXT_INVALID');
  }
  return result;
}

module.exports = { HISTORY_ROOT, stableJson, historyRootFor, validateApplyContext };
