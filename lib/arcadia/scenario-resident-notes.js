'use strict';

const crypto = require('crypto');
const { addDays } = require('./scenario-clock');
const { TERRARIUM_ID, residentNoteId, residentNoteRevisionId } = require('./scenario-ids');
const { computeRequestHash } = require('../resident-note-ledger');

const CANONICAL_RESIDENT_NOTE_BEATS = [
  {
    offsetDays: 0,
    resident_id: 'godofredo',
    timeOfDay: '14:15:00',
    note: 'Moved to the upper basking branch after afternoon misting.'
  },
  {
    offsetDays: -3,
    resident_id: 'godofredo',
    timeOfDay: '11:00:00',
    note: 'Active near the feeding ledge; prepared diet refreshed.',
    revisions: [
      {
        timeOfDay: '11:25:00',
        note: 'Active near the upper cork branch; prepared diet refreshed and feeding ledge wiped down.'
      }
    ]
  },
  {
    offsetDays: -4,
    resident_id: 'aurora',
    timeOfDay: '10:30:00',
    note: 'Resting in the mid-level foliage hide; steady posture during morning check.'
  },
  {
    offsetDays: -7,
    resident_id: 'godofredo',
    timeOfDay: '16:30:00',
    note: 'Shed completed in one piece; clear skin shed found on lower cork bark.'
  }
];

function buildResidentNoteRows(anchorDate, seed, beat, index, contextEpoch) {
  const dateStr = addDays(anchorDate, beat.offsetDays);
  const noteId = residentNoteId(seed, dateStr, index);
  const rootRevisionId = noteId;
  const rootEnteredAt = `${dateStr}T${beat.timeOfDay}.000Z`;

  const rootBody = {
    context_epoch: contextEpoch,
    date: dateStr,
    note: beat.note,
    operation_id: noteId
  };
  const rootRequestHash = computeRequestHash(crypto, {
    operation: 'create',
    body: rootBody,
    terrarium_id: TERRARIUM_ID,
    resident_id: beat.resident_id,
    note_id: null
  });

  const rootEntry = {
    type: 'resident_note',
    version: 1,
    note_id: noteId,
    revision_id: rootRevisionId,
    revises: null,
    terrarium_id: TERRARIUM_ID,
    resident_id: beat.resident_id,
    date: dateStr,
    note: beat.note,
    source: null,
    context_epoch: contextEpoch,
    entered_at: rootEnteredAt,
    actor: { kind: 'demo', label: 'Demo keeper' },
    request_hash: rootRequestHash
  };

  const rows = [rootEntry];

  if (Array.isArray(beat.revisions)) {
    let prevRevId = rootRevisionId;
    beat.revisions.forEach((rev, revIndex) => {
      const revisionId = residentNoteRevisionId(seed, dateStr, index, revIndex + 1);
      const revEnteredAt = `${dateStr}T${rev.timeOfDay}.000Z`;
      const revBody = {
        context_epoch: contextEpoch,
        note: rev.note,
        operation_id: revisionId,
        revises: prevRevId
      };
      const revRequestHash = computeRequestHash(crypto, {
        operation: 'revise',
        body: revBody,
        terrarium_id: TERRARIUM_ID,
        resident_id: beat.resident_id,
        note_id: noteId
      });

      rows.push({
        type: 'resident_note',
        version: 1,
        note_id: noteId,
        revision_id: revisionId,
        revises: prevRevId,
        terrarium_id: TERRARIUM_ID,
        resident_id: beat.resident_id,
        date: dateStr,
        note: rev.note,
        source: null,
        context_epoch: contextEpoch,
        entered_at: revEnteredAt,
        actor: { kind: 'demo', label: 'Demo keeper' },
        request_hash: revRequestHash
      });

      prevRevId = revisionId;
    });
  }

  return { date: dateStr, rows };
}

function buildResidentNotes(anchorDate, seed, options = {}) {
  const minOffset = -(options && options.rollingDays ? options.rollingDays - 1 : 364);
  const contextEpoch = crypto.createHash('sha256').update(`${seed}:resident-notes:context_epoch`).digest('hex');
  const notesByDate = new Map();

  CANONICAL_RESIDENT_NOTE_BEATS.forEach((beat, index) => {
    if (beat.offsetDays < minOffset) return;
    const { date, rows } = buildResidentNoteRows(anchorDate, seed, beat, index, contextEpoch);
    const existing = notesByDate.get(date) || [];
    existing.push(...rows);
    notesByDate.set(date, existing);
  });

  return notesByDate;
}

function foldResidentNotesIntoObservations(observationsByDate, residentNotesByDate) {
  for (const [date, entries] of residentNotesByDate.entries()) {
    const existing = observationsByDate.get(date) || [];
    existing.push(...entries);
    observationsByDate.set(date, existing);
  }
  return observationsByDate;
}

module.exports = {
  CANONICAL_RESIDENT_NOTE_BEATS,
  buildResidentNotes,
  foldResidentNotesIntoObservations
};
