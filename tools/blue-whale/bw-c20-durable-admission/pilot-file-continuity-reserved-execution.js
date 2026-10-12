'use strict';

const fs = require('fs');
const path = require('path');
const { writeFileAtomicDurable } = require('../../../lib/atomic-write');
const { mergeEvents, serializeDocument, AUTHORITY_FORMAT, AUTHORITY_VERSION } = require('../../../lib/keeper-continuity-schema');
const { RESERVATIONS_FORMAT, RESERVATIONS_VERSION } = require('./file-native-contracts');
const { canonicalJson } = require('./db-projection');
const { sha256Hex } = require('./pilot-component-cut');
const { readAuthorityPresence, continuityAuthorityPath, buildContinuityPublicationRecord } = require('./pilot-file-continuity');
const { appendPublicationRecord, writePreparedIntent, removePreparedIntent, savePrivateJsonlState } = require('./pilot-file-journal');
const { assertOriginalAllocation, assertJournalFloor, journalPrefix, assertSidecarAllocation, assertReservedIntents } = require('./pilot-recovery-source');

function normalizeEventKeys(event) {
  return Object.fromEntries(['event_id', 'timestamp', 'transition', 'actor_label', 'subject_label'].map(key => [key, event[key]]));
}

function planPublication({ roots, journalRoot, incarnations, event, identity, before, sidecar }) {
  const merged = mergeEvents(before.document.events, [event]);
  if (merged.length !== before.document.events.length + 1) throw new Error('Reserved event already published outside its operation');
  const planned = serializeDocument({ format: AUTHORITY_FORMAT, version: AUTHORITY_VERSION, events: merged });
  const cleared = serializeDocument({ format: RESERVATIONS_FORMAT, version: RESERVATIONS_VERSION, reservations: [] });
  const parsed = require('./pilot-file-journal').parsePilotPublicationsLogStrict(path.join(journalRoot, 'publications/publications.jsonl'));
  const publication = buildContinuityPublicationRecord({ sequence: String(BigInt(parsed.lastSequence) + 1n),
    parentDigest: parsed.lastDigest, transactionId: identity.transactionId, sourceIncarnation: incarnations.N,
    installationScopeSha256: identity.installationScopeSha256, beforeVersion: String(before.document.events.length),
    afterVersion: String(merged.length), presenceBefore: before.present, encoding: { indent: null, newline: false },
    deltaEvents: [event], mergedBytes: planned, requestDigest: identity.requestDigest });
  return { plannedEvents: planned.toString('base64'), clearedSidecar: cleared.toString('base64'),
    immutablePublication: publication, eventsPreimage: before.bytes?.toString('base64') || null,
    presenceBefore: before.present, sidecar, fileFloor: journalPrefix(journalRoot, { sequence: parsed.lastSequence, digest: parsed.lastDigest }) };
}

function classifyPublication(roots, plan) {
  let current;
  try {
    const source = require('./pilot-recovery-source').pinnedBytes(continuityAuthorityPath(roots));
    const document = require('./core-artifacts').parseStrict(source.bytes);
    require('../../../lib/keeper-continuity-schema').validateAuthorityDocument(document);
    current = { present: true, bytes: source.bytes, document };
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    current = { present: false, bytes: null };
  }
  const sidecar = require('./pilot-file-continuity-reserved').readSidecar(roots);
  const planned = Buffer.from(plan.plannedEvents, 'base64');
  const original = plan.eventsPreimage === null ? null : Buffer.from(plan.eventsPreimage, 'base64');
  const before = current.present === plan.presenceBefore && (current.bytes === null ? original === null : original && current.bytes.equals(original));
  const after = current.present && current.bytes.equals(planned);
  if (!before && !after) throw new Error('Source integrity: events differ from the immutable protected preimage or plan');
  if (sidecar.bytes !== plan.sidecar.bytes && sidecar.bytes !== plan.clearedSidecar) throw new Error('Unrelated reservation or sidecar mismatch');
  if (before && sidecar.bytes !== plan.sidecar.bytes) throw new Error('Owned reservation disappeared before native publication');
  if (plan.recoveryEnabled) assertSidecarAllocation(roots, plan, sidecar.bytes, { cleared: sidecar.bytes === plan.clearedSidecar });
  if (plan.recoveryEnabled && plan.predecessorCustody?.present) {
    const predecessor = plan.predecessorCustody.allocation;
    const retained = require('./pilot-recovery-source').pinnedBytes(predecessor.linkPath, before ? 2 : 1);
    if (retained.dev !== predecessor.dev || retained.ino !== predecessor.ino || retained.sha256 !== predecessor.sha256 ||
        !retained.bytes.equals(original)) throw new Error('Source integrity: original predecessor continuity bytes changed');
  }
  if (after && plan.witness) assertOriginalAllocation(plan.witness, continuityAuthorityPath(roots), planned);
  return { before, after, cleared: sidecar.bytes === plan.clearedSidecar };
}

async function executeReservedContinuityPublish({ roots, journalRoot, incarnations, event, ticket, identity,
  advance, activePlan = null, nativePublish, getPlan, fault = () => {}, seqState, publicationsMap, costs }) {
  let plan = activePlan;
  if (!plan) {
    const before = readAuthorityPresence(roots), sidecar = require('./pilot-file-continuity-reserved').readSidecar(roots);
    const fields = planPublication({ roots, journalRoot, incarnations, event, identity, before, sidecar });
    advance('PUBLISH_PREPARED', { ...identity, ticket, event, before, sidecar,
      planned: Buffer.from(fields.plannedEvents, 'base64'), cleared: Buffer.from(fields.clearedSidecar, 'base64'), ...fields });
    plan = getPlan();
    writePreparedIntent(path.join(journalRoot, 'intents'), identity.transactionId, {
      transactionId: identity.transactionId, kind: 'continuity_reserved_publish', root: 'N', path: 'keeper-continuity/events.json', state: 'PREPARED', requestDigest: identity.requestDigest });
    fault('publishprepare', { transactionId: identity.transactionId });
  }
  const publication = plan.immutablePublication;
  if (!publication || publication.transactionId !== identity.transactionId || publication.requestDigest !== identity.requestDigest) throw new Error('Protected immutable publication identity mismatch');
  assertJournalFloor(journalRoot, plan.fileFloor, publication);
  assertReservedIntents(journalRoot, plan);
  const state = classifyPublication(roots, plan);
  if (state.after && plan.recoveryEnabled && !plan.witness) throw new Error('Native events written without verified original allocation witness');
  if (!state.cleared) await nativePublish(plan);
  fault('reservationclear', { transactionId: identity.transactionId });
  plan = getPlan();
  const flushed = readAuthorityPresence(roots), sidecar = require('./pilot-file-continuity-reserved').readSidecar(roots);
  if (!flushed.present || flushed.bytes.toString('base64') !== plan.plannedEvents || sidecar.bytes !== plan.clearedSidecar) throw new Error('Native publication differs from protected events or sidecar plan');
  if (plan.recoveryEnabled) assertOriginalAllocation(plan.witness, continuityAuthorityPath(roots), flushed.bytes);
  if (plan.recoveryEnabled) assertSidecarAllocation(roots, plan, sidecar.bytes, { cleared: true });
  if (plan.phase !== 'NATIVE_VERIFIED') advance('NATIVE_VERIFIED', { ...identity, ticket, event, publication, sidecar, bytes: flushed.bytes });
  fault('anchor', { transactionId: identity.transactionId });
  if (!assertJournalFloor(journalRoot, plan.fileFloor, publication)) appendPublicationRecord(path.join(journalRoot, 'publications'), publication);
  if (seqState) { seqState.lastSequence = publication.sequence; seqState.lastDigest = publication.digest; }
  publicationsMap?.set(publication.sequence, publication);
  if (costs?.journal) { costs.journal.count += 1; costs.journal.bytes += Buffer.byteLength(canonicalJson(publication)); }
  fault('publicpub', { transactionId: identity.transactionId });
  writeFileAtomicDurable(fs, path.join(journalRoot, 'publications/publication-tip.json'), JSON.stringify({
    format: 'bw-c20-pilot-file-tip', version: 1, sequence: publication.sequence, digest: publication.digest }), { mode: 0o600 });
  const stat = fs.lstatSync(continuityAuthorityPath(roots), { bigint: true });
  savePrivateJsonlState(path.join(journalRoot, 'state'), 'N', 'keeper-continuity/events.json', {
    category: 'continuity', path: 'keeper-continuity/events.json', root: 'N', presence: true,
    eventsHash: sha256Hex(canonicalJson(flushed.document.events)), eventCount: flushed.document.events.length,
    postimageHash: sha256Hex(flushed.bytes), encoding: publication.projectedOperation.encoding,
    sourceIdentity: { dev: String(stat.dev), ino: String(stat.ino) }, publicationSequence: publication.sequence, publicationDigest: publication.digest });
  fault('checkpoint', { transactionId: identity.transactionId });
  assertReservedIntents(journalRoot, plan);
  removePreparedIntent(path.join(journalRoot, 'intents'), identity.transactionId);
  fault('pendingclear', { transactionId: identity.transactionId });
  const result = { transactionId: identity.transactionId, sequence: publication.sequence, digest: publication.digest,
    status: 'COMMITTED', replayed: false, added: 1, noOps: 0 };
  advance('COMPLETE', { ...identity, ticket, event, publication, sidecar, result });
  fault('after-pending-clear', { transactionId: identity.transactionId });
  return result;
}

module.exports = { executeReservedContinuityPublish, normalizeEventKeys, planPublication, classifyPublication };
