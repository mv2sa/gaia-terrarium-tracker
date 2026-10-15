'use strict';

const { createHash } = require('crypto');
const { validateProfile, canonical } = require('../../../lib/resident-profile-schema');
const { canonicalJson } = require('./db-projection');
const { IntegrityViolationError } = require('./file-errors');
const {
  CARE_APPEND_OPERATION,
  CARE_OPERATION_FIELDS,
  isCareFilePath
} = require('./pilot-care-policy');

function hash(bytes) { return createHash('sha256').update(bytes).digest('hex'); }

function decodeBytes(value) {
  if (typeof value !== 'string' || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    throw new IntegrityViolationError('Noncanonical retained bytes');
  }
  return Buffer.from(value, 'base64');
}

// Care retains raw bytes as opaque native identity. The shared decoder accepts
// any shape-canonical base64, but distinct strings can denote the same bytes when
// unused padding bits are set ("Ygp=" and "Ygo=" both decode to "b\n"; "YR==" and
// "YQ==" both decode to "a"). The care lane therefore also requires the exact
// canonical re-encoding, so a care fragment has one and only one representation.
// This is a care-only helper: legacy observation/profile decoding is unchanged.
function decodeCareBytes(value) {
  const bytes = decodeBytes(value);
  if (bytes.toString('base64') !== value) {
    throw new IntegrityViolationError('Noncanonical retained bytes');
  }
  return bytes;
}

function validatePublication(pub, { allowLengthAppend = false, allowLengthPreference = false, allowWeightPreference = false } = {}) {
  if (!pub || !/^(0|[1-9]\d*)$/.test(pub.sequence) || pub.sequence === '0' ||
      !/^[a-zA-Z0-9_-]{1,128}$/.test(pub.transactionId || '') ||
      !/^[0-9a-f]{64}$/.test(pub.requestDigest || '') || !/^[0-9a-f]{64}$/.test(pub.parentDigest || '') ||
      !/^[0-9a-f]{64}$/.test(pub.digest || '') || pub.path !== pub.relativePath ||
      typeof pub.sourceIncarnation !== 'string' || !pub.sourceIncarnation) {
    throw new IntegrityViolationError('Invalid pilot publication envelope');
  }
  const observation = /^([a-zA-Z0-9_-]+)\/observations\/\d{4}-\d{2}-\d{2}-observations\.jsonl$/;
  const profile = /^([a-zA-Z0-9_-]+)\/([a-zA-Z0-9_-]+)\.json$/;
  if (pub.kind === 'care_length_append') {
    if (!allowLengthAppend) throw new IntegrityViolationError('Length append kind is outside the weight care validator');
    try { require('./pilot-length-policy').validateLengthAppendPublication(pub); }
    catch (error) { throw new IntegrityViolationError(error.message); }
    return;
  }
  if (pub.kind === 'care_preference_replace') {
    if (!allowLengthPreference) throw new IntegrityViolationError('Length preference replacement is outside the preference validator');
    try { require('./pilot-length-preference-policy').validateLengthPreferencePublication(pub); }
    catch (error) { throw new IntegrityViolationError(error.message); }
    return;
  }
  if (pub.kind === 'care_weight_unit_preference_replace') {
    if (!allowWeightPreference) throw new IntegrityViolationError('Weight preference replacement is outside the preference validator');
    try { require('./pilot-weight-preference-policy').validateWeightPreferencePublication(pub); }
    catch (error) { throw new IntegrityViolationError(error.message); }
    return;
  }
  if (pub.kind === 'continuity_merge') {
    const { validateEvent, validateAuthorityDocument } = require('../../../lib/keeper-continuity-schema');
    const op = pub.projectedOperation;
    if (pub.root !== 'N' || pub.path !== 'keeper-continuity/events.json' || pub.sourceRange !== null ||
        pub.tombstone !== false || pub.postimage !== null || !op || op.kind !== 'continuity-merge' ||
        !/^[0-9a-f]{64}$/.test(op.installationScopeSha256 || '') ||
        typeof op.beforeVersion !== 'string' || !/^(0|[1-9]\d*)$/.test(op.beforeVersion) ||
        typeof op.afterVersion !== 'string' || !/^(0|[1-9]\d*)$/.test(op.afterVersion) ||
        typeof op.presenceBefore !== 'boolean' ||
        !op.encoding || ![null, 2].includes(op.encoding.indent) || typeof op.encoding.newline !== 'boolean' ||
        !Array.isArray(op.deltaEvents) || !/^[0-9a-f]{64}$/.test(op.deltaEventsSha256 || '')) {
      throw new IntegrityViolationError('Invalid continuity merge projected operation');
    }
    for (const event of op.deltaEvents) validateEvent(event, 'continuity delta event');
    if (hash(canonicalJson(op.deltaEvents)) !== op.deltaEventsSha256) {
      throw new IntegrityViolationError('Continuity delta events digest mismatch');
    }
    const bytes = decodeBytes(pub.projectedBytes);
    if (pub.hash !== hash(bytes)) throw new IntegrityViolationError('Continuity merged bytes digest mismatch');
    let document;
    try {
      document = require('./core-artifacts').parseStrict(bytes);
    } catch (err) {
      throw new IntegrityViolationError(`Continuity merged bytes are not JSON: ${err.message}`);
    }
    validateAuthorityDocument(document);
    const reserialized = Buffer.from(
      JSON.stringify(document, null, op.encoding.indent) + (op.encoding.newline ? '\n' : '')
    );
    if (!reserialized.equals(bytes)) {
      throw new IntegrityViolationError('Continuity encoding does not reproduce the retained bytes');
    }
    if (BigInt(op.afterVersion) !== BigInt(document.events.length)) {
      throw new IntegrityViolationError('Continuity afterVersion does not match merged event count');
    }
    if (BigInt(op.afterVersion) - BigInt(op.beforeVersion) !== BigInt(op.deltaEvents.length)) {
      throw new IntegrityViolationError('Continuity before/after version does not match delta size');
    }
    const mergedIds = new Map(document.events.map(event => [event.event_id, event]));
    const deltaIds = new Set();
    for (const event of op.deltaEvents) {
      if (deltaIds.has(event.event_id) || canonicalJson(mergedIds.get(event.event_id)) !== canonicalJson(event)) {
        throw new IntegrityViolationError('Continuity delta event missing from merged document');
      }
      deltaIds.add(event.event_id);
    }
    return;
  }
  if (pub.kind === 'observation_append') {
    const op = pub.projectedOperation;
    const range = pub.sourceRange;
    if (pub.root !== 'N' || !observation.test(pub.path) || pub.tombstone !== false || pub.postimage !== null ||
        !range || !['from', 'to', 'completedLfOffset'].every(k => typeof range[k] === 'string' && /^(0|[1-9]\d*)$/.test(range[k])) ||
        BigInt(range.from) >= BigInt(range.to) || BigInt(range.completedLfOffset) > BigInt(range.to) ||
        !op || op.kind !== 'append-eof-patch' || op.supersedesEof !== range.supersedesEof ||
        (op.supersedesEof !== null && !/^[0-9a-f]{64}$/.test(op.supersedesEof || ''))) {
      throw new IntegrityViolationError('Invalid observation projected operation');
    }
    const complete = decodeBytes(op.completeBytes);
    const eof = decodeBytes(op.eofBytes);
    if ((complete.length && complete[complete.length - 1] !== 10) ||
        (eof.length ? op.eofHash !== hash(eof) : op.eofHash !== null) ||
        !Buffer.concat([complete, eof]).equals(decodeBytes(pub.projectedBytes)) || pub.hash !== hash(decodeBytes(pub.projectedBytes))) {
      throw new IntegrityViolationError('Projected EOF operation or retained bytes mismatch');
    }
    if (pub.birth !== undefined || pub.birthCommitment !== undefined) {
      if (range.from !== '0' || op.supersedesEof !== null ||
          !pub.birthCommitment || pub.birthCommitment.presence !== true ||
          !/^[0-9a-f]{64}$/.test(pub.birthCommitment.commitmentHash || '') || pub.birth !== true) {
        throw new IntegrityViolationError('Invalid observation birth commitment');
      }
    }
    return;
  }
  if (pub.kind === 'care_append') {
    // Care is raw byte identity: the projected fragments are opaque native care
    // bytes. No weight JSON is parsed, no native account field is read and no
    // observation candidate filter or normalization applies. This validates only
    // the retained wire identity; the exact predecessor is checked by the control
    // converter, never trusted from the publication alone.
    const op = pub.projectedOperation;
    const range = pub.sourceRange;
    if (pub.root !== 'N' || !isCareFilePath(pub.path) || pub.tombstone !== false || pub.postimage !== null ||
        Object.prototype.hasOwnProperty.call(pub, 'seed') || Object.prototype.hasOwnProperty.call(pub, 'creation') ||
        pub.birth !== undefined || pub.birthCommitment !== undefined) {
      throw new IntegrityViolationError('Invalid care append publication scope');
    }
    if (!range || !['from', 'to', 'completedLfOffset'].every(
      k => typeof range[k] === 'string' && /^(0|[1-9]\d*)$/.test(range[k]))) {
      throw new IntegrityViolationError('Invalid care append source range');
    }
    for (const key of ['from', 'to', 'completedLfOffset']) {
      if (!Number.isSafeInteger(Number(range[key]))) {
        throw new IntegrityViolationError('Care append range offset is not an exact safe integer');
      }
    }
    if (BigInt(range.from) >= BigInt(range.to) || BigInt(range.completedLfOffset) > BigInt(range.to)) {
      throw new IntegrityViolationError('Invalid care append range ordering');
    }
    if (!op || op.kind !== CARE_APPEND_OPERATION || op.supersedesEof !== range.supersedesEof ||
        (op.supersedesEof !== null && !/^[0-9a-f]{64}$/.test(op.supersedesEof || '')) ||
        !CARE_OPERATION_FIELDS.every(k => Object.prototype.hasOwnProperty.call(op, k)) ||
        Object.keys(op).some(k => !CARE_OPERATION_FIELDS.includes(k))) {
      throw new IntegrityViolationError('Invalid care append projected operation');
    }
    const complete = decodeCareBytes(op.completeBytes);
    const eof = decodeCareBytes(op.eofBytes);
    if ((complete.length && complete[complete.length - 1] !== 10) || eof.includes(10) ||
        (eof.length ? op.eofHash !== hash(eof) : op.eofHash !== null)) {
      throw new IntegrityViolationError('Care append completed/EOF fragments are inconsistent');
    }
    const projected = decodeCareBytes(pub.projectedBytes);
    if (!Buffer.concat([complete, eof]).equals(projected) || pub.hash !== hash(projected)) {
      throw new IntegrityViolationError('Care append projected bytes do not match the retained fragments');
    }
    return;
  }
  if (!['profile_put', 'profile_delete'].includes(pub.kind) || pub.root !== 'R' || !profile.test(pub.path) ||
      pub.sourceRange !== null || pub.projectedOperation !== null) throw new IntegrityViolationError('Invalid profile publication');
  if (pub.kind === 'profile_delete') {
    if (pub.tombstone !== true || pub.projectedBytes !== null || pub.hash !== null || pub.postimage !== null) {
      throw new IntegrityViolationError('Invalid profile tombstone');
    }
    return;
  }
  const bytes = decodeBytes(pub.projectedBytes);
  const doc = JSON.parse(bytes.toString('utf8'));
  const [, terrariumId, residentId] = profile.exec(pub.path);
  const checked = validateProfile(doc, { terrariumId, residentId });
  if (pub.tombstone !== false || pub.hash !== hash(bytes) || canonical(doc) !== canonical(pub.postimage) ||
      !checked.valid) throw new IntegrityViolationError('Invalid profile postimage');
}

module.exports = { validatePublication, decodeBytes, decodeCareBytes };
