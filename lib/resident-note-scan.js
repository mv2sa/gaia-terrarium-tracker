'use strict';

const path = require('path');
const crypto = require('crypto');
const { noteError, parseCandidateLine } = require('./resident-note-ledger');
const { selectCaretakerNoteFromCandidates } = require('./caretaker-note-select');

const CARETAKER_NOTE_BUF = Buffer.from('caretaker_note');
const ESCAPE_BUF = Buffer.from('\\u');

const DEFAULT_LIMITS = Object.freeze({
  maxLineBytes: 1024 * 1024,
  maxLogBytes: 256 * 1024 * 1024,
  maxScanMs: 30000,
  maxEntries: 100000,
  maxScannedLines: 100000,
  batchSize: 128
});

function scanLimits(custom = {}) {
  const merged = { ...DEFAULT_LIMITS, ...custom };
  for (const key of Object.keys(DEFAULT_LIMITS)) {
    if (!Number.isSafeInteger(merged[key]) || merged[key] < 1) {
      throw noteError('NOTE_SCAN_LIMIT', 503);
    }
  }
  return merged;
}

const OBS_FILE_REGEX = /^(\d{4}-\d{2}-\d{2})-observations\.jsonl$/;

async function enumerateObservationFiles({ fs, observationsDir, limits, checkDeadline, yieldHook }) {
  let dir;
  try {
    dir = await fs.promises.opendir(observationsDir);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw noteError('NOTE_HISTORY_UNAVAILABLE', 503);
  }
  const matchingFiles = [];
  let entryCount = 0;
  try {
    checkDeadline();
    for (;;) {
      let dirent;
      try {
        dirent = await dir.read();
      } catch (_) {
        throw noteError('NOTE_HISTORY_UNAVAILABLE', 503);
      }
      checkDeadline();
      if (!dirent) break;

      entryCount++;
      if (entryCount > limits.maxEntries) {
        throw noteError('NOTE_SCAN_LIMIT', 503);
      }
      if (entryCount % limits.batchSize === 0) {
        await yieldHook();
        checkDeadline();
      }

      const name = typeof dirent === 'string' ? dirent : dirent.name;
      const match = OBS_FILE_REGEX.exec(name);
      if (!match) continue;
      if (typeof dirent?.isSymbolicLink === 'function' && dirent.isSymbolicLink()) {
        throw noteError('NOTE_HISTORY_UNAVAILABLE', 503);
      }
      if (typeof dirent?.isFile === 'function' && !dirent.isFile()) continue;
      matchingFiles.push({ name, date: match[1] });
    }
  } finally {
    try {
      await dir.close();
    } catch (_) {}
    checkDeadline();
  }

  matchingFiles.sort((a, b) => a.date.localeCompare(b.date));
  return matchingFiles;
}

async function readDescriptorBytes(fd, initialSize, checkDeadline) {
  const fileBuffer = Buffer.alloc(initialSize);
  let offset = 0;
  const CHUNK_SIZE = 65536;

  while (offset < initialSize) {
    const toRead = Math.min(CHUNK_SIZE, initialSize - offset);
    let bytesRead;
    try {
      const res = await fd.read(fileBuffer, offset, toRead, offset);
      bytesRead = res.bytesRead;
    } catch (_) {
      throw noteError('NOTE_HISTORY_UNAVAILABLE', 503);
    }
    checkDeadline();

    if (bytesRead === 0) {
      throw noteError('NOTE_HISTORY_UNAVAILABLE', 503);
    }
    offset += bytesRead;
  }

  const probe = Buffer.alloc(1);
  let probeBytes;
  try {
    const res = await fd.read(probe, 0, 1, initialSize);
    probeBytes = res.bytesRead;
  } catch (_) {
    throw noteError('NOTE_HISTORY_UNAVAILABLE', 503);
  }
  checkDeadline();

  if (probeBytes > 0) {
    throw noteError('NOTE_HISTORY_UNAVAILABLE', 503);
  }

  return fileBuffer;
}

async function getHandleStat(fd) {
  try {
    return await fd.stat();
  } catch (_) {
    throw noteError('NOTE_HISTORY_UNAVAILABLE', 503);
  }
}

function matchesFileIdentity(statA, statB) {
  return statA.dev === statB.dev &&
    statA.ino === statB.ino &&
    statA.size === statB.size &&
    statA.mtimeMs === statB.mtimeMs &&
    statA.ctimeMs === statB.ctimeMs;
}

async function readSafeObservationFile({ fs, filePath, checkDeadline, onBytesRead }) {
  let fd;
  try {
    const flags = (fs.constants?.O_RDONLY ?? 0) | (fs.constants?.O_NOFOLLOW ?? 0);
    fd = await fs.promises.open(filePath, flags);
  } catch (_) {
    throw noteError('NOTE_HISTORY_UNAVAILABLE', 503);
  }

  try {
    checkDeadline();
    const stat = await getHandleStat(fd);
    checkDeadline();

    if (!stat.isFile() || stat.nlink !== 1 || !Number.isSafeInteger(stat.size) || stat.size < 0) {
      throw noteError('NOTE_HISTORY_UNAVAILABLE', 503);
    }

    const initialSize = stat.size;
    onBytesRead(initialSize);

    const fileBuffer = await readDescriptorBytes(fd, initialSize, checkDeadline);

    const postStat = await getHandleStat(fd);
    checkDeadline();

    if (!matchesFileIdentity(stat, postStat)) {
      throw noteError('NOTE_HISTORY_UNAVAILABLE', 503);
    }

    if (typeof fs.promises?.lstat === 'function') {
      let pathStat;
      try {
        pathStat = await fs.promises.lstat(filePath);
      } catch (_) {
        throw noteError('NOTE_HISTORY_UNAVAILABLE', 503);
      }
      checkDeadline();

      if (pathStat.isSymbolicLink() || !matchesFileIdentity(stat, pathStat)) {
        throw noteError('NOTE_HISTORY_UNAVAILABLE', 503);
      }
    }

    return { fileBuffer, stat: postStat };
  } finally {
    try {
      await fd.close();
    } catch (_) {}
    checkDeadline();
  }
}

async function processLineBuffer(lineBuffer, fileDate, limits, checkDeadline, yieldHook, state, fileCaretakerCandidates) {
  if (lineBuffer.length > limits.maxLineBytes) {
    throw noteError('NOTE_SCAN_LIMIT', 503);
  }

  state.scannedLines++;
  if (state.scannedLines > limits.maxScannedLines) {
    throw noteError('NOTE_SCAN_LIMIT', 503);
  }
  if (state.scannedLines % limits.batchSize === 0) {
    await yieldHook();
    checkDeadline();
  }

  if (fileCaretakerCandidates && (lineBuffer.includes(CARETAKER_NOTE_BUF) || lineBuffer.includes(ESCAPE_BUF))) {
    fileCaretakerCandidates.push(lineBuffer);
  }

  const parsed = parseCandidateLine(lineBuffer);
  if (parsed) {
    if (parsed.error) {
      state.skippedLines++;
    } else {
      state.rows.push({ ...parsed.row, _fileDate: fileDate });
    }
  }
}

async function parseFileLines({ fileBuffer, fileDate, limits, checkDeadline, yieldHook, state, fileCaretakerCandidates }) {
  let start = 0;
  for (;;) {
    const newlineIndex = fileBuffer.indexOf(10, start); // 10 = '\n'
    if (newlineIndex === -1) break;

    const lineBuffer = fileBuffer.subarray(start, newlineIndex);
    await processLineBuffer(lineBuffer, fileDate, limits, checkDeadline, yieldHook, state, fileCaretakerCandidates);
    start = newlineIndex + 1;
  }

  if (start < fileBuffer.length) {
    const carry = fileBuffer.subarray(start);
    await processLineBuffer(carry, fileDate, limits, checkDeadline, yieldHook, state, fileCaretakerCandidates);
  }
}

async function scanObservations({
  fs,
  observationsDir,
  limits: customLimits,
  now = () => Date.now(),
  logger,
  yieldTick,
  crypto: customCrypto
}) {
  if (!observationsDir || typeof observationsDir !== 'string') {
    return { rows: [], skippedLines: 0, skippedLinesByDate: new Map(), fileIdentities: new Map(), generalNotesByDate: new Map() };
  }
  const limits = scanLimits(customLimits);
  const startedAt = now();
  const yieldHook = yieldTick || (() => new Promise(resolve => setImmediate(resolve)));
  const checkDeadline = () => {
    if ((now() - startedAt) > limits.maxScanMs) {
      throw noteError('NOTE_SCAN_LIMIT', 503);
    }
  };
  const cryptoImpl = customCrypto || crypto;

  const matchingFiles = await enumerateObservationFiles({
    fs,
    observationsDir,
    limits,
    checkDeadline,
    yieldHook
  });

  if (!matchingFiles) {
    return { rows: [], skippedLines: 0, skippedLinesByDate: new Map(), fileIdentities: new Map(), generalNotesByDate: new Map() };
  }

  let aggregateBytes = 0;
  const onBytesRead = bytes => {
    aggregateBytes += bytes;
    if (aggregateBytes > limits.maxLogBytes) {
      throw noteError('NOTE_SCAN_LIMIT', 503);
    }
  };

  const state = {
    rows: [],
    skippedLines: 0,
    scannedLines: 0
  };

  const generalNotesByDate = new Map();
  const fileIdentities = new Map();
  const skippedLinesByDate = new Map();

  for (const file of matchingFiles) {
    const filePath = path.join(observationsDir, file.name);
    const { fileBuffer, stat } = await readSafeObservationFile({
      fs,
      filePath,
      checkDeadline,
      onBytesRead
    });

    fileIdentities.set(file.date, { name: file.name, filePath, stat });

    const initialSkipped = state.skippedLines;
    const fileCaretakerCandidates = [];
    await parseFileLines({
      fileBuffer,
      fileDate: file.date,
      limits,
      checkDeadline,
      yieldHook,
      state,
      fileCaretakerCandidates
    });
    skippedLinesByDate.set(file.date, state.skippedLines - initialSkipped);

    if (fileCaretakerCandidates.length > 0) {
      const candidate = selectCaretakerNoteFromCandidates(fileCaretakerCandidates, cryptoImpl);
      if (candidate) {
        generalNotesByDate.set(file.date, candidate);
      }
    }
    checkDeadline();
  }

  const durationMs = now() - startedAt;
  if (logger && typeof logger.debug === 'function') {
    logger.debug('Resident note scan completed', {
      durationMs,
      scannedLines: state.scannedLines,
      aggregateBytes,
      rowCount: state.rows.length
    });
  }

  return {
    rows: state.rows,
    skippedLines: state.skippedLines,
    skippedLinesByDate,
    fileIdentities,
    generalNotesByDate
  };
}

module.exports = {
  DEFAULT_LIMITS,
  scanLimits,
  scanObservations,
  matchesFileIdentity,
  OBS_FILE_REGEX
};
