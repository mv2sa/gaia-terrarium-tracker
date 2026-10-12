'use strict';

const fs = require('fs');
const path = require('path');
const { parseStrict } = require('./core-artifacts');
const { privateDirectory, privateFile, readPrivateFile } = require('./pilot-file-security');

function loadContinuityNoops(journalRoot) {
  privateDirectory(journalRoot);
  const file = path.join(journalRoot, 'continuity-noops.jsonl');
  if (!privateFile(file, true)) return [];
  const bytes = readPrivateFile(file);
  if (bytes.length && bytes[bytes.length - 1] !== 10) throw new Error('Incomplete continuity NOOP journal');
  const records = [];
  const ids = new Set();
  for (const line of bytes.toString('utf8').split('\n').filter(Boolean)) {
    const record = parseStrict(Buffer.from(line));
    if (record.kind !== 'continuity_merge' || record.disposition !== 'NOOP' ||
        !/^[a-zA-Z0-9_-]{1,128}$/.test(record.transactionId) ||
        !/^[0-9a-f]{64}$/.test(record.requestDigest) || record.result?.status !== 'NOOP' ||
        record.result.transactionId !== record.transactionId || ids.has(record.transactionId)) throw new Error('Invalid continuity NOOP journal');
    ids.add(record.transactionId);
    records.push(record);
  }
  return records;
}

function persistContinuityNoop(journalRoot, record) {
  privateDirectory(journalRoot);
  const file = path.join(journalRoot, 'continuity-noops.jsonl');
  privateFile(file, true);
  const fd = fs.openSync(file, fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW, 0o600);
  try {
    const bytes = Buffer.from(JSON.stringify(record) + '\n');
    let written = 0;
    while (written < bytes.length) {
      const count = fs.writeSync(fd, bytes, written, bytes.length - written);
      if (!count) throw new Error('Short continuity NOOP journal write');
      written += count;
    }
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  const directory = fs.openSync(journalRoot, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
}

function restoreContinuityNoops(journalRoot, transactions, enabled) {
  const records = loadContinuityNoops(journalRoot);
  if (!enabled && records.length) throw new Error('Continuity NOOP records require an explicitly enabled cohort');
  for (const record of records) {
    if (transactions.has(record.transactionId)) throw new Error('Continuity NOOP conflicts with a published operation');
    transactions.set(record.transactionId, record);
  }
}

module.exports = { persistContinuityNoop, restoreContinuityNoops, loadContinuityNoops };
