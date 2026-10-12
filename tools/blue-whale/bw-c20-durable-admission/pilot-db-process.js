'use strict';

const fs = require('fs');
const path = require('path');
const { fork, spawnSync } = require('child_process');
const { openPilotDatabase } = require('./pilot-schema');
const { createPilotLedger } = require('./pilot-ledger');
const { decodeCell } = require('../../../lib/sensor-authority-dla/codec');
const { SPEC } = require('../../../lib/sensor-authority-dla/source-spec');

const CHILD = path.join(__dirname, 'pilot-db-child.js');
const TIMEOUT_MS = 15000;

function childEnvironment(dbPath) {
  return { PATH: '/usr/bin:/bin', TMPDIR: process.env.TMPDIR || path.dirname(dbPath) };
}

function sourceLineage(dbPath) {
  const db = openPilotDatabase({ dbPath });
  try {
    const generation = db.prepare(
      "SELECT g.producer_id, g.generation_id, g.fence, g.terrarium_id, g.label, r.config_revision_id, r.calibration_revision_id FROM sensor_generations g JOIN sensor_generation_revisions r USING(producer_id, generation_id) WHERE g.state='active' AND g.purpose='capture' ORDER BY g.producer_id, g.generation_id LIMIT 1"
    ).get();
    if (!generation) {
      throw new Error('Pilot process cohort requires an active generated lineage');
    }
    const { maximum } = db.prepare(
      'SELECT COALESCE(MAX(sequence), 0) AS maximum FROM sensor_events WHERE producer_id=? AND generation_id=?'
    ).get(generation.producer_id, generation.generation_id);
    return { ...generation, maximum };
  } finally {
    db.close();
  }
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
  ready.catch(() => {});
  exit.catch(() => {});

  const timer = setTimeout(() => {
    const error = new Error('Pilot publisher exceeded its bounded readiness/commit deadline');
    readyReject(error);
    exitReject(error);
    child.kill('SIGKILL');
  }, TIMEOUT_MS);

  child.stderr.on('data', bytes => { diagnostic = (diagnostic + bytes.toString()).slice(-2000); });
  child.on('message', message => {
    if (message?.type === 'ready') { admitted = true; readyResolve(); }
    if (message?.type === 'committed') { committed = true; }
  });
  child.on('error', error => { readyReject(error); exitReject(error); clearTimeout(timer); });
  child.on('exit', (code, signal) => {
    clearTimeout(timer);
    if (code !== 0 || !admitted || !committed) {
      const error = new Error(`Pilot publisher failed (${code ?? signal}): ${diagnostic}`);
      readyReject(error);
      exitReject(error);
    } else {
      exitResolve();
    }
  });

  return { child, ready, exit };
}

function verifyTransactionPostimage(db, txWire, jRow, sequence, sourceRow) {
  // Witness journal metadata columns must agree with the portable credential-free txwire
  if (txWire.digest !== jRow.digest ||
      txWire.parentDigest !== jRow.parent_digest ||
      txWire.transactionId !== jRow.transaction_id ||
      txWire.writerId !== jRow.writer_id ||
      txWire.requestDigest !== jRow.request_digest ||
      txWire.sequence !== jRow.sequence.toString(10)) {
    throw new Error(`Witness journal metadata diverges from portable txwire for tx-process-${sequence}`);
  }
  if (!/^[0-9a-f]{64}$/.test(txWire.digest || '') || !/^[0-9a-f]{64}$/.test(txWire.parentDigest || '')) {
    throw new Error(`Witness digest commitment invalid for tx-process-${sequence}`);
  }

  const change = txWire.changes.find(
    c => c.table === 'sensor_events' && c.key.sequence === String(sequence)
  );
  if (!change || !Array.isArray(change.cells)) {
    throw new Error(`Transaction tx-process-${sequence} missing valid sensor_events postimage in journal`);
  }

  // Rowid cell matches source
  const rowidCell = change.cells[0];
  if (rowidCell[0] !== 'I' || rowidCell[1] !== sourceRow.rowid.toString(10)) {
    throw new Error(`Rowid cell mismatch for sequence ${sequence}`);
  }

  // Payload hash cell matches source
  const payloadHashCell = change.cells[4];
  if (!payloadHashCell || decodeCell(payloadHashCell) !== sourceRow.payload_hash) {
    throw new Error(`Payload hash mismatch for sequence ${sequence}`);
  }

  // Credential-free verification: no credential tables touched, no unclassified or dropped tables
  for (const c of txWire.changes) {
    if (c.table.startsWith('sensor_credential_')) {
      throw new Error(`Forbidden credential table change detected in journal for sequence ${sequence}`);
    }
    if (!SPEC.tables[c.table] || SPEC.tables[c.table].action !== 'include') {
      throw new Error(`Unclassified or non-included table change in journal for sequence ${sequence}: ${c.table}`);
    }
  }
}

function assertCommitted(dbPath, lineage, sequences) {
  const db = openPilotDatabase({ dbPath });
  try {
    const epochRow = db.prepare("SELECT value FROM _bw_meta WHERE key='epoch' OR key='incarnation' LIMIT 1").get();
    const epoch = epochRow ? epochRow.value : 'pilot-epoch';

    const ledger = createPilotLedger({
      db,
      epoch,
      writers: ['sensor-authority', 'assignment-machine', 'assignment-domain', 'test-writer']
    });

    for (const sequence of sequences) {
      const sourceRow = db.prepare(
        'SELECT rowid, producer_id, generation_id, sequence, payload_hash, raw_value FROM sensor_events WHERE producer_id=? AND generation_id=? AND sequence=?'
      ).safeIntegers(true).get(lineage.producer_id, lineage.generation_id, sequence);

      if (!sourceRow) {
        throw new Error(`Pilot committed identity ${sequence} is missing in sensor_events after reopen`);
      }

      const txId = `tx-process-${sequence}`;
      const witnessRows = db.prepare(
        'SELECT sequence, transaction_id, writer_id, request_digest, parent_digest, digest, transaction_json FROM _bw_journal WHERE transaction_id=?'
      ).safeIntegers(true).all(txId);

      if (witnessRows.length === 0) {
        throw new Error(`Pilot committed witness record ${txId} is missing after reopen despite committed event`);
      }
      if (witnessRows.length !== 1) {
        throw new Error(`Expected exactly one witness record for ${txId}, found ${witnessRows.length}`);
      }
      const jRow = witnessRows[0];

      let txWire;
      try {
        txWire = JSON.parse(jRow.transaction_json);
      } catch (err) {
        throw new Error(`Corrupt transaction JSON in journal for ${txId}: ${err.message}`);
      }

      verifyTransactionPostimage(db, txWire, jRow, sequence, sourceRow);
    }

    // Verify contiguous hash chain across all committed transactions
    const throughCur = ledger.cursor();
    ledger.readRange({ after: null, through: throughCur });
  } finally {
    db.close();
  }
}

async function exercisePilotProcessConcurrency({ dbPath }) {
  const canonicalDbPath = fs.realpathSync(dbPath);
  const lineage = sourceLineage(canonicalDbPath);
  const sequences = [lineage.maximum + 10, lineage.maximum + 11];
  const publishers = sequences.map(seq => openPublisher(canonicalDbPath, lineage, seq));

  try {
    await Promise.all(publishers.map(p => p.ready));
    for (const p of publishers) p.child.send({ type: 'run' });
    await Promise.all(publishers.map(p => p.exit));
    assertCommitted(canonicalDbPath, lineage, sequences);
    return {
      workflow: 'pilot-process-concurrency',
      processesSpawned: 2,
      bothAdmittedBeforeRelease: true,
      committedSequences: sequences,
      status: 'PASSED'
    };
  } finally {
    for (const p of publishers) {
      if (p.child.exitCode === null && p.child.signalCode === null) {
        p.child.kill('SIGKILL');
      }
    }
    await Promise.allSettled(publishers.map(p => p.exit));
  }
}

async function exercisePilotProcessReplayConcurrency({ dbPath }) {
  const canonicalDbPath = fs.realpathSync(dbPath);
  const lineage = sourceLineage(canonicalDbPath);
  const sequence = lineage.maximum + 30;
  const timestamp = '2026-10-03T00:00:00.000Z';
  const shared = { ...lineage, sequence, timestamp };

  // Two bounded processes race on the EXACT same transaction id and request digest.
  const publishers = [
    openPublisher(canonicalDbPath, shared, sequence),
    openPublisher(canonicalDbPath, shared, sequence)
  ];

  try {
    await Promise.all(publishers.map(p => p.ready));
    for (const p of publishers) p.child.send({ type: 'run' });
    await Promise.all(publishers.map(p => p.exit));
  } finally {
    for (const p of publishers) {
      if (p.child.exitCode === null && p.child.signalCode === null) {
        p.child.kill('SIGKILL');
      }
    }
    await Promise.allSettled(publishers.map(p => p.exit));
  }

  // Exactly one durable witness record survives the replay convergence
  const db = openPilotDatabase({ dbPath: canonicalDbPath });
  let witnessCount;
  try {
    witnessCount = db.prepare('SELECT count(*) AS c FROM _bw_journal WHERE transaction_id=?')
      .get(`tx-process-${sequence}`).c;
    if (witnessCount !== 1) {
      throw new Error(`Exact-ID replay convergence produced ${witnessCount} witness records, expected 1`);
    }
  } finally {
    db.close();
  }

  assertCommitted(canonicalDbPath, lineage, [sequence]);
  return {
    workflow: 'pilot-process-replay-concurrency',
    processesSpawned: 2,
    exactTransactionId: `tx-process-${sequence}`,
    witnessRecords: witnessCount,
    committedSequences: [sequence],
    status: 'PASSED'
  };
}

function exercisePilotProcessSigkill({ dbPath }) {
  const canonicalDbPath = fs.realpathSync(dbPath);
  const lineage = sourceLineage(canonicalDbPath);
  const sequence = lineage.maximum + 15;
  const child = spawnSync(process.execPath, [CHILD, canonicalDbPath, JSON.stringify({ ...lineage, sequence }), 'crash'], {
    encoding: 'utf8',
    env: childEnvironment(canonicalDbPath),
    timeout: TIMEOUT_MS
  });
  if (child.error || child.signal !== 'SIGKILL') {
    throw new Error(`Expected pilot-service post-commit SIGKILL: ${child.error?.message || child.stderr || child.status}`);
  }
  assertCommitted(canonicalDbPath, lineage, [sequence]);
  return {
    workflow: 'pilot-process-sigkill',
    signal: 'SIGKILL',
    writer: 'sensor-authority-service.ingest',
    retainedSequence: sequence,
    status: 'PASSED'
  };
}

function exercisePilotProcessSigkillBeforeCommit({ dbPath }) {
  const canonicalDbPath = fs.realpathSync(dbPath);
  const lineage = sourceLineage(canonicalDbPath);
  const sequence = lineage.maximum + 25;
  const child = spawnSync(process.execPath, [CHILD, canonicalDbPath, JSON.stringify({ ...lineage, sequence }), 'crash_before'], {
    encoding: 'utf8',
    env: childEnvironment(canonicalDbPath),
    timeout: TIMEOUT_MS
  });
  if (child.error || child.signal !== 'SIGKILL') {
    throw new Error(`Expected pilot-service pre-commit SIGKILL: ${child.error?.message || child.stderr || child.status}`);
  }

  const db = openPilotDatabase({ dbPath: canonicalDbPath });
  try {
    const row = db.prepare('SELECT sequence FROM sensor_events WHERE producer_id=? AND generation_id=? AND sequence=?')
      .get(lineage.producer_id, lineage.generation_id, sequence);
    if (row) {
      throw new Error(`Pre-commit SIGKILL failed: uncommitted sequence ${sequence} was found in sensor_events`);
    }
    const txId = `tx-process-${sequence}`;
    const jRow = db.prepare('SELECT sequence FROM _bw_journal WHERE transaction_id=?').get(txId);
    if (jRow) {
      throw new Error(`Pre-commit SIGKILL failed: uncommitted sequence ${sequence} was found in _bw_journal`);
    }
  } finally {
    db.close();
  }

  return {
    workflow: 'pilot-process-sigkill-before-commit',
    signal: 'SIGKILL',
    writer: 'sensor-authority-service.ingest',
    retainedSequence: null,
    status: 'PASSED'
  };
}

module.exports = {
  assertCommitted,
  readSourceLineage: sourceLineage,
  exercisePilotProcessConcurrency,
  exercisePilotProcessReplayConcurrency,
  exercisePilotProcessSigkill,
  exercisePilotProcessSigkillBeforeCommit
};
