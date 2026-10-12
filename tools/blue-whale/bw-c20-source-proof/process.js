'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { runInstrumentedProcess } = require('./meter');
const { regularFile, ownedRoot, rejectLinks } = require('./integrity');
const { sanitizeEnv, createSafetyError, normalizePath } = require('../bw-c20-synthetic-evaluation/safety');
const { serializeCheckpoint, deserializeCheckpoint } = require('./checkpoint');

function assertContainedInRoot(allocatedRoot, targetPath, label = 'Path') {
  if (!targetPath) return;
  const normRoot = normalizePath(path.resolve(allocatedRoot));
  const normTarget = normalizePath(path.resolve(targetPath));

  if (normTarget !== normRoot && !normTarget.startsWith(`${normRoot}/`)) {
    throw createSafetyError(
      'WORKER_PATH_ESCAPE',
      `${label} (${normTarget}) escapes coordinator-allocated root (${normRoot})`
    );
  }
  rejectLinks(normTarget);
}

function validateWorkerConfigPaths(allocatedRoot, config) {
  const pathKeys = [
    'root',
    'sourceRoot',
    'mediaDir',
    'dbPath',
    'sourceAppDir',
    'targetDir',
    'projectionDir',
    'scratchDir',
    'archiveDir',
    'checkpointPath'
    , 'appDir', 'appViewDir', 'mediaViewDir', 'restoredAppDir', 'restoredMediaDir', 'combinedArchiveDir', 'sourceDbPath', 'restoredDir'
  ];

  for (const key of pathKeys) {
    if (config[key]) {
      assertContainedInRoot(allocatedRoot, config[key], key);
    }
  }

  // Also check rawJsonlStates source files if present
  if (config.rawJsonlStates && typeof config.rawJsonlStates === 'object') {
    for (const [rel, state] of Object.entries(config.rawJsonlStates)) {
      if (state && state.sourceFile) {
        assertContainedInRoot(allocatedRoot, state.sourceFile, `rawJsonlStates[${rel}].sourceFile`);
      }
    }
  }
  for (const file of config.mediaFiles || []) assertContainedInRoot(allocatedRoot, file.sourcePath, 'media source');
}

async function measureWorkerTask({
  kind,
  privateRoot,
  config,
  sourceBoundaries = [],
  stagingBoundaries = [],
  timeoutMs = 60000,
  executor = null,
  traceMode = 'default'
} = {}) {
  if (!kind || typeof kind !== 'string') {
    throw createSafetyError('WORKER_KIND_REQUIRED', 'Task kind must be a non-empty string');
  }
  if (!privateRoot || !fs.existsSync(privateRoot)) {
    throw createSafetyError('WORKER_ROOT_MISSING', `Private root does not exist: ${privateRoot}`);
  }
  if (!config || typeof config !== 'object') {
    throw createSafetyError('WORKER_CONFIG_INVALID', 'Config must be an object');
  }

  const normPrivateRoot = ownedRoot(privateRoot);

  // Validate all paths in config against the coordinator-allocated root
  validateWorkerConfigPaths(normPrivateRoot, config);
  const required = {
    'projection-prep': ['dbPath', 'sourceAppDir', 'targetDir'],
    seed: ['dbPath', 'sourceRoot', 'sourceAppDir', 'mediaDir', 'projectionDir', 'targetDir'],
    delta: ['dbPath', 'sourceRoot', 'sourceAppDir', 'mediaDir', 'targetDir'],
    nochange: ['dbPath', 'sourceRoot', 'sourceAppDir', 'mediaDir'],
    reconstruct: ['archiveDir', 'targetDir']
  }[kind] || [];
  if (required.some(key => typeof config[key] !== 'string' || !path.isAbsolute(config[key]))) {
    throw createSafetyError('WORKER_REQUIRED_PATH_MISSING', 'A required phase path is missing');
  }

  const nonce = crypto.randomBytes(6).toString('hex');
  const workerConfigPath = path.join(normPrivateRoot, `.worker-${kind}-${nonce}.config.json`);
  const workerOutputPath = path.join(normPrivateRoot, `.worker-${kind}-${nonce}.output.json`);

  const workerConfig = {
    ...config,
    kind,
    root: normPrivateRoot,
    output: workerOutputPath,
    traceMode
  };

  fs.writeFileSync(workerConfigPath, serializeCheckpoint(workerConfig), { mode: 0o600, flag: 'wx' });

  const workerScript = path.join(__dirname, 'worker.js');
  const command = process.execPath;
  const dependencies = path.dirname(path.dirname(path.dirname(require.resolve('better-sqlite3'))));
  const bootstrap = 'process.env.NODE_PATH=process.argv[1];require("node:module").Module._initPaths();require(process.argv[2]).main(process.argv[3],process.argv[4]).catch(e=>{console.error(e.code||"RESEARCH_WORKER_FAILED");process.exitCode=1;});';
  const args = ['-e', bootstrap, dependencies, workerScript, workerConfigPath, normPrivateRoot];

  let execRes;
  try {
    if (typeof executor === 'function') {
      execRes = await executor({
        command,
        args,
        cwd: normPrivateRoot,
        env: sanitizeEnv({}),
        scratchDir: normPrivateRoot,
        sourceBoundaries,
        stagingBoundaries,
        timeoutMs,
        traceMode
      });
    } else {
      execRes = await runInstrumentedProcess({
        command,
        args,
        cwd: normPrivateRoot,
        env: sanitizeEnv({}),
        scratchDir: normPrivateRoot,
        sourceBoundary: sourceBoundaries,
        stagingBoundary: stagingBoundaries,
        timeoutMs,
        traceMode
      });
    }

    if (execRes.execResult && (execRes.execResult.code !== 0 || execRes.execResult.signal !== null)) {
      throw createSafetyError(
        'WORKER_PROCESS_FAILED',
        `Worker task ${kind} failed with code ${execRes.execResult.code}`
      );
    }

    if (!fs.existsSync(workerOutputPath)) {
      throw createSafetyError(
        'WORKER_OUTPUT_MISSING',
        `Worker task ${kind} did not produce expected output at ${workerOutputPath}`
      );
    }

    regularFile(workerOutputPath);
    const outputText = fs.readFileSync(workerOutputPath, 'utf8');
    const result = deserializeCheckpoint(outputText);

    return {
      kind,
      result,
      execResult: execRes.execResult,
      straceMetrics: execRes.straceMetrics,
      timeMetrics: execRes.timeMetrics,
      durationMs: execRes.durationMs,
      instrumentation: execRes.instrumentation,
      traceFile: execRes.traceFile,
      timeFile: execRes.timeFile
    };
  } finally {
    try {
      if (fs.existsSync(workerConfigPath)) fs.rmSync(workerConfigPath, { force: true });
      if (fs.existsSync(workerOutputPath)) fs.rmSync(workerOutputPath, { force: true });
    } catch (_) {}
  }
}

module.exports = {
  assertContainedInRoot,
  validateWorkerConfigPaths,
  measureWorkerTask
};
