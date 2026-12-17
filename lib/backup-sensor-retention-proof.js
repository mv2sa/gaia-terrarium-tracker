'use strict';

const defaultFs = require('node:fs');
const defaultPath = require('node:path');
const defaultCrypto = require('node:crypto');
const { openDestinationRoot } = require('./backup-destination-config');
const { validUuid, validSha256 } = require('./backup-destination-contract');
const { iterateZipEntries } = require('./archive-helper');
const { parseSelectiveManifestBytes, validateSelectiveManifest, MAX_TOTAL_ENTRIES, MAX_FILE_BYTES, MAX_TOTAL_BYTES } = require('./backup-manifest-v2-validation');
const { validateDlaManifest, manifestBytes } = require('./sensor-authority-dla/archive-manifest');
const { DESCRIPTORS, COMPANION_PATH, MANIFEST_PATH } = require('./sensor-authority-dla/archive-contract');
const { decodeRow } = require('./sensor-authority-dla/codec');
const { createTableHasher, hashRow, verifyRecomputableContentHash, sha256 } = require('./sensor-authority-dla/evidence');
const { parseBoundedCompanionDocumentV10 } = require('./sensor-logical-series-v2-canonical');

const MAX_RECEIPT_BYTES = 65536;
const READ_CHUNK_BYTES = 256 * 1024;
const DEFAULT_MAX_PROOF_ARCHIVES = 64;
const DEFAULT_MAX_PROOF_BYTES = 256 * 1024 * 1024;
const DEFAULT_MAX_PROOF_ROWS = 250000;
const DEFAULT_MAX_ENTRIES = 10000;
const MAX_UNVERIFIED_PROOFS = 256;
const TEXT_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function budgetExceededError() {
  return Object.assign(new Error('budget'), { code: 'INVENTORY_BUDGET_EXCEEDED' });
}

function proofRejectError(reason) {
  return Object.assign(new Error(reason), { code: 'SENSOR_PROOF_REJECTED', proofReason: reason });
}

function createProofBudget({
  maxEntries = DEFAULT_MAX_ENTRIES,
  maxArchives = DEFAULT_MAX_PROOF_ARCHIVES,
  maxBytes = DEFAULT_MAX_PROOF_BYTES,
  maxRows = DEFAULT_MAX_PROOF_ROWS,
  maxDurationMs = 5000,
  deadlineMs,
  nowFn = Date.now
} = {}) {
  return {
    entries: 0,
    maxEntries,
    archives: 0,
    maxArchives,
    bytes: 0,
    maxBytes,
    rows: 0,
    maxRows,
    deadlineMs: deadlineMs ?? (nowFn() + maxDurationMs),
    nowFn
  };
}

function chargeProofBudget(budget) {
  if (!budget) return;
  if (budget.nowFn() > budget.deadlineMs ||
      budget.entries > budget.maxEntries ||
      budget.archives > budget.maxArchives ||
      budget.bytes > budget.maxBytes ||
      budget.rows > budget.maxRows) {
    throw budgetExceededError();
  }
}

function createYieldController({
  yieldFn = () => new Promise(resolve => setImmediate(resolve)),
  yieldEvery = 32,
  yieldSliceMs = 15,
  nowFn = Date.now
} = {}) {
  let ops = 0;
  let lastYield = nowFn();
  return {
    async step(budget) {
      chargeProofBudget(budget);
      ops++;
      if (ops >= yieldEvery || (nowFn() - lastYield) >= yieldSliceMs) {
        ops = 0;
        await yieldFn();
        lastYield = nowFn();
        chargeProofBudget(budget);
      }
    }
  };
}

function uidOf(value) {
  return typeof value === 'function' ? value() : value === undefined ? process.getuid() : value;
}

function privateStat(stat, uid, directory = false) {
  return Boolean(stat && (directory ? stat.isDirectory() : stat.isFile()) &&
    Number(stat.uid) === uid && (Number(stat.mode) & 0o077) === 0);
}

function sameDirIdentity(a, b) {
  return ['dev', 'ino', 'uid', 'mode'].every(key => String(a[key]) === String(b[key]));
}

function sameStat(a, b) {
  return ['dev', 'ino', 'uid', 'mode', 'size', 'mtimeNs', 'ctimeNs'].every(key => String(a[key]) === String(b[key]));
}

function openPrivateDirRoot({ root, fs, path, uid }) {
  if (typeof root !== 'string' || !path.isAbsolute(root) || path.resolve(root) !== root) {
    throw new Error('invalid root');
  }
  const flags = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW | fs.constants.O_CLOEXEC;
  const fds = [];
  try {
    let cursor = path.parse(root).root;
    let fd = fs.openSync(cursor, flags);
    fds.push(fd);
    const segments = root.slice(cursor.length).split(path.sep).filter(Boolean);
    for (let i = -1; i < segments.length; i++) {
      if (i >= 0) {
        cursor = path.join(cursor, segments[i]);
        fd = fs.openSync(`/proc/self/fd/${fd}/${segments[i]}`, flags);
        fds.push(fd);
      }
      const stat = fs.fstatSync(fd, { bigint: true });
      const target = i === segments.length - 1;
      const mode = Number(stat.mode);
      const stickyRoot = Number(stat.uid) === 0 && (mode & 0o1000) !== 0;
      const safe = target
        ? privateStat(stat, uid, true)
        : stat.isDirectory() && [0, uid].includes(Number(stat.uid)) && ((mode & 0o022) === 0 || stickyRoot);
      if (!safe || !(target ? sameStat : sameDirIdentity)(stat, fs.lstatSync(cursor, { bigint: true })) ||
          fs.realpathSync(`/proc/self/fd/${fd}`) !== cursor) {
        throw new Error('unsafe root');
      }
    }
    let closed = false;
    return {
      fd,
      close() {
        if (closed) return;
        closed = true;
        let failed = false;
        for (const item of fds.reverse()) {
          try { fs.closeSync(item); } catch (_) { failed = true; }
        }
        if (failed) throw new Error('close failed');
      }
    };
  } catch (error) {
    for (const item of fds.reverse()) {
      try { fs.closeSync(item); } catch (_) { /* cleanup on failure */ }
    }
    throw error;
  }
}

async function readPrivateFileAsync({ fs, file, uid, maxBytes, budget, yieldCtrl }) {
  const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_CLOEXEC | fs.constants.O_NONBLOCK;
  const fd = fs.openSync(file, flags);
  try {
    const stat = fs.fstatSync(fd, { bigint: true });
    if (!privateStat(stat, uid) || Number(stat.nlink) !== 1 ||
        stat.size < 0n || stat.size > BigInt(maxBytes) ||
        !sameStat(stat, fs.lstatSync(file, { bigint: true }))) {
      throw proofRejectError('proof_unreadable');
    }
    const totalSize = Number(stat.size);
    chargeProofBudget(budget);
    if (budget && (budget.bytes + totalSize) > budget.maxBytes) {
      throw budgetExceededError();
    }
    const data = Buffer.alloc(totalSize);
    let offset = 0;
    while (offset < totalSize) {
      chargeProofBudget(budget);
      const chunkLen = Math.min(READ_CHUNK_BYTES, totalSize - offset);
      const count = fs.readSync(fd, data, offset, chunkLen, offset);
      if (!count) throw proofRejectError('proof_unreadable');
      offset += count;
      if (budget) budget.bytes += count;
      await yieldCtrl.step(budget);
    }
    if (!sameStat(stat, fs.fstatSync(fd, { bigint: true })) ||
        !sameStat(stat, fs.lstatSync(file, { bigint: true }))) {
      throw proofRejectError('proof_changed_during_read');
    }
    return { data, stat };
  } finally {
    fs.closeSync(fd);
  }
}

function validateProofReceipt({ data, id, prefix, expectedDestinationId, enforceDestinationId }) {
  let value;
  try {
    value = parseSelectiveManifestBytes(data);
  } catch (_) {
    throw proofRejectError('receipt_invalid');
  }
  const source = value?.source;
  const verification = value?.verification;
  const scheduled = prefix === 'scheduled-backup';
  const verifiedAt = verification?.verified_at;
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      value.version !== 1 || value.attempt_id !== id ||
      !validSha256(source?.sha256) || !Number.isSafeInteger(source?.bytes) || source.bytes <= 0 ||
      source.archive_version !== 2 ||
      (enforceDestinationId && value.destination?.id !== expectedDestinationId) ||
      (scheduled && (value.kind !== 'scheduled_backup_app_archive' || !validUuid(value.cycle_id))) ||
      verification?.outcome !== 'verified' || typeof verifiedAt !== 'string' ||
      !Number.isFinite(Date.parse(verifiedAt)) || new Date(verifiedAt).toISOString() !== verifiedAt) {
    throw proofRejectError('receipt_invalid');
  }
  if (source.kind === 'managed' || source.encryption === 'managed') {
    throw proofRejectError('proof_encrypted_uninspectable');
  }
  return {
    attemptId: id,
    sourceKind: scheduled ? 'scheduled_cycle' : 'manual_delivery',
    expectedSha256: source.sha256,
    expectedBytes: source.bytes,
    verifiedAt,
    receiptSha256: sha256(data)
  };
}

function compareOrder(left, right) {
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] === right[i]) continue;
    if (typeof left[i] === 'bigint') return left[i] < right[i] ? -1 : 1;
    return Buffer.compare(Buffer.from(left[i]), Buffer.from(right[i]));
  }
  return 0;
}

async function readStreamBoundedAsync(readStream, maxBytes, budget, yieldCtrl) {
  const chunks = [];
  let total = 0;
  for await (const chunk of readStream) {
    total += chunk.length;
    if (total > maxBytes) {
      readStream.destroy();
      throw proofRejectError('dla_chunk_tampered');
    }
    if (budget) budget.bytes += chunk.length;
    chunks.push(chunk);
    await yieldCtrl.step(budget);
  }
  return Buffer.concat(chunks, total);
}

const CAPTURE_TABLES = new Set([
  'sensor_producers',
  'sensor_logical_series',
  'sensor_logical_memberships',
  'sensor_assignment_entries',
  'sensor_assignment_operations',
  'sensor_config_revisions',
  'sensor_calibration_revisions',
  'sensor_generations',
  'sensor_generation_revisions',
  'sensor_gap_markers',
  'sensor_events'
]);
const INLINE_CONTENT_HASH_TABLES = new Set([
  'sensor_config_revisions',
  'sensor_calibration_revisions',
  'sensor_logical_purpose_requests',
  'sensor_logical_purpose_events',
  'sensor_logical_name_events',
  'sensor_logical_intents',
  'sensor_logical_import_applications'
]);

async function parseTableChunkRows(tableSource, chunkBuf, budget, yieldCtrl = null) {
  const descriptor = DESCRIPTORS[tableSource];
  const orderCols = descriptor.orderBy.split(',').map(part =>
    part.trim().split(' ')[0].replace(/^rowid$/, descriptor.sourceRowidColumn));
  const rowHashes = [];
  const extractedRows = [];
  const captureTable = CAPTURE_TABLES.has(tableSource);
  const checkInlineHash = INLINE_CONTENT_HASH_TABLES.has(tableSource);

  let offset = 0;
  let firstKey = null;
  let lastKey = null;
  while (offset < chunkBuf.length) {
    const end = chunkBuf.indexOf(10, offset);
    if (end < 0 || end === offset) throw proofRejectError('dla_chunk_tampered');
    const lineBuf = chunkBuf.subarray(offset, end);
    offset = end + 1;
    if (budget) budget.rows++;
    if (yieldCtrl) await yieldCtrl.step(budget);
    else chargeProofBudget(budget);
    let text, cells, row;
    try {
      text = TEXT_DECODER.decode(lineBuf);
      cells = JSON.parse(text);
      if (JSON.stringify(cells) !== text) throw new Error('non-canonical');
      row = decodeRow(cells, descriptor.projectedColumns);
    } catch (_) {
      throw proofRejectError('dla_chunk_tampered');
    }
    if (!descriptor.pkColumns.every(key => row[key] !== null && row[key] !== '')) {
      throw proofRejectError('dla_chunk_tampered');
    }
    if (checkInlineHash && !verifyRecomputableContentHash(tableSource, row).valid) {
      throw proofRejectError('dla_content_hash_mismatch');
    }
    const key = orderCols.map(name => row[name]);
    if (lastKey !== null && compareOrder(lastKey, key) >= 0) {
      throw proofRejectError('dla_chunk_tampered');
    }
    if (firstKey === null) firstKey = key;
    lastKey = key;
    rowHashes.push(hashRow(cells, descriptor.projectedColumns));
    if (captureTable) extractedRows.push(row);
  }
  return { rowHashes, firstKey, lastKey, extractedRows };
}

function toSafeInt(value) {
  const num = typeof value === 'bigint' ? Number(value) : value;
  if (!Number.isSafeInteger(num)) throw proofRejectError('dla_chunk_tampered');
  return num;
}

async function verifyCompanionMembershipsAsync(extracted, seriesById, companionDoc, step) {
  const opPhaseById = new Map();
  for (const op of extracted.sensor_assignment_operations || []) {
    await step();
    opPhaseById.set(op.operation_id, op.phase);
  }
  const producerEntries = new Map();
  for (const entry of extracted.sensor_assignment_entries || []) {
    await step();
    if (!entry.new_producer_id) continue;
    let info = producerEntries.get(entry.new_producer_id);
    if (!info) { info = { hasEntries: false, hasCommitted: false, hasNonCancelled: false }; producerEntries.set(entry.new_producer_id, info); }
    info.hasEntries = true;
    const phase = opPhaseById.get(entry.operation_id);
    if (phase === 'committed') info.hasCommitted = true;
    if (phase !== 'cancelled') info.hasNonCancelled = true;
  }

  const companionMap = new Map();
  for (const cm of companionDoc.memberships || []) {
    await step();
    const key = `${cm.series_id}\0${cm.producer_id}`;
    if (companionMap.has(key)) throw proofRejectError('dla_companion_invalid');
    companionMap.set(key, cm);
  }

  const membershipByProducer = new Map();
  for (const m of extracted.sensor_logical_memberships) {
    await step();
    const series = seriesById.get(m.series_id);
    if (!series || series.terrarium_id !== m.terrarium_id || series.recorded_label !== m.recorded_label) {
      throw proofRejectError('dla_lineage_invalid');
    }
    if (membershipByProducer.has(m.producer_id)) {
      throw proofRejectError('dla_lineage_invalid');
    }
    membershipByProducer.set(m.producer_id, m);

    const retainedSeries = ['active', 'retired', 'detached'].includes(series.status);
    const assignInfo = producerEntries.get(m.producer_id) || { hasEntries: false, hasCommitted: false, hasNonCancelled: false };
    const exported = retainedSeries && (m.reason !== 'assignment' || !assignInfo.hasEntries || assignInfo.hasCommitted);
    const key = `${m.series_id}\0${m.producer_id}`;
    const cm = companionMap.get(key);
    if (exported) {
      if (!cm || cm.terrarium_id !== m.terrarium_id || cm.recorded_label !== m.recorded_label ||
          cm.reason !== m.reason || toSafeInt(m.linked_at_ms) !== toSafeInt(cm.linked_at_ms)) {
        throw proofRejectError('dla_companion_invalid');
      }
      companionMap.delete(key);
    } else if (cm || !retainedSeries || m.reason !== 'assignment' || !assignInfo.hasEntries || assignInfo.hasNonCancelled) {
      throw proofRejectError('dla_companion_invalid');
    }
  }
  if (companionMap.size > 0) throw proofRejectError('dla_companion_invalid');
  return membershipByProducer;
}

async function indexVerifiedMetadataTablesAsync(extracted, companionDoc, budget = null, yieldCtrl = null) {
  const step = async () => { if (yieldCtrl) await yieldCtrl.step(budget); else chargeProofBudget(budget); };
  const seriesById = new Map();
  const seriesScopes = new Set();
  for (const s of extracted.sensor_logical_series) {
    await step();
    const scopeKey = `${s.terrarium_id}\0${s.recorded_label}`;
    if (seriesById.has(s.series_id) || seriesScopes.has(scopeKey)) {
      throw proofRejectError('dla_lineage_invalid');
    }
    seriesScopes.add(scopeKey);
    seriesById.set(s.series_id, {
      series_id: s.series_id,
      terrarium_id: s.terrarium_id,
      recorded_label: s.recorded_label,
      status: s.status
    });
  }

  const producersById = new Map();
  for (const prod of extracted.sensor_producers || []) {
    await step();
    producersById.set(prod.producer_id, { terrarium_id: prod.terrarium_id, label: prod.label });
  }

  const membershipByProducer = await verifyCompanionMembershipsAsync(extracted, seriesById, companionDoc, step);
  for (const m of membershipByProducer.values()) {
    await step();
    const prod = producersById.get(m.producer_id);
    if (prod && (prod.terrarium_id !== m.terrarium_id || prod.label !== m.recorded_label)) {
      throw proofRejectError('dla_lineage_invalid');
    }
  }

  const configsById = new Map();
  for (const cfg of extracted.sensor_config_revisions || []) {
    await step();
    const check = verifyRecomputableContentHash('sensor_config_revisions', cfg);
    if (!check.valid) throw proofRejectError('dla_content_hash_mismatch');
    configsById.set(cfg.revision_id, {
      terrarium_id: cfg.terrarium_id,
      label: cfg.label,
      payload_hash: cfg.payload_hash
    });
  }

  const calibrationsById = new Map();
  for (const cal of extracted.sensor_calibration_revisions) {
    await step();
    const check = verifyRecomputableContentHash('sensor_calibration_revisions', cal);
    if (!check.valid) throw proofRejectError('dla_content_hash_mismatch');
    calibrationsById.set(cal.revision_id, {
      terrarium_id: cal.terrarium_id,
      label: cal.label,
      payload_hash: cal.payload_hash
    });
  }

  const generationsByKey = new Map();
  for (const g of extracted.sensor_generations) {
    await step();
    const prod = producersById.get(g.producer_id);
    if (!prod || prod.terrarium_id !== g.terrarium_id || prod.label !== g.label) {
      throw proofRejectError('dla_lineage_invalid');
    }
    const fence = g.fence === null ? null : toSafeInt(g.fence);
    generationsByKey.set(`${g.producer_id}\0${g.generation_id}`, {
      producer_id: g.producer_id,
      generation_id: g.generation_id,
      terrarium_id: g.terrarium_id,
      label: g.label,
      fence,
      purpose: g.purpose,
      state: g.state
    });
  }

  for (const gr of extracted.sensor_generation_revisions || []) {
    await step();
    const gen = generationsByKey.get(`${gr.producer_id}\0${gr.generation_id}`);
    const cfg = configsById.get(gr.config_revision_id);
    const cal = calibrationsById.get(gr.calibration_revision_id);
    if (!gen || !cfg || !cal ||
        cfg.terrarium_id !== gen.terrarium_id || cfg.label !== gen.label ||
        cal.terrarium_id !== gen.terrarium_id || cal.label !== gen.label) {
      throw proofRejectError('dla_lineage_invalid');
    }
  }

  const gapsByKey = new Map();
  for (const gm of extracted.sensor_gap_markers) {
    await step();
    const seq = toSafeInt(gm.sequence);
    const rangeEnd = toSafeInt(gm.range_end);
    gapsByKey.set(`${gm.producer_id}\0${gm.generation_id}\0${seq}`, { range_end: rangeEnd, reason: gm.reason });
  }

  return { membershipByProducer, configsById, calibrationsById, generationsByKey, gapsByKey };
}

async function buildLineagesFromVerifiedTables(extracted, companionDoc, budget = null, yieldCtrl = null) {
  const step = async () => { if (yieldCtrl) await yieldCtrl.step(budget); else chargeProofBudget(budget); };
  const { membershipByProducer, configsById, calibrationsById, generationsByKey, gapsByKey } =
    await indexVerifiedMetadataTablesAsync(extracted, companionDoc, budget, yieldCtrl);
  const lineagesByGen = new Map();
  let matchedGapEvents = 0;

  for (const ev of extracted.sensor_events) {
    await step();
    const seq = toSafeInt(ev.sequence);
    const genKey = `${ev.producer_id}\0${ev.generation_id}`;
    const gen = generationsByKey.get(genKey);
    if (!gen || gen.terrarium_id !== ev.terrarium_id || gen.label !== ev.label) {
      throw proofRejectError('dla_lineage_invalid');
    }
    const cfg = configsById.get(ev.config_revision_id);
    if (!cfg || cfg.terrarium_id !== ev.terrarium_id || cfg.label !== ev.label) {
      throw proofRejectError('dla_lineage_invalid');
    }
    const cal = calibrationsById.get(ev.calibration_revision_id);
    if (!cal || cal.terrarium_id !== ev.terrarium_id || cal.label !== ev.label) {
      throw proofRejectError('dla_lineage_invalid');
    }
    const gap = gapsByKey.get(`${genKey}\0${seq}`) || null;
    if ((ev.event_type === 'gap_marker') !== Boolean(gap)) {
      throw proofRejectError('dla_gap_marker_mismatch');
    }
    if (gap) matchedGapEvents++;
    const contentCheck = verifyRecomputableContentHash('sensor_events', ev, {
      gap_range_end: gap ? gap.range_end : null,
      gap_reason: gap ? gap.reason : null
    });
    if (!contentCheck.valid) throw proofRejectError('dla_content_hash_mismatch');

    const membership = membershipByProducer.get(ev.producer_id) || null;
    if (ev.label !== 'heater' && (!membership || membership.terrarium_id !== ev.terrarium_id || membership.recorded_label !== ev.label)) {
      throw proofRejectError('dla_lineage_invalid');
    }
    const seriesId = membership ? membership.series_id : null;
    const obsMs = Date.parse(ev.observed_at_utc);
    if (!Number.isSafeInteger(obsMs) || new Date(obsMs).toISOString() !== ev.observed_at_utc) {
      throw proofRejectError('dla_chunk_tampered');
    }

    let acc = lineagesByGen.get(genKey);
    if (!acc) {
      acc = {
        terrarium_id: ev.terrarium_id,
        label: ev.label,
        series_id: seriesId,
        producer_id: ev.producer_id,
        generation_id: ev.generation_id,
        fence: gen.fence,
        purpose: gen.purpose,
        sequence_start: seq,
        sequence_end: seq,
        min_obs_ms: obsMs,
        max_obs_ms: obsMs,
        observed_from_utc: ev.observed_at_utc,
        observed_to_utc: ev.observed_at_utc,
        events_by_sequence: new Map(),
        config_revisions: new Map(),
        calibration_revisions: new Map()
      };
      lineagesByGen.set(genKey, acc);
    }
    if (seq < acc.sequence_start) acc.sequence_start = seq;
    if (seq > acc.sequence_end) acc.sequence_end = seq;
    if (obsMs < acc.min_obs_ms) { acc.min_obs_ms = obsMs; acc.observed_from_utc = ev.observed_at_utc; }
    if (obsMs > acc.max_obs_ms) { acc.max_obs_ms = obsMs; acc.observed_to_utc = ev.observed_at_utc; }
    const seqKey = String(seq);
    if (acc.events_by_sequence.has(seqKey)) {
      throw proofRejectError('dla_chunk_tampered');
    }
    acc.events_by_sequence.set(seqKey, {
      payload_hash: ev.payload_hash,
      observed_at_utc: ev.observed_at_utc,
      event_type: ev.event_type,
      calibration_revision_id: ev.calibration_revision_id,
      config_revision_id: ev.config_revision_id,
      gap_range_end: gap ? gap.range_end : null,
      gap_reason: gap ? gap.reason : null
    });
    acc.config_revisions.set(ev.config_revision_id, cfg.payload_hash);
    acc.calibration_revisions.set(ev.calibration_revision_id, cal.payload_hash);
  }

  if (matchedGapEvents !== gapsByKey.size) {
    throw proofRejectError('dla_gap_marker_mismatch');
  }

  return [...lineagesByGen.values()].map(({ min_obs_ms: _a, max_obs_ms: _b, ...lineage }) => lineage);
}

async function verifyDlaTableChunksAsync(zipBuffer, dlaManifest, limits, budget, yieldCtrl) {
  const chunkLookup = new Map();
  const perTableChunks = new Map();
  for (const table of dlaManifest.tables) {
    perTableChunks.set(table.source, new Array(table.chunks.length).fill(null));
    table.chunks.forEach((chunk, idx) => {
      chunkLookup.set(chunk.path, { source: table.source, ordinal: idx, chunk });
    });
  }

  for await (const entry of iterateZipEntries(zipBuffer, { limits, rejectSymlinks: true })) {
    const target = chunkLookup.get(entry.name);
    if (!target) continue;
    const readStream = await entry.openReadStream();
    const chunkBuf = await readStreamBoundedAsync(readStream, target.chunk.size, budget, yieldCtrl);
    const parsed = await parseTableChunkRows(target.source, chunkBuf, budget, yieldCtrl);
    perTableChunks.get(target.source)[target.ordinal] = parsed;
    await yieldCtrl.step(budget);
  }

  const extracted = {
    sensor_producers: [],
    sensor_logical_series: [],
    sensor_logical_memberships: [],
    sensor_assignment_entries: [],
    sensor_assignment_operations: [],
    sensor_config_revisions: [],
    sensor_calibration_revisions: [],
    sensor_generations: [],
    sensor_generation_revisions: [],
    sensor_gap_markers: [],
    sensor_events: []
  };

  for (const table of dlaManifest.tables) {
    const chunkResults = perTableChunks.get(table.source);
    const hasher = createTableHasher(table.source, table.rows);
    let prevChunkLastKey = null;
    for (const result of chunkResults) {
      if (prevChunkLastKey !== null && result.firstKey !== null &&
          compareOrder(prevChunkLastKey, result.firstKey) >= 0) {
        throw proofRejectError('dla_chunk_tampered');
      }
      prevChunkLastKey = result.lastKey ?? prevChunkLastKey;
      for (const h of result.rowHashes) {
        hasher.update(h);
        await yieldCtrl.step(budget);
      }
      if (Object.hasOwn(extracted, table.source)) {
        extracted[table.source].push(...result.extractedRows);
      }
    }
    let computedRoot;
    try {
      computedRoot = hasher.digest();
    } catch (_) {
      throw proofRejectError('dla_root_mismatch');
    }
    if (computedRoot !== table.root) throw proofRejectError('dla_root_mismatch');
    await yieldCtrl.step(budget);
  }

  return extracted;
}

async function verifySensorBackupArchiveBuffer({
  zipBuffer,
  proofId,
  sourceKind,
  destinationId = null,
  expectedArchiveSha256,
  receiptSha256,
  verifiedAt,
  budget = null,
  yieldCtrl = createYieldController(),
  crypto: cryptoImpl = defaultCrypto
}) {
  const actualArchiveSha = cryptoImpl.createHash('sha256').update(zipBuffer).digest('hex');
  if (actualArchiveSha !== expectedArchiveSha256) {
    throw proofRejectError('archive_sha256_mismatch');
  }
  const limits = { maxEntries: MAX_TOTAL_ENTRIES, maxEntryBytes: MAX_FILE_BYTES, maxTotalBytes: MAX_TOTAL_BYTES };
  const entryNames = [];
  const seenNames = new Set();
  const authorityEntries = [];
  let outerManifestBuf = null;
  let innerManifestBuf = null;
  let companionBuf = null;

  try {
    for await (const entry of iterateZipEntries(zipBuffer, { limits, rejectSymlinks: true })) {
      if (budget) budget.entries++;
      await yieldCtrl.step(budget);
      if (entry.isEncrypted) throw proofRejectError('proof_encrypted_uninspectable');
      if (entry.isDirectory || seenNames.has(entry.name)) throw proofRejectError('manifest_invalid');
      seenNames.add(entry.name);
      entryNames.push(entry.name);

      if (entry.name === 'backup-manifest.json') {
        outerManifestBuf = await readStreamBoundedAsync(await entry.openReadStream(), limits.maxEntryBytes, budget, yieldCtrl);
      } else if (entry.name.startsWith('sensor-authority/')) {
        const buf = await readStreamBoundedAsync(await entry.openReadStream(), limits.maxEntryBytes, budget, yieldCtrl);
        authorityEntries.push({ path: entry.name, size: buf.length, sha256: sha256(buf) });
        if (entry.name === MANIFEST_PATH) innerManifestBuf = buf;
        else if (entry.name === COMPANION_PATH) companionBuf = buf;
      }
    }
  } catch (error) {
    if (error?.code === 'INVENTORY_BUDGET_EXCEEDED' || error?.code === 'SENSOR_PROOF_REJECTED') throw error;
    throw proofRejectError('archive_corrupt');
  }

  if (!outerManifestBuf) throw proofRejectError('manifest_invalid');
  let manifest;
  try {
    manifest = parseSelectiveManifestBytes(outerManifestBuf);
  } catch (_) {
    throw proofRejectError('manifest_invalid');
  }
  const validation = validateSelectiveManifest(manifest, entryNames, outerManifestBuf.length, {
    sensorAuthorityArchiveEnabled: true
  });
  if (!validation.valid) throw proofRejectError('manifest_invalid');
  if (manifest.sensor_authority === null) {
    return { applicable: false, proof: null };
  }

  const dlaManifest = manifest.sensor_authority;
  if (!innerManifestBuf || !innerManifestBuf.equals(manifestBytes(dlaManifest))) {
    throw proofRejectError('dla_manifest_mismatch');
  }
  try {
    validateDlaManifest(dlaManifest, { limits, entries: authorityEntries });
  } catch (_) {
    throw proofRejectError('dla_manifest_invalid');
  }

  let companionDoc;
  try {
    companionDoc = parseBoundedCompanionDocumentV10(companionBuf, limits.maxEntryBytes).value;
  } catch (_) {
    throw proofRejectError('dla_companion_invalid');
  }

  const extracted = await verifyDlaTableChunksAsync(zipBuffer, dlaManifest, limits, budget, yieldCtrl);
  const lineages = await buildLineagesFromVerifiedTables(extracted, companionDoc, budget, yieldCtrl);

  return {
    applicable: true,
    proof: {
      verified: true,
      proof_id: proofId,
      source_kind: sourceKind,
      destination_id: destinationId,
      archive_sha256: actualArchiveSha,
      receipt_sha256: receiptSha256,
      dla_root: dlaManifest.dla_root,
      source_fingerprint: dlaManifest.context.source_fingerprint,
      snapshot_time: dlaManifest.context.snapshot_time,
      verified_at: verifiedAt,
      terrariums: [...dlaManifest.context.terrariums],
      lineages
    }
  };
}

function recordUnverifiedProof(list, item) {
  if (list.length < MAX_UNVERIFIED_PROOFS - 1) list.push(item);
  else if (list.length < MAX_UNVERIFIED_PROOFS) {
    list.push({ proof_id: '', destination_id: item.destination_id ?? null, leaf: null, reason: 'unverified_proofs_truncated' });
  }
}

async function scanProofPairsAsync({ fs, root, destinationId, budget, yieldCtrl, unverifiedProofs }) {
  const entries = fs.readdirSync(root);
  if (entries.length > budget.maxEntries) throw budgetExceededError();
  const pairs = new Map();
  for (const leaf of entries.sort()) {
    budget.entries++;
    await yieldCtrl.step(budget);
    if (leaf === '.retention-pins.json') continue;
    const match = /^(backup-delivery|scheduled-backup)-([0-9a-f-]+)\.(zip|receipt\.json)$/.exec(leaf);
    if (match && validUuid(match[2])) {
      const key = `${match[1]}:${match[2]}`;
      if (!pairs.has(key)) pairs.set(key, { prefix: match[1], id: match[2], leaves: [] });
      pairs.get(key).leaves.push(match[3]);
    } else {
      recordUnverifiedProof(unverifiedProofs, {
        proof_id: '',
        destination_id: destinationId,
        leaf,
        reason: /^(backup-delivery|scheduled-backup)-.*\.tmp$/.test(leaf) ? 'incomplete_artifact' : 'unexpected_entry'
      });
    }
  }
  return pairs;
}

async function verifyProofPairAsync({ pair, root, fs, crypto, uid, destinationId, enforceDestinationId, budget, yieldCtrl }) {
  if (pair.leaves.length !== 2) throw proofRejectError('incomplete_artifact');
  const receiptFile = `${root}/${pair.prefix}-${pair.id}.receipt.json`;
  const receiptRead = await readPrivateFileAsync({
    fs, file: receiptFile, uid, maxBytes: MAX_RECEIPT_BYTES, budget, yieldCtrl
  });
  const receipt = validateProofReceipt({
    data: receiptRead.data,
    id: pair.id,
    prefix: pair.prefix,
    expectedDestinationId: destinationId,
    enforceDestinationId
  });
  const archiveFile = `${root}/${pair.prefix}-${pair.id}.zip`;
  const archiveRead = await readPrivateFileAsync({
    fs, file: archiveFile, uid, maxBytes: Math.min(MAX_TOTAL_BYTES, receipt.expectedBytes), budget, yieldCtrl
  });
  if (archiveRead.data.length !== receipt.expectedBytes) {
    throw proofRejectError('archive_size_mismatch');
  }
  return verifySensorBackupArchiveBuffer({
    zipBuffer: archiveRead.data,
    proofId: `${pair.prefix}:${pair.id}`,
    sourceKind: receipt.sourceKind,
    destinationId,
    expectedArchiveSha256: receipt.expectedSha256,
    receiptSha256: receipt.receiptSha256,
    verifiedAt: receipt.verifiedAt,
    budget,
    yieldCtrl,
    crypto
  });
}

async function inspectSensorBackupProofDestinationAsync(options = {}) {
  const {
    destination, openDestination, fs = defaultFs, path = defaultPath, crypto = defaultCrypto,
    effectiveUid, allowReadOnlyRoot = false, enforceDestinationId = Boolean(destination?.id),
    maxEntries = DEFAULT_MAX_ENTRIES, maxArchives = DEFAULT_MAX_PROOF_ARCHIVES,
    maxBytes = DEFAULT_MAX_PROOF_BYTES, maxRows = DEFAULT_MAX_PROOF_ROWS,
    maxDurationMs = 5000, deadlineMs, nowFn = Date.now, yieldFn, yieldEvery, yieldSliceMs
  } = options;

  const destinationId = destination?.id || null;
  const verifiedProofs = [];
  const unverifiedProofs = [];
  const summary = {
    destination_id: destinationId,
    destination_label: destination?.label || null,
    status: 'ok',
    fail_closed_reason: null,
    verified_proofs: 0,
    unverified_proofs: 0
  };

  let session;
  const budget = createProofBudget({ maxEntries, maxArchives, maxBytes, maxRows, maxDurationMs, deadlineMs, nowFn });
  const yieldCtrl = createYieldController({ yieldFn, yieldEvery, yieldSliceMs, nowFn });

  try {
    chargeProofBudget(budget);
    const uid = uidOf(effectiveUid);
    try {
      session = openDestination
        ? openDestination(destination)
        : allowReadOnlyRoot
          ? openPrivateDirRoot({ root: destination.root, fs, path, uid })
          : openDestinationRoot({ destination, fs, path, effectiveUid: () => uid });
    } catch (_) {
      summary.status = 'destination_unavailable';
      summary.fail_closed_reason = 'destination_unavailable';
      return { destination: summary, verifiedProofs, unverifiedProofs };
    }

    const root = `/proc/self/fd/${session.fd}`;
    const pairs = await scanProofPairsAsync({ fs, root, destinationId, budget, yieldCtrl, unverifiedProofs });

    for (const pair of pairs.values()) {
      budget.archives++;
      await yieldCtrl.step(budget);
      const proofId = `${pair.prefix}:${pair.id}`;
      try {
        const verified = await verifyProofPairAsync({
          pair, root, fs, crypto, uid, destinationId, enforceDestinationId, budget, yieldCtrl
        });
        if (verified.applicable) verifiedProofs.push(verified.proof);
      } catch (error) {
        if (error?.code === 'INVENTORY_BUDGET_EXCEEDED') throw error;
        recordUnverifiedProof(unverifiedProofs, {
          proof_id: proofId,
          destination_id: destinationId,
          leaf: `${pair.prefix}-${pair.id}.zip`,
          reason: error?.code === 'SENSOR_PROOF_REJECTED' ? error.proofReason : 'proof_unverified'
        });
      }
    }

    chargeProofBudget(budget);
    if (session.assertPlacement) session.assertPlacement();
    summary.verified_proofs = verifiedProofs.length;
    summary.unverified_proofs = unverifiedProofs.length;
    if (unverifiedProofs.length > 0 && verifiedProofs.length === 0) {
      summary.status = 'corrupt_proof_inventory';
      summary.fail_closed_reason = 'corrupt_proof_inventory';
    } else if (unverifiedProofs.length > 0) {
      summary.status = 'partial_unverified';
    } else if (verifiedProofs.length === 0) {
      summary.status = 'empty';
    }
  } catch (error) {
    const reason = error?.code === 'INVENTORY_BUDGET_EXCEEDED' ? 'inventory_budget_exceeded' : 'proof_inventory_unreadable';
    summary.status = reason;
    summary.fail_closed_reason = reason;
    verifiedProofs.length = 0;
  } finally {
    if (session) {
      try { session.close(); } catch (_) {
        summary.status = 'proof_inventory_unreadable';
        summary.fail_closed_reason = 'proof_inventory_unreadable';
        verifiedProofs.length = 0;
      }
    }
  }

  return { destination: summary, verifiedProofs, unverifiedProofs };
}

module.exports = {
  openPrivateDirRoot,
  createProofBudget,
  createYieldController,
  parseTableChunkRows,
  verifyDlaTableChunksAsync,
  buildLineagesFromVerifiedTables,
  verifySensorBackupArchiveBuffer,
  inspectSensorBackupProofDestinationAsync
};
