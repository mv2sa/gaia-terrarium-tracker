'use strict';

const nodeFs = require('fs');
const nodePath = require('path');
const nodeCrypto = require('crypto');
const { createReportSupervisor } = require('../report-executor/supervisor');
const { publishPreparedArtifactAsync } = require('../report-artifact-io');
const { publicationFailureOutcome } = require('../report-progress');

function createReportExecutionGroup({
  fs = nodeFs,
  path = nodePath,
  crypto = nodeCrypto,
  notesDir,
  timelapseDir,
  timelapseHostDir,
  publicDir,
  registryFile,
  env = {},
  runtimeLifecycle = null,
  piBaseUrl,
  sensorHistorySource = 'pi',
  dbPath,
  restoredHistoryDbPath,
  backupCutoff,
  referenceZoneId,
  isReferenceZone,
  installationTimezone,
  dateFactory = () => new Date(),
  residentContextEnabled = false,
  spoolRoot,
  workerModulePath,
  heapMb,
  fork,
  logger
}) {
  const nonSecretEnv = {
    TZ: installationTimezone || env.TZ || process.env.TZ || 'Etc/UTC',
    TIMELAPSE_HOST_DIR: timelapseHostDir || env.TIMELAPSE_HOST_DIR || process.env.TIMELAPSE_HOST_DIR || ''
  };

  const capabilities = {
    notesDir,
    timelapseDir,
    timelapseHostDir: nonSecretEnv.TIMELAPSE_HOST_DIR,
    publicDir,
    registryFile,
    env: nonSecretEnv,
    installationTimezone: nonSecretEnv.TZ,
    piBaseUrl,
    sensorHistorySource,
    dbPath,
    ...(restoredHistoryDbPath === undefined ? {} : { restoredHistoryDbPath }),
    ...(backupCutoff === undefined ? {} : { backupCutoff }),
    referenceZoneId,
    residentContextEnabled
  };

  const supervisor = createReportSupervisor({
    fs,
    path,
    crypto,
    spoolRoot,
    workerModulePath: workerModulePath || path.resolve(__dirname, 'report-worker-entry.js'),
    capabilities,
    isReferenceZone,
    runtimeLifecycle,
    logger,
    heapMb,
    fork
  });

  async function generateLatestReport({ scope, reportId, query, onProgress }) {
    return supervisor.generateLatestReport({ scope, reportId, query, onProgress, asOfMs: dateFactory().getTime() });
  }

  async function decodeLatestReport({ scope, revision }) {
    return supervisor.decodeLatestReport({ scope, revision });
  }

  async function inspectLatestMetadata({ scope }) {
    return supervisor.inspectLatestMetadata({ scope });
  }

  async function buildReport({ tPaths, query, onProgress }) {
    return supervisor.buildReport({ tPaths, query, onProgress });
  }

  async function contextDump({ tPaths, query, onProgress }) {
    return supervisor.buildReport({ tPaths, query, onProgress, context: true });
  }

  async function publishPrepared({ scope, manifest, spoolDir, reportId, beforeCommit }) {
    const segments = [scope.id, '.keeper-reports'];
    return publishPreparedArtifactAsync({
      fs,
      path,
      notesDir,
      segments,
      spoolDir,
      manifest,
      processId: process.pid,
      nowMs: Date.now,
      randomBytes: crypto.randomBytes,
      reportId,
      beforeCommit
    });
  }

  async function coordinateLatestGeneration({
    scope,
    reportId,
    query,
    tPaths,
    terrariumId,
    startedAt,
    generationId,
    progressKey,
    restoreEpoch,
    activeReportProgress,
    terminalReportReceipts,
    latestMetadataCache,
    reportLatestStore,
    assertReportRestoreFence,
    latestReportScope,
    recordTerminalReceipt
  }) {
    const onChildProgress = (entry) => {
      if (!progressKey) return;
      const current = activeReportProgress.get(progressKey);
      activeReportProgress.set(progressKey, {
        ...entry,
        scopeId: scope.id,
        started_at: current?.started_at ?? startedAt,
        reportId: reportId ?? null,
        generationId
      });
    };

    const result = await supervisor.generateLatestReport({
      scope,
      reportId,
      query,
      onProgress: onChildProgress,
      asOfMs: startedAt
    });

    const beforeCommit = () => {
      if (assertReportRestoreFence() !== restoreEpoch) {
        throw Object.assign(new Error('Report storage is temporarily unavailable.'), { code: 'REPORT_RESTORE_BLOCKED' });
      }
      const currentScope = latestReportScope(tPaths, terrariumId);
      if (currentScope.id !== scope.id || currentScope.kind !== scope.kind) {
        throw Object.assign(new Error('Report scope changed during generation.'), { code: 'REPORT_SCOPE_UNAVAILABLE' });
      }
    };

    let saved;
    try {
      const publishFn = reportLatestStore.publishPrepared
        ? (s, m, dir, opts) => reportLatestStore.publishPrepared(s, m, dir, opts)
        : (s, m, dir, opts) => publishPrepared({ scope: s, manifest: m, spoolDir: dir, ...opts });
      saved = await publishFn(scope, result.manifest, result.spoolDir, { reportId, beforeCommit });
    } catch (publishErr) {
      if (result?.wireHandle?.close) {
        try { await result.wireHandle.close(); } catch (_) {}
      }
      if (reportId) {
        const outcome = publicationFailureOutcome(publishErr);
        recordTerminalReceipt(terminalReportReceipts, scope.id, reportId, outcome.status, outcome.code);
      }
      throw publishErr;
    }

    latestMetadataCache.set(scope.id, {
      reportId,
      status: 'saved',
      savedAt: result.manifest.savedAt,
      sha256: result.manifest.artifact?.sha256,
      epoch: restoreEpoch
    });

    if (reportId) {
      recordTerminalReceipt(terminalReportReceipts, scope.id, reportId, 'saved');
    }

    return {
      status: 200,
      body: result.wireHandle || saved,
      wireHandle: result.wireHandle
    };
  }

  return {
    supervisor,
    generateLatestReport,
    decodeLatestReport,
    projectLatestReport: args => supervisor.projectLatestReport(args),
    inspectLatestMetadata,
    buildReport,
    contextDump,
    publishPrepared,
    coordinateLatestGeneration,
    generateWeeklyReport: args => supervisor.generateLatestReport({ ...args, command: 'weekly' }),
    reapWeeklySpools: supervisor.reapWeeklySpools,
    stop: () => supervisor.stop()
  };
}

module.exports = {
  createReportExecutionGroup
};
