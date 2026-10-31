'use strict';

const fs = require('fs');
const path = require('path');
const { fork, spawnSync } = require('child_process');
const Database = require('better-sqlite3');
const { openSensorAuthorityRequestV10 } = require('../../../lib/sensor-authority-store-v10');

const CHILD = path.join(__dirname, 'native-qualification-process-child.js');
const TIMEOUT_MS = 15000;

function sourceLineage(dbPath) {
  const db = openSensorAuthorityRequestV10({ dbPath, Database, fs });
  try {
    const generation = db.prepare("SELECT g.producer_id, g.generation_id, g.fence, g.terrarium_id, g.label, r.config_revision_id, r.calibration_revision_id FROM sensor_generations g JOIN sensor_generation_revisions r USING(producer_id, generation_id) WHERE g.state='active' AND g.purpose='capture' ORDER BY g.producer_id, g.generation_id LIMIT 1").get();
    if (!generation) throw new Error('Native process cohort requires an active generated lineage');
    const { maximum } = db.prepare('SELECT COALESCE(MAX(sequence), 0) AS maximum FROM sensor_events WHERE producer_id=? AND generation_id=?').get(generation.producer_id, generation.generation_id);
    return { ...generation, maximum };
  } finally { db.close(); }
}

function childEnvironment(dbPath) {
  return { PATH: '/usr/bin:/bin', TMPDIR: process.env.TMPDIR || path.dirname(dbPath) };
}

function openPublisher(dbPath, lineage, sequence) {
  const child = fork(CHILD, [dbPath, JSON.stringify({ ...lineage, sequence })], {
    execPath: process.execPath,
    env: childEnvironment(dbPath),
    stdio: ['ignore', 'ignore', 'pipe', 'ipc']
  });
  let diagnostic = '';
  let readyResolve;
  let readyReject;
  let exitResolve;
  let exitReject;
  let admitted = false;
  let committed = false;
  const ready = new Promise((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
  const exit = new Promise((resolve, reject) => { exitResolve = resolve; exitReject = reject; });
  // Install rejection consumers immediately: a failed child must not strand its sibling.
  ready.catch(() => {});
  exit.catch(() => {});
  const timer = setTimeout(() => {
    const error = new Error('Native publisher exceeded its bounded readiness/commit deadline');
    readyReject(error); exitReject(error); child.kill('SIGKILL');
  }, TIMEOUT_MS);
  child.stderr.on('data', bytes => { diagnostic = (diagnostic + bytes.toString()).slice(-2000); });
  child.on('message', message => {
    if (message?.type === 'ready') { admitted = true; readyResolve(); }
    if (message?.type === 'committed') committed = true;
  });
  child.on('error', error => { readyReject(error); exitReject(error); clearTimeout(timer); });
  // Exit can precede buffered committed IPC and stderr; close is the drained boundary.
  child.on('close', (code, signal) => {
    clearTimeout(timer);
    if (code !== 0 || !admitted || !committed) {
      const error = new Error(`Native publisher failed (${code ?? signal}): ${diagnostic}`);
      readyReject(error); exitReject(error);
    } else exitResolve();
  });
  return { child, ready, exit };
}

function assertCommitted(dbPath, lineage, sequences) {
  const db = openSensorAuthorityRequestV10({ dbPath, Database, fs });
  try {
    for (const sequence of sequences) {
      if (!db.prepare('SELECT sequence FROM sensor_events WHERE producer_id=? AND generation_id=? AND sequence=?')
        .get(lineage.producer_id, lineage.generation_id, sequence)) {
        throw new Error(`Native committed identity ${sequence} is missing after reopen`);
      }
    }
  } finally { db.close(); }
}

async function exerciseNativeProcessConcurrency({ dbPath }) {
  const canonicalDbPath = fs.realpathSync(dbPath);
  const lineage = sourceLineage(canonicalDbPath);
  const sequences = [lineage.maximum + 10, lineage.maximum + 11];
  const publishers = sequences.map(sequence => openPublisher(canonicalDbPath, lineage, sequence));
  try {
    // Both independent native processes hold real admitted leases before either may ingest.
    await Promise.all(publishers.map(publisher => publisher.ready));
    for (const publisher of publishers) publisher.child.send({ type: 'run' });
    await Promise.all(publishers.map(publisher => publisher.exit));
    assertCommitted(canonicalDbPath, lineage, sequences);
    return { workflow: 'native-process-concurrency', processesSpawned: 2,
      bothAdmittedBeforeRelease: true, committedSequences: sequences, status: 'PASSED' };
  } finally {
    for (const publisher of publishers) {
      if (publisher.child.exitCode === null && publisher.child.signalCode === null) publisher.child.kill('SIGKILL');
    }
    await Promise.allSettled(publishers.map(publisher => publisher.exit));
  }
}

function exerciseNativeProcessSigkill({ dbPath }) {
  const canonicalDbPath = fs.realpathSync(dbPath);
  const lineage = sourceLineage(canonicalDbPath);
  const sequence = lineage.maximum + 15;
  const child = spawnSync(process.execPath, [CHILD, canonicalDbPath, JSON.stringify({ ...lineage, sequence }), 'crash'], {
    encoding: 'utf8', env: childEnvironment(canonicalDbPath), timeout: TIMEOUT_MS
  });
  if (child.error || child.signal !== 'SIGKILL') throw new Error(`Expected native-service post-commit SIGKILL: ${child.error?.message || child.stderr || child.status}`);
  assertCommitted(canonicalDbPath, lineage, [sequence]);
  return { workflow: 'native-process-sigkill', signal: 'SIGKILL',
    writer: 'sensor-authority-service.ingest', retainedSequence: sequence, status: 'PASSED' };
}

module.exports = { exerciseNativeProcessConcurrency, exerciseNativeProcessSigkill };
