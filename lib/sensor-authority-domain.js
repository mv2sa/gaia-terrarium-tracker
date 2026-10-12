'use strict';

const MAX_EVENTS = 256;
const MAX_ID = 64;
const TYPES = new Set(['reading', 'heater_marker', 'gap_marker']);
const GAP_REASONS = new Set(['outbox_quota', 'local_storage', 'reviewed_v1']);

function domainError(code, message, retryable = false) {
  return Object.assign(new Error(message), { code, retryable });
}
function text(value, label, ascii = false) {
  if (typeof value !== 'string' || !value || [...value].length > MAX_ID || (ascii && !/^[\x21-\x7E]+$/.test(value))) throw domainError('SENSOR_BATCH_INVALID', `${label} is invalid.`);
  return value;
}
function integer(value, label) {
  if (!Number.isSafeInteger(value) || value <= 0) throw domainError('SENSOR_BATCH_INVALID', `${label} is invalid.`);
  return value;
}
function validateBatch(batch, hashPayload) {
  if (!batch || typeof batch !== 'object' || !Array.isArray(batch.events) || batch.events.length < 1 || batch.events.length > MAX_EVENTS) {
    throw domainError('SENSOR_BATCH_INVALID', 'Batch event count is invalid.');
  }
  const fixed = {
    batchId: text(batch.batch_id, 'batch_id', true), nodeId: text(batch.node_id, 'node_id', true), producerId: text(batch.producer_id, 'producer_id', true),
    generationId: text(batch.generation_id, 'generation_id', true), fence: integer(batch.fence, 'fence'),
    terrariumId: text(batch.terrarium_id, 'terrarium_id'), label: text(batch.label, 'label')
  };
  let previousEnd = 0;
  const events = batch.events.map(event => {
    if (!event || typeof event !== 'object' || !TYPES.has(event.event_type)) throw domainError('SENSOR_BATCH_INVALID', 'Event type is invalid.');
    for (const [source, expected] of [['producer_id', fixed.producerId], ['generation_id', fixed.generationId], ['terrarium_id', fixed.terrariumId], ['label', fixed.label]]) {
      if (event[source] !== expected) throw domainError('SENSOR_BATCH_SCOPE_CONFLICT', `Event ${source} crosses batch scope.`);
    }
    const sequence = integer(event.sequence, 'sequence');
    const common = ['producer_id','generation_id','sequence','event_type','payload_hash','terrarium_id','label','config_revision_id','calibration_revision_id','observed_at_utc','original_timestamp','source_timezone'];
    const typeKeys = event.event_type === 'reading' ? ['raw_value','raw_unit','calibrated_value','calibrated_unit'] : event.event_type === 'heater_marker' ? ['heater_state','heater_reason'] : ['gap_range_end','gap_reason'];
    if (Object.keys(event).some(key => !common.concat(typeKeys).includes(key))) throw domainError('SENSOR_BATCH_INVALID', 'Event contains unknown fields.');
    if (typeof event.payload_hash !== 'string' || !/^[0-9a-f]{64}$/.test(event.payload_hash)) throw domainError('SENSOR_BATCH_INVALID', 'Payload hash is invalid.');
    for (const key of ['config_revision_id','calibration_revision_id','observed_at_utc','original_timestamp','source_timezone']) text(event[key], key, key.endsWith('_revision_id'));
    if (!Number.isFinite(Date.parse(event.observed_at_utc)) || new Date(event.observed_at_utc).toISOString() !== event.observed_at_utc) throw domainError('SENSOR_BATCH_INVALID', 'Observation timestamp is invalid.');
    try { new Intl.DateTimeFormat('en-US', { timeZone: event.source_timezone }).format(); } catch (_) { throw domainError('SENSOR_BATCH_INVALID', 'Source timezone is invalid.'); }
    if (event.event_type === 'reading') {
      for (const key of ['raw_unit','calibrated_unit']) text(event[key], key);
      for (const key of ['raw_value','calibrated_value']) if (typeof event[key] !== 'number' || !Number.isFinite(event[key])) throw domainError('SENSOR_BATCH_INVALID', `${key} is invalid.`);
    } else if (event.event_type === 'heater_marker') {
      text(event.heater_state, 'heater_state'); text(event.heater_reason, 'heater_reason');
    } else if (!GAP_REASONS.has(event.gap_reason)) throw domainError('SENSOR_BATCH_GAP_INVALID', 'Gap reason is invalid.');
    if (sequence <= previousEnd) throw domainError('SENSOR_BATCH_OUT_OF_ORDER', 'Event sequence is not strictly increasing.');
    let rangeEnd = sequence;
    if (event.event_type === 'gap_marker') {
      rangeEnd = integer(event.gap_range_end, 'gap_range_end');
      if (rangeEnd < sequence) throw domainError('SENSOR_BATCH_GAP_INVALID', 'Gap marker is invalid.');
    }
    previousEnd = rangeEnd;
    const payloadHash = hashPayload(event);
    if (event.payload_hash !== payloadHash) throw domainError('SENSOR_BATCH_HASH_MISMATCH', 'Payload hash does not match canonical payload.');
    return { ...event, sequence, rangeEnd, payloadHash };
  });
  return { ...fixed, events };
}

function contiguousSequence(rows) {
  let committed = 0;
  for (const row of rows) {
    if (row.sequence > committed + 1) break;
    committed = Math.max(committed, row.event_type === 'gap_marker' ? row.range_end : row.sequence);
  }
  return committed;
}

module.exports = { domainError, validateBatch, contiguousSequence };
