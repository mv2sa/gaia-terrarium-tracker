'use strict';

const { redactIdentifiers, containsCredential } = require('./private-text');

const { randomUUID: defaultUUID } = require('crypto');
const { fsyncDirectory } = require('../atomic-write');
const { redactPrivatePaths, redactNetworkIdentifiers } = require('../diagnostics-redaction');

const AUDIT_LOG_FILE = 'smart-plug-sync-audit.jsonl';
const AUDIT_LOG_ROTATED_FILE = 'smart-plug-sync-audit.jsonl.1';
const MAX_SEGMENT_BYTES = 2 * 1024 * 1024;
const COALESCE_INTERVAL_MS = 15 * 60 * 1000;
const LOCK_STALE_MS = 30 * 1000;
const ROLLING_24H_MS = 24 * 60 * 60 * 1000;

const AUDIT_SEVERITIES = Object.freeze(['info', 'warn', 'error', 'critical']);
const AUDIT_CATEGORIES = Object.freeze([
  'lifecycle', 'schedule', 'trigger', 'override', 'relay', 'telemetry', 'fault', 'journal'
]);
const AUDIT_OUTCOMES = Object.freeze([
  'ok', 'pending', 'inhibited', 'refused', 'failed', 'recovered', 'cleared'
]);
const AUDIT_EVENTS = Object.freeze([
  'plug_registered', 'plug_removed', 'binding_created', 'binding_baseline_updated',
  'binding_stop_requested', 'binding_stop_deferred', 'binding_stop_verified', 'binding_released_locally',
  'steady_output_requested', 'steady_output_verified',
  'schedule_cutover_started', 'schedule_cutover_completed', 'schedule_reconciled', 'schedule_edge_deferred',
  'trigger_activated', 'trigger_released', 'trigger_inhibited',
  'override_started', 'override_applied', 'override_refused', 'override_cancelled', 'override_expired',
  'power_fault_detected', 'power_fault_cleared', 'relay_anomaly_detected', 'plug_probe_completed',
  'plug_unreachable', 'plug_recovered', 'plug_auth_fault', 'plug_identity_fault', 'plug_config_fault',
  'attention_entered', 'attention_cleared', 'journal_in_flight_quarantined'
]);

const SEVERITY_SET = new Set(AUDIT_SEVERITIES);
const CATEGORY_SET = new Set(AUDIT_CATEGORIES);
const OUTCOME_SET = new Set(AUDIT_OUTCOMES);
const EVENT_SET = new Set(AUDIT_EVENTS);
const ACTOR_TYPES = new Set(['owner', 'system', 'device']);
const FAULT_FLAG_SET = new Set([
  'overtemp', 'overpower', 'overvoltage', 'undervoltage', 'overcurrent', 'unknown-device-error'
]);
const ALLOWED_DETAIL_KEYS = new Set([
  'model', 'kind', 'bulbOnly', 'hostMode', 'intervalCount', 'triggerCount', 'jobCount',
  'timezone', 'generation', 'output', 'desiredOutput', 'verifiedOutput',
  'ruleId', 'sensorLabel', 'metric', 'observedValue', 'threshold', 'direction',
  'toggleAfterSec', 'runs24hCount', 'endCause',
  'overrideId', 'durationSec', 'hardwareToggleAfterSec', 'expiresAt',
  'clampedByEdge', 'loadCapApplied', 'expiredCause', 'resumeTarget',
  'faults', 'apowerW', 'voltageV', 'currentA', 'aenergyWh', 'internalTempC', 'source', 'latencyMs',
  'errorCode', 'consecutiveFailures', 'outageDurationSec', 'repeatCount',
  'previousStatus', 'previousReason', 'nextStatus', 'inFlightAction', 'reachable'
]);

const SENSITIVE_KEY_RE = /^(?:password|passphrase|secret|token|authorization|www-authenticate|nonce|cnonce|response|realm|address|ip|deviceid|mac|headers|stack|message)$/i;

const ID_VALUE_RE = /^[A-Za-z0-9:_./+-]{1,128}$/;
const IPV4_RE = /\b\d{1,3}(?:\.\d{1,3}){3}\b/;
const HEX_SECRET_RE = /[0-9a-f]{32,}/i;
const MAC_RE = /(?:[0-9a-f]{2}:){5}[0-9a-f]{2}/i;
const ALLOWED_AUDIT_SOURCES = new Set([
  'init', 'http', 'WS_in', 'schedule', 'timer', 'button', 'loopback',
  'power_restore_delay', 'MQTT', 'script'
]);
const ID_DETAIL_KEYS = new Set([
  'model', 'kind', 'hostMode', 'timezone', 'generation', 'ruleId', 'metric',
  'direction', 'endCause', 'overrideId', 'expiresAt', 'expiredCause', 'resumeTarget',
  'source', 'errorCode', 'previousStatus', 'previousReason', 'nextStatus', 'inFlightAction'
]);

function redactAuditText(value, secrets = []) {
  if (typeof value !== 'string') return '';
  let out = value.replace(/[\x00-\x1f\x7f]/g, ' ').trim();
  if (!out) return '';
  if (containsCredential(out, secrets)) return '[REDACTED]';
  out = out
    .replace(/\bDigest\s+[^\r\n]+/gi, 'Digest [REDACTED]')
    .replace(/\b(nonce|cnonce|response|realm|ha1|ha2|password|token|secret)\s*[:=]\s*"?[^",\s;]+"?/gi, '$1=[REDACTED]')
    .replace(/\b(?:Sentry-)?Bearer\s+[A-Za-z0-9._~+/-]+={0,2}/gi, 'Bearer [REDACTED]')
    .replace(/\b[0-9a-f]{32,}\b/gi, '[REDACTED]')
    .replace(/\b(?:[0-9a-f]{2}:){5}[0-9a-f]{2}\b/gi, '<MAC>');
  out = redactPrivatePaths(out);
  return redactNetworkIdentifiers(redactIdentifiers(out));
}

function cleanId(value, maxLen, secrets) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed === '[REDACTED]' || containsCredential(trimmed, secrets, 3)) return '[REDACTED]';
  if (!trimmed || trimmed.length > maxLen || !ID_VALUE_RE.test(trimmed) ||
      IPV4_RE.test(trimmed) || MAC_RE.test(trimmed) || HEX_SECRET_RE.test(trimmed) || redactIdentifiers(trimmed) !== trimmed) return null;
  return trimmed;
}

function cleanString(value, maxLen, secrets) {
  if (typeof value !== 'string') return null;
  const cleaned = redactAuditText(value, secrets);
  if (!cleaned) return null;
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen) : cleaned;
}

function sanitizeDetails(raw, secrets) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const details = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!ALLOWED_DETAIL_KEYS.has(key) || SENSITIVE_KEY_RE.test(key) || value === undefined) continue;
    if (key === 'faults') {
      if (Array.isArray(value)) {
        const clean = [...new Set(value.filter(v => typeof v === 'string').map(v => (
          FAULT_FLAG_SET.has(v) ? v : 'unknown-device-error'
        )))].slice(0, 8);
        if (clean.length) details.faults = clean;
      }
      continue;
    }
    if (key === 'source') {
      if (typeof value === 'string' && ALLOWED_AUDIT_SOURCES.has(value)) details.source = value;
      continue;
    }
    if (value === null || typeof value === 'boolean') {
      details[key] = value;
    } else if (typeof value === 'number' && Number.isFinite(value)) {
      details[key] = Math.round(value * 1000) / 1000;
    } else if (typeof value === 'string') {
      const cleaned = ID_DETAIL_KEYS.has(key) ? cleanId(value, 128, secrets) : cleanString(value, 128, secrets);
      if (cleaned !== null) details[key] = cleaned;
    }
  }
  return details;
}

function sanitizeAuditRecord(input, { nowMs = Date.now, randomUUID = defaultUUID, secrets = [] } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('Audit record must be an object.');
  }
  const severity = SEVERITY_SET.has(input.severity) ? input.severity : 'info';
  if (!CATEGORY_SET.has(input.category) || !EVENT_SET.has(input.event) || !OUTCOME_SET.has(input.outcome)) {
    throw new Error('Invalid audit event classification.');
  }
  const actorType = ACTOR_TYPES.has(input.actor?.type) ? input.actor.type : 'system';
  const actorUserId = actorType === 'owner' ? cleanId(input.actor?.userId, 64, secrets) : null;
  const tsMs = Number.isFinite(input.tsMs) ? input.tsMs : nowMs();
  const id = typeof input.id === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(input.id) &&
    cleanId(input.id, 64, secrets) === input.id ? input.id : randomUUID();
  const details = sanitizeDetails(input.details, secrets);
  const record = {
    v: 1,
    id,
    ts: new Date(tsMs).toISOString(),
    severity,
    category: input.category,
    event: input.event,
    outcome: input.outcome,
    actor: { type: actorType, userId: actorUserId },
    terrariumId: cleanId(input.terrariumId, 128, secrets),
    target: cleanId(input.target, 128, secrets),
    bindingId: cleanId(input.bindingId, 128, secrets),
    plugId: cleanId(input.plugId, 128, secrets),
    plugName: cleanString(input.plugName, 64, secrets),
    reason: cleanId(input.reason, 64, secrets)
  };
  if (Object.keys(details).length > 0) record.details = details;
  return record;
}

function parsePersistedAuditRecord(raw, secrets = []) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.v !== 1) return null;
  if (!SEVERITY_SET.has(raw.severity) || !CATEGORY_SET.has(raw.category) ||
      !EVENT_SET.has(raw.event) || !OUTCOME_SET.has(raw.outcome)) return null;
  if (typeof raw.id !== 'string' || !raw.id || typeof raw.ts !== 'string' || !Number.isFinite(Date.parse(raw.ts))) {
    return null;
  }
  const actorType = ACTOR_TYPES.has(raw.actor?.type) ? raw.actor.type : 'system';
  const parsed = {
    v: 1,
    id: cleanId(raw.id, 64, secrets) || '[REDACTED]',
    ts: new Date(raw.ts).toISOString(),
    severity: raw.severity,
    category: raw.category,
    event: raw.event,
    outcome: raw.outcome,
    actor: { type: actorType, userId: actorType === 'owner' ? cleanId(raw.actor?.userId, 64, secrets) : null },
    terrariumId: cleanId(raw.terrariumId, 128, secrets),
    target: cleanId(raw.target, 128, secrets),
    bindingId: cleanId(raw.bindingId, 128, secrets),
    plugId: cleanId(raw.plugId, 128, secrets),
    plugName: cleanString(raw.plugName, 64, secrets),
    reason: cleanId(raw.reason, 64, secrets)
  };
  const details = sanitizeDetails(raw.details, secrets);
  if (Object.keys(details).length > 0) parsed.details = details;
  return parsed;
}

function anonymizeForDiagnostics(records) {
  const aliases = {
    plug: new Map(),
    enclosure: new Map(),
    owner: new Map(),
    sensor: new Map(),
    rule: new Map(),
    binding: new Map()
  };
  const aliasFor = (kind, value) => {
    if (!value) return null;
    const map = aliases[kind];
    if (!map.has(value)) map.set(value, `${kind}-${map.size + 1}`);
    return map.get(value);
  };
  return records.map(rec => {
    const plugAlias = aliasFor('plug', rec.plugId || rec.plugName);
    const out = {
      ...rec,
      actor: { type: rec.actor.type, userId: rec.actor.userId ? aliasFor('owner', rec.actor.userId) : null },
      terrariumId: aliasFor('enclosure', rec.terrariumId),
      bindingId: aliasFor('binding', rec.bindingId),
      plugId: plugAlias,
      plugName: plugAlias
    };
    if (rec.details) {
      out.details = { ...rec.details };
      if (out.details.sensorLabel) out.details.sensorLabel = aliasFor('sensor', out.details.sensorLabel);
      if (out.details.ruleId) out.details.ruleId = aliasFor('rule', out.details.ruleId);
    }
    return out;
  });
}

function verifyRegularPrivateFile(fs, fd, maxBytes) {
  const stat = fs.fstatSync(fd);
  if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o7777) !== 0o600 ||
      (typeof process.getuid === 'function' && stat.uid !== process.getuid()) ||
      stat.size > maxBytes) {
    const err = new Error('Unsafe audit log file.');
    err.code = 'AUDIT_FILE_UNSAFE';
    throw err;
  }
  return stat;
}

function acquireSyncLock(fs, lockPath, nowMs) {
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      fs.mkdirSync(lockPath, { mode: 0o700 });
      return true;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      try {
        const stat = fs.lstatSync(lockPath);
        if (stat.isDirectory() && nowMs() - stat.mtimeMs > LOCK_STALE_MS) {
          fs.rmdirSync(lockPath);
        }
      } catch (_) { /* retry */ }
    }
  }
  return false;
}

function matchesFilter(rec, filter) {
  if (filter.category && rec.category !== filter.category) return false;
  if (filter.severity && rec.severity !== filter.severity) return false;
  if (filter.plugId && rec.plugId !== filter.plugId) return false;
  if (filter.terrariumId && rec.terrariumId !== filter.terrariumId) return false;
  if (filter.faultsOnly && !['warn', 'error', 'critical'].includes(rec.severity) &&
      !['fault', 'journal'].includes(rec.category) && rec.outcome !== 'failed' && rec.outcome !== 'refused') {
    return false;
  }
  return true;
}

function createSmartPlugAuditLog({
  fs,
  path,
  notesDir,
  nowMs = Date.now,
  randomUUID = defaultUUID,
  maxSegmentBytes = MAX_SEGMENT_BYTES,
  coalesceIntervalMs = COALESCE_INTERVAL_MS,
  logger = console
}) {
  const dir = path.join(notesDir, 'auth');
  const activeFile = path.join(dir, AUDIT_LOG_FILE);
  const rotatedFile = path.join(dir, AUDIT_LOG_ROTATED_FILE);
  const lockPath = `${activeFile}.mutation-lock`;
  const coalesced = new Map();
  let writeErrorCount = 0;
  let lastWarnMs = 0;

  function ensureAuthDir(create) {
    if (create) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      const stat = fs.lstatSync(dir);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Unsafe auth directory.');
      return true;
    } catch (err) {
      if (!create && err.code === 'ENOENT') return false;
      throw err;
    }
  }

  function appendLineLocked(line) {
    const lineBytes = Buffer.byteLength(line, 'utf8');
    if (lineBytes > maxSegmentBytes) throw new Error('Audit event exceeds the segment limit.');
    const flags = fs.constants.O_RDWR | fs.constants.O_APPEND | fs.constants.O_CREAT |
      fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
    let fd = fs.openSync(activeFile, flags, 0o600);
    try {
      const { size } = verifyRegularPrivateFile(fs, fd, maxSegmentBytes);
      let prefix = '';
      if (size > 0) {
        const tail = Buffer.alloc(1);
        if (fs.readSync(fd, tail, 0, 1, size - 1) !== 1) throw new Error('Audit tail could not be read.');
        if (tail[0] !== 10) prefix = '\n';
      }
      if (size + prefix.length + lineBytes > maxSegmentBytes) {
        fs.closeSync(fd);
        fd = undefined;
        try {
          const rotatedFd = fs.openSync(rotatedFile, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
          try { verifyRegularPrivateFile(fs, rotatedFd, maxSegmentBytes); }
          finally { fs.closeSync(rotatedFd); }
        } catch (err) {
          if (err.code !== 'ENOENT') throw err;
        }
        fs.renameSync(activeFile, rotatedFile);
        fsyncDirectory(fs, dir);
        fd = fs.openSync(activeFile, flags | fs.constants.O_EXCL, 0o600);
        prefix = '';
      }
      fs.writeFileSync(fd, `${prefix}${line}`, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
    fsyncDirectory(fs, dir);
  }

  function readSegment(filePath, secrets) {
    let fd;
    try {
      fd = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      const stat = verifyRegularPrivateFile(fs, fd, maxSegmentBytes + 65536);
      const raw = fs.readFileSync(fd, 'utf8');
      const records = [];
      let unparseable = 0;
      for (const line of raw.split('\n')) {
        if (!line.trim()) continue;
        try {
          const parsed = parsePersistedAuditRecord(JSON.parse(line), secrets);
          if (parsed) records.push(parsed);
          else unparseable += 1;
        } catch (_) {
          unparseable += 1;
        }
      }
      return { records, bytes: stat.size, unparseable };
    } catch (err) {
      if (err.code === 'ENOENT') return { records: [], bytes: 0, unparseable: 0 };
      throw err;
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  }

  function readAllSegments(secrets) {
    if (!ensureAuthDir(false)) {
      return { records: [], activeBytes: 0, rotatedBytes: 0, unparseableLines: 0 };
    }
    const rotated = readSegment(rotatedFile, secrets);
    const active = readSegment(activeFile, secrets);
    return {
      records: [...rotated.records, ...active.records],
      activeBytes: active.bytes,
      rotatedBytes: rotated.bytes,
      unparseableLines: rotated.unparseable + active.unparseable
    };
  }

  function record(entry, { secrets = [], readSecrets = null, coalesceKey = null, clearCoalesceKey = null } = {}) {
    const now = nowMs();
    const previous = coalesceKey === clearCoalesceKey ? null : coalesced.get(coalesceKey);
    if (previous && now - previous.lastEmitMs < coalesceIntervalMs) {
      previous.suppressed += 1;
      return { written: false, coalesced: true };
    }
    const extraRepeats = (coalesced.get(clearCoalesceKey)?.suppressed ?? 0) + (previous ? previous.suppressed + 1 : 0);
    const enriched = extraRepeats > 0
      ? { ...entry, details: { ...(entry.details || {}), repeatCount: extraRepeats } }
      : entry;
    let locked = false;
    try {
      const knownSecrets = readSecrets ? [...readSecrets(), ...secrets] : secrets;
      const sanitized = sanitizeAuditRecord(enriched, { nowMs: () => now, randomUUID, secrets: knownSecrets });
      ensureAuthDir(true);
      locked = acquireSyncLock(fs, lockPath, nowMs);
      if (!locked) throw new Error('Audit lock busy.');
      appendLineLocked(`${JSON.stringify(sanitized)}\n`);
      if (clearCoalesceKey) coalesced.delete(clearCoalesceKey);
      if (coalesceKey) coalesced.set(coalesceKey, { lastEmitMs: now, suppressed: 0 });
      return { written: true, record: sanitized };
    } catch (_) {
      writeErrorCount += 1;
      if (now - lastWarnMs >= 60000) {
        lastWarnMs = now;
        logger?.warn?.('[smart-plug-sync] SMART_PLUG_SYNC_AUDIT_WRITE_FAILED');
      }
      return { written: false, error: true };
    } finally {
      if (locked) {
        try { fs.rmdirSync(lockPath); } catch (_) { /* ignore */ }
      }
    }
  }

  function query(options = {}, secrets = []) {
    const rawLimit = Number(options.limit);
    const limit = Number.isInteger(rawLimit) && rawLimit >= 1 ? Math.min(rawLimit, 200) : 50;
    const filter = {
      category: CATEGORY_SET.has(options.category) ? options.category : null,
      severity: SEVERITY_SET.has(options.severity) ? options.severity : null,
      plugId: typeof options.plugId === 'string' && options.plugId.trim() ? options.plugId.trim() : null,
      terrariumId: typeof options.terrariumId === 'string' && options.terrariumId.trim() ? options.terrariumId.trim() : null,
      faultsOnly: options.faultsOnly === true || options.faultsOnly === '1' || options.faultsOnly === 'true'
    };
    const { records, activeBytes, rotatedBytes, unparseableLines } = readAllSegments(secrets);
    const cutoff = nowMs() - ROLLING_24H_MS;
    const summary24h = { faults: 0, criticals: 0, overrides: 0, triggerRuns: 0 };
    for (const rec of records) {
      const ts = Date.parse(rec.ts);
      if (!Number.isFinite(ts) || ts < cutoff) continue;
      if (rec.severity === 'critical') summary24h.criticals += 1;
      if (['warn', 'error', 'critical'].includes(rec.severity) || rec.category === 'fault') summary24h.faults += 1;
      if (rec.event === 'override_started' && rec.outcome === 'ok') summary24h.overrides += 1;
      if (rec.event === 'trigger_activated' && rec.outcome === 'ok') summary24h.triggerRuns += 1;
    }
    const filtered = records.filter(rec => matchesFilter(rec, filter)).reverse();
    let startIndex = 0;
    if (typeof options.before === 'string' && options.before.trim()) {
      const cursor = options.before.trim();
      const idx = filtered.findIndex(rec => rec.id === cursor);
      if (idx >= 0) {
        startIndex = idx + 1;
      } else {
        const cursorMs = /^\d{4}-\d{2}-\d{2}T/.test(cursor) ? Date.parse(cursor) : NaN;
        startIndex = filtered.length;
        if (Number.isFinite(cursorMs)) {
          startIndex = filtered.findIndex(rec => Date.parse(rec.ts) < cursorMs);
          if (startIndex < 0) startIndex = filtered.length;
        }
      }
    }
    const events = filtered.slice(startIndex, startIndex + limit);
    const hasMore = startIndex + limit < filtered.length;
    const nextCursor = hasMore && events.length ? events[events.length - 1].id : null;
    return {
      events,
      totalMatched: filtered.length,
      hasMore,
      nextCursor,
      unparseableLines,
      storage: { activeBytes, rotatedBytes, maxTotalBytes: maxSegmentBytes * 2, writeErrorCount },
      summary24h
    };
  }

  function exportNdjson(options = {}, secrets = []) {
    const mode = options.mode === 'local' ? 'local' : 'sanitized';
    const filter = {
      category: CATEGORY_SET.has(options.category) ? options.category : null,
      severity: SEVERITY_SET.has(options.severity) ? options.severity : null,
      plugId: typeof options.plugId === 'string' && options.plugId.trim() ? options.plugId.trim() : null,
      terrariumId: typeof options.terrariumId === 'string' && options.terrariumId.trim() ? options.terrariumId.trim() : null,
      faultsOnly: options.faultsOnly === true || options.faultsOnly === '1' || options.faultsOnly === 'true'
    };
    const { records } = readAllSegments(secrets);
    const matched = records.filter(rec => matchesFilter(rec, filter));
    const output = mode === 'sanitized' ? anonymizeForDiagnostics(matched) : matched;
    return output.length ? `${output.map(rec => JSON.stringify(rec)).join('\n')}\n` : '';
  }

  function clearCoalesce(key) {
    coalesced.delete(key);
  }

  return {
    record,
    query,
    exportNdjson,
    clearCoalesce,
    getWriteErrorCount: () => writeErrorCount
  };
}

module.exports = {
  AUDIT_LOG_FILE,
  AUDIT_LOG_ROTATED_FILE,
  redactAuditText,
  sanitizeAuditRecord,
  parsePersistedAuditRecord,
  anonymizeForDiagnostics,
  createSmartPlugAuditLog
};
