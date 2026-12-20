'use strict';

const defaultFs = require('node:fs');
const defaultPath = require('node:path');
const defaultCrypto = require('node:crypto');
const { openDestinationRoot, parseMountInfo } = require('./backup-destination-config');
const { validUuid, validSha256, validBytes } = require('./backup-destination-contract');
const { nsToIsoInstant } = require('./backup-schedule-calendar');
const { validateCameraManifestGen, isFileFlockHeld } = require('./backup-retention-camera-manifest');
const { acquireFdFlockAsync } = require('./backup-retention-fences');

const MAX_RECEIPT = 65536;
const MAX_MANIFEST = 32 * 1024 * 1024;
const MAX_MERGE_JOURNAL = 16 * 1024 * 1024;
const MAX_JSON_DEPTH = 64;
const MAX_UNVERIFIED_ENTRIES = 256;
const MAX_RESTORE_JOB_BYTES = 8 * 1024 * 1024;
const READ_CHUNK_BYTES = 256 * 1024;
const JSON_YIELD_INTERVAL = 4096;
const LITERAL_RE = /(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/y;
const ID = /^[A-Za-z0-9._:-]{1,128}$/;

function budgetError() {
  return Object.assign(new Error('budget'), { code: 'INVENTORY_BUDGET_EXCEEDED' });
}

function makeBudget({ maxEntries, maxDepth = 0, maxPoints = 0, maxManifestBytes = Infinity,
  maxDurationMs, deadlineMs, nowFn, signal = null }) {
  return { entries: 0, maxEntries, maxDepth, maxPoints, manifestBytes: 0,
    maxManifestBytes, deadlineMs: deadlineMs ?? (nowFn() + maxDurationMs), nowFn, signal };
}

function chargeBudget(budget) {
  if (budget.signal?.aborted) {
    throw Object.assign(new Error('aborted'), { code: 'BACKUP_RETENTION_ABORTED', status: 503 });
  }
  if (budget.nowFn() > budget.deadlineMs || budget.entries > budget.maxEntries ||
      budget.manifestBytes > budget.maxManifestBytes) throw budgetError();
}

function* checkpoint(budget) {
  if (budget) chargeBudget(budget);
  yield;
  if (budget) chargeBudget(budget);
}

function runSync(gen) {
  let step = gen.next();
  while (!step.done) step = gen.next();
  return step.value;
}

async function runAsync(gen, { yieldFn = () => new Promise(resolve => setImmediate(resolve)),
  yieldEvery = 32, yieldSliceMs = 15, nowFn = Date.now } = {}) {
  let ops = 0, lastYield = nowFn();
  try {
    let step = gen.next();
    while (!step.done) {
      if (step.value && typeof step.value === 'object' && step.value.__awaitPromise) {
        const resolved = await step.value.__awaitPromise;
        ops = 0;
        lastYield = nowFn();
        step = gen.next(resolved);
        continue;
      }
      ops++;
      if (ops >= yieldEvery || (nowFn() - lastYield) >= yieldSliceMs) {
        ops = 0;
        await yieldFn();
        lastYield = nowFn();
      }
      step = gen.next();
    }
    return step.value;
  } finally { gen.return(); }
}

function addUnverified(scope, entry) {
  if (scope.unverified_entries.length < MAX_UNVERIFIED_ENTRIES - 1) scope.unverified_entries.push(entry);
  else if (scope.unverified_entries.length < MAX_UNVERIFIED_ENTRIES) {
    scope.unverified_entries.push({ reason: 'unverified_entries_truncated' });
  }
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

function openRoot({ root, fs, path, uid }) {
  if (typeof root !== 'string' || !path.isAbsolute(root) || path.resolve(root) !== root) throw new Error('invalid root');
  const flags = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW | fs.constants.O_CLOEXEC;
  const fds = [];
  try {
    let cursor = path.parse(root).root;
    let fd = fs.openSync(cursor, flags); fds.push(fd);
    const segments = root.slice(cursor.length).split(path.sep).filter(Boolean);
    for (let i = -1; i < segments.length; i++) {
      if (i >= 0) {
        cursor = path.join(cursor, segments[i]);
        fd = fs.openSync(`/proc/self/fd/${fd}/${segments[i]}`, flags); fds.push(fd);
      }
      const stat = fs.fstatSync(fd, { bigint: true });
      const target = i === segments.length - 1;
      const mode = Number(stat.mode);
      const stickyRoot = Number(stat.uid) === 0 && (mode & 0o1000) !== 0;
      const safe = target ? privateStat(stat, uid, true) :
        stat.isDirectory() && [0, uid].includes(Number(stat.uid)) && ((mode & 0o022) === 0 || stickyRoot);
      if (!safe || !(target ? sameStat : sameDirIdentity)(stat, fs.lstatSync(cursor, { bigint: true })) ||
          fs.realpathSync(`/proc/self/fd/${fd}`) !== cursor) throw new Error('unsafe root');
    }
    let closed = false;
    return { fd, close() {
      if (closed) return;
      closed = true;
      let failed = false;
      for (const item of fds.reverse()) { try { fs.closeSync(item); } catch (_) { failed = true; } }
      if (failed) throw new Error('close failed');
    } };
  } catch (error) {
    for (const item of fds.reverse()) { try { fs.closeSync(item); } catch (_) { /* already failing */ } }
    throw error;
  }
}

function* readPrivateGen({ fs, file, uid, max = MAX_RECEIPT, links = 1, budget = null }) {
  const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_CLOEXEC | fs.constants.O_NONBLOCK;
  const fd = fs.openSync(file, flags);
  try {
    const stat = fs.fstatSync(fd, { bigint: true });
    if (!privateStat(stat, uid) || (links !== null && Number(stat.nlink) !== links) ||
        stat.size < 0n || stat.size > BigInt(max) || !sameStat(stat, fs.lstatSync(file, { bigint: true }))) throw new Error('unsafe file');
    const data = Buffer.alloc(Number(stat.size));
    let offset = 0;
    while (offset < data.length) {
      if (budget) chargeBudget(budget);
      const count = fs.readSync(fd, data, offset, Math.min(READ_CHUNK_BYTES, data.length - offset), offset);
      if (!count) throw new Error('short read');
      offset += count;
      yield* checkpoint(budget);
    }
    if (!sameStat(stat, fs.fstatSync(fd, { bigint: true })) ||
        !sameStat(stat, fs.lstatSync(file, { bigint: true }))) throw new Error('changed file');
    return { data, stat };
  } finally { fs.closeSync(fd); }
}

function* strictJsonGen(text, budget = null) {
  let cursor = 0, tokens = 0;
  const rawDecimals = new Map();
  function whitespace() { while (/\s/.test(text[cursor] || '') && cursor < text.length) cursor++; }
  function string() {
    const start = cursor++;
    while (cursor < text.length) {
      if (text[cursor] === '\\') { cursor += 2; continue; }
      if (text[cursor++] === '"') return JSON.parse(text.slice(start, cursor));
    }
    throw new Error('invalid string');
  }
  function* value(depth = 0, topLevelKey = null) {
    if (depth > MAX_JSON_DEPTH) throw new Error('max depth exceeded');
    if (++tokens % JSON_YIELD_INTERVAL === 0) {
      yield* checkpoint(budget);
    }
    whitespace();
    if (cursor >= text.length) throw new Error('invalid value');
    if (text[cursor] === '"') { string(); return; }
    if (text[cursor] === '{') {
      cursor++;
      const keys = new Set();
      whitespace();
      if (text[cursor] === '}') { cursor++; return; }
      while (cursor < text.length) {
        whitespace();
        if (text[cursor] !== '"') throw new Error('invalid key');
        const key = string();
        if (keys.has(key)) throw new Error('duplicate key');
        keys.add(key); whitespace();
        if (text[cursor++] !== ':') throw new Error('invalid object');
        yield* value(depth + 1, depth === 0 ? key : null); whitespace();
        if (text[cursor++] === '}') return;
        if (text[cursor - 1] !== ',') throw new Error('invalid object');
      }
      throw new Error('invalid object');
    }
    if (text[cursor] === '[') {
      cursor++; whitespace();
      if (text[cursor] === ']') { cursor++; return; }
      while (cursor < text.length) {
        yield* value(depth + 1, null); whitespace();
        if (text[cursor++] === ']') return;
        if (text[cursor - 1] !== ',') throw new Error('invalid array');
      }
      throw new Error('invalid array');
    }
    LITERAL_RE.lastIndex = cursor;
    const match = LITERAL_RE.exec(text);
    if (!match) throw new Error('invalid value');
    if (topLevelKey !== null && /^(?:0|[1-9]\d*)$/.test(match[0])) rawDecimals.set(topLevelKey, match[0]);
    cursor = LITERAL_RE.lastIndex;
  }
  yield* value(); whitespace();
  if (cursor !== text.length) throw new Error('trailing input');
  return { value: JSON.parse(text), rawDecimals };
}

function* readJsonGen(options) {
  const read = yield* readPrivateGen(options);
  const text = new TextDecoder('utf-8', { fatal: true }).decode(read.data);
  const parsed = yield* strictJsonGen(text, options.budget);
  return { ...read, text, value: parsed.value, rawDecimals: parsed.rawDecimals };
}

function* readBudgetJsonGen(options, budget) {
  chargeBudget(budget);
  const read = yield* readPrivateGen({ ...options, budget });
  budget.manifestBytes += Number(read.stat.size);
  chargeBudget(budget);
  const text = new TextDecoder('utf-8', { fatal: true }).decode(read.data);
  const parsed = yield* strictJsonGen(text, budget);
  return { ...read, text, value: parsed.value, rawDecimals: parsed.rawDecimals };
}

function* pinsAtGen({ fs, root, uid, budget }) {
  let parsed;
  try { parsed = (yield* readJsonGen({ fs, file: `${root}/.retention-pins.json`, uid, budget })).value; }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  if (!parsed || Array.isArray(parsed) || Object.keys(parsed).sort().join(',') !== 'pinned_point_ids,version' ||
      parsed.version !== 1 || !Array.isArray(parsed.pinned_point_ids) || parsed.pinned_point_ids.length > 512 ||
      parsed.pinned_point_ids.some(id => typeof id !== 'string' || !ID.test(id)) ||
      new Set(parsed.pinned_point_ids).size !== parsed.pinned_point_ids.length) throw new Error('invalid pins');
  return parsed.pinned_point_ids;
}

function baseScope(category, scopeId, label, options) {
  return { category, scope_id: scopeId, destination_label: label || null, status: 'ok', points: [],
    destination_id: options.destination?.id || null,
    verification_mode: 'receipt_metadata_only',
    unverified_entries: [], pinned_ids: [...(options.pinnedIds || [])], active_anchors: [...(options.activeAnchors || [])],
    required_latest_point_id: options.latestScheduledAttemptId || options.latestScheduledRunId || null };
}

function fail(scope, reason) {
  scope.status = reason; scope.fail_closed_reason = reason;
  return scope;
}

function* archivePointGen({ fs, root, uid, id, prefix, expectedDestinationId, enforceDestinationId,
  includeInternalStats = false, budget, lookup }) {
  const receipt = yield* readJsonGen({ fs, file: `${root}/${prefix}-${id}.receipt.json`, uid, budget });
  const value = receipt.value, source = value?.source, verification = value?.verification;
  const scheduled = prefix === 'scheduled-backup';
  const at = verification?.verified_at;
  if (value?.version !== 1 || value.attempt_id !== id || !validSha256(source?.sha256) ||
      !validBytes(source?.bytes) ||
      source.archive_version !== 2 ||
      (enforceDestinationId && value.destination?.id !== expectedDestinationId) ||
      (scheduled && (value.kind !== 'scheduled_backup_app_archive' || !validUuid(value.cycle_id))) ||
      verification?.outcome !== 'verified' || typeof at !== 'string' || !Number.isFinite(Date.parse(at)) ||
      new Date(at).toISOString() !== at) throw new Error('invalid receipt');
  const archivePath = `${root}/${prefix}-${id}.zip`;
  const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_CLOEXEC | fs.constants.O_NONBLOCK;
  const fd = fs.openSync(archivePath, flags);
  let stat;
  try {
    stat = fs.fstatSync(fd, { bigint: true });
    if (!privateStat(stat, uid) || Number(stat.nlink) !== 1 || Number(stat.size) !== source.bytes ||
        !sameStat(stat, fs.lstatSync(archivePath, { bigint: true }))) throw new Error('invalid archive');
  } finally { fs.closeSync(fd); }
  const measured = Number(stat.size + receipt.stat.size);
  if (!Number.isSafeInteger(measured)) throw new Error('invalid size');
  const plain = scheduled ? source.encryption === 'plain' : source.kind === 'plain';
  const membership = plain && value.destination?.id === expectedDestinationId ? lookup?.(receipt.data) : null;
  return { point_id: id, category: 'application_archives', source_kind: scheduled ? 'scheduled_cycle' : 'manual_delivery',
    ...membership,
    timestamp_iso: at, timestamp_ms: Date.parse(at), published_seq: 0, measured_bytes: measured,
    sha256: source.sha256, manifest_sha256: null, source_job_id: source.job_id || null, cycle_id: value.cycle_id || null,
    ...(includeInternalStats ? { archive_prefix: prefix, archive_stat: stat, receipt_stat: receipt.stat } : {}) };
}

function* scanArchivesGen({ fs, root, uid, scope, expectedDestinationId, enforceDestinationId, includeInternalStats, budget, lookup }) {
  const pairs = new Map();
  chargeBudget(budget);
  const entries = fs.readdirSync(root);
  if (entries.length > budget.maxEntries) throw budgetError();
  for (const leaf of entries.sort()) {
    budget.entries++; yield* checkpoint(budget);
    if (leaf === '.retention-pins.json') continue;
    const match = /^(backup-delivery|scheduled-backup)-([0-9a-f-]+)\.(zip|receipt\.json)$/.exec(leaf);
    if (match && validUuid(match[2])) {
      const key = `${match[1]}:${match[2]}`;
      if (!pairs.has(key)) pairs.set(key, { prefix: match[1], id: match[2], leaves: [] });
      pairs.get(key).leaves.push(match[3]);
    } else addUnverified(scope, { leaf, reason: /^(backup-delivery|scheduled-backup)-.*\.tmp$/.test(leaf) ?
      'incomplete_artifact' : 'unexpected_entry' });
  }
  for (const pair of pairs.values()) {
    try {
      yield* checkpoint(budget);
      if (pair.leaves.length !== 2) throw new Error('orphan');
      scope.points.push(yield* archivePointGen({ fs, root, uid, ...pair, expectedDestinationId,
        enforceDestinationId, includeInternalStats, budget, lookup }));
    } catch (error) {
      if (error?.code === 'INVENTORY_BUDGET_EXCEEDED' || error?.code === 'BACKUP_RETENTION_ABORTED') throw error;
      addUnverified(scope, {
        id: pair.id, reason: 'corrupt_artifact',
        ...(includeInternalStats ? { prefix: pair.prefix } : {})
      });
    }
  }
}

function* inspectArchiveDestinationGen(options = {}) {
  const { destination, openDestination, fs = defaultFs, path = defaultPath, effectiveUid, allowReadOnlyRoot,
    includeInternalStats = false, maxEntries = 10000, maxDurationMs = 5000, deadlineMs, nowFn = Date.now, signal = null } = options;
  const scope = baseScope('application_archives', `dest:${destination?.id || 'unknown'}`, destination?.label, options);
  let session;
  try {
    const budget = makeBudget({ maxEntries, maxDurationMs, deadlineMs, nowFn, signal });
    chargeBudget(budget);
    const uid = uidOf(effectiveUid);
    try {
      session = openDestination ? openDestination(destination) : allowReadOnlyRoot ?
        openRoot({ root: destination.root, fs, path, uid }) :
        openDestinationRoot({ destination, fs, path, effectiveUid: () => uid });
    } catch (_) { return fail(scope, 'destination_unavailable'); }
    const root = `/proc/self/fd/${session.fd}`;
    try { scope.pinned_ids.push(...(yield* pinsAtGen({ fs, root, uid, budget }))); }
    catch (error) {
      if (error?.code === 'INVENTORY_BUDGET_EXCEEDED' || error?.code === 'BACKUP_RETENTION_ABORTED') throw error;
      return fail(scope, 'pins_unreadable');
    }
    yield* scanArchivesGen({ fs, root, uid, scope, expectedDestinationId: destination?.id,
      lookup: options.archiveCoverage?.snapshot(),
      enforceDestinationId: options.enforceDestinationId ?? Boolean(destination?.id), includeInternalStats, budget });
    chargeBudget(budget);
    if (session.assertPlacement) session.assertPlacement();
    if (!scope.points.length && !scope.unverified_entries.length) scope.status = 'empty';
  } catch (error) {
    if (error?.code === 'BACKUP_RETENTION_ABORTED') throw error;
    fail(scope, error?.code === 'INVENTORY_BUDGET_EXCEEDED' ? 'inventory_budget_exceeded' : 'inventory_unreadable');
  }
  finally { if (session) try { session.close(); } catch (_) { fail(scope, 'inventory_unreadable'); } }
  return scope;
}

function inspectArchiveDestinationReadOnly(options = {}) {
  return runSync(inspectArchiveDestinationGen(options));
}

function inspectArchiveDestinationReadOnlyAsync(options = {}) {
  return runAsync(inspectArchiveDestinationGen(options), options);
}

function recordInode(actual, keys, inodeSizes) {
  const key = `${actual.dev}:${actual.ino}`, size = Number(actual.size);
  if (!Number.isSafeInteger(size) || size < 0 || (inodeSizes.has(key) && inodeSizes.get(key) !== size)) {
    throw new Error('unsafe inode');
  }
  inodeSizes.set(key, size); keys.add(key);
}

function* walkFramesFdGen({ fs, dirFd, uid, device, depth, budget, keys, inodeSizes, expectedFilesMap, expectedDirs, foundPaths, prefix }) {
  if (depth > budget.maxDepth) throw budgetError();
  chargeBudget(budget);
  const dirFlags = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW | fs.constants.O_CLOEXEC;
  const fileFlags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_CLOEXEC | fs.constants.O_NONBLOCK;
  for (const leaf of fs.readdirSync(`/proc/self/fd/${dirFd}`)) {
    budget.entries++;
    yield* checkpoint(budget);
    const childPath = `/proc/self/fd/${dirFd}/${leaf}`;
    const relPath = prefix ? `${prefix}/${leaf}` : leaf;
    const st = fs.lstatSync(childPath, { bigint: true });
    if (st.dev !== device || Number(st.uid) !== uid || (Number(st.mode) & 0o077) !== 0 ||
        (!st.isDirectory() && !st.isFile())) throw new Error('unsafe tree');
    const fd = fs.openSync(childPath, st.isDirectory() ? dirFlags : fileFlags);
    try {
      const actual = fs.fstatSync(fd, { bigint: true });
      if (actual.dev !== st.dev || actual.ino !== st.ino || actual.uid !== st.uid || actual.mode !== st.mode ||
          (!st.isDirectory() && actual.size !== st.size)) throw new Error('changed tree');
      if (st.isDirectory()) {
        if (!expectedDirs.has(relPath)) throw new Error('unexpected directory');
        yield* walkFramesFdGen({ fs, dirFd: fd, uid, device, depth: depth + 1, budget, keys, inodeSizes,
          expectedFilesMap, expectedDirs, foundPaths, prefix: relPath });
      }
      else {
        if (!expectedFilesMap.has(relPath) || actual.size !== expectedFilesMap.get(relPath)) throw new Error('unexpected frame');
        foundPaths.add(relPath);
        recordInode(actual, keys, inodeSizes);
      }
    } finally { fs.closeSync(fd); }
  }
}

function decimalField(receipt, field, fallback = null) {
  const raw = receipt.rawDecimals.get(field) ?? null;
  if (raw === null) {
    if (receipt.value[field] === undefined && fallback !== null) return fallback;
    throw new Error('invalid number');
  }
  return BigInt(raw);
}

function* cameraPointGen({ fs, root, uid, id, crypto, device, budget, inodeSizes }) {
  const receipt = yield* readJsonGen({ fs, file: `${root}/receipt-${id}.json`, uid, budget });
  const value = receipt.value;
  if (value?.run_id !== id ||
      !['VERIFIED_AS_FOUND', 'VERIFIED_INCREMENTAL_POINT', 'VERIFIED_RAW_CAMERA_POINT'].includes(value.status) ||
      !validSha256(value.manifest_sha256)) throw new Error('invalid point');
  const inventory = decimalField(receipt, 'inventory_ns');
  const files = decimalField(receipt, 'files'), bytes = decimalField(receipt, 'bytes');
  const seq = decimalField(receipt, 'published_seq', 0n);
  const published = decimalField(receipt, 'published_ns', receipt.stat.mtimeNs);
  if (published <= 0n || [files, bytes, seq].some(n => n > BigInt(Number.MAX_SAFE_INTEGER))) throw new Error('invalid counts');
  const dirFlags = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW | fs.constants.O_CLOEXEC;
  const pointFd = fs.openSync(`${root}/point-${id}`, dirFlags);
  const keys = new Set();
  try {
    const st = fs.fstatSync(pointFd, { bigint: true });
    if (!privateStat(st, uid, true) || st.dev !== device) throw new Error('invalid point directory');
    const pointRoot = `/proc/self/fd/${pointFd}`;
    const manifest = yield* readBudgetJsonGen({ fs, file: `${pointRoot}/expected.json`, uid, max: MAX_MANIFEST, links: null }, budget);
    if (manifest.stat.dev !== device || crypto.createHash('sha256').update(manifest.data).digest('hex') !== value.manifest_sha256) throw new Error('invalid manifest');
    const { expectedFilesMap, expectedDirs } = yield* validateCameraManifestGen({ manifest, expectedRunId: id,
      expectedInventoryNs: inventory, expectedFiles: files, expectedBytes: bytes, budget, chargeBudget });
    const indexed = value.source_index_sha256 !== undefined || value.status !== 'VERIFIED_AS_FOUND';
    const entries = fs.readdirSync(pointRoot).sort();
    budget.entries += entries.length; yield* checkpoint(budget);
    if (entries.join(',') !== (indexed ? 'expected.json,frames,source-index.json' : 'expected.json,frames')) throw new Error('invalid point');
    recordInode(manifest.stat, keys, inodeSizes);
    if (indexed) {
      const index = yield* readBudgetJsonGen({ fs, file: `${pointRoot}/source-index.json`, uid, max: MAX_MANIFEST, links: null }, budget);
      if (index.stat.dev !== device || !validSha256(value.source_index_sha256) ||
          crypto.createHash('sha256').update(index.data).digest('hex') !== value.source_index_sha256 ||
          index.value?.version !== 1 || index.value.run_id !== id) throw new Error('invalid index');
      recordInode(index.stat, keys, inodeSizes);
    }
    const framesPath = `${pointRoot}/frames`, framesFd = fs.openSync(framesPath, dirFlags);
    try {
      const framesSt = fs.fstatSync(framesFd, { bigint: true });
      if (!privateStat(framesSt, uid, true) || framesSt.dev !== device ||
          !sameStat(framesSt, fs.lstatSync(framesPath, { bigint: true }))) throw new Error('invalid frames');
      const foundPaths = new Set();
      yield* walkFramesFdGen({ fs, dirFd: framesFd, uid, device, depth: 1, budget, keys, inodeSizes,
        expectedFilesMap, expectedDirs, foundPaths, prefix: '' });
      if (foundPaths.size !== expectedFilesMap.size) throw new Error('missing frame');
    } finally { fs.closeSync(framesFd); }
  } finally { fs.closeSync(pointFd); }
  const key = `${receipt.stat.dev}:${receipt.stat.ino}`, receiptSize = Number(receipt.stat.size);
  inodeSizes.set(key, receiptSize); keys.add(key);
  const timestamp_iso = nsToIsoInstant(String(inventory));
  if (!timestamp_iso) throw new Error('invalid timestamp');
  const inode_keys = [...keys].sort();
  const measured_bytes = inode_keys.reduce((sum, inode) => sum + inodeSizes.get(inode), 0);
  if (!Number.isSafeInteger(measured_bytes)) throw new Error('invalid size');
  return { point: { point_id: id, category: 'raw_camera_media', source_kind: 'raw_camera_point', sha256: null,
    timestamp_iso, timestamp_ms: Date.parse(timestamp_iso), published_seq: Number(seq),
    published_ns: String(published), inventory_ns: String(inventory), measured_bytes,
    manifest_sha256: value.manifest_sha256, inode_keys } };
}

function* scanCameraGen({ fs, root, uid, crypto, scope, budget }) {
  const ids = new Set(), inodeSizes = new Map();
  const device = fs.fstatSync(scope.rootFd, { bigint: true }).dev;
  for (const leaf of fs.readdirSync(root).sort()) {
    budget.entries++; yield* checkpoint(budget);
    if (['.c13-backup.lock', '.retention-pins.json'].includes(leaf)) continue;
    const match = /^(?:point-([0-9a-f]{32})|receipt-([0-9a-f]{32})\.json)$/.exec(leaf);
    if (match) {
      ids.add(match[1] || match[2]);
      if (ids.size > budget.maxPoints) throw budgetError();
    } else addUnverified(scope, { leaf, reason: /^pending-[0-9a-f]{32}$/.test(leaf) ? 'pending_staging_present' :
      /^pending-receipt-[0-9a-f]{32}\.json$/.test(leaf) ? 'incomplete_publication' :
        /^(?:retiring-point-[0-9a-f]{32}|retiring-receipt-[0-9a-f]{32}\.json|\.c15-prune-journal\.json(?:\.(?:tmp|stage))?|\.c15-q-[0-9a-f]{32}\.d)$/.test(leaf)
          ? 'retiring_point_cleanup_pending' : 'unexpected_entry' });
  }
  for (const id of [...ids].sort()) {
    try {
      yield* checkpoint(budget);
      const result = yield* cameraPointGen({ fs, root, uid, id, crypto, device, budget, inodeSizes });
      scope.points.push(result.point);
    } catch (error) {
      if (error?.code === 'INVENTORY_BUDGET_EXCEEDED' || error?.code === 'BACKUP_RETENTION_ABORTED') throw error;
      addUnverified(scope, { id, reason: 'corrupt_point' });
    }
  }
  scope.inode_sizes = inodeSizes;
}

const CAMERA_WITNESS_KEYS = Object.freeze(['fs_type', 'major_minor', 'mount_point', 'root', 'source']);

function verifyCameraMountWitnessFd({ fd, mountWitnessFile, fs, path, uid, readMountInfo }) {
  if (typeof mountWitnessFile !== 'string' || !mountWitnessFile || mountWitnessFile.includes('\0') ||
      !path.isAbsolute(mountWitnessFile) || path.resolve(mountWitnessFile) !== mountWitnessFile ||
      path.normalize(mountWitnessFile) !== mountWitnessFile) {
    return false;
  }
  let dirSession;
  try {
    dirSession = openRoot({ root: path.dirname(mountWitnessFile), fs, path, uid });
    const filePath = `/proc/self/fd/${dirSession.fd}/${path.basename(mountWitnessFile)}`;
    const read = runSync(readJsonGen({ fs, file: filePath, uid, max: MAX_RECEIPT }));
    const witness = read.value;
    if (!witness || typeof witness !== 'object' || Array.isArray(witness) ||
        Object.keys(witness).sort().join(',') !== CAMERA_WITNESS_KEYS.join(',') ||
        CAMERA_WITNESS_KEYS.some(k => typeof witness[k] !== 'string' || !witness[k])) {
      return false;
    }
    const fdinfo = fs.readFileSync(`/proc/self/fdinfo/${fd}`, 'utf8');
    const mntMatch = /^mnt_id:\s*(\d+)\s*$/m.exec(fdinfo);
    if (!mntMatch) return false;
    const mountId = mntMatch[1];
    const mountText = typeof readMountInfo === 'function'
      ? readMountInfo('/proc/self/mountinfo')
      : fs.readFileSync('/proc/self/mountinfo', 'utf8');
    const matchingLines = String(mountText || '').split('\n').filter(line => line.split(' ')[0] === mountId);
    if (matchingLines.length !== 1) return false;
    const parsed = parseMountInfo(matchingLines[0]);
    if (!parsed || parsed.length !== 1) return false;
    const info = parsed[0];
    return info.mountPoint === witness.mount_point &&
      info.root === witness.root &&
      info.fsType === witness.fs_type &&
      info.source === witness.source &&
      info.majorMinor === witness.major_minor;
  } catch (_) {
    return false;
  } finally {
    if (dirSession) { try { dirSession.close(); } catch (_) { /* best effort */ } }
  }
}

function* inspectRawCameraDestGen(options = {}) {
  const { destRoot, scopeId, destinationLabel, mountWitnessFile = null, readMountInfo,
    fs = defaultFs, path = defaultPath, crypto = defaultCrypto,
    effectiveUid, maxEntries = 200000, maxDepth = 16, maxPoints = 500,
    maxManifestBytes = 128 * 1024 * 1024, maxDurationMs = 5000, deadlineMs, nowFn = Date.now, signal = null } = options;
  const scope = baseScope('raw_camera_media', scopeId, destinationLabel, options);
  scope.byte_accounting_mode = 'hardlink_exclusive_inodes';
  if (!destRoot) { scope.status = 'not_configured'; return scope; }
  let session;
  try {
    const budget = makeBudget({ maxEntries, maxDepth, maxPoints, maxManifestBytes, maxDurationMs, deadlineMs, nowFn, signal });
    chargeBudget(budget);
    const uid = uidOf(effectiveUid);
    try {
      session = openRoot({ root: destRoot, fs, path, uid });
    } catch (openErr) {
      if (openErr?.code === 'ENOENT' || mountWitnessFile) return fail(scope, 'destination_unavailable');
      throw openErr;
    }
    if (mountWitnessFile && !verifyCameraMountWitnessFd({
      fd: session.fd, mountWitnessFile, fs, path, uid, readMountInfo
    })) {
      return fail(scope, 'destination_unavailable');
    }
    const root = `/proc/self/fd/${session.fd}`;
    try { scope.pinned_ids.push(...(yield* pinsAtGen({ fs, root, uid, budget }))); }
    catch (error) {
      if (error?.code === 'INVENTORY_BUDGET_EXCEEDED' || error?.code === 'BACKUP_RETENTION_ABORTED') throw error;
      return fail(scope, 'pins_unreadable');
    }
    scope.rootFd = session.fd;
    yield* scanCameraGen({ fs, root, uid, crypto, scope, budget });
    chargeBudget(budget);
    delete scope.rootFd;
    if (!scope.points.length && !scope.unverified_entries.length) scope.status = 'empty';
  } catch (error) {
    if (error?.code === 'BACKUP_RETENTION_ABORTED') throw error;
    fail(scope, error?.code === 'INVENTORY_BUDGET_EXCEEDED' ? 'inventory_budget_exceeded' : 'inventory_unreadable');
  }
  finally {
    delete scope.rootFd;
    if (session) try { session.close(); } catch (_) { fail(scope, 'inventory_unreadable'); }
  }
  return scope;
}

function inspectRawCameraDestReadOnly(options = {}) {
  return runSync(inspectRawCameraDestGen(options));
}

function inspectRawCameraDestReadOnlyAsync(options = {}) {
  return runAsync(inspectRawCameraDestGen(options), options);
}

function* optionalJsonRecordGen({ fs, root, uid, leaf, max, budget }) {
  try { return yield* readJsonGen({ fs, file: `${root}/${leaf}`, uid, max, budget }); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

function* inspectAppAnchorsGen({ fs, root, uid, budget }) {
  chargeBudget(budget);
  const lock = (yield* optionalJsonRecordGen({ fs, root, uid, leaf: 'restore.lock', budget }))?.value ?? null;
  if (lock !== null && (typeof lock !== 'object' || typeof lock.jobId !== 'string')) throw new Error('invalid lock');
  const anchors = [];
  let lockMatched = false;
  for (const leaf of fs.readdirSync(root)) {
    budget.entries++; yield* checkpoint(budget);
    if (/^restore-upload-[a-f0-9]+\.tmp$/.test(leaf) || /^restore-job-[a-f0-9-]+\.json\..+\.tmp$/.test(leaf)) {
      throw new Error('in-progress restore');
    }
    if (!/^restore-job-[a-f0-9-]+\.json$/.test(leaf)) continue;
    const job = (yield* readJsonGen({ fs, file: `${root}/${leaf}`, uid, max: MAX_RESTORE_JOB_BYTES, budget })).value;
    if (!job || typeof job !== 'object' || typeof job.id !== 'string' || typeof job.status !== 'string') throw new Error('invalid job');
    if (!['applied', 'aborted'].includes(job.status) || job.id === lock?.jobId || job.recoveryAbortRequired === true) {
      if (job.id === lock?.jobId) lockMatched = true;
      const hashes = [job.sha256, job.archiveSha256].filter(validSha256);
      if (!hashes.length) throw new Error('active restore missing archive hash');
      anchors.push(...[job.id, ...hashes, job.sourceJobId, job.attemptId].filter(v => typeof v === 'string' && v.length > 0));
    }
  }
  if (lock !== null && !lockMatched) throw new Error('unresolved restore lock');
  chargeBudget(budget);
  return anchors;
}

function openCameraLock({ fs, root, uid }) {
  const file = `${root}/.c14-restore.lock`;
  const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_CLOEXEC | fs.constants.O_NONBLOCK;
  let fd;
  try { fd = fs.openSync(file, flags); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  try {
    const stat = fs.fstatSync(fd, { bigint: true });
    const rootStat = fs.statSync(root, { bigint: true });
    if (!privateStat(stat, uid) || Number(stat.nlink) !== 1 || stat.dev !== rootStat.dev ||
        !sameStat(stat, fs.lstatSync(file, { bigint: true }))) throw new Error('invalid lock');
    return { fd, stat };
  } catch (error) { fs.closeSync(fd); throw error; }
}

async function isFileFlockHeldAsync({ fd, spawn, budget }) {
  const remaining = Math.min(5000, Math.max(1, budget.deadlineMs - budget.nowFn()));
  try {
    await acquireFdFlockAsync({
      fd, shared: true, ...(spawn ? { spawn } : {}),
      signal: budget.signal, timeoutMs: remaining,
      conflictCode: 'FLOCK_HELD', conflictStatus: 409,
      unavailableCode: 'FLOCK_UNAVAILABLE', unavailableStatus: 503
    });
    return false;
  } catch (err) {
    if (err?.code === 'BACKUP_RETENTION_ABORTED') throw err;
    return true;
  }
}

function* inspectCameraAnchorsGen({ fs, root, uid, spawn, spawnSync, asyncMode = false, budget }) {
  chargeBudget(budget);
  const entries = fs.readdirSync(root);
  budget.entries += entries.length; yield* checkpoint(budget);
  if (!entries.length) return [];
  if (entries.some(entry => entry === '.c14-journal.tmp' || entry.startsWith('pending-restore-'))) {
    throw new Error('in-progress restore');
  }
  const probeLock = function* (fd) {
    if (asyncMode && typeof spawnSync !== 'function') {
      const held = yield { __awaitPromise: isFileFlockHeldAsync({ fd, spawn, budget }) };
      chargeBudget(budget);
      return held;
    }
    return isFileFlockHeld({ fd, spawnSync });
  };
  const lock = openCameraLock({ fs, root, uid });
  try {
    // A safely validated, unlocked lock-only scratch directory preserves a stable .c14-restore.lock
    // inode across C14 restore and C15 prune operations (including after an interrupted prune).
    if (entries.length === 1 && entries[0] === '.c14-restore.lock') {
      if (!lock) throw new Error('invalid lock');
      const locked = yield* probeLock(lock.fd);
      const afterEntries = fs.readdirSync(root);
      if (locked || !sameStat(lock.stat, fs.lstatSync(`${root}/.c14-restore.lock`, { bigint: true })) ||
          afterEntries.length !== 1 || afterEntries[0] !== '.c14-restore.lock') {
        throw new Error('active camera restore lock');
      }
      chargeBudget(budget);
      return [];
    }
    const receiptRec = yield* optionalJsonRecordGen({ fs, root, uid, leaf: 'restore-receipt.json', budget });
    const journalRec = yield* optionalJsonRecordGen({ fs, root, uid, leaf: 'merge-journal.json', max: MAX_MERGE_JOURNAL, budget });
    const receipt = receiptRec?.value ?? null, journal = journalRec?.value ?? null;
    if (journal !== null && (typeof journal !== 'object' || typeof journal.status !== 'string')) throw new Error('invalid journal');
    if (journal !== null && ((journal.run_id !== undefined && journal.run_id !== receipt?.run_id) ||
        (journal.manifest_sha256 !== undefined && journal.manifest_sha256 !== receipt?.manifest_sha256) ||
        (journal.status === 'completed' && ((journal.completed_mask !== undefined &&
          (typeof journal.completed_mask !== 'string' || !/^1*$/.test(journal.completed_mask))) ||
          (journal.last_error !== undefined && journal.last_error !== null))))) throw new Error('invalid journal');
    if (receipt !== null && (typeof receipt !== 'object' || typeof receipt.run_id !== 'string' ||
        !validSha256(receipt.manifest_sha256))) throw new Error('invalid receipt');
    if (receipt === null) throw new Error('incomplete camera restore scratch');
    if (!journal || journal.status !== 'completed') { chargeBudget(budget); return [receipt.run_id, receipt.manifest_sha256]; }
    let locked = false;
    if (lock) {
      locked = yield* probeLock(lock.fd);
      if (!locked && (!sameStat(lock.stat, fs.lstatSync(`${root}/.c14-restore.lock`, { bigint: true })) ||
          !sameStat(receiptRec.stat, fs.lstatSync(`${root}/restore-receipt.json`, { bigint: true })) ||
          !sameStat(journalRec.stat, fs.lstatSync(`${root}/merge-journal.json`, { bigint: true })))) {
        throw new Error('changed scratch');
      }
    } else {
      try { fs.lstatSync(`${root}/.c14-restore.lock`); throw new Error('invalid lock'); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    chargeBudget(budget);
    return locked ? [receipt.run_id, receipt.manifest_sha256] : [];
  } finally { if (lock) fs.closeSync(lock.fd); }
}

function* readAnchorDirectoryGen({ root, fs, path, uid, inspect, spawn, spawnSync, asyncMode = false, requireExisting = false, budget }) {
  if (!root) return [];
  chargeBudget(budget);
  let session;
  try { session = openRoot({ root, fs, path, uid }); }
  catch (error) {
    if (error.code === 'ENOENT' && !requireExisting) return [];
    throw error;
  }
  try { return yield* inspect({ fs, root: `/proc/self/fd/${session.fd}`, uid, spawn, spawnSync, asyncMode, budget }); }
  finally { session.close(); }
}

function* inspectActiveRestoreAnchorsGen({ restoreStagingDir, cameraScratchDirs = [], fs = defaultFs,
  path = defaultPath, effectiveUid, spawn, spawnSync, asyncMode = false, requireExistingRoots = false, signal = null,
  maxEntries = 10000, maxDurationMs = 5000, deadlineMs, nowFn = Date.now } = {}) {
  const uid = uidOf(effectiveUid), appAnchors = [], cameraAnchors = [];
  const budget = makeBudget({ maxEntries, maxDurationMs, deadlineMs, nowFn, signal });
  let appFailClosedReason = null, cameraFailClosedReason = null;
  try { appAnchors.push(...(yield* readAnchorDirectoryGen({ root: restoreStagingDir, fs, path, uid, inspect: inspectAppAnchorsGen, requireExisting: requireExistingRoots, budget }))); }
  catch (error) {
    if (error?.code === 'BACKUP_RETENTION_ABORTED') throw error;
    appFailClosedReason = error?.code === 'INVENTORY_BUDGET_EXCEEDED' ? 'inventory_budget_exceeded' : 'active_restore_state_unreadable';
  }
  for (const root of cameraScratchDirs) {
    try { cameraAnchors.push(...(yield* readAnchorDirectoryGen({ root, fs, path, uid, inspect: inspectCameraAnchorsGen, spawn, spawnSync, asyncMode, requireExisting: requireExistingRoots, budget }))); }
    catch (error) {
      if (error?.code === 'BACKUP_RETENTION_ABORTED') throw error;
      cameraFailClosedReason = error?.code === 'INVENTORY_BUDGET_EXCEEDED' ? 'inventory_budget_exceeded' : 'active_restore_state_unreadable';
    }
  }
  return Object.freeze({ ok: !appFailClosedReason && !cameraFailClosedReason, appFailClosedReason,
    cameraFailClosedReason, appAnchors: Object.freeze([...new Set(appAnchors)]),
    cameraAnchors: Object.freeze([...new Set(cameraAnchors)]) });
}

function inspectActiveRestoreAnchorsReadOnly(options = {}) {
  return runSync(inspectActiveRestoreAnchorsGen({ ...options, asyncMode: false }));
}

function inspectActiveRestoreAnchorsReadOnlyAsync(options = {}) {
  return runAsync(inspectActiveRestoreAnchorsGen({ ...options, asyncMode: true }), options);
}

function inspectScheduleAndDeliveryAnchorsReadOnly({ destinationJournal, inspectScheduleStatus } = {}) {
  let destinationJournalUnavailable = false, scheduleUnavailable = false;
  let scheduleActiveRunUnresolved = false, scheduleRestoreFenced = false;
  const deliveryAnchors = [], scheduleAppAnchors = [], scheduleCameraAnchors = [];
  let latestScheduledAttemptId = null, latestScheduledDestinationId = null, latestScheduledRunId = null;
  const isNonEmptyString = value => typeof value === 'string' && value.length > 0;
  if (destinationJournal) try {
    const snap = typeof destinationJournal.snapshot === 'function' ? destinationJournal.snapshot() : null;
    const status = snap ? snap.status : destinationJournal.status();
    if (status?.blocked || status?.unavailable || ['blocked', 'unavailable'].includes(status?.state)) destinationJournalUnavailable = true;
    const pending = snap ? snap.pending : destinationJournal.listPending();
    if (!Array.isArray(pending)) throw new Error('invalid pending');
    for (const item of pending) deliveryAnchors.push(...[item.attemptId, item.sourceSha256, item.sourceJobId].filter(isNonEmptyString));
  } catch (_) { destinationJournalUnavailable = true; }
  if (typeof inspectScheduleStatus === 'function') try {
    const status = inspectScheduleStatus();
    if (!status || ['journal-unavailable', 'reconciliation-required', 'invalid-configuration'].includes(status.state) ||
        (status.schedule_enabled === true && status.history_visibility !== undefined && status.history_visibility !== 'inspected') ||
        status.reconciliation_latched) scheduleUnavailable = true;
    if (status?.restore_fenced === true || status?.state === 'restore-fenced') scheduleRestoreFenced = true;
    const active = status?.active_run || status?.active_cycle;
    const activeRunning = Boolean(active || status?.state === 'running');
    const hasConcreteAppAnchor = Boolean(isNonEmptyString(active?.attempt_id) || isNonEmptyString(active?.track1?.attempt_id));
    const hasConcreteCameraAnchor = Boolean(isNonEmptyString(active?.track2?.run_id));
    scheduleActiveRunUnresolved = Boolean(activeRunning && (!hasConcreteAppAnchor || !hasConcreteCameraAnchor));
    scheduleAppAnchors.push(...[active?.attempt_id, active?.cycle_id, active?.track1?.attempt_id].filter(isNonEmptyString));
    scheduleCameraAnchors.push(...[active?.cycle_id, active?.track2?.run_id].filter(isNonEmptyString));
    const latest = status?.latest_verified_cycle;
    latestScheduledAttemptId = typeof latest?.attempt_id === 'string' ? latest.attempt_id : null;
    latestScheduledDestinationId = typeof latest?.track1?.destination_id === 'string' ? latest.track1.destination_id : null;
    latestScheduledRunId = typeof latest?.track2?.run_id === 'string' ? latest.track2.run_id : null;
  } catch (_) { scheduleUnavailable = true; }
  return Object.freeze({ destinationJournalUnavailable, scheduleUnavailable, scheduleActiveRunUnresolved,
    scheduleRestoreFenced,
    deliveryAnchors: Object.freeze([...new Set(deliveryAnchors)]),
    scheduleAppAnchors: Object.freeze([...new Set(scheduleAppAnchors)]),
    scheduleCameraAnchors: Object.freeze([...new Set(scheduleCameraAnchors)]),
    latestScheduledAttemptId, latestScheduledDestinationId, latestScheduledRunId });
}

async function inspectScheduleAndDeliveryAnchorsReadOnlyAsync({
  destinationJournal, inspectScheduleStatus, signal = null, deadlineMs = null, nowFn = Date.now
} = {}) {
  let resolvedDestinationJournal = destinationJournal;
  if (destinationJournal && typeof destinationJournal.snapshotAsync === 'function') {
    const snap = await destinationJournal.snapshotAsync({ signal, deadlineMs, nowFn });
    resolvedDestinationJournal = { snapshot: () => snap };
  }
  return inspectScheduleAndDeliveryAnchorsReadOnly({
    destinationJournal: resolvedDestinationJournal, inspectScheduleStatus
  });
}

module.exports = { inspectArchiveDestinationReadOnly, inspectArchiveDestinationReadOnlyAsync,
  inspectRawCameraDestReadOnly, inspectRawCameraDestReadOnlyAsync,
  inspectActiveRestoreAnchorsReadOnly, inspectActiveRestoreAnchorsReadOnlyAsync,
  inspectScheduleAndDeliveryAnchorsReadOnly, inspectScheduleAndDeliveryAnchorsReadOnlyAsync,
  sameStat, privateStat, readJsonGen, pinsAtGen,
  runSync, runAsync, makeBudget, chargeBudget };
