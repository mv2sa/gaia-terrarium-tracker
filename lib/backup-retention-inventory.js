'use strict';

const defaultFs = require('node:fs');
const defaultPath = require('node:path');
const defaultCrypto = require('node:crypto');
const { openDestinationRoot } = require('./backup-destination-config');
const { validUuid, validSha256 } = require('./backup-destination-contract');
const { nsToIsoInstant, extractRawJsonDecimalField } = require('./backup-schedule-calendar');

const MAX_RECEIPT = 65536;
const MAX_MANIFEST = 32 * 1024 * 1024;
const MAX_JSON_DEPTH = 64;
const MAX_UNVERIFIED_ENTRIES = 256;
const MAX_RESTORE_JOB_BYTES = 8 * 1024 * 1024;
const LITERAL_RE = /(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/y;
const ID = /^[A-Za-z0-9._:-]{1,128}$/;

function budgetError() {
  return Object.assign(new Error('budget'), { code: 'INVENTORY_BUDGET_EXCEEDED' });
}

function chargeBudget(budget) {
  if (budget.nowFn() > budget.deadlineMs || budget.entries > budget.maxEntries ||
      budget.manifestBytes > budget.maxManifestBytes) throw budgetError();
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
      if (!safe || !sameStat(stat, fs.lstatSync(cursor, { bigint: true })) ||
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

function readPrivate({ fs, file, uid, max = MAX_RECEIPT, links = 1 }) {
  const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_CLOEXEC | fs.constants.O_NONBLOCK;
  const fd = fs.openSync(file, flags);
  try {
    const stat = fs.fstatSync(fd, { bigint: true });
    if (!privateStat(stat, uid) || (links !== null && Number(stat.nlink) !== links) ||
        stat.size < 0n || stat.size > BigInt(max) || !sameStat(stat, fs.lstatSync(file, { bigint: true }))) throw new Error('unsafe file');
    const data = Buffer.alloc(Number(stat.size));
    let offset = 0;
    while (offset < data.length) {
      const count = fs.readSync(fd, data, offset, data.length - offset, offset);
      if (!count) throw new Error('short read');
      offset += count;
    }
    if (!sameStat(stat, fs.fstatSync(fd, { bigint: true })) ||
        !sameStat(stat, fs.lstatSync(file, { bigint: true }))) throw new Error('changed file');
    return { data, stat };
  } finally { fs.closeSync(fd); }
}

function strictJson(text) {
  let cursor = 0;
  function whitespace() { while (/\s/.test(text[cursor] || '') && cursor < text.length) cursor++; }
  function string() {
    const start = cursor++;
    while (cursor < text.length) {
      if (text[cursor] === '\\') { cursor += 2; continue; }
      if (text[cursor++] === '"') return JSON.parse(text.slice(start, cursor));
    }
    throw new Error('invalid string');
  }
  function value(depth = 0) {
    if (depth > MAX_JSON_DEPTH) throw new Error('max depth exceeded');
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
        value(depth + 1); whitespace();
        if (text[cursor++] === '}') return;
        if (text[cursor - 1] !== ',') throw new Error('invalid object');
      }
      throw new Error('invalid object');
    }
    if (text[cursor] === '[') {
      cursor++; whitespace();
      if (text[cursor] === ']') { cursor++; return; }
      while (cursor < text.length) {
        value(depth + 1); whitespace();
        if (text[cursor++] === ']') return;
        if (text[cursor - 1] !== ',') throw new Error('invalid array');
      }
      throw new Error('invalid array');
    }
    LITERAL_RE.lastIndex = cursor;
    const match = LITERAL_RE.exec(text);
    if (!match) throw new Error('invalid value');
    cursor = LITERAL_RE.lastIndex;
  }
  value(); whitespace();
  if (cursor !== text.length) throw new Error('trailing input');
  return JSON.parse(text);
}

function readJson(options) {
  const read = readPrivate(options);
  const text = new TextDecoder('utf-8', { fatal: true }).decode(read.data);
  return { ...read, text, value: strictJson(text) };
}

function readBudgetJson(options, budget) {
  chargeBudget(budget);
  const read = readPrivate(options);
  budget.manifestBytes += Number(read.stat.size);
  chargeBudget(budget);
  const text = new TextDecoder('utf-8', { fatal: true }).decode(read.data);
  return { ...read, text, value: strictJson(text) };
}

function pinsAt({ fs, root, uid }) {
  let parsed;
  try { parsed = readJson({ fs, file: `${root}/.retention-pins.json`, uid }).value; }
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

function archivePoint({ fs, root, uid, id, prefix, expectedDestinationId, enforceDestinationId }) {
  const receipt = readJson({ fs, file: `${root}/${prefix}-${id}.receipt.json`, uid });
  const value = receipt.value, source = value?.source, verification = value?.verification;
  const scheduled = prefix === 'scheduled-backup';
  const at = verification?.verified_at;
  if (value?.version !== 1 || value.attempt_id !== id || !validSha256(source?.sha256) ||
      !Number.isSafeInteger(source?.bytes) || source.bytes <= 0 ||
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
  return { point_id: id, category: 'application_archives', source_kind: scheduled ? 'scheduled_cycle' : 'manual_delivery',
    timestamp_iso: at, timestamp_ms: Date.parse(at), published_seq: 0, measured_bytes: measured,
    sha256: source.sha256, manifest_sha256: null, source_job_id: source.job_id || null, cycle_id: value.cycle_id || null };
}

function scanArchives({ fs, root, uid, scope, expectedDestinationId, enforceDestinationId }) {
  const pairs = new Map();
  const entries = fs.readdirSync(root);
  if (entries.length > 10000) throw budgetError();
  for (const leaf of entries.sort()) {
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
      if (pair.leaves.length !== 2) throw new Error('orphan');
      scope.points.push(archivePoint({ fs, root, uid, ...pair, expectedDestinationId, enforceDestinationId }));
    } catch (_) { addUnverified(scope, { id: pair.id, reason: 'corrupt_artifact' }); }
  }
}

function inspectArchiveDestinationReadOnly(options = {}) {
  const { destination, openDestination, fs = defaultFs, path = defaultPath, effectiveUid, allowReadOnlyRoot } = options;
  const scope = baseScope('application_archives', `dest:${destination?.id || 'unknown'}`, destination?.label, options);
  let session;
  try {
    const uid = uidOf(effectiveUid);
    try {
      session = openDestination ? openDestination(destination) : allowReadOnlyRoot ?
        openRoot({ root: destination.root, fs, path, uid }) :
        openDestinationRoot({ destination, fs, path, effectiveUid: () => uid });
    } catch (_) { return fail(scope, 'destination_unavailable'); }
    const root = `/proc/self/fd/${session.fd}`;
    try { scope.pinned_ids.push(...pinsAt({ fs, root, uid })); }
    catch (_) { return fail(scope, 'pins_unreadable'); }
    scanArchives({ fs, root, uid, scope, expectedDestinationId: destination?.id,
      enforceDestinationId: options.enforceDestinationId ?? Boolean(destination?.id) });
    if (session.assertPlacement) session.assertPlacement();
    if (!scope.points.length && !scope.unverified_entries.length) scope.status = 'empty';
  } catch (error) { fail(scope, error?.code === 'INVENTORY_BUDGET_EXCEEDED' ? 'inventory_budget_exceeded' : 'inventory_unreadable'); }
  finally { if (session) try { session.close(); } catch (_) { fail(scope, 'inventory_unreadable'); } }
  return scope;
}

function walkDirFd({ fs, dirFd, uid, device, depth = 0, budget, keys, inodeSizes }) {
  if (depth > budget.maxDepth) throw budgetError();
  chargeBudget(budget);
  const dirFlags = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW | fs.constants.O_CLOEXEC;
  const fileFlags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_CLOEXEC | fs.constants.O_NONBLOCK;
  for (const leaf of fs.readdirSync(`/proc/self/fd/${dirFd}`)) {
    budget.entries++;
    chargeBudget(budget);
    const childPath = `/proc/self/fd/${dirFd}/${leaf}`;
    const st = fs.lstatSync(childPath, { bigint: true });
    if (st.dev !== device || Number(st.uid) !== uid || (Number(st.mode) & 0o077) !== 0 ||
        (!st.isDirectory() && !st.isFile())) throw new Error('unsafe tree');
    const fd = fs.openSync(childPath, st.isDirectory() ? dirFlags : fileFlags);
    try {
      const actual = fs.fstatSync(fd, { bigint: true });
      if (actual.dev !== st.dev || actual.ino !== st.ino || actual.uid !== st.uid || actual.mode !== st.mode ||
          (!st.isDirectory() && actual.size !== st.size)) throw new Error('changed tree');
      if (st.isDirectory()) walkDirFd({ fs, dirFd: fd, uid, device, depth: depth + 1, budget, keys, inodeSizes });
      else {
        const key = `${actual.dev}:${actual.ino}`, size = Number(actual.size);
        if (!Number.isSafeInteger(size) || size < 0 || (inodeSizes.has(key) && inodeSizes.get(key) !== size)) {
          throw new Error('unsafe inode');
        }
        inodeSizes.set(key, size); keys.add(key);
      }
    } finally { fs.closeSync(fd); }
  }
}

function decimalField(receipt, field, fallback = null) {
  const raw = extractRawJsonDecimalField(receipt.text, field);
  if (raw === null) {
    if (receipt.value[field] === undefined && fallback !== null) return fallback;
    throw new Error('invalid number');
  }
  return BigInt(raw);
}

function cameraPoint({ fs, root, uid, id, crypto, device, budget, inodeSizes }) {
  const receipt = readJson({ fs, file: `${root}/receipt-${id}.json`, uid });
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
    const manifest = readBudgetJson({ fs, file: `${pointRoot}/expected.json`, uid, max: MAX_MANIFEST, links: null }, budget);
    if (crypto.createHash('sha256').update(manifest.data).digest('hex') !== value.manifest_sha256 ||
        manifest.value?.run_id !== id) throw new Error('invalid manifest');
    if (value.source_index_sha256 !== undefined || value.status !== 'VERIFIED_AS_FOUND') {
      const index = readBudgetJson({ fs, file: `${pointRoot}/source-index.json`, uid, max: MAX_MANIFEST, links: null }, budget);
      if (!validSha256(value.source_index_sha256) || crypto.createHash('sha256').update(index.data).digest('hex') !== value.source_index_sha256 ||
          index.value?.version !== 1 || index.value.run_id !== id) throw new Error('invalid index');
    }
    walkDirFd({ fs, dirFd: pointFd, uid, device, budget, keys, inodeSizes });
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

function scanCamera({ fs, root, uid, crypto, scope, budget }) {
  const ids = new Set(), inodeSizes = new Map();
  const device = fs.fstatSync(scope.rootFd, { bigint: true }).dev;
  for (const leaf of fs.readdirSync(root).sort()) {
    budget.entries++; chargeBudget(budget);
    if (['.c13-backup.lock', '.retention-pins.json'].includes(leaf)) continue;
    const match = /^(?:point-([0-9a-f]{32})|receipt-([0-9a-f]{32})\.json)$/.exec(leaf);
    if (match) {
      ids.add(match[1] || match[2]);
      if (ids.size > budget.maxPoints) throw budgetError();
    } else addUnverified(scope, { leaf, reason: /^pending-[0-9a-f]{32}$/.test(leaf) ? 'pending_staging_present' :
      /^pending-receipt-[0-9a-f]{32}\.json$/.test(leaf) ? 'incomplete_publication' : 'unexpected_entry' });
  }
  for (const id of [...ids].sort()) {
    try {
      chargeBudget(budget);
      const result = cameraPoint({ fs, root, uid, id, crypto, device, budget, inodeSizes });
      scope.points.push(result.point);
    } catch (error) {
      if (error?.code === 'INVENTORY_BUDGET_EXCEEDED') throw error;
      addUnverified(scope, { id, reason: 'corrupt_point' });
    }
  }
  scope.inode_sizes = inodeSizes;
}

function inspectRawCameraDestReadOnly(options = {}) {
  const { destRoot, scopeId, destinationLabel, fs = defaultFs, path = defaultPath, crypto = defaultCrypto,
    effectiveUid, maxEntries = 200000, maxDepth = 16, maxPoints = 500,
    maxManifestBytes = 128 * 1024 * 1024, maxDurationMs = 5000, nowFn = Date.now } = options;
  const scope = baseScope('raw_camera_media', scopeId, destinationLabel, options);
  scope.byte_accounting_mode = 'hardlink_exclusive_inodes';
  if (!destRoot) { scope.status = 'not_configured'; return scope; }
  let session;
  try {
    const budget = { entries: 0, maxEntries, maxDepth, maxPoints, manifestBytes: 0,
      maxManifestBytes, deadlineMs: nowFn() + maxDurationMs, nowFn };
    const uid = uidOf(effectiveUid);
    session = openRoot({ root: destRoot, fs, path, uid });
    const root = `/proc/self/fd/${session.fd}`;
    try { scope.pinned_ids.push(...pinsAt({ fs, root, uid })); }
    catch (_) { return fail(scope, 'pins_unreadable'); }
    scope.rootFd = session.fd;
    scanCamera({ fs, root, uid, crypto, scope, budget });
    delete scope.rootFd;
    if (!scope.points.length && !scope.unverified_entries.length) scope.status = 'empty';
  } catch (error) { fail(scope, error?.code === 'INVENTORY_BUDGET_EXCEEDED' ? 'inventory_budget_exceeded' : 'inventory_unreadable'); }
  finally {
    delete scope.rootFd;
    if (session) try { session.close(); } catch (_) { fail(scope, 'inventory_unreadable'); }
  }
  return scope;
}

function optionalJson({ fs, root, uid, leaf, max }) {
  try { return readJson({ fs, file: `${root}/${leaf}`, uid, max }).value; }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

function inspectAppAnchors({ fs, root, uid }) {
  const lock = optionalJson({ fs, root, uid, leaf: 'restore.lock' });
  if (lock !== null && (typeof lock !== 'object' || typeof lock.jobId !== 'string')) throw new Error('invalid lock');
  const anchors = [];
  let lockMatched = false;
  for (const leaf of fs.readdirSync(root)) {
    if (/^restore-upload-[a-f0-9]+\.tmp$/.test(leaf) || /^restore-job-[a-f0-9-]+\.json\..+\.tmp$/.test(leaf)) {
      throw new Error('in-progress restore');
    }
    if (!/^restore-job-[a-f0-9-]+\.json$/.test(leaf)) continue;
    const job = readJson({ fs, file: `${root}/${leaf}`, uid, max: MAX_RESTORE_JOB_BYTES }).value;
    if (!job || typeof job !== 'object' || typeof job.id !== 'string' || typeof job.status !== 'string') throw new Error('invalid job');
    if (!['applied', 'aborted'].includes(job.status) || job.id === lock?.jobId || job.recoveryAbortRequired === true) {
      if (job.id === lock?.jobId) lockMatched = true;
      const hashes = [job.sha256, job.archiveSha256].filter(validSha256);
      if (!hashes.length) throw new Error('active restore missing archive hash');
      anchors.push(...[job.id, ...hashes, job.sourceJobId, job.attemptId].filter(v => typeof v === 'string' && v.length > 0));
    }
  }
  if (lock !== null && !lockMatched) throw new Error('unresolved restore lock');
  return anchors;
}

function inspectCameraAnchors({ fs, root, uid }) {
  const entries = fs.readdirSync(root);
  if (!entries.length) return [];
  if (entries.some(entry => entry === '.c14-journal.tmp' || entry.startsWith('pending-restore-'))) {
    throw new Error('in-progress restore');
  }
  const receipt = optionalJson({ fs, root, uid, leaf: 'restore-receipt.json' });
  const journal = optionalJson({ fs, root, uid, leaf: 'merge-journal.json' });
  let locked = false;
  try {
    const st = fs.lstatSync(`${root}/.c14-restore.lock`);
    if (!privateStat(st, uid)) throw new Error('invalid lock');
    locked = true;
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (journal !== null && (typeof journal !== 'object' || typeof journal.status !== 'string')) throw new Error('invalid journal');
  if (receipt !== null && (typeof receipt !== 'object' || typeof receipt.run_id !== 'string' ||
      !validSha256(receipt.manifest_sha256))) throw new Error('invalid receipt');
  if (receipt === null) throw new Error('incomplete camera restore scratch');
  return locked || !journal || journal.status !== 'completed' ? [receipt.run_id, receipt.manifest_sha256] : [];
}

function readAnchorDirectory({ root, fs, path, uid, inspect }) {
  if (!root) return [];
  let session;
  try { session = openRoot({ root, fs, path, uid }); }
  catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  try { return inspect({ fs, root: `/proc/self/fd/${session.fd}`, uid }); }
  finally { session.close(); }
}

function inspectActiveRestoreAnchorsReadOnly({ restoreStagingDir, cameraScratchDirs = [], fs = defaultFs,
  path = defaultPath, effectiveUid } = {}) {
  const uid = uidOf(effectiveUid), appAnchors = [], cameraAnchors = [];
  let appFailClosedReason = null, cameraFailClosedReason = null;
  try { appAnchors.push(...readAnchorDirectory({ root: restoreStagingDir, fs, path, uid, inspect: inspectAppAnchors })); }
  catch (_) { appFailClosedReason = 'active_restore_state_unreadable'; }
  for (const root of cameraScratchDirs) {
    try { cameraAnchors.push(...readAnchorDirectory({ root, fs, path, uid, inspect: inspectCameraAnchors })); }
    catch (_) { cameraFailClosedReason = 'active_restore_state_unreadable'; }
  }
  return Object.freeze({ ok: !appFailClosedReason && !cameraFailClosedReason, appFailClosedReason,
    cameraFailClosedReason, appAnchors: Object.freeze([...new Set(appAnchors)]),
    cameraAnchors: Object.freeze([...new Set(cameraAnchors)]) });
}

function inspectScheduleAndDeliveryAnchorsReadOnly({ destinationJournal, inspectScheduleStatus } = {}) {
  let destinationJournalUnavailable = false, scheduleUnavailable = false;
  let scheduleActiveRunUnresolved = false;
  const deliveryAnchors = [], scheduleAppAnchors = [], scheduleCameraAnchors = [];
  let latestScheduledAttemptId = null, latestScheduledDestinationId = null, latestScheduledRunId = null;
  const isNonEmptyString = value => typeof value === 'string' && value.length > 0;
  if (destinationJournal) try {
    const status = destinationJournal.status();
    if (status?.blocked || status?.unavailable || ['blocked', 'unavailable'].includes(status?.state)) destinationJournalUnavailable = true;
    const pending = destinationJournal.listPending();
    if (!Array.isArray(pending)) throw new Error('invalid pending');
    for (const item of pending) deliveryAnchors.push(...[item.attemptId, item.sourceSha256, item.sourceJobId].filter(isNonEmptyString));
  } catch (_) { destinationJournalUnavailable = true; }
  if (typeof inspectScheduleStatus === 'function') try {
    const status = inspectScheduleStatus();
    if (!status || ['journal-unavailable', 'reconciliation-required', 'invalid-configuration'].includes(status.state) ||
        (status.schedule_enabled === true && status.history_visibility !== undefined && status.history_visibility !== 'inspected') ||
        status.reconciliation_latched) scheduleUnavailable = true;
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
    deliveryAnchors: Object.freeze([...new Set(deliveryAnchors)]),
    scheduleAppAnchors: Object.freeze([...new Set(scheduleAppAnchors)]),
    scheduleCameraAnchors: Object.freeze([...new Set(scheduleCameraAnchors)]),
    latestScheduledAttemptId, latestScheduledDestinationId, latestScheduledRunId });
}

module.exports = { inspectArchiveDestinationReadOnly, inspectRawCameraDestReadOnly,
  inspectActiveRestoreAnchorsReadOnly, inspectScheduleAndDeliveryAnchorsReadOnly };
