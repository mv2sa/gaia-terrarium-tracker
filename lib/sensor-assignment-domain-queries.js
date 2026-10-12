'use strict';

const canonical = require('./sensor-assignment-canonical');

function createSensorAssignmentQueries({ database, hash, stored, fail }) {
  function getOperation(operationId) {
    canonical.normalizeUuid(operationId);
    const row = database.prepare('SELECT o.operation_id,o.node_id,o.desired_blob,o.desired_hash,o.operation_set_blob,o.operation_set_hash,o.phase,o.blocked_code,o.pinned_credential_id,r.intent,r.base_version,r.request_hash FROM sensor_assignment_operations o JOIN sensor_assignment_requests r ON r.operation_id=o.operation_id WHERE o.operation_id=?').get(operationId);
    if (!row) return null;
    for (const [blob, digest] of [['desired_blob', 'desired_hash'], ['operation_set_blob', 'operation_set_hash']]) if (!Buffer.isBuffer(row[blob]) || hash(row[blob]) !== row[digest]) fail('SENSOR_ASSIGNMENT_ARTIFACT_TAMPERED', 'Stored operation hash is invalid.');
    try {
      const desired = JSON.parse(row.desired_blob.toString('utf8')); const operationSet = JSON.parse(row.operation_set_blob.toString('utf8'));
      if (!stored.canonicalStoredNodeMap(desired.node_id, desired.probes).bytes.equals(row.desired_blob) || !stored.canonicalStoredOperationSet(operationSet).bytes.equals(row.operation_set_blob)) throw new Error('canonical');
    } catch (_) { fail('SENSOR_ASSIGNMENT_ARTIFACT_TAMPERED', 'Stored operation is not canonical.'); }
    return row;
  }

  function getAcknowledgment(operationId) {
    canonical.normalizeUuid(operationId);
    const row = database.prepare('SELECT authorization_blob,authorization_hash,authorization_signature,grant_blob,grant_hash,grant_signature,signing_credential_id FROM sensor_assignment_artifacts WHERE operation_id=?').get(operationId);
    return row || null;
  }

  function credentialPins(credentialId) {
    canonical.normalizeId(credentialId, 'credential_id');
    return database.prepare("SELECT operation_id,node_id,phase FROM sensor_assignment_operations WHERE pinned_credential_id=? AND phase IN ('published','acknowledged','switched') ORDER BY operation_id").all(credentialId);
  }

  function activeSigner(nodeId) {
    const row = database.prepare("SELECT credential_id FROM sensor_node_credentials WHERE node_id=? AND state='active'").get(canonical.normalizeId(nodeId, 'node_id'));
    if (!row) fail('SENSOR_ASSIGNMENT_SIGNER_UNAVAILABLE', 'Active signer is unavailable.');
    return { credentialId: row.credential_id };
  }

  function transition(operationId) {
    const row = database.prepare('SELECT * FROM sensor_assignment_operations WHERE operation_id=?').get(canonical.normalizeUuid(operationId));
    if (!row) fail('SENSOR_ASSIGNMENT_OPERATION_UNAVAILABLE', 'Operation is unavailable.');
    return row;
  }

  function operationSets(operationId) {
    const revision = (table, id) => { const row=database.prepare(`SELECT revision_id,payload_json,payload_hash FROM ${table} WHERE revision_id=?`).get(id);return{id:row.revision_id,sha256:row.payload_hash,payload:row.payload_json}; };
    const pointer = (row, prefix) => row[`${prefix}_producer_id`] === null ? null : { terrarium_id:row.terrarium,label:row.label,producer_id:row[`${prefix}_producer_id`],generation_id:row[`${prefix}_generation_id`],fence:row[`${prefix}_fence`],config_revision:revision('sensor_config_revisions',row[`${prefix}_config_revision_id`]),calibration_revision:revision('sensor_calibration_revisions',row[`${prefix}_calibration_revision_id`]) };
    const old=[],retained=[],next=[],staged=[];
    for (const row of database.prepare('SELECT * FROM sensor_assignment_entries WHERE operation_id=? ORDER BY ordinal').all(operationId)) {
      const prior=pointer(row,'old'),following=pointer(row,'new');if(prior)old.push(prior);if(following)next.push(following);if(row.kind==='retained')retained.push(following);if(row.kind==='replaced'||row.kind==='added')staged.push(following);
    }
    return { old:stored.normalizeStoredPointers(old),retained:stored.normalizeStoredPointers(retained),next:stored.normalizeStoredPointers(next),staged };
  }

  return { getOperation, getAcknowledgment, credentialPins, activeSigner, transition, operationSets };
}

module.exports = { createSensorAssignmentQueries };
