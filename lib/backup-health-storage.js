'use strict';

const nodeFs = require('fs');
const nodePath = require('path');
const { classifyNotesPath } = require('./backup-v2-categories');
const { assessFutureAllocations, resolveProcessIdentity } = require('./backup-capacity-preflight');

async function openNoFollowDir(fs, io, path, targetDir) {
  const resolved = path.resolve(targetDir);
  const root = path.parse(resolved).root;
  const flags = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW | fs.constants.O_CLOEXEC;
  let handle;
  try {
    handle = await io.open(root, flags);
    for (const segment of resolved.slice(root.length).split(path.sep).filter(Boolean)) {
      let next;
      try { next = await io.open(`/proc/self/fd/${handle.fd}/${segment}`, flags); }
      finally { await handle.close(); handle = null; }
      handle = next;
    }
    const realPath = await io.realpath(`/proc/self/fd/${handle.fd}`);
    return { status: 'ok', handle, realPath };
  } catch (error) {
    if (handle) await handle.close();
    return { status: error.code === 'ENOENT' ? 'missing' : 'unavailable' };
  }
}

async function assertNoPublicationJournal(io, file) {
  try {
    await io.lstat(`${file}.publication-journal`);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw Error('publication pending');
  }
  throw Error('publication pending');
}

async function readPinnedRegistry(fs, io, handle) {
  const file = `/proc/self/fd/${handle.fd}/terrariums.json`;
  let fd;
  await assertNoPublicationJournal(io, file);
  try {
    const stat = await io.lstat(file, { bigint: true });
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > 1048576n) throw Error('invalid registry');
    const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_CLOEXEC | (fs.constants.O_NONBLOCK || 0);
    fd = await io.open(file, flags);
    const opened = await fd.stat({ bigint: true });
    if (!opened.isFile() || opened.size > 1048576n) throw Error('invalid registry');
    const buffer = Buffer.alloc(1048577);
    let length = 0;
    while (length < buffer.length) {
      const result = await fd.read(buffer, length, buffer.length - length, null);
      if (!result.bytesRead) break;
      length += result.bytesRead;
    }
    if (length > 1048576) throw Error('invalid registry');
    const parsed = JSON.parse(buffer.subarray(0, length).toString('utf8'));
    await assertNoPublicationJournal(io, file);
    return parsed;
  } catch (error) {
    if (error.code === 'ENOENT') {
      await assertNoPublicationJournal(io, file);
      return { terrariums: [] };
    }
    throw error;
  } finally {
    if (fd) await fd.close();
  }
}

function validateStrictRegistry(registry) {
  if (!registry || typeof registry !== 'object' || Array.isArray(registry) || !Array.isArray(registry.terrariums)) {
    throw Error('invalid registry');
  }
  const ids = new Set();
  for (const item of registry.terrariums) {
    if (!item || typeof item !== 'object' || Array.isArray(item) || typeof item.id !== 'string' ||
        !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(item.id) || ids.has(item.id) ||
        (item.camera_prefix != null && typeof item.camera_prefix !== 'string') ||
        (item.has_camera != null && typeof item.has_camera !== 'boolean')) throw Error('invalid registry');
    ids.add(item.id);
  }
  return [...ids];
}

function unavailablePool(role, reason, effectiveUid) {
  return {
    pool_id: `unpooled-${role}`, filesystem_identity: 'unpooled', status: 'unavailable',
    available_bytes: null, process_identity: resolveProcessIdentity(effectiveUid),
    capacity_readings: 'unavailable', provisional: false, provisional_members_excluded: false,
    roles: [role], reason
  };
}

async function admitPoolTarget(fs, io, path, targetPath) {
  let current = path.resolve(targetPath);
  let provisional = false;
  for (;;) {
    const opened = await openNoFollowDir(fs, io, path, current);
    if (opened.status === 'ok') {
      return { admitted: true, handle: opened.handle, path: `/proc/self/fd/${opened.handle.fd}/.`, provisional };
    }
    if (opened.status === 'unavailable') return { admitted: false, reason: 'root_admission_refused' };
    provisional = true;
    const parent = path.dirname(current);
    if (parent === current) return { admitted: false, reason: 'root_admission_refused' };
    current = parent;
  }
}

// A scheduled destination is bound to a registered directory, not just a location. Sample only
// the pinned descriptor, and discard the shared-pool result if placement changes during the read.
function measureAdmittedPools(admitted, excluded, options) {
  if (options.openScheduledDestination) {
    try {
      const session = options.openScheduledDestination();
      try {
        session.assertPlacement();
        const pools = buildStoragePools({ ...admitted, scheduled_destination: `/proc/self/fd/${session.fd}/.` }, options);
        session.assertPlacement();
        return pools;
      } finally {
        session.close();
      }
    } catch {
      // A failed close also invalidates the sample. Recompute other pools
      // without this descriptor, even when it shared their device.
      excluded.push(unavailablePool('scheduled_destination', 'root_admission_refused', options.effectiveUid));
    }
  }
  return buildStoragePools(admitted, options);
}

async function admittedPools(rootRoles, refused, preOpened, options) {
  const admitted = {};
  const provisionalTargets = [];
  const excluded = [];
  const ownedHandles = [];
  const assess = options.assessFutureAllocationsFn || assessFutureAllocations;
  try {
    for (const [role, target] of Object.entries(rootRoles)) {
      if (typeof target !== 'string' || !target.trim()) continue;
      if (refused[role]) {
        excluded.push(unavailablePool(role, refused[role], options.effectiveUid));
        continue;
      }
      if (preOpened[role]) {
        admitted[role] = `/proc/self/fd/${preOpened[role].fd}/.`;
        continue;
      }
      const result = await admitPoolTarget(options.fs, options.fsPromises, options.path, target);
      if (result.admitted) {
        ownedHandles.push(result.handle);
        if (result.provisional) provisionalTargets.push([role, result.path]);
        else admitted[role] = result.path;
      } else {
        excluded.push(unavailablePool(role, result.reason, options.effectiveUid));
      }
    }
    const pools = measureAdmittedPools(admitted, excluded, options);
    for (const [role, ancestorPath] of provisionalTargets) {
      const assessed = assess(
        [{ id: role, targetPath: ancestorPath, phases: { observe: { kind: 'estimate', bytes: '0' } } }],
        { fs: options.fs, path: options.path, clock: options.clock, effectiveUid: options.effectiveUid }
      );
      const member = assessed.members?.[0];
      const available = member?.available_bytes ?? null;
      excluded.push({
        pool_id: `unpooled-${role}`, filesystem_identity: 'unpooled',
        status: available === null ? 'unavailable' : 'provisional',
        available_bytes: available,
        process_identity: member?.process_identity || resolveProcessIdentity(options.effectiveUid),
        capacity_readings: available === null ? 'unavailable' : 'single',
        provisional: available !== null, provisional_members_excluded: false,
        roles: [role],
        reason: available === null ? (member?.reason_code || 'capacity_unavailable') : 'provisional_target'
      });
    }
    return [...pools, ...excluded];
  } finally {
    for (const handle of ownedHandles) await handle.close();
  }
}

function pathsOverlap(a, b, path) {
  const inside = (parent, child) => {
    const rel = path.relative(parent, child);
    return !rel || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
  };
  return inside(a, b) || inside(b, a);
}

function buildStoragePools(rootRoles, options = {}) {
  const { fs = nodeFs, path = nodePath, clock, effectiveUid,
    assessFutureAllocationsFn = assessFutureAllocations } = options;
  const allocations = Object.entries(rootRoles)
    .filter(([, value]) => typeof value === 'string' && value.trim())
    .map(([id, targetPath]) => ({ id, targetPath, phases: { observe: { kind: 'estimate', bytes: '0' } } }));
  const result = assessFutureAllocationsFn(allocations, { fs, path, clock, effectiveUid });
  const pools = result.pools.map(pool => ({
    pool_id: pool.id, filesystem_identity: 'verified_common_device',
    status: pool.capacity_readings === 'divergent' ? 'divergent' : 'ready',
    available_bytes: pool.available_bytes, process_identity: pool.process_identity,
    capacity_readings: pool.capacity_readings, provisional: false,
    provisional_members_excluded: pool.provisional_members_excluded, roles: pool.members,
    reason: pool.capacity_readings === 'divergent' ? 'divergent_readings' : null
  }));
  for (const member of result.members.filter(item => item.filesystem_grouping === 'unpooled')) {
    pools.push({
      pool_id: `unpooled-${member.id}`, filesystem_identity: 'unpooled',
      status: member.available_bytes === null ? 'unavailable' : (member.provisional ? 'provisional' : 'ready'),
      available_bytes: member.available_bytes, process_identity: member.process_identity,
      capacity_readings: member.available_bytes === null ? 'unavailable' : 'single',
      provisional: member.provisional, provisional_members_excluded: false, roles: [member.id],
      reason: member.reason_code || (member.process_identity !== 'non_root' ? `process_identity_${member.process_identity}` : null)
    });
  }
  return pools;
}

function category(id, note) {
  return { id, status: 'empty', logical_bytes: '0', file_count: 0, omitted_entries: 0,
    reason: null, attribution_note: note, sub_breakdown: [] };
}

function mark(categories, status, reason) {
  for (const item of categories) {
    if (item.status === 'unavailable' || item.status === 'missing') continue;
    item.status = status;
    item.reason = reason;
    if (status === 'unavailable') {
      item.logical_bytes = null;
      item.file_count = null;
    }
  }
}

function omit(categories) {
  for (const item of categories) {
    item.omitted_entries++;
    if (item.reason !== 'scan_limit_reached') mark([item], 'partial', 'omitted_non_regular_entries');
  }
}

function addFile(item, stat, subId) {
  item.logical_bytes = (BigInt(item.logical_bytes) + BigInt(stat.size)).toString(10);
  item.file_count++;
  if (item.status === 'empty') item.status = 'ok';
  if (subId) {
    let sub = item.sub_breakdown.find(entry => entry.id === subId);
    if (!sub) {
      sub = { id: subId, logical_bytes: '0', file_count: 0 };
      item.sub_breakdown.push(sub);
    }
    sub.logical_bytes = (BigInt(sub.logical_bytes) + BigInt(stat.size)).toString(10);
    sub.file_count++;
  }
}

function notesTarget(rel, registry, ids, categories) {
  let classification;
  try { classification = classifyNotesPath(rel, { registry, selectedIds: ids }); }
  catch (_) { return null; }
  if (classification.kind === 'excluded') return null;
  const kind = classification.category;
  const parts = rel.split('/').slice(1);
  const media = kind === 'uploads' || (kind === 'core' && (
    (parts[0] === 'residents' && /\.(jpe?g|png|webp|gif|svg)$/i.test(parts[parts.length - 1])) ||
    (parts.length === 1 && parts[0] === 'icon.png') || parts[0] === 'brand' || parts[0] === 'branding'));
  if (media) return [categories.media_uploads, null];
  if (kind === 'sensor_cache') return [categories.sensor_cache, null];
  return [categories.care_records, kind];
}

function createWalker(options, categories) {
  const { fs, fsPromises, path, nowMs, signal } = options;
  const limits = { maxEntries: 50000, maxDepth: 16, maxDurationMs: 5000, ...options.limits };
  const start = nowMs();
  let entries = 0;
  let truncated = false;

  function limit(depth, affected) {
    if (truncated || signal?.aborted || entries >= limits.maxEntries || depth > limits.maxDepth ||
        nowMs() - start >= limits.maxDurationMs) {
      truncated = true;
      mark(affected, 'partial', 'scan_limit_reached');
      return true;
    }
    return false;
  }

  async function walk(root, rel, depth, affected, select, rootEntry = false) {
    if (limit(depth, affected)) return;
    entries++;
    if (entries % 256 === 0) await new Promise(resolve => setImmediate(resolve));
    let stat;
    try { stat = await fsPromises.lstat(root, { bigint: true }); }
    catch (error) {
      if (rootEntry && error.code === 'ENOENT') {
        mark(affected, 'missing', 'root_missing');
      } else if (rootEntry) {
        mark(affected, 'unavailable', 'stat_failed');
      } else omit(affected);
      return;
    }
    if (stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile())) {
      omit(affected);
      return;
    }
    if (stat.isFile()) {
      const target = select(rel);
      if (target) addFile(target[0], stat, target[1]);
      return;
    }
    let handle;
    let dir;
    try {
      const flags = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW | fs.constants.O_CLOEXEC;
      handle = await fsPromises.open(root, flags);
      dir = await fsPromises.opendir(`/proc/self/fd/${handle.fd}`);
    }
    catch (_) {
      if (handle) await handle.close();
      if (rootEntry) mark(affected, 'unavailable', 'stat_failed');
      else omit(affected);
      return;
    }
    try {
      for await (const entry of dir) {
        const childRel = rel ? `${rel}/${entry.name}` : entry.name;
        if (select(childRel, true) === false) {
          if (limit(depth + 1, affected)) break;
          entries++;
          if (entries % 256 === 0) await new Promise(resolve => setImmediate(resolve));
          continue;
        }
        await walk(path.join('/proc/self/fd', String(handle.fd), entry.name), childRel, depth + 1, affected, select);
        if (truncated) break;
      }
    } catch (_) { omit(affected); }
    finally {
      try { await dir.close(); } catch (error) { if (error.code !== 'ERR_DIR_CLOSED') omit(affected); }
      await handle.close();
    }
  }
  return { walk, isTruncated: () => truncated, categories };
}

async function scanDatabase(config, fs, io, path, item, openHandles) {
  const dbPath = config?.dbPath;
  if (typeof dbPath !== 'string' || !dbPath.trim()) {
    mark([item], 'missing', 'sensor_authority_not_configured');
    return { status: 'missing', handle: null };
  }
  const directory = await openNoFollowDir(fs, io, path, path.dirname(dbPath));
  if (directory.status !== 'ok') {
    mark([item], directory.status, directory.status === 'missing'
      ? (config.enabled ? 'database_missing' : 'sensor_authority_disabled') : 'stat_failed');
    return { status: directory.status, handle: null };
  }
  openHandles.push(directory.handle);
  for (const [id, suffix] of [['main', ''], ['wal', '-wal'], ['shm', '-shm']]) {
    try {
      const stat = await io.lstat(`/proc/self/fd/${directory.handle.fd}/${path.basename(dbPath)}${suffix}`, { bigint: true });
      if (stat.isSymbolicLink() || !stat.isFile()) omit([item]);
      else addFile(item, stat, id);
    } catch (error) {
      if (id === 'main') {
        if (error.code === 'ENOENT') mark([item], 'missing', config.enabled ? 'database_missing' : 'sensor_authority_disabled');
        else mark([item], 'unavailable', 'stat_failed');
        break;
      }
      if (error.code !== 'ENOENT') omit([item]);
    }
  }
  return { status: 'ok', handle: directory.handle };
}

async function scanSources(options, context) {
  const { fs, fsPromises, path, categories, notesCategories, walker, openHandles } = context;
  const configured = typeof options.notesDir === 'string' && options.notesDir.trim();
  const notes = configured ? await openNoFollowDir(fs, fsPromises, path, options.notesDir) : { status: 'missing' };
  if (notes.status === 'ok') openHandles.push(notes.handle);
  let registryStatus = 'unavailable';
  let ids = [];
  if (notes.status !== 'ok') {
    mark(notesCategories, notes.status, notes.status === 'missing' ? 'root_missing' : 'stat_failed');
  }
  let registry;
  if (notes.status === 'ok' || typeof options.loadRegistry === 'function') {
    try {
      registry = typeof options.loadRegistry === 'function'
        ? await options.loadRegistry({ strict: true })
        : await readPinnedRegistry(fs, fsPromises, notes.handle);
      ids = validateStrictRegistry(registry);
      registryStatus = ids.length ? 'ok' : 'empty';
    } catch (_) { mark(notesCategories, 'unavailable', 'registry_unavailable'); }
  } else if (notes.status === 'missing') {
    registry = { default_terrarium: null, terrariums: [] };
    registryStatus = 'empty';
  }
  options.onAdmittedRegistry?.(registryStatus === 'unavailable' ? null : registry);
  if (notes.status === 'ok' && registryStatus !== 'unavailable') {
    const select = (rel, directory) => {
      if (directory && !rel.includes('/')) return rel === 'terrariums.json' || ids.includes(rel);
      const target = notesTarget(rel, registry, ids, categories);
      return directory && !target ? false : target;
    };
    await walker.walk(`/proc/self/fd/${notes.handle.fd}/.`, '', 0, notesCategories, select, true);
  }
  const cameraHandle = await scanCamera(options, context, notes);
  return { registryStatus, ids, notesStatus: notes.status, notesHandle: notes.handle || null, cameraHandle };
}

async function scanCamera(options, context, notes) {
  const { fs, fsPromises, path, categories, walker, openHandles } = context;
  const affected = [categories.media_raw_camera];
  if (typeof options.timelapseDir !== 'string' || !options.timelapseDir.trim()) {
    mark(affected, 'missing', 'root_missing');
    return null;
  }
  const camera = await openNoFollowDir(fs, fsPromises, path, options.timelapseDir);
  if (camera.status !== 'ok') {
    mark(affected, camera.status, camera.status === 'missing' ? 'root_missing' : 'stat_failed');
    return null;
  }
  openHandles.push(camera.handle);
  if (notes.status === 'ok') {
    const [a, b] = await Promise.all([notes.handle.stat({ bigint: true }), camera.handle.stat({ bigint: true })]);
    if (pathsOverlap(notes.realPath, camera.realPath, path) || (a.dev === b.dev && a.ino === b.ino)) {
      mark(affected, 'unavailable', 'overlapping_source_roots');
      return null;
    }
  }
  await walker.walk(`/proc/self/fd/${camera.handle.fd}/.`, '', 0, affected,
    (rel, directory) => directory ? true : (/\.jpe?g$/i.test(rel) ? [categories.media_raw_camera, null] : null), true);
  return camera.handle;
}

async function measureBackupStorage(options) {
  const fs = options.fs || nodeFs;
  const path = options.path || nodePath;
  const fsPromises = options.fsPromises || fs.promises;
  const clock = options.clock || (() => new Date().toISOString());
  const nowMs = options.nowMs || Date.now;
  const categories = {
    care_records: category('care_records', 'whole_mixed_observation_files_and_enclosure_records'),
    media_uploads: category('media_uploads', 'uploaded_and_reference_media_in_notes_root'),
    media_raw_camera: category('media_raw_camera', 'raw_camera_frames_only_generated_timelapses_excluded'),
    sensor_cache: category('sensor_cache', 'local_sensor_cache_not_canonical_db'),
    database_files: category('database_files', 'canonical_sensor_db_and_sidecars_lstat_only_no_db_open')
  };
  const notesCategories = [categories.care_records, categories.media_uploads, categories.sensor_cache];
  const walker = createWalker({ ...options, fs, fsPromises, path, nowMs }, categories);
  const openHandles = [];
  let pools;
  let registryStatus;
  let ids;
  try {
    const scanned = await scanSources(options, { fs, fsPromises, path, categories, notesCategories, walker, openHandles });
    registryStatus = scanned.registryStatus;
    ids = scanned.ids;
    const db = await scanDatabase(options.sensorAuthorityConfig, fs, fsPromises, path, categories.database_files, openHandles);
    const camera = categories.media_raw_camera;
    pools = await admittedPools({
      notes: options.notesDir, export_staging: options.exportStagingDir, timelapse: options.timelapseDir,
      sensor_db: options.sensorAuthorityConfig?.dbPath ? path.dirname(options.sensorAuthorityConfig.dbPath) : null,
      camera_backup_dest: options.cameraBackupDestRoot
    }, {
      notes: scanned.notesStatus === 'unavailable' ? 'root_admission_refused' : null,
      timelapse: camera.status === 'unavailable'
        ? (camera.reason === 'overlapping_source_roots' ? camera.reason : 'root_admission_refused') : null,
      sensor_db: db.status === 'unavailable' ? 'root_admission_refused' : null
    }, {
      notes: scanned.notesHandle, timelapse: scanned.cameraHandle, sensor_db: db.handle
    }, { ...options, fs, fsPromises, path, clock });
  } finally {
    for (const handle of openHandles) await handle.close();
  }
  const truncated = walker.isTruncated();
  const orderedCategories = Object.freeze(Object.values(categories));
  const status = orderedCategories.every(item => item.status === 'unavailable') ? 'unavailable' :
    (truncated || orderedCategories.some(item => item.status === 'partial' || item.status === 'unavailable')
      ? 'partial' : 'complete');
  return Object.freeze({ measurement_unit: 'source_logical_bytes',
    allocation_note: 'logical_file_sizes_not_archive_or_hardlink_allocated_bytes', status,
    measured_at: clock(), truncated, registry_status: registryStatus, terrarium_count: ids.length,
    categories: orderedCategories, pools, headroom_note: 'point_in_time_per_pool_not_summed_no_quota_or_completion_guarantee' });
}

module.exports = { measureBackupStorage, buildStoragePools };
