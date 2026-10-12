'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { runInstrumentedProcess } = require('./meter');
const { prepareDlaCoordinatorLock } = require('./baselines');

async function measureCapture({ root, kind, sourceBoundaries, stagingDir, config, timeoutMs = 60000 }) {
  fs.mkdirSync(stagingDir, { recursive: true, mode: 0o700 });
  const id = crypto.randomUUID();
  const settings = path.join(stagingDir, `worker-${id}.json`);
  const output = path.join(stagingDir, `result-${id}.json`);
  const originalDb = config.dbPath;
  const originalDigest = originalDb && crypto.createHash('sha256').update(fs.readFileSync(originalDb)).digest('hex');
  let preparation = null;
  if (kind === 'dla') {
    const controlSource = path.join(stagingDir, 'fixture-control-source.sqlite');
    fs.copyFileSync(originalDb, controlSource);
    fs.chmodSync(controlSource, 0o600);
    preparation = { fixture_clone_bytes: fs.statSync(controlSource).size,
      scope: 'artificial control isolation, outside the measured production-primitive work' };
    config = { ...config, dbPath: controlSource };
    sourceBoundaries = controlSource;
    prepareDlaCoordinatorLock(controlSource);
  }
  fs.writeFileSync(settings, JSON.stringify({ ...config, kind, root, output, fixture_only: true }), { flag: 'wx', mode: 0o600 });
  // Resolve the admitted dependency already loaded by this process, not arbitrary NODE_PATH input.
  const dependencies = path.dirname(path.dirname(path.dirname(require.resolve('better-sqlite3'))));
  const bootstrap = 'process.env.NODE_PATH=process.argv[1];require("node:module").Module._initPaths();require(process.argv[2]).main(process.argv[3]).catch(e=>{console.error(e.message);process.exitCode=1;});';
  const processResult = await runInstrumentedProcess({
    command: process.execPath,
    args: ['-e', bootstrap, dependencies, path.join(__dirname, 'capture-worker.js'), settings],
    cwd: root,
    env: { HOME: root, TMPDIR: root },
    scratchDir: stagingDir,
    sourceBoundary: sourceBoundaries,
    stagingBoundary: [stagingDir, config.targetDir, config.scratchDir].filter(Boolean),
    timeoutMs
  });
  if (processResult.execResult.code !== 0 || processResult.execResult.signal || processResult.execResult.truncated) {
    throw new Error(`Fixture capture worker failed: ${kind}`);
  }
  if (!processResult.straceMetrics || processResult.straceMetrics.status !== 'COMPLETE') {
    throw new Error(`Fixture capture metering incomplete: ${kind}`);
  }
  const result = JSON.parse(fs.readFileSync(output, 'utf8'));
  if (originalDb && crypto.createHash('sha256').update(fs.readFileSync(originalDb)).digest('hex') !== originalDigest) {
    throw new Error('Capture changed the original fixture source database');
  }
  return {
    result,
    source_io: processResult.straceMetrics,
    resource_usage: processResult.timeMetrics,
    elapsed_ms: processResult.durationMs,
    measurement_scope: 'worker startup plus capture; warm/uncleared cache; syscall tracing overhead included',
    hashing_bytes: result.worker_hash_bytes,
    source_database_unchanged: originalDb ? true : null,
    fixture_preparation: preparation,
    physical_source_bytes: null,
    physical_source_bytes_status: 'NOT_MEASURED; source-specific logical returned bytes are independently traced'
  };
}

module.exports = { measureCapture };
