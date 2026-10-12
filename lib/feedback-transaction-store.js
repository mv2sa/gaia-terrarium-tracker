'use strict';

// The feedback commit is a small, durable WAL.  In particular, the marker is the
// source of truth: it contains line-CAS operations, not snapshots of whole files.
const fsDefault = require('fs');
const path = require('path');
const crypto = require('crypto');
const { withFileMutationLock } = require('./fs-mutation-lock');
const { writeFileAtomicDurable, fsyncDirectory } = require('./atomic-write');
const { splitJsonlBuffer, joinJsonlBody, parseLineEntry } = require('./observation-log-store');

function fail(message, code = 'FEEDBACK_TRANSACTION_INVALID', extra = {}) {
  throw Object.assign(new Error(message), { code, ...extra });
}
function validId(value, name) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value)) fail(`Invalid ${name}.`);
  return value;
}
function hash(value) { return crypto.createHash('sha256').update(value).digest('hex'); }
function same(a, b) { return JSON.stringify(a) === JSON.stringify(b); }

function createFeedbackTransactionStore(deps = {}) {
  const fs = deps.fs || fsDefault;
  const lock = deps.withFileMutationLock || withFileMutationLock;
  const observation = deps.observationLogStore;
  if (!observation || typeof observation.withObservationFilesLocked !== 'function') fail('observationLogStore is required');
  function assertRealDirectory(directory) {
    const resolved = path.resolve(directory); const parsed = path.parse(resolved); let current = parsed.root;
    for (const segment of resolved.slice(parsed.root.length).split(path.sep).filter(Boolean)) {
      current = path.join(current, segment);
      let stat; try { stat = fs.lstatSync(current); } catch (error) { fail(`Feedback path is unavailable: ${error.message}`, 'FEEDBACK_STORAGE_INSECURE'); }
      if (stat.isSymbolicLink() || !stat.isDirectory()) fail('Feedback path component is unsafe.', 'FEEDBACK_STORAGE_INSECURE');
    }
    return resolved;
  }
  function safeRoot(dir, create) {
    const base = assertRealDirectory(dir); let stat;
    const target = path.join(base, '.feedback-transactions');
    try {
      stat = fs.lstatSync(target);
      if (stat.isSymbolicLink() || !stat.isDirectory()) fail('Feedback transaction directory is unsafe.', 'FEEDBACK_STORAGE_INSECURE');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      if (create) { fs.mkdirSync(target, { mode: 0o700 }); fsyncDirectory(fs, base); stat = fs.lstatSync(target); if (stat.isSymbolicLink() || !stat.isDirectory()) fail('Feedback transaction directory is unsafe.', 'FEEDBACK_STORAGE_INSECURE'); }
    }
    return target;
  }
  const root = dir => safeRoot(dir, false);
  const markerPath = (dir, eventId) => path.join(root(dir), `${eventId}.json`);
  const receiptPath = (dir, eventId) => path.join(root(dir), `${eventId}.done.json`);
  const transactionLock = dir => path.join(root(dir), 'transaction.lock');
  const bytes = file => { try { return fs.readFileSync(file); } catch (e) { if (e.code === 'ENOENT') return Buffer.alloc(0); throw e; } };
  const pending = (eventId, cause) => Object.assign(new Error(`Feedback commit is pending: ${eventId}`, { cause }), {
    code: 'FEEDBACK_COMMIT_PENDING', eventId, cause
  });
  function eventOf(input) {
    if (!input || typeof input !== 'object' || !input.payload || typeof input.payload !== 'object' || Array.isArray(input.payload)) fail('Payload is required.');
    const eventId = validId(input.eventId, 'eventId');
    const payloadId = input.payloadId === undefined ? hash(Buffer.from(JSON.stringify(input.payload))) : validId(input.payloadId, 'payloadId');
    if (payloadId !== hash(Buffer.from(JSON.stringify(input.payload)))) fail('Payload ID does not match payload.');
    return { eventId, payloadId, payload: input.payload };
  }
  function planOf(file, plan, eventId) {
    if (String(file).includes('/') || String(file).includes('\\') || !String(file).endsWith('-observations.jsonl')) fail('Invalid observation filename.');
    if (!plan || !Number.isSafeInteger(plan.line_index) || plan.line_index < 0 || typeof plan.before_sha256 !== 'string' || !plan.replacement || typeof plan.replacement !== 'object') fail('Invalid observation CAS plan.');
    if (plan.replacement.feedback_event_id !== eventId) fail('Observation replacement must contain the transaction feedback_event_id.');
    return { fileName: String(file), line_index: plan.line_index, before_sha256: plan.before_sha256, replacement: plan.replacement };
  }
  function targetOf(target) {
    if (!target || typeof target.identity !== 'string' || !target.identity || !Number.isSafeInteger(target.count) || target.count < 1) fail('Invalid feedback target invariant.');
    return { identity: target.identity, count: target.count };
  }
  function markerOf(value, expectedEventId) {
    if (!value || value.version !== 2) fail('Invalid feedback transaction marker.');
    const event = eventOf({ eventId: value.eventId, payloadId: value.payloadId, payload: value.payload });
    if (event.eventId !== expectedEventId) fail('Feedback marker event does not match its filename.');
    const observationDir = value.observationDir === undefined ? '' : String(value.observationDir);
    if (observationDir && observationDir !== '.' && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(observationDir)) fail('Invalid observation directory.');
    const plans = Array.isArray(value.plans) ? value.plans.map(plan => planOf(plan.fileName, plan, event.eventId)) : fail('Invalid observation plans.');
    const targets = Array.isArray(value.targets) ? value.targets.map(targetOf) : fail('Invalid feedback targets.');
    const expectedEpoch = value.expectedEpoch === null ? null : validId(value.expectedEpoch, 'expectedEpoch');
    let calibration = null;
    if (value.calibration) {
      if (value.calibration.fileName !== 'feedback.jsonl' || !Array.isArray(value.calibration.records)) fail('Invalid calibration publication.');
      calibration = { fileName: 'feedback.jsonl', records: value.calibration.records.map(record => {
        if (!record || record.event_id !== event.eventId) fail('Invalid calibration event.');
        validId(record.record_id, 'record_id'); return record;
      }) };
    }
    return { version: 2, ...event, expectedEpoch, targets, plans, calibration, observationDir, failAt: value.failAt };
  }
  function failPoint(marker, point) {
    const fp = deps.failAt || marker.failAt;
    if ((typeof fp === 'function' && fp(point)) || fp === point) fail(`Injected failure at ${point}.`, 'INJECTED_FAILURE');
  }
  function markerWrite(dir, marker) {
    safeRoot(dir, true);
    const final = markerPath(dir, marker.eventId);
    const temporary = `${final}.${process.pid}.${Date.now()}.${crypto.randomBytes(8).toString('hex')}.tmp`;
    const flags = fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW || 0);
    let fd;
    try {
      fd = fs.openSync(temporary, flags, 0o600);
      const data = Buffer.from(JSON.stringify(marker), 'utf8');
      let offset = 0;
      while (offset < data.length) {
        const written = fs.writeSync(fd, data, offset, data.length - offset, null);
        if (!Number.isInteger(written) || written <= 0) throw new Error('Short write while writing feedback marker.');
        offset += written;
      }
      fs.fsyncSync(fd); fs.closeSync(fd); fd = undefined;
      fs.renameSync(temporary, final);
      try { fsyncDirectory(fs, root(dir)); } catch (error) { error.markerVisible = true; throw error; }
      return final;
    } catch (e) { if (fd !== undefined) { try { fs.closeSync(fd); } catch (_) {} } try { fs.unlinkSync(temporary); } catch (_) {} throw e; }
  }
  function removeMarker(file) { fs.unlinkSync(file); fsyncDirectory(fs, path.dirname(file)); }

  function applyObservation(raw, plans) {
    const split = splitJsonlBuffer(raw); const lines = split.body.slice(); let changed = false;
    for (const plan of plans) {
      const line = lines[plan.line_index];
      if (line === undefined) fail('Observation line is missing.', 'FEEDBACK_CAS_CONFLICT');
      const current = parseLineEntry(line);
      if (hash(line) === plan.before_sha256) { lines[plan.line_index] = Buffer.from(JSON.stringify(plan.replacement)); changed = true; continue; }
      if (current && current.feedback_event_id === plan.replacement.feedback_event_id) {
        continue;
      }
      fail('Observation CAS successor conflict.', 'FEEDBACK_CAS_CONFLICT');
    }
    return { bytes: changed ? joinJsonlBody(lines, split.hadTrailingNewline) : raw, changed };
  }
  function calibrationBytes(raw, records) {
    const split = splitJsonlBuffer(raw); const lines = split.body.slice(); const seen = new Map();
    for (const line of lines) { const row = parseLineEntry(line); if (row && typeof row.record_id === 'string') seen.set(row.record_id, row); }
    const additions = [];
    for (const record of records) {
      validId(record.record_id, 'record_id');
      const old = seen.get(record.record_id);
      if (old && !same(old, record)) fail('Calibration record conflict.', 'FEEDBACK_CALIBRATION_CONFLICT');
      if (!old) { additions.push(Buffer.from(JSON.stringify(record))); seen.set(record.record_id, record); }
    }
    if (!additions.length) return raw;
    const separator = raw.length && !split.hadTrailingNewline ? Buffer.from('\n') : Buffer.alloc(0);
    return Buffer.concat([raw, separator, Buffer.concat(additions.map((line, index) => index ? Buffer.concat([Buffer.from('\n'), line]) : line)), Buffer.from('\n')]);
  }
  function verify(dir, marker) {
    const observationDir = marker.observationDir ? path.join(dir, marker.observationDir) : dir;
    for (const plan of marker.plans) {
      const line = splitJsonlBuffer(bytes(path.join(observationDir, plan.fileName))).body[plan.line_index];
      if (!line || parseLineEntry(line)?.feedback_event_id !== marker.eventId) fail('Observation verification failed.', 'FEEDBACK_CAS_CONFLICT');
    }
    if (marker.calibration) {
      const rows = splitJsonlBuffer(bytes(path.join(dir, marker.calibration.fileName))).body.map(parseLineEntry);
      for (const record of marker.calibration.records) if (!rows.some(row => row && row.record_id === record.record_id && same(row, record))) fail('Calibration verification failed.', 'FEEDBACK_CALIBRATION_CONFLICT');
    }
  }
  async function applyMarker(dir, marker, markerFile) {
    const observationDir = marker.observationDir ? path.join(dir, marker.observationDir) : dir;
    assertRealDirectory(observationDir);
    const discoveredFiles = fs.readdirSync(observationDir).filter(name => /^\d{4}-\d{2}-\d{2}-observations\.jsonl$/.test(name));
    const files = [...new Set([...marker.plans.map(p => p.fileName), ...discoveredFiles])].sort();
    try {
      failPoint(marker, 'before-observations');
      await observation.withObservationFilesLocked(observationDir, files, () => {
        const currentFiles = fs.readdirSync(observationDir).filter(name => /^\d{4}-\d{2}-\d{2}-observations\.jsonl$/.test(name)).sort();
        if (currentFiles.some(name => !files.includes(name))) fail('Observation inventory changed during feedback transaction.', 'FEEDBACK_CAS_CONFLICT');
        const counts = new Map(marker.targets.map(target => [target.identity, 0]));
        for (const name of currentFiles) for (const line of splitJsonlBuffer(bytes(path.join(observationDir, name))).body) {
          const entry = parseLineEntry(line); const identity = entry?.image === undefined ? '' : path.normalize(String(entry.image));
          if (counts.has(identity)) counts.set(identity, counts.get(identity) + 1);
        }
        for (const target of marker.targets) if (counts.get(target.identity) !== target.count) fail('Feedback target set changed.', 'FEEDBACK_CAS_CONFLICT');
        const grouped = new Map(); for (const plan of marker.plans) grouped.set(plan.fileName, [...(grouped.get(plan.fileName) || []), plan]);
        for (const [name, plans] of grouped) { const file = path.join(observationDir, name); const result = applyObservation(bytes(file), plans); if (result.changed) writeFileAtomicDurable(fs, file, result.bytes); failPoint(marker, `after-observation:${name}`); }
      });
      failPoint(marker, 'before-calibration');
      if (marker.calibration) {
        const file = path.join(dir, marker.calibration.fileName); const next = calibrationBytes(bytes(file), marker.calibration.records);
        if (!next.equals(bytes(file))) { writeFileAtomicDurable(fs, file, next); failPoint(marker, 'after-calibration-rename'); }
      }
      verify(dir, marker);
      writeFileAtomicDurable(fs, receiptPath(dir, marker.eventId), Buffer.from(JSON.stringify({ version: 1, eventId: marker.eventId, payloadId: marker.payloadId, payload: marker.payload })));
      failPoint(marker, 'before-marker-removal'); removeMarker(markerFile);
      return { committed: true, eventId: marker.eventId };
    } catch (error) { throw pending(marker.eventId, error); }
  }
  async function recover(dir, eventId) {
    safeRoot(dir, true);
    const file = markerPath(dir, validId(eventId, 'eventId'));
    let marker; try { marker = markerOf(JSON.parse(fs.readFileSync(file, 'utf8')), eventId); } catch (e) { if (e.code === 'ENOENT' && fs.existsSync(receiptPath(dir, eventId))) return { committed: true, already: true }; if (e.code === 'ENOENT') return { committed: true, already: true }; throw e; }
    return lock(transactionLock(dir), () => applyMarker(dir, marker, file), { fsImpl: fs });
  }
  async function commit(dir, input) {
    const event = eventOf(input);
    safeRoot(dir, true);
    return lock(transactionLock(dir), async () => {
      const existing = markerPath(dir, event.eventId);
      const receipt = receiptPath(dir, event.eventId);
      if (fs.existsSync(receipt)) {
        const done = JSON.parse(fs.readFileSync(receipt, 'utf8'));
        if (done.payloadId !== event.payloadId || !same(done.payload, event.payload)) fail('Event ID is already bound to different payload.', 'FEEDBACK_EVENT_CONFLICT');
        return { committed: true, already: true, eventId: event.eventId };
      }
      if (fs.existsSync(existing)) {
        const marker = markerOf(JSON.parse(fs.readFileSync(existing, 'utf8')), event.eventId);
        if (marker.payloadId !== event.payloadId || !same(marker.payload, event.payload)) fail('Event ID is already bound to different payload.', 'FEEDBACK_EVENT_CONFLICT');
        return applyMarker(dir, marker, existing);
      }
      const plans = Object.entries(input.observations || {}).flatMap(([file, value]) => (Array.isArray(value) ? value : [value]).map(plan => planOf(file, plan, event.eventId)));
      const targets = Array.isArray(input.targets) ? input.targets.map(targetOf) : [];
      const expectedEpoch = input.expectedEpoch === undefined ? null : validId(input.expectedEpoch, 'expectedEpoch');
      const observationDir = input.observationDir === undefined ? '' : String(input.observationDir);
      if (observationDir && observationDir !== '.' && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(observationDir)) fail('Invalid observation directory.');
      let calibration = null;
      if (input.calibration) {
        if (input.calibration.fileName !== 'feedback.jsonl' || !Array.isArray(input.calibration.records)) fail('Invalid calibration publication.');
        calibration = { fileName: 'feedback.jsonl', records: input.calibration.records };
      }
      const marker = { version: 2, eventId: event.eventId, payloadId: event.payloadId, payload: event.payload, expectedEpoch, targets, plans, calibration, observationDir, failAt: input.failAt };
      let markerFile;
      try { markerFile = markerWrite(dir, marker); } catch (e) {
        if (e.markerVisible) throw pending(event.eventId, e);
        throw e;
      }
      try { failPoint(marker, 'after-marker'); return await applyMarker(dir, marker, markerFile); } catch (e) { if (e.code === 'FEEDBACK_COMMIT_PENDING') throw e; throw pending(event.eventId, e); }
    }, { fsImpl: fs });
  }
  async function recoverPendingFeedbackTransactions(dir) {
    const transactionRoot = root(dir);
    if (!fs.existsSync(transactionRoot)) return [];
    const results = [];
    for (const file of fs.readdirSync(transactionRoot)
      .filter(file => file.endsWith('.json') && !file.endsWith('.done.json'))
      .sort()) {
      results.push(await recover(dir, file.slice(0, -5)));
    }
    return results;
  }
  function pendingFeedbackTransactions(dir) {
    const transactionRoot = root(dir);
    if (!fs.existsSync(transactionRoot)) return [];
    return fs.readdirSync(transactionRoot).filter(file => file.endsWith('.json') && !file.endsWith('.done.json')).sort()
      .map(file => markerOf(JSON.parse(fs.readFileSync(path.join(transactionRoot, file), 'utf8')), file.slice(0, -5)));
  }
  return { commit, recover, recoverPendingFeedbackTransactions, pendingFeedbackTransactions, markerPath, receiptPath, canonicalEvent: eventOf };
}

module.exports = { createFeedbackTransactionStore };
