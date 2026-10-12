'use strict';

// Stable semantic id builders. Every generated capture, upload, and asset
// reference gets a deterministic id derived only from the terrarium id + logical coordinates
// (date, index) — never from array position alone or wall-clock time — so
// tests can assert on ids instead of full prose payloads, and so re-anchoring the scenario to a
// new date does not change *which* semantic thing an id refers to.

const crypto = require('crypto');
const arcadiaContract = require('../arcadia-contract.json');

const TERRARIUM_ID = arcadiaContract.identity.terrarium_id;

function pad2(value) {
  return String(value).padStart(2, '0');
}

function observationId(dateStr, index) {
  return `${TERRARIUM_ID}:obs:${dateStr}:${pad2(index)}`;
}

function assetRefId(assetId) {
  return `${TERRARIUM_ID}:asset:${assetId}`;
}

function uploadId(dateStr, index) {
  return `${TERRARIUM_ID}:upload:${dateStr}:${pad2(index)}`;
}

function deterministicUuid(seed, namespace, key) {
  const hash = crypto.createHash('sha256').update(`${seed}:${namespace}:${key}`).digest('hex');
  const p1 = hash.slice(0, 8);
  const p2 = hash.slice(8, 12);
  const p3 = '4' + hash.slice(13, 16);
  const variantNibble = (8 + (parseInt(hash[16], 16) % 4)).toString(16);
  const p4 = variantNibble + hash.slice(17, 20);
  const p5 = hash.slice(20, 32);
  return `${p1}-${p2}-${p3}-${p4}-${p5}`;
}

function residentNoteId(seed, dateStr, index) {
  return deterministicUuid(seed, 'resident-note', `${dateStr}:${index}`);
}

function residentNoteRevisionId(seed, dateStr, index, revisionIndex = 0) {
  if (revisionIndex === 0) {
    return residentNoteId(seed, dateStr, index);
  }
  return deterministicUuid(seed, 'resident-note-revision', `${dateStr}:${index}:${revisionIndex}`);
}

module.exports = {
  TERRARIUM_ID,
  observationId,
  assetRefId,
  uploadId,
  deterministicUuid,
  residentNoteId,
  residentNoteRevisionId
};
