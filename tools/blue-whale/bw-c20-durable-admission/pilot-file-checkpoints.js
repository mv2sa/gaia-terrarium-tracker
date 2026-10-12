'use strict';

const fs = require('fs');
const path = require('path');
const { writeFileAtomicDurable } = require('../../../lib/atomic-write');
const { privateFile, privateDirectory, readPrivateJson } = require('./pilot-file-security');
const { BlockedStateError } = require('./file-errors');

const ZERO = '0'.repeat(64);
const TIP = 'publication-tip.json';

function writeTip(pubsDir, sequence, digest) {
  privateDirectory(pubsDir);
  const file = path.join(pubsDir, TIP);
  privateFile(file, true);
  writeFileAtomicDurable(fs, file, JSON.stringify({ format: 'bw-c20-pilot-file-tip', version: 1,
    sequence, digest }) + '\n', { mode: 0o600 });
}

function initializeFileHistory({ journalRoot, pubsDir, intentsDir, stateDir, freshBinding = false }) {
  const log = path.join(pubsDir, 'publications.jsonl');
  const tip = path.join(pubsDir, TIP);
  const existing = (!freshBinding && Boolean(privateFile(path.join(journalRoot, 'binding.json'), true))) ||
    fs.readdirSync(stateDir).length > 0 || fs.readdirSync(intentsDir).length > 0;
  if (existing) {
    if (!privateFile(log, true) || !privateFile(tip, true)) {
      throw new BlockedStateError('Missing publication history or tip; existing state cannot be reseeded');
    }
    return;
  }
  if (!privateFile(log, true)) {
    const fd = fs.openSync(log, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  }
  if (!privateFile(tip, true)) writeTip(pubsDir, '0', ZERO);
}

function validateHistoryCheckpoint(pubsDir, stateDir, parsed) {
  const tip = readPrivateJson(path.join(pubsDir, TIP));
  if (tip.format !== 'bw-c20-pilot-file-tip' || tip.version !== 1 ||
      typeof tip.sequence !== 'string' || !/^(0|[1-9]\d*)$/.test(tip.sequence) || !/^[0-9a-f]{64}$/.test(tip.digest)) {
    throw new BlockedStateError('Invalid publication tip checkpoint');
  }
  const expected = tip.sequence === '0' ? ZERO : parsed.publicationsMap.get(tip.sequence)?.digest;
  if (BigInt(tip.sequence) > BigInt(parsed.lastSequence) || expected !== tip.digest) {
    throw new BlockedStateError('Publication history rolled back or changed behind its durable tip');
  }
  for (const entry of fs.readdirSync(stateDir)) {
    const state = readPrivateJson(path.join(stateDir, entry));
    if (typeof state.publicationSequence !== 'string' || !/^(0|[1-9]\d*)$/.test(state.publicationSequence)) {
      throw new BlockedStateError('Invalid private publication state cursor');
    }
    const digest = state.publicationSequence === '0' ? ZERO : parsed.publicationsMap.get(state.publicationSequence)?.digest;
    if (digest !== state.publicationDigest) throw new BlockedStateError('Private state is ahead of or conflicts with publication history');
  }
}

module.exports = { writeTip, initializeFileHistory, validateHistoryCheckpoint };
