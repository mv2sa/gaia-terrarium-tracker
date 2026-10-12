'use strict';

const path = require('path');
const { parseStrict } = require('./core-artifacts');
const { canonicalJson } = require('./db-projection');
const { sha256Hex } = require('./pilot-component-cut');
const { readPrivateFile } = require('./pilot-file-security');
const { assertOriginalAllocation, assertJournalFloor } = require('./pilot-recovery-source');

function verifyReservedCompletion(inst, payload, pending) {
  const publication = pending.immutablePublication || pending.publication;
  if (!publication || !pending.plannedEvents || !pending.clearedSidecar) throw new Error('Protected publication plan is missing');
  const events = Buffer.from(pending.plannedEvents, 'base64');
  const allocation = pending.witness
    ? assertOriginalAllocation(pending.witness, path.join(payload.roots.N, 'keeper-continuity/events.json'), events)
    : null;
  const current = inst.db.prepare("SELECT value FROM authority_meta WHERE key='continuity-current-v1'").get();
  const state = current && parseStrict(Buffer.from(current.value));
  const source = allocation || require('./pilot-component-authority-files').readReservedCompletionSource(state.sourcePath, state.allocation);
  const sourceBytes = allocation ? events : source;
  const log = require('./pilot-file-journal').parsePilotPublicationsLogStrict(path.join(payload.journalRoot, 'publications/publications.jsonl'));
  const actual = log.publicationsMap.get(publication.sequence);
  const tip = parseStrict(readPrivateFile(path.join(payload.journalRoot, 'publications/publication-tip.json')));
  const checkpoint = parseStrict(readPrivateFile(path.join(payload.journalRoot, 'state', `N_${Buffer.from('keeper-continuity/events.json').toString('hex')}.json`)));
  const sidecar = require('./pilot-file-continuity-reserved').readSidecar(payload.roots);
  if (pending.recoveryEnabled) require('./pilot-recovery-source').assertSidecarAllocation(payload.roots, pending, sidecar.bytes, { cleared: true });
  if (!state || !actual || canonicalJson(actual) !== canonicalJson(publication) ||
      state.operationId !== pending.transactionId || state.publicationDigest !== publication.digest ||
      state.allocation.sha256 !== sha256Hex(sourceBytes) ||
      tip.format !== 'bw-c20-pilot-file-tip' || tip.version !== 1 || tip.sequence !== log.lastSequence || tip.digest !== log.lastDigest ||
      tip.sequence !== publication.sequence || tip.digest !== publication.digest ||
      checkpoint.category !== 'continuity' || checkpoint.root !== 'N' || checkpoint.path !== 'keeper-continuity/events.json' || checkpoint.presence !== true ||
      checkpoint.eventsHash !== sha256Hex(canonicalJson(parseStrict(sourceBytes).events)) ||
      checkpoint.eventCount !== Number(publication.projectedOperation.afterVersion) ||
      canonicalJson(checkpoint.encoding) !== canonicalJson(publication.projectedOperation.encoding) ||
      checkpoint.publicationSequence !== publication.sequence || checkpoint.publicationDigest !== publication.digest ||
      checkpoint.postimageHash !== state.allocation.sha256 || checkpoint.sourceIdentity?.dev !== state.allocation.dev || checkpoint.sourceIdentity?.ino !== state.allocation.ino ||
      require('./pilot-file-journal').listPreparedIntents(path.join(payload.journalRoot, 'intents')).length ||
      sidecar.bytes !== pending.clearedSidecar || !sourceBytes.equals(events)) {
    throw new Error('Reserved completion lacks exact publication, checkpoint, intent and sidecar evidence');
  }
  if (pending.fileFloor) assertJournalFloor(payload.journalRoot, pending.fileFloor, publication);
  return { publication, sidecar, allocation: state.allocation };
}

module.exports = { verifyReservedCompletion };
