'use strict';

const { TextDecoder } = require('util');

const NOTE_ID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const NON_LAYOUT_CONTROL_REGEX = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const ISO_CANONICAL_REGEX = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const REQUEST_HASH_REGEX = /^[0-9a-f]{64}$/;
const RESIDENT_NOTE_BUF = Buffer.from('resident_note');
const ESCAPE_BUF = Buffer.from('\\u');
const VALID_ACTOR_KINDS = new Set(['keeper', 'demo', 'local']);

function noteError(code, status = 400, message) {
  return Object.assign(new Error(message || code), { code, status });
}

function canonicalJson(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`;
  }
  const keys = Object.keys(value).sort();
  return `{${keys.map(k => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

function computeRequestHash(crypto, { operation, body, terrarium_id, resident_id, note_id }) {
  const payload = canonicalJson({
    body,
    note_id: note_id ?? null,
    operation,
    resident_id,
    terrarium_id
  });
  return crypto.createHash('sha256').update(payload).digest('hex');
}

function isGregorianDateValid(dateStr) {
  if (typeof dateStr !== 'string' || !DATE_REGEX.test(dateStr) || dateStr.startsWith('0000')) {
    return false;
  }
  const d = new Date(`${dateStr}T00:00:00.000Z`);
  return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === dateStr;
}

function validateGregorianDate(dateStr) {
  if (!isGregorianDateValid(dateStr)) {
    throw noteError('NOTE_INVALID_DATE', 400);
  }
}

function isIsoDateValid(isoStr) {
  if (typeof isoStr !== 'string' || !ISO_CANONICAL_REGEX.test(isoStr) || isoStr.startsWith('0000')) {
    return false;
  }
  const d = new Date(isoStr);
  return Number.isFinite(d.getTime()) && d.toISOString() === isoStr;
}

function isRowTextValid(text, maxChars) {
  if (typeof text !== 'string') return false;
  if (text.trim().length === 0) return false;
  if (NON_LAYOUT_CONTROL_REGEX.test(text)) return false;
  if (!text.isWellFormed()) return false;
  const count = [...text].length;
  return count >= 1 && count <= maxChars;
}

function isRowActorValid(actor) {
  return Boolean(
    actor &&
    typeof actor === 'object' &&
    !Array.isArray(actor) &&
    VALID_ACTOR_KINDS.has(actor.kind) &&
    typeof actor.label === 'string'
  );
}

function isRequestHashValid(hash) {
  return typeof hash === 'string' && REQUEST_HASH_REGEX.test(hash);
}

function validateNoteText(text, maxChars = 4000) {
  if (typeof text !== 'string' || text.trim().length === 0 || NON_LAYOUT_CONTROL_REGEX.test(text) || !text.isWellFormed()) {
    throw noteError('NOTE_INVALID_NOTE', 400);
  }
  const count = [...text].length;
  if (count > maxChars) {
    throw noteError('NOTE_INVALID_NOTE', 400, `Notes can be at most ${maxChars} characters.`);
  }
}

function validateCreateBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw noteError('NOTE_INVALID_REQUEST', 400);
  }
  const keys = Object.keys(body).sort();
  const joined = keys.join(',');
  if (joined !== 'date,note,operation_id' && joined !== 'context_epoch,date,note,operation_id') {
    throw noteError('NOTE_INVALID_REQUEST', 400);
  }
  if (typeof body.operation_id !== 'string' || !NOTE_ID_REGEX.test(body.operation_id)) {
    throw noteError('NOTE_INVALID_REQUEST', 400);
  }
  if ('context_epoch' in body && (typeof body.context_epoch !== 'string' || !body.context_epoch.trim())) {
    throw noteError('NOTE_INVALID_REQUEST', 400);
  }
  validateGregorianDate(body.date);
  validateNoteText(body.note, 4000);
}

function validateReviseBody(body, noteId) {
  if (typeof noteId !== 'string' || !NOTE_ID_REGEX.test(noteId)) {
    throw noteError('NOTE_INVALID_REQUEST', 400);
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw noteError('NOTE_INVALID_REQUEST', 400);
  }
  const keys = Object.keys(body).sort();
  const joined = keys.join(',');
  if (
    joined !== 'note,operation_id' &&
    joined !== 'context_epoch,note,operation_id' &&
    joined !== 'note,operation_id,revises' &&
    joined !== 'context_epoch,note,operation_id,revises'
  ) {
    throw noteError('NOTE_INVALID_REQUEST', 400);
  }
  if (typeof body.operation_id !== 'string' || !NOTE_ID_REGEX.test(body.operation_id)) {
    throw noteError('NOTE_INVALID_REQUEST', 400);
  }
  if ('revises' in body && (typeof body.revises !== 'string' || !NOTE_ID_REGEX.test(body.revises))) {
    throw noteError('NOTE_INVALID_REQUEST', 400);
  }
  if ('context_epoch' in body && (typeof body.context_epoch !== 'string' || !body.context_epoch.trim())) {
    throw noteError('NOTE_INVALID_REQUEST', 400);
  }
  validateNoteText(body.note, 16000);
}

function validateLinkBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw noteError('NOTE_INVALID_REQUEST', 400);
  }
  const keys = Object.keys(body).sort();
  const joined = keys.join(',');
  if (
    joined !== 'date,operation_id,source_line_sha256,source_timestamp' &&
    joined !== 'context_epoch,date,operation_id,source_line_sha256,source_timestamp'
  ) {
    throw noteError('NOTE_INVALID_REQUEST', 400);
  }
  if (typeof body.operation_id !== 'string' || !NOTE_ID_REGEX.test(body.operation_id)) {
    throw noteError('NOTE_INVALID_REQUEST', 400);
  }
  if ('context_epoch' in body && (typeof body.context_epoch !== 'string' || !body.context_epoch.trim())) {
    throw noteError('NOTE_INVALID_REQUEST', 400);
  }
  validateGregorianDate(body.date);
  if (typeof body.source_timestamp !== 'string' || !body.source_timestamp.trim()) {
    throw noteError('NOTE_INVALID_REQUEST', 400);
  }
  if (typeof body.source_line_sha256 !== 'string' || !REQUEST_HASH_REGEX.test(body.source_line_sha256)) {
    throw noteError('NOTE_INVALID_REQUEST', 400);
  }
}

function isValidLinkedSource(source) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return false;
  if (source.type !== 'caretaker_note') return false;
  if (typeof source.date !== 'string' || !DATE_REGEX.test(source.date)) return false;
  if (typeof source.timestamp !== 'string' || !source.timestamp) return false;
  if (typeof source.line_sha256 !== 'string' || !REQUEST_HASH_REGEX.test(source.line_sha256)) return false;
  return true;
}

function parseCandidateLine(lineBuffer) {
  if (!lineBuffer.includes(RESIDENT_NOTE_BUF) && !lineBuffer.includes(ESCAPE_BUF)) {
    return null;
  }
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(lineBuffer);
  } catch (_) {
    return { error: 'DECODE_ERROR' };
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (_) {
    return { error: 'PARSE_ERROR' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }
  if (parsed.type !== 'resident_note') {
    return null;
  }
  const hasIdentifier = Boolean(
    (typeof parsed.note_id === 'string' && parsed.note_id.trim().length > 0) ||
    (typeof parsed.revision_id === 'string' && parsed.revision_id.trim().length > 0) ||
    (typeof parsed.revises === 'string' && parsed.revises.trim().length > 0)
  );
  if (!hasIdentifier) {
    return { error: 'UNASSIGNABLE_ROW', parsed };
  }
  return { ok: true, row: parsed };
}

function isRowValidV1(row, terrariumId, isLinkedChain) {
  if (row.type !== 'resident_note' || row.version !== 1) return false;
  if (typeof row.note_id !== 'string' || !NOTE_ID_REGEX.test(row.note_id)) return false;
  if (typeof row.revision_id !== 'string' || !NOTE_ID_REGEX.test(row.revision_id)) return false;
  if (row.revises === null) {
    if (row.revision_id !== row.note_id) return false;
    if (row.source !== null && !isValidLinkedSource(row.source)) return false;
  } else {
    if (typeof row.revises !== 'string' || !NOTE_ID_REGEX.test(row.revises)) return false;
    if (row.source !== null) return false;
  }
  if (row.terrarium_id !== terrariumId) return false;
  if (typeof row.resident_id !== 'string' || !row.resident_id || row.resident_id.length > 64) return false;
  if (!isGregorianDateValid(row.date) || row.date !== row._fileDate) return false;
  const maxChars = (isLinkedChain || row.source !== null) ? 16000 : 4000;
  if (!isRowTextValid(row.note, maxChars)) return false;
  if (typeof row.context_epoch !== 'string' || row.context_epoch.trim().length === 0) return false;
  if (!isIsoDateValid(row.entered_at)) return false;
  if (!isRowActorValid(row.actor)) return false;
  if (!isRequestHashValid(row.request_hash)) return false;
  return true;
}

function getValidUuid(id) {
  return (typeof id === 'string' && NOTE_ID_REGEX.test(id)) ? id : null;
}

function buildRevisionMap(rows, options) {
  const revToNote = new Map();
  const childrenByParent = new Map();
  const queue = [];

  for (const row of rows) {
    if (typeof options.onRowVisit === 'function') options.onRowVisit();
    if (!row || typeof row !== 'object') continue;
    const nid = getValidUuid(row.note_id);
    const rid = getValidUuid(row.revision_id);
    const rev = getValidUuid(row.revises);
    if (rid && nid && !revToNote.has(rid)) {
      revToNote.set(rid, nid);
      queue.push(rid);
    }
    if (rid && rev) {
      let list = childrenByParent.get(rev);
      if (!list) {
        list = [];
        childrenByParent.set(rev, list);
      }
      list.push(rid);
    }
  }

  let head = 0;
  while (head < queue.length) {
    if (typeof options.onQueueStep === 'function') options.onQueueStep();
    const parentRid = queue[head++];
    const targetNoteId = revToNote.get(parentRid);
    const children = childrenByParent.get(parentRid);
    if (children) {
      for (const childRid of children) {
        if (!revToNote.has(childRid)) {
          revToNote.set(childRid, targetNoteId);
          queue.push(childRid);
        }
      }
    }
  }

  return revToNote;
}

function getImplicatedNoteIds(row, revToNote) {
  const implicated = new Set();
  if (!row || typeof row !== 'object') return [];
  const nid = getValidUuid(row.note_id);
  const rid = getValidUuid(row.revision_id);
  const rev = getValidUuid(row.revises);

  if (nid) implicated.add(nid);
  if (rev && revToNote.has(rev)) implicated.add(revToNote.get(rev));
  if (rid && revToNote.has(rid)) implicated.add(revToNote.get(rid));

  return [...implicated];
}

function partitionRowsAndDiscoverChains(rows, revToNote, terrariumId, initialSkipped) {
  const rowsByNoteId = new Map();
  const quarantinedNoteIds = new Set();
  let skippedLines = initialSkipped;

  for (const row of rows) {
    const implicated = getImplicatedNoteIds(row, revToNote);
    if (implicated.length === 0) {
      skippedLines++;
      continue;
    }

    if (implicated.length > 1) {
      for (const nid of implicated) quarantinedNoteIds.add(nid);
    }

    const rev = getValidUuid(row.revises);
    const primaryNid = (rev && revToNote.get(rev)) || getValidUuid(row.note_id) || implicated[0];

    let list = rowsByNoteId.get(primaryNid);
    if (!list) {
      list = [];
      rowsByNoteId.set(primaryNid, list);
    }
    list.push(row);
  }

  return { rowsByNoteId, quarantinedNoteIds, skippedLines };
}

function checkEnclosureRevisionCounts(rows, revToNote, quarantinedNoteIds) {
  const revCounts = new Map();
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const rid = getValidUuid(row.revision_id);
    if (rid) {
      revCounts.set(rid, (revCounts.get(rid) || 0) + 1);
    }
  }
  for (const [rid, count] of revCounts.entries()) {
    if (count > 1 && revToNote.has(rid)) {
      quarantinedNoteIds.add(revToNote.get(rid));
    }
  }
}

function validateSingleChain(noteId, revisions, terrariumId, isAlreadyQuarantined) {
  let quarantined = isAlreadyQuarantined || !NOTE_ID_REGEX.test(noteId);
  const root = revisions[0];

  if (!root || root.revises !== null || root.revision_id !== noteId) {
    quarantined = true;
  }
  const isLinked = Boolean(root && root.source !== null);
  if (!root || !isRowValidV1(root, terrariumId, isLinked)) {
    quarantined = true;
  }

  let currentLeaf = root;
  const seenRevisesInChain = new Set();

  for (let i = 1; i < revisions.length; i++) {
    const edit = revisions[i];
    if (edit.revises === null || !currentLeaf || edit.revises !== currentLeaf.revision_id) {
      quarantined = true;
    }
    if (seenRevisesInChain.has(edit.revises)) {
      quarantined = true;
    }
    seenRevisesInChain.add(edit.revises);
    if (edit.note_id !== noteId || edit.resident_id !== root?.resident_id ||
        edit.date !== root?.date || edit.terrarium_id !== root?.terrarium_id) {
      quarantined = true;
    }
    if (!isRowValidV1(edit, terrariumId, isLinked)) {
      quarantined = true;
    }
    currentLeaf = edit;
  }

  return {
    quarantined,
    chainObj: {
      note_id: noteId,
      date: root?.date || root?._fileDate || '',
      resident_id: root?.resident_id || null,
      firstFileDate: revisions[0]?._fileDate || '',
      root,
      currentLeaf,
      revisions,
      quarantined
    }
  };
}

function projectLedger(rows, { terrariumId, skippedLines = 0, options = {} }) {
  const revToNote = buildRevisionMap(rows, options);
  const { rowsByNoteId, quarantinedNoteIds, skippedLines: totalSkipped } =
    partitionRowsAndDiscoverChains(rows, revToNote, terrariumId, skippedLines);

  checkEnclosureRevisionCounts(rows, revToNote, quarantinedNoteIds);

  const chainsById = new Map();
  const validItemsById = new Map();
  const allRevisions = new Map();

  for (const [noteId, revisions] of rowsByNoteId.entries()) {
    const isQuarantined = quarantinedNoteIds.has(noteId);
    const result = validateSingleChain(noteId, revisions, terrariumId, isQuarantined);
    if (result.quarantined) {
      quarantinedNoteIds.add(noteId);
      result.chainObj.quarantined = true;
    }
    chainsById.set(noteId, result.chainObj);
  }

  for (const [noteId, chain] of chainsById.entries()) {
    if (quarantinedNoteIds.has(noteId)) {
      chain.quarantined = true;
    } else {
      validItemsById.set(noteId, {
        note_id: chain.note_id,
        date: chain.root.date,
        resident_id: chain.root.resident_id,
        note: chain.currentLeaf.note,
        revision_id: chain.currentLeaf.revision_id,
        source: chain.root.source ?? null,
        created_at: chain.root.entered_at,
        updated_at: chain.currentLeaf.entered_at,
        actor: chain.currentLeaf.actor,
        revisions: chain.revisions.map(rev => ({
          revision_id: rev.revision_id,
          note: rev.note,
          entered_at: rev.entered_at,
          actor: rev.actor
        }))
      });
    }

    const isLinked = chain.root?.source !== null;
    for (const r of chain.revisions) {
      const rid = getValidUuid(r.revision_id);
      if (rid) {
        allRevisions.set(rid, {
          row: r,
          chain,
          quarantined: chain.quarantined,
          isValidV1: isRowValidV1(r, terrariumId, isLinked)
        });
      }
    }
  }

  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const rid = getValidUuid(row.revision_id);
    if (rid && !allRevisions.has(rid)) {
      allRevisions.set(rid, {
        row,
        chain: null,
        quarantined: true,
        isValidV1: false
      });
    }
  }

  const validLinkedRoots = [];
  for (const row of rows) {
    if (row && typeof row === 'object' &&
        row.revises === null &&
        row.revision_id === row.note_id &&
        row.source !== null &&
        isRowValidV1(row, terrariumId, true)) {
      validLinkedRoots.push(row);
    }
  }

  return {
    chainsById,
    validItemsById,
    validLinkedRoots,
    allRevisions,
    quarantinedNoteIds,
    skippedLines: totalSkipped
  };
}

function projectResidentView(rows, { terrariumId, residentId, skippedLines = 0 }) {
  const ledger = projectLedger(rows, { terrariumId, skippedLines });

  const items = [];
  for (const item of ledger.validItemsById.values()) {
    if (item.resident_id === residentId) {
      items.push({
        note_id: item.note_id,
        date: item.date,
        note: item.note,
        revision_id: item.revision_id,
        source: item.source,
        created_at: item.created_at,
        updated_at: item.updated_at,
        actor: item.actor,
        revisions: item.revisions
      });
    }
  }

  items.sort((a, b) => {
    const dateCmp = b.date.localeCompare(a.date);
    if (dateCmp !== 0) return dateCmp;
    const createdCmp = b.created_at.localeCompare(a.created_at);
    if (createdCmp !== 0) return createdCmp;
    return b.note_id.localeCompare(a.note_id);
  });

  const unavailable = [];
  for (const noteId of ledger.quarantinedNoteIds) {
    const chain = ledger.chainsById.get(noteId);
    if (chain && chain.resident_id === residentId) {
      unavailable.push({
        note_id: chain.note_id,
        date: chain.date
      });
    }
  }

  unavailable.sort((a, b) => {
    const dateCmp = b.date.localeCompare(a.date);
    if (dateCmp !== 0) return dateCmp;
    return b.note_id.localeCompare(a.note_id);
  });

  return {
    items,
    unavailable,
    skipped_lines: ledger.skippedLines
  };
}

function projectDateView(rows, { terrariumId, date, skippedLines = 0, generalNote = null }) {
  const ledger = projectLedger(rows, { terrariumId, skippedLines });

  const items = [];
  for (const item of ledger.validItemsById.values()) {
    if (item.date === date) {
      items.push({
        note_id: item.note_id,
        date: item.date,
        resident_id: item.resident_id,
        note: item.note,
        revision_id: item.revision_id,
        source: item.source,
        created_at: item.created_at,
        updated_at: item.updated_at,
        actor: item.actor,
        revisions: item.revisions
      });
    }
  }

  items.sort((a, b) => {
    const createdCmp = b.created_at.localeCompare(a.created_at);
    if (createdCmp !== 0) return createdCmp;
    return b.note_id.localeCompare(a.note_id);
  });

  const unavailable = [];
  for (const noteId of ledger.quarantinedNoteIds) {
    const chain = ledger.chainsById.get(noteId);
    if (chain && chain.date === date) {
      unavailable.push({
        note_id: chain.note_id,
        date: chain.date,
        resident_id: chain.resident_id || null
      });
    }
  }

  unavailable.sort((a, b) => b.note_id.localeCompare(a.note_id));

  return {
    items,
    unavailable,
    general_note: generalNote,
    skipped_lines: ledger.skippedLines
  };
}

function committedRevisionReplay(prior) {
  return {
    note_id: prior.row.note_id,
    date: prior.row.date,
    note: prior.row.note,
    revision_id: prior.row.revision_id,
    source: prior.row.source ?? null,
    created_at: prior.row.entered_at,
    updated_at: prior.row.entered_at,
    actor: prior.row.actor,
    revisions: [{
      revision_id: prior.row.revision_id,
      note: prior.row.note,
      entered_at: prior.row.entered_at,
      actor: prior.row.actor
    }],
    unavailable: true
  };
}

module.exports = {
  noteError,
  canonicalJson,
  computeRequestHash,
  validateGregorianDate,
  validateNoteText,
  validateCreateBody,
  validateReviseBody,
  validateLinkBody,
  isRowTextValid,
  isValidLinkedSource,
  parseCandidateLine,
  projectLedger,
  projectResidentView,
  projectDateView,
  committedRevisionReplay
};
