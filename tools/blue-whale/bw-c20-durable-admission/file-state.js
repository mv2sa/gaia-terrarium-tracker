'use strict';

const fs = require('fs');
const path = require('path');
const { writeFileAtomicDurable } = require('../../../lib/atomic-write');
const { IntegrityViolationError } = require('./file-errors');
const { savePrivateJsonlState, loadPrivateJsonlState, syncDirectory } = require('./file-journal');

function writeIntent(file, intent) {
  writeFileAtomicDurable(fs, file, JSON.stringify(intent), { mode: 0o600 });
}

function finishCommittedIntent({ publication, intentsDir, stateDir }) {
  const file = path.join(intentsDir, `${publication.operationId}.json`);
  if (!fs.existsSync(file)) return;
  const intent = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (intent.pendingPublication?.digest !== publication.digest) throw new IntegrityViolationError('Committed intent does not match publication');
  if (intent.pendingState) {
    const state = { ...intent.pendingState, rawCarry: Buffer.from(intent.pendingState.rawCarryHex || '', 'hex'),
      publicationSequence: publication.sequence, publicationDigest: publication.digest };
    savePrivateJsonlState(stateDir, publication.root, publication.path, state);
  }
  fs.unlinkSync(file);
  syncDirectory(intentsDir);
}

function recoverFileState({ publicationsMap, intentsDir, stateDir }) {
  const lastByEntity = new Map();
  const activeIntentsByPath = new Map();
  for (const pub of publicationsMap.values()) lastByEntity.set(`${pub.root}:${pub.path}`, pub);
  for (const pub of publicationsMap.values()) finishCommittedIntent({ publication: pub, intentsDir, stateDir });
  const states = new Map();
  for (const [entity, pub] of lastByEntity) {
    if (!pub.range && pub.category !== 'continuity') continue;
    const state = loadPrivateJsonlState(stateDir, pub.root, pub.path);
    if (!state || state.publicationSequence !== pub.sequence || state.publicationDigest !== pub.digest ||
        (pub.range && (state.capturedRawSize !== Number(pub.range.to) ||
          state.lastEofFragmentHash !== (pub.payloads.find(payload => payload.role === 'eof')?.sha256 || null)))) {
      throw new IntegrityViolationError(`Missing, ahead or conflicting private state for ${entity}`);
    }
    states.set(entity, state);
  }
  for (const file of fs.readdirSync(intentsDir)) {
    if (!/^[a-zA-Z0-9_-]{1,128}\.json$/.test(file)) throw new IntegrityViolationError('Unknown intent residue');
    const intent = JSON.parse(fs.readFileSync(path.join(intentsDir, file), 'utf8'));
    const key = `${intent.root}:${intent.path}`;
    if (activeIntentsByPath.has(key)) throw new IntegrityViolationError('Conflicting prepared entity');
    activeIntentsByPath.set(key, intent.operationId);
  }
  return { states, lastByEntity, activeIntentsByPath };
}

module.exports = { writeIntent, finishCommittedIntent, recoverFileState };
