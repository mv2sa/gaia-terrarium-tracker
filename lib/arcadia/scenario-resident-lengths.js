'use strict';

const crypto = require('crypto');
const { addDays } = require('./scenario-clock');
const { TERRARIUM_ID, deterministicUuid } = require('./scenario-ids');
const { stableLengthPayload, canonicalLengthMillimetres } = require('../resident-length-values');

const CANONICAL_LENGTH_BEATS = [
  {
    resident_id: 'godofredo',
    offsetDays: -10,
    measurement_type: 'svl',
    measurement_label: null,
    source_value: '115.0',
    source_unit: 'mm',
    note: 'Routine SVL measurement during morning check.'
  },
  {
    resident_id: 'godofredo',
    offsetDays: -6,
    measurement_type: 'total',
    measurement_label: null,
    source_value: '210.0',
    source_unit: 'mm',
    note: 'Routine total length measurement.'
  },
  {
    resident_id: 'godofredo',
    offsetDays: -2,
    measurement_type: 'other',
    measurement_label: 'Tail',
    source_value: '95.0',
    source_unit: 'mm',
    note: ''
  },
  {
    resident_id: 'aurora',
    offsetDays: -30,
    measurement_type: 'svl',
    measurement_label: null,
    source_value: '108.0',
    source_unit: 'mm',
    note: 'Historical SVL logged prior to rehoming.'
  },
  {
    resident_id: 'aurora',
    offsetDays: -15,
    measurement_type: 'total',
    measurement_label: null,
    source_value: '198.0',
    source_unit: 'mm',
    note: 'Historical total length recorded.'
  }
];

function buildResidentLengthEvents(anchorDate, seed, contextEpoch, terrariumId = TERRARIUM_ID) {
  return CANONICAL_LENGTH_BEATS.map(beat => {
    const dateStr = addDays(anchorDate, beat.offsetDays);
    const seriesKey = beat.measurement_type === 'other' ? `other:${beat.measurement_label}` : beat.measurement_type;
    const recordId = deterministicUuid(seed, 'resident-length', `${beat.resident_id}:${dateStr}:${seriesKey}`);
    const enteredAt = `${dateStr}T12:00:00.000Z`;
    const canonicalMm = canonicalLengthMillimetres(beat.source_value, beat.source_unit);
    const body = {
      operation_id: recordId,
      context_epoch: contextEpoch,
      measurement_type: beat.measurement_type,
      measurement_label: beat.measurement_label,
      source_value: beat.source_value,
      source_unit: beat.source_unit,
      measured_date: dateStr,
      note: beat.note || ''
    };
    const fingerprint = crypto.createHash('sha256').update(stableLengthPayload({
      body,
      corrects: null,
      resident_id: beat.resident_id,
      terrarium_id: terrariumId
    })).digest('hex');

    return {
      version: 1,
      type: 'resident_length',
      record_id: recordId,
      corrects: null,
      terrarium_id: terrariumId,
      resident_id: beat.resident_id,
      context_epoch: contextEpoch,
      measurement_type: beat.measurement_type,
      measurement_label: beat.measurement_label,
      series_key: seriesKey,
      source_value: beat.source_value,
      source_unit: beat.source_unit,
      millimetres: canonicalMm,
      measured_date: dateStr,
      entered_at: enteredAt,
      note: beat.note || '',
      actor: { kind: 'demo', label: 'Demo keeper' },
      request_hash: fingerprint
    };
  });
}

function buildResidentLengthPreferences() {
  return {
    version: 1,
    residents: {
      godofredo: { unit: 'mm' },
      aurora: { unit: 'mm' }
    }
  };
}

module.exports = {
  CANONICAL_LENGTH_BEATS,
  buildResidentLengthEvents,
  buildResidentLengthPreferences
};
