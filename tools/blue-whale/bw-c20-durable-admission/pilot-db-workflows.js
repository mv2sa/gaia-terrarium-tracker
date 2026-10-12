'use strict';

const path = require('path');
const crypto = require('crypto');

const { hashSensorPayload } = require('../../../lib/sensor-authority-canonical');
const { createSensorAuthorityService } = require('../../../lib/services/sensor-authority');
const { createSensorAssignmentDomain } = require('../../../lib/sensor-assignment-domain');
const { createSensorAssignmentMachine } = require('../../../lib/services/sensor-assignment-machine');
const { createSensorLogicalPurposeDomain } = require('../../../lib/sensor-logical-purpose-domain');
const { createSensorLogicalSeriesDomain } = require('../../../lib/sensor-logical-series-domain');
const canonical = require('../../../lib/sensor-assignment-canonical');
const v3 = require('../../../lib/sensor-assignment-v3-canonical');

const { createPilotDbFixture, sha256Hex } = require('./pilot-db-fixtures');
const {
  exercisePilotProcessConcurrency,
  exercisePilotProcessSigkill
} = require('./pilot-db-process');

function assertUnknownTerrariumRejected(service, producer, generation, sequence, nowIso) {
  const roguePayload = {
    producer_id: producer,
    generation_id: generation,
    sequence,
    event_type: 'reading',
    terrarium_id: 'unknown-terra-override-rogue',
    label: 'temp',
    config_revision_id: 'config-a',
    calibration_revision_id: 'calibration-a',
    observed_at_utc: nowIso,
    original_timestamp: nowIso,
    source_timezone: 'UTC',
    raw_value: 25.0,
    raw_unit: 'C',
    calibrated_value: 25.0,
    calibrated_unit: 'C'
  };
  const rogueEvent = { ...roguePayload, payload_hash: hashSensorPayload(roguePayload) };

  const unknownTerrariumBatch = {
    batch_id: 'qual-batch-unknown-terra',
    node_id: 'node-a',
    producer_id: producer,
    generation_id: generation,
    fence: 1,
    terrarium_id: 'unknown-terra-override-rogue',
    label: 'temp',
    events: [rogueEvent]
  };
  let unknownRejected = false;
  try {
    service.ingest(unknownTerrariumBatch);
  } catch (err) {
    if (err.code === 'SENSOR_TERRARIUM_UNKNOWN' || err.code === 'SENSOR_AUTHORITY_TERRARIUM_INVALID') {
      unknownRejected = true;
    }
  }
  if (!unknownRejected) throw new Error('Unknown explicit terrarium was not rejected');
}

function exerciseIngestCoreBatches(service, pilotFixture, scale, terrariumId, producer, generation, nowIso) {
  // Strict generated registry: unknown explicit terrarium must reject with no fallback
  assertUnknownTerrariumRejected(service, producer, generation, scale + 3, nowIso);

  // Valid batch with reading and gap marker
  const release1 = service.admitIngest();
  const nextSeq1 = scale + 4;
  const nextSeqGap = scale + 5;
  const payload1 = {
    producer_id: producer,
    generation_id: generation,
    sequence: nextSeq1,
    event_type: 'reading',
    terrarium_id: terrariumId,
    label: 'temp',
    config_revision_id: 'config-a',
    calibration_revision_id: 'calibration-a',
    observed_at_utc: nowIso,
    original_timestamp: nowIso,
    source_timezone: 'UTC',
    raw_value: 26.5,
    raw_unit: 'C',
    calibrated_value: 26.5,
    calibrated_unit: 'C'
  };
  const event1 = { ...payload1, payload_hash: hashSensorPayload(payload1) };

  const gapPayload = {
    producer_id: producer,
    generation_id: generation,
    sequence: nextSeqGap,
    event_type: 'gap_marker',
    terrarium_id: terrariumId,
    label: 'temp',
    config_revision_id: 'config-a',
    calibration_revision_id: 'calibration-a',
    observed_at_utc: nowIso,
    original_timestamp: nowIso,
    source_timezone: 'UTC',
    gap_range_end: nextSeqGap + 2,
    gap_reason: 'local_storage'
  };
  const eventGap = { ...gapPayload, payload_hash: hashSensorPayload(gapPayload) };

  const batch1 = {
    batch_id: 'qual-batch-pilot-1',
    node_id: 'node-a',
    producer_id: producer,
    generation_id: generation,
    fence: 1,
    terrarium_id: terrariumId,
    label: 'temp',
    events: [event1, eventGap]
  };

  const txIngest1 = pilotFixture.ledger.transact({
    transactionId: 'tx-pilot-ingest-batch1',
    writerId: 'sensor-authority',
    requestDigest: sha256Hex('req-pilot-ingest-batch1')
  }, () => service.ingest(batch1, release1.lease));
  release1();
  if (!txIngest1.result?.acknowledged) throw new Error('Valid batch ingest failed');

  // Exact replay
  const txReplay = pilotFixture.ledger.transact({
    transactionId: 'tx-pilot-ingest-replay',
    writerId: 'sensor-authority',
    requestDigest: sha256Hex('req-pilot-ingest-replay')
  }, () => service.ingest(batch1));
  if (!txReplay.result?.acknowledged) throw new Error('Exact replay failed');

  // Conflicting payload reject
  let conflictRejected = false;
  try {
    const conflictingEvent = { ...event1, raw_value: 99.9, payload_hash: hashSensorPayload({ ...payload1, raw_value: 99.9 }) };
    pilotFixture.ledger.transact({
      transactionId: 'tx-pilot-conflict',
      writerId: 'sensor-authority',
      requestDigest: sha256Hex('req-pilot-conflict')
    }, () => service.ingest({ ...batch1, events: [conflictingEvent] }));
  } catch (_) {
    conflictRejected = true;
  }
  if (!conflictRejected) throw new Error('Conflicting payload was not rejected');

  return { batch1, payload1, nextSeqGap };
}

function exerciseIngestMaintenance(service, pilotFixture, batch1, payload1, nextSeqGap) {
  const preadmittedRelease = service.admitIngest();
  const maintOpId = '00000000-0000-4000-8000-000000000099';

  pilotFixture.ledger.transact({
    transactionId: `tx-maint-begin-${maintOpId}`,
    writerId: 'sensor-authority',
    requestDigest: sha256Hex(`req-maint-begin-${maintOpId}`)
  }, () => {
    service.beginMaintenance({ operationId: maintOpId, owner: 'qual-maint', type: 'restore', scope: 'all' });
  });

  let newIngestRejected = false;
  try {
    service.admitIngest();
  } catch (err) {
    if (err.code === 'SENSOR_AUTHORITY_MAINTENANCE') newIngestRejected = true;
  }
  if (!newIngestRejected) throw new Error('New admission was not rejected while draining');

  const nextSeqPre = nextSeqGap + 3;
  const prePayload = { ...payload1, sequence: nextSeqPre };
  const preEvent = { ...prePayload, payload_hash: hashSensorPayload(prePayload) };
  const preBatch = { ...batch1, batch_id: 'qual-pre-batch', events: [preEvent] };

  const txPre = pilotFixture.ledger.transact({
    transactionId: 'tx-pilot-preadmitted-batch',
    writerId: 'sensor-authority',
    requestDigest: sha256Hex('req-pilot-preadmitted-batch')
  }, () => service.ingest(preBatch, preadmittedRelease.lease));
  if (!txPre.result?.acknowledged) throw new Error('Preadmitted work failed under draining');

  let holdRefused = false;
  try {
    service.holdMaintenance(maintOpId);
  } catch (err) {
    if (err.code === 'SENSOR_COORDINATOR_DRAINING') holdRefused = true;
  }
  if (!holdRefused) throw new Error('Hold maintenance did not refuse while work was undrained');

  preadmittedRelease();

  pilotFixture.ledger.transact({
    transactionId: `tx-maint-hold-${maintOpId}`,
    writerId: 'sensor-authority',
    requestDigest: sha256Hex(`req-maint-hold-${maintOpId}`)
  }, () => {
    const holdRes = service.holdMaintenance(maintOpId);
    if (holdRes.phase !== 'held') throw new Error('Hold maintenance failed');
  });

  pilotFixture.ledger.transact({
    transactionId: `tx-maint-hb-${maintOpId}`,
    writerId: 'sensor-authority',
    requestDigest: sha256Hex(`req-maint-hb-${maintOpId}`)
  }, () => service.heartbeat(maintOpId));

  pilotFixture.ledger.transact({
    transactionId: `tx-maint-rel-${maintOpId}`,
    writerId: 'sensor-authority',
    requestDigest: sha256Hex(`req-maint-rel-${maintOpId}`)
  }, () => service.releaseMaintenance(maintOpId));

  return { nextSeqPre };
}

function exerciseIngestNestedLedger(service, pilotFixture, batch1, payload1, nextSeqPre) {
  const nestedTx = pilotFixture.ledger.transact({
    transactionId: 'tx-pilot-nested-ingest',
    writerId: 'sensor-authority',
    requestDigest: sha256Hex('req-pilot-nested')
  }, () => {
    const seqNested = nextSeqPre + 2;
    const nestedPayload = { ...payload1, sequence: seqNested };
    const nestedEvent = { ...nestedPayload, payload_hash: hashSensorPayload(nestedPayload) };
    const nestedBatch = { ...batch1, batch_id: 'qual-nested-batch', events: [nestedEvent] };
    const rel = service.admitIngest();
    const res = service.ingest(nestedBatch, rel.lease);
    rel();
    return { nestedCommitted: res.acknowledged, seq: seqNested };
  });

  if (!nestedTx.result?.nestedCommitted) {
    throw new Error('Nested ledger ingest transaction failed');
  }
}

async function exercisePilotIngestWorkflows({ pilotFixture, scale = 16, terrariumId = 'forest-1' }) {
  const proxiedDb = new Proxy(pilotFixture.db, {
    get(target, prop, receiver) {
      if (prop === 'close') return () => {};
      return Reflect.get(target, prop, receiver);
    }
  });

  const service = createSensorAuthorityService({
    config: { enabled: true, runtimeSchema: 'v11', dbPath: pilotFixture.dbPath },
    openStore: () => proxiedDb,
    hashPayload: hashSensorPayload,
    authorizeAssignmentInTransaction: (database, valid) => {
      if (valid.terrariumId !== terrariumId) {
        const err = new Error(`Unknown terrarium id: ${valid.terrariumId}`);
        err.code = 'SENSOR_TERRARIUM_UNKNOWN';
        throw err;
      }
      return createSensorAssignmentDomain({ database, now: () => Date.now() }).authorizeIngestInTransaction(valid);
    },
    validateTerrarium: id => id === terrariumId,
    now: () => Date.now()
  });

  try {
    const producer = 'producer-a';
    const generation = 'generation-a';
    const nowIso = new Date().toISOString();

    const { batch1, payload1, nextSeqGap } = exerciseIngestCoreBatches(
      service, pilotFixture, scale, terrariumId, producer, generation, nowIso
    );

    const { nextSeqPre } = exerciseIngestMaintenance(service, pilotFixture, batch1, payload1, nextSeqGap);

    exerciseIngestNestedLedger(service, pilotFixture, batch1, payload1, nextSeqPre);

    return {
      workflow: 'pilot-sensor-authority-ingest',
      executed: [
        'strict-registry-unknown-reject',
        'admit-ingest',
        'gap-marker-ingest',
        'exact-replay',
        'conflict-reject',
        'draining-accepts-preadmitted',
        'draining-rejects-new',
        'hold-refuses-until-drained',
        'heartbeat',
        'release-maintenance',
        'nested-ledger-savepoint'
      ],
      status: 'PASSED'
    };
  } finally {
    service.close();
  }
}

function exercisePilotLogicalSeriesWorkflows({ pilotFixture, terrariumId = 'forest-1' }) {
  const opIdPurpose = crypto.randomUUID();
  const txPurpose = pilotFixture.ledger.transact({
    transactionId: `tx-purpose-${opIdPurpose}`,
    writerId: 'sensor-authority',
    requestDigest: sha256Hex(`req-purpose-${opIdPurpose}`)
  }, txDb => {
    const purposeDomain = createSensorLogicalPurposeDomain({ database: txDb });
    const series = txDb.prepare('SELECT series_id, purpose_version FROM sensor_logical_series LIMIT 1').get();
    if (!series) throw new Error('Missing seed series for purpose update');

    return purposeDomain.updatePurpose({
      contract_version: 'sensor-logical-purpose-update-v1',
      operation_id: opIdPurpose,
      series_id: series.series_id,
      base_purpose_version: series.purpose_version,
      purpose: 'ambient_temperature_pilot_verified'
    });
  });

  if (txPurpose.result.result !== 'updated') throw new Error('Purpose update failed');

  const opIdRename = crypto.randomUUID();
  const txRename = pilotFixture.ledger.transact({
    transactionId: `tx-rename-${opIdRename}`,
    writerId: 'sensor-authority',
    requestDigest: sha256Hex(`req-rename-${opIdRename}`)
  }, txDb => {
    const seriesDomain = createSensorLogicalSeriesDomain({ database: txDb });
    const series = txDb.prepare('SELECT series_id, name_version FROM sensor_logical_series LIMIT 1').get();
    if (!series) throw new Error('Missing seed series for series rename');

    return seriesDomain.renameLogicalSeries({
      operation_id: opIdRename,
      series_id: series.series_id,
      base_name_version: series.name_version,
      name: 'Pilot Primary Temperature Sensor'
    });
  });

  if (txRename.result.result !== 'renamed') throw new Error('Series rename failed');

  return {
    workflow: 'pilot-logical-series',
    executed: ['purpose-update-ledger-tracked', 'series-rename-ledger-tracked'],
    status: 'PASSED'
  };
}

function exercisePilotAssignmentCancelWorkflows(domain, dbFixture, nodeId, terrariumId) {
  const nodeMap = domain.getNodeMap(nodeId);
  const opIdCancel = '00000000-0000-4000-8000-000000000082';

  const assignRes = dbFixture.ledger.transact({
    transactionId: `tx-assign-${opIdCancel}`,
    writerId: 'assignment-domain',
    requestDigest: sha256Hex(`req-assign-${opIdCancel}`)
  }, () => {
    return domain.assign({
      operation_id: opIdCancel,
      node_id: nodeId,
      base_version: nodeMap.node_version,
      destination: {
        channel: 2,
        terrarium: terrariumId,
        name: 'Pilot Cancel Test Series',
        purpose: 'ambient_temperature'
      }
    });
  });
  if (assignRes.result.phase !== 'requested') throw new Error('Assign did not enter requested phase');

  const preStaged = dbFixture.db.prepare(
    "SELECT count(*) as c FROM sensor_logical_series WHERE status='staged' AND series_id=?"
  ).get(`series-${opIdCancel}`).c;
  if (preStaged !== 1) throw new Error('Pre-cancel staged series was not created');

  const cancelRes = dbFixture.ledger.transact({
    transactionId: `tx-cancel-${opIdCancel}`,
    writerId: 'assignment-domain',
    requestDigest: sha256Hex(`req-cancel-${opIdCancel}`)
  }, () => domain.cancel(opIdCancel));

  if (cancelRes.result.phase !== 'cancelled') throw new Error('Requested cancel failed');

  const postStaged = dbFixture.db.prepare(
    "SELECT count(*) as c FROM sensor_logical_series WHERE status='staged' AND series_id=?"
  ).get(`series-${opIdCancel}`).c;
  if (postStaged !== 0) throw new Error('Post-cancel staged series was not cleaned up');
}

function exercisePilotAssignmentReceiptPhases({
  machine,
  domain,
  dbFixture,
  nodeId,
  opId,
  terrariumId,
  disposableSecret,
  credentialId
}) {
  const op = dbFixture.db.prepare('SELECT * FROM sensor_assignment_operations WHERE operation_id=?').get(opId);
  const req = dbFixture.db.prepare('SELECT request_hash FROM sensor_assignment_requests WHERE operation_id=?').get(opId);
  const opSet = JSON.parse(op.operation_set_blob);
  const oldPtr = opSet.replaced[0].old;
  const newPtr = opSet.replaced[0].new;

  const ackRes = dbFixture.ledger.transact({
    transactionId: `tx-ack-${opId}`,
    writerId: 'assignment-machine',
    requestDigest: sha256Hex(`req-ack-${opId}`)
  }, () => {
    return machine.acknowledge({
      node_id: nodeId,
      operation_id: opId,
      request_sha256: req.request_hash,
      operation_set_sha256: op.operation_set_hash,
      staged: [...opSet.replaced, ...opSet.added].map(e => e.new)
    });
  });

  if (!ackRes.result.value?.authorization || !ackRes.result.value?.grant) {
    throw new Error('Machine acknowledge failed');
  }

  const serverMaxSeq = dbFixture.db.prepare(
    'SELECT COALESCE(MAX(sequence), 0) as m FROM sensor_events WHERE producer_id=? AND generation_id=?'
  ).get(oldPtr.producer_id, oldPtr.generation_id).m;

  const validReceipt = canonical.canonicalReceipt({
    contract_version: 'bw07-config-transition-receipt-v1',
    operation_id: opId,
    request_sha256: req.request_hash,
    operation_set_sha256: op.operation_set_hash,
    authorization_sha256: ackRes.result.value.authorization.sha256,
    grant_sha256: ackRes.result.value.grant.sha256,
    retained: [],
    new: [newPtr],
    old_seals: [{
      terrarium_id: terrariumId,
      label: 'temp',
      producer_id: oldPtr.producer_id,
      generation_id: oldPtr.generation_id,
      final_sequence: serverMaxSeq + 10
    }],
    local_committed_at: 1760000000000
  });

  const receiptSig = v3.hmac(disposableSecret, 'bw07-config-transition-receipt-v1', opId, validReceipt.sha256);

  // PRESERVE PHASE BOUNDARIES: acceptReceipt in Phase 1, commitAcceptedReceipt in Phase 2
  dbFixture.ledger.transact({
    transactionId: `tx-accept-receipt-${opId}`,
    writerId: 'assignment-machine',
    requestDigest: sha256Hex(`req-accept-receipt-${opId}`)
  }, () => {
    domain.acceptReceipt({
      operationId: opId,
      receiptBlob: Buffer.from(validReceipt.bytes),
      receiptHash: validReceipt.sha256,
      acceptedTransportSigner: credentialId,
      signature: receiptSig
    });
  });

  dbFixture.ledger.transact({
    transactionId: `tx-commit-receipt-${opId}`,
    writerId: 'assignment-machine',
    requestDigest: sha256Hex(`req-commit-receipt-${opId}`)
  }, () => {
    domain.commitAcceptedReceipt({ operationId: opId });
  });

  return { oldPtr, newPtr };
}

function exercisePilotBlockedCommitNegative(scratchRoot, terrariumId, nodeId, credentialId, disposableSecret) {
  const lowScratch = path.join(scratchRoot, 'low-watermark-pilot');
  const lowFixture = createPilotDbFixture({ scratchRoot: lowScratch, scale: 16, terrariumId });
  try {
    const lowDomain = createSensorAssignmentDomain({
      database: lowFixture.db,
      now: () => 1760000000000,
      randomUUID: () => crypto.randomUUID()
    });
    const lowMap = lowDomain.getNodeMap(nodeId);
    const opIdLow = '00000000-0000-4000-8000-000000000083';

    lowFixture.ledger.transact({
      transactionId: `tx-req-low-${opIdLow}`,
      writerId: 'assignment-domain',
      requestDigest: sha256Hex(`req-req-low-${opIdLow}`)
    }, () => {
      lowDomain.request({
        operation_id: opIdLow,
        node_id: nodeId,
        base_version: lowMap.node_version,
        intent: 'save',
        history_policy: 'preserve',
        probes: [{ channel: 1, terrarium: terrariumId, label: 'temp' }],
        reset_scopes: [],
        confirm_remove_all: false
      });
    });

    const lowMachine = createSensorAssignmentMachine({
      withAssignmentRequest: cb => cb(lowDomain),
      readSecret: () => disposableSecret,
      resolveActiveSigner: () => ({ credentialId }),
      assignmentPublishEnabled: true,
      now: () => 1760000000000
    });

    lowFixture.ledger.transact({
      transactionId: `tx-fetch-low-${opIdLow}`,
      writerId: 'assignment-machine',
      requestDigest: sha256Hex(`req-fetch-low-${opIdLow}`)
    }, () => {
      lowMachine.fetch({ node_id: nodeId, allow_publish: true });
    });

    const lowOp = lowFixture.db.prepare('SELECT * FROM sensor_assignment_operations WHERE operation_id=?').get(opIdLow);
    const lowReq = lowFixture.db.prepare('SELECT request_hash FROM sensor_assignment_requests WHERE operation_id=?').get(opIdLow);
    const lowSet = JSON.parse(lowOp.operation_set_blob);
    const lowOldPtr = lowSet.replaced[0].old;
    const lowNewPtr = lowSet.replaced[0].new;

    const lowAck = lowFixture.ledger.transact({
      transactionId: `tx-ack-low-${opIdLow}`,
      writerId: 'assignment-machine',
      requestDigest: sha256Hex(`req-ack-low-${opIdLow}`)
    }, () => {
      return lowMachine.acknowledge({
        node_id: nodeId,
        operation_id: opIdLow,
        request_sha256: lowReq.request_hash,
        operation_set_sha256: lowOp.operation_set_hash,
        staged: [...lowSet.replaced, ...lowSet.added].map(e => e.new)
      });
    });

    const lowReceipt = canonical.canonicalReceipt({
      contract_version: 'bw07-config-transition-receipt-v1',
      operation_id: opIdLow,
      request_sha256: lowReq.request_hash,
      operation_set_sha256: lowOp.operation_set_hash,
      authorization_sha256: lowAck.result.value.authorization.sha256,
      grant_sha256: lowAck.result.value.grant.sha256,
      retained: [],
      new: [lowNewPtr],
      old_seals: [{
        terrarium_id: terrariumId,
        label: 'temp',
        producer_id: lowOldPtr.producer_id,
        generation_id: lowOldPtr.generation_id,
        final_sequence: 0 // Insufficient watermark!
      }],
      local_committed_at: 1760000000000
    });

    const lowSig = v3.hmac(disposableSecret, 'bw07-config-transition-receipt-v1', opIdLow, lowReceipt.sha256);

    // Phase 1: acceptReceipt in ledger
    lowFixture.ledger.transact({
      transactionId: `tx-accept-receipt-low-${opIdLow}`,
      writerId: 'assignment-machine',
      requestDigest: sha256Hex(`req-accept-low-${opIdLow}`)
    }, () => {
      lowDomain.acceptReceipt({
        operationId: opIdLow,
        receiptBlob: Buffer.from(lowReceipt.bytes),
        receiptHash: lowReceipt.sha256,
        acceptedTransportSigner: credentialId,
        signature: lowSig
      });
    });

    // Phase 2: commitAcceptedReceipt throws, Phase 3: blockReceiptCommit in ledger
    let blockedCaught = false;
    try {
      lowDomain.commitAcceptedReceipt({ operationId: opIdLow });
    } catch (err) {
      if (err.code === 'SENSOR_ASSIGNMENT_RECEIPT_COMMIT_BLOCKED') {
        blockedCaught = true;
        lowFixture.ledger.transact({
          transactionId: `tx-block-commit-${opIdLow}`,
          writerId: 'assignment-machine',
          requestDigest: sha256Hex(`req-block-low-${opIdLow}`)
        }, () => {
          lowDomain.blockReceiptCommit(opIdLow);
        });
      }
    }
    if (!blockedCaught) throw new Error('Insufficient watermark commit was not blocked');

    // Both accepted receipt and blocked commit retained durably in ledger
    const journalEntries = lowFixture.db.prepare(
      'SELECT transaction_id FROM _bw_journal ORDER BY sequence'
    ).all();
    const hasAccept = journalEntries.some(j => j.transaction_id.includes('accept-receipt-low'));
    const hasBlock = journalEntries.some(j => j.transaction_id.includes('block-commit'));
    if (!hasAccept || !hasBlock) {
      throw new Error('Both accepted receipt and blocked commit were not retained in ledger');
    }
  } finally {
    lowFixture.close();
  }
}

async function exercisePilotAssignmentWorkflows({ pilotFixture, terrariumId = 'forest-1' }) {
  const nodeId = 'node-a';
  const credentialId = 'cred-canary-1';
  const disposableSecret = Buffer.alloc(32, 88);

  const domain = createSensorAssignmentDomain({
    database: pilotFixture.db,
    now: () => 1760000000000,
    randomUUID: () => crypto.randomUUID()
  });

  // 1. Assign and cancel
  exercisePilotAssignmentCancelWorkflows(domain, pilotFixture, nodeId, terrariumId);

  // 2. Full request
  const opId1 = '00000000-0000-4000-8000-000000000081';
  const cleanMap = domain.getNodeMap(nodeId);

  pilotFixture.ledger.transact({
    transactionId: `tx-req-${opId1}`,
    writerId: 'assignment-domain',
    requestDigest: sha256Hex(`req-req-${opId1}`)
  }, () => {
    domain.request({
      operation_id: opId1,
      node_id: nodeId,
      base_version: cleanMap.node_version,
      intent: 'save',
      history_policy: 'preserve',
      probes: [{ channel: 1, terrarium: terrariumId, label: 'temp' }],
      reset_scopes: [],
      confirm_remove_all: false
    });
  });

  // Negative: Premature commit
  let prematureRejected = false;
  try {
    domain.commitAcceptedReceipt({ operationId: opId1 });
  } catch (err) {
    if (err.code === 'SENSOR_ASSIGNMENT_OPERATION_UNAVAILABLE' || err.code === 'SENSOR_ASSIGNMENT_RECEIPT_COMMIT_BLOCKED') {
      prematureRejected = true;
    }
  }
  if (!prematureRejected) throw new Error('Premature commit was not rejected');

  // 3. Machine fetch
  const machine = createSensorAssignmentMachine({
    withAssignmentRequest: cb => cb(domain),
    readSecret: () => disposableSecret,
    resolveActiveSigner: () => ({ credentialId }),
    assignmentPublishEnabled: true,
    now: () => 1760000000000
  });

  const fetchRes = pilotFixture.ledger.transact({
    transactionId: `tx-fetch-${opId1}`,
    writerId: 'assignment-machine',
    requestDigest: sha256Hex(`req-fetch-${opId1}`)
  }, () => machine.fetch({ node_id: nodeId, allow_publish: true }));

  if (!fetchRes.result.value?.operation) throw new Error('Assignment fetch failed');

  // Negative: cancel after publish
  let cancelAfterPublishRejected = false;
  try {
    domain.cancel(opId1);
  } catch (err) {
    if (err.code === 'SENSOR_ASSIGNMENT_OPERATION_UNAVAILABLE') cancelAfterPublishRejected = true;
  }
  if (!cancelAfterPublishRejected) throw new Error('Cancel after publish was not rejected');

  // 4. Receipt & commit phases
  const { oldPtr } = exercisePilotAssignmentReceiptPhases({
    machine,
    domain,
    dbFixture: pilotFixture,
    nodeId,
    opId: opId1,
    terrariumId,
    disposableSecret,
    credentialId
  });

  // 5. Insufficient watermark negative test
  exercisePilotBlockedCommitNegative(pilotFixture.scratchRoot, terrariumId, nodeId, credentialId, disposableSecret);

  // 6. State events triggers verified
  const stateEvents = pilotFixture.db.prepare(
    'SELECT * FROM sensor_assignment_state_events WHERE operation_id=? ORDER BY ordinal'
  ).all(opId1);
  if (stateEvents.length < 3) throw new Error('Trigger-created state events were not recorded');

  // 7. Durability after reopen
  pilotFixture.close();
  const { db: reopenedDb } = pilotFixture.reopen();
  const generationState = reopenedDb.prepare(
    'SELECT state FROM sensor_generations WHERE producer_id=? AND generation_id=?'
  ).get(oldPtr.producer_id, oldPtr.generation_id);
  if (generationState?.state !== 'retired') throw new Error('Retired generation state not persistent');

  return {
    workflow: 'pilot-sensor-assignment-transitions',
    executed: [
      'logical-assign-pre-state',
      'requested-cancel-post-state',
      'premature-commit-reject',
      'fetch-publication',
      'cancel-after-publish-reject',
      'machine-acknowledge-hmac',
      'preserved-phase-boundaries-receipt-commit',
      'insufficient-watermark-durably-blocked',
      'state-events-triggers-verified',
      'reopen-durability-verified'
    ],
    status: 'PASSED'
  };
}

async function runPilotDbQualification({
  scratchRoot,
  scale = 16,
  terrariumId = 'forest-1',
  epoch = crypto.randomUUID()
} = {}) {
  const fixture = createPilotDbFixture({ scratchRoot, scale, terrariumId, epoch });
  try {
    const ingest = await exercisePilotIngestWorkflows({ pilotFixture: fixture, scale, terrariumId });
    const logicalSeries = exercisePilotLogicalSeriesWorkflows({ pilotFixture: fixture, terrariumId });
    const assignment = await exercisePilotAssignmentWorkflows({ pilotFixture: fixture, terrariumId });
    const concurrency = await exercisePilotProcessConcurrency({ dbPath: fixture.dbPath });
    const sigkill = exercisePilotProcessSigkill({ dbPath: fixture.dbPath });

    const totalJournal = fixture.db.prepare('SELECT count(*) as c FROM _bw_journal').get().c;
    const cur = fixture.ledger.cursor();

    return {
      workflow: 'bw-c20-pilot-native-db',
      status: 'PASSED',
      nativeAdmission: 'BLOCKED',
      roots: { A: 'BLOCKED', N: 'BLOCKED', T: 'BLOCKED', R: 'BLOCKED' },
      disposition: 'COMPONENT_RESEARCH_COUPLED',
      workflows: {
        ingest,
        logicalSeries,
        assignment,
        concurrency,
        sigkill
      },
      counters: {
        totalJournalEntries: totalJournal,
        lastSequence: cur.sequence,
        noO1Claim: true
      }
    };
  } finally {
    fixture.close();
  }
}

module.exports = {
  exercisePilotProcessConcurrency,
  exercisePilotProcessSigkill,
  exercisePilotIngestWorkflows,
  exercisePilotLogicalSeriesWorkflows,
  exercisePilotAssignmentWorkflows,
  runPilotDbQualification
};
