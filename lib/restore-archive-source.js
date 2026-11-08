'use strict';

const crypto = require('crypto');
const { finished } = require('stream/promises');
const { readZipEntryBuffer, listZipEntries, sha256Hex } = require('./archive-helper');
const { isEncryptedRestoreDataset } = require('./restore-encrypted-dataset');

function readRestoreEntryBuffer(source, name, options = {}, fallback = readZipEntryBuffer) {
  return isEncryptedRestoreDataset(source)
    ? source.readEntryBuffer(name, options)
    : fallback(source, name, options);
}

async function listRestoreEntries(source, options = {}, fallback = listZipEntries) {
  if (!isEncryptedRestoreDataset(source)) return fallback(source, options);
  // Reading the manifest also proves the operation is still open; metadata alone
  // must not turn a closed verified handle into a reusable preview cache.
  await source.readEntryBuffer('backup-manifest.json', options);
  return source.entries;
}

async function hashRestoreEntry(source, name, options = {}, fallback = readZipEntryBuffer) {
  if (!isEncryptedRestoreDataset(source)) {
    const bytes = await fallback(source, name, options);
    return { size: bytes.length, sha256: sha256Hex(bytes) };
  }

  let stream;
  let completion = Promise.resolve();
  try {
    stream = await source.openEntryReadStream(name, options);
    completion = finished(stream, { cleanup: true });
    completion.catch(() => {});
    const hash = crypto.createHash('sha256');
    let size = 0;
    for await (const chunk of stream) {
      hash.update(chunk);
      size += chunk.length;
    }
    await completion;
    return { size, sha256: hash.digest('hex') };
  } catch (error) {
    if (stream) {
      try { stream.destroy(); } catch (_) {}
      await completion.catch(() => {});
    }
    throw error;
  }
}

module.exports = { readRestoreEntryBuffer, listRestoreEntries, hashRestoreEntry };
