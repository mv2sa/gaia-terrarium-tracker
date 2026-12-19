'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { measureBackupStorage, buildStoragePools } = require('../lib/backup-health-storage');
const { parseBackupExportOptionsQuery, getBackupExportOptions, createBackupExportOptionsHandler } = require('../routes/backup/export-options');

let root;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'health-')); });
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
function put(name, contents = 'abc') {
  const file = path.join(root, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents);
}
function getCategory(result, id) { return result.categories.find(item => item.id === id); }
function options(extra = {}) {
  return { notesDir: root, loadRegistry: () => ({ terrariums: [{ id: 'orchid' }] }), ...extra };
}

test.each(['placement', 'close', 'both'])('scheduled destination %s failure leaves source measurements and registry intact', async failure => {
  put('orchid/config.json');
  const handle = await fs.promises.open(root, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  const onAdmittedRegistry = jest.fn();
  const close = jest.fn(() => {
    if (failure !== 'placement') throw new Error('close failed');
  });
  const assertPlacement = jest.fn().mockImplementationOnce(() => {}).mockImplementationOnce(() => {
    if (failure !== 'close') throw new Error('placement changed');
  });
  try {
    const result = await measureBackupStorage(options({
      onAdmittedRegistry,
      openScheduledDestination: () => ({ fd: handle.fd, assertPlacement, close })
    }));
    expect(onAdmittedRegistry).toHaveBeenCalledWith({ terrariums: [{ id: 'orchid' }] });
    expect(result.registry_status).toBe('ok');
    expect(getCategory(result, 'care_records').logical_bytes).toBe('3');
    expect(assertPlacement).toHaveBeenCalledTimes(2);
    expect(close).toHaveBeenCalledTimes(1);
    expect(result.pools.filter(pool => pool.roles.includes('scheduled_destination'))).toEqual([
      expect.objectContaining({ roles: ['scheduled_destination'], status: 'unavailable', available_bytes: null })
    ]);
    expect(result.pools.find(pool => pool.roles.includes('notes')).available_bytes).not.toBeNull();
  } finally { await handle.close(); }
});

test('classifies source metadata, without reading observation rows or secrets', async () => {
  put('terrariums.json');
  put('orchid/observations/2026-01-01-observations.jsonl', 'not json\n');
  put('orchid/observations/2026-01-01-report.json');
  put('orchid/residents/a.png');
  put('orchid/residents/a.json');
  put('orchid/icon.png');
  put('orchid/brand/a.svg');
  put('orchid/photos/a.jpg');
  put('orchid/sensors/2026-01-01-sensors.jsonl');
  put('auth/private');
  put('backup-staging/private');
  put('other/config.json');
  put('frames/a.JPG');
  put('frames/video.mp4');
  const result = await measureBackupStorage(options({ timelapseDir: path.join(root, 'frames') }));
  expect(getCategory(result, "care_records").logical_bytes).toBe('18');
  expect(getCategory(result, "media_uploads").file_count).toBe(4);
  expect(getCategory(result, "sensor_cache").file_count).toBe(1);
  expect(getCategory(result, "media_raw_camera").reason).toBe('overlapping_source_roots');
  expect(result.registry_status).toBe('ok');
  expect(Object.isFrozen(result)).toBe(true);
});

test('strict registry failure retains independent camera and database results', async () => {
  put('frames/a.jpg');
  put('db/main');
  put('db/main-wal');
  put('db/main-shm');
  const loadRegistry = jest.fn(() => { throw Error(); });
  const result = await measureBackupStorage(options({
    loadRegistry, timelapseDir: path.join(root, 'frames'),
    sensorAuthorityConfig: { enabled: true, dbPath: path.join(root, 'db/main') }
  }));
  expect(loadRegistry).toHaveBeenCalledWith({ strict: true });
  expect(getCategory(result, "care_records")).toMatchObject({ status: 'unavailable', logical_bytes: null });
  expect(getCategory(result, "media_raw_camera").reason).toBe('overlapping_source_roots');
  expect(getCategory(result, "database_files").sub_breakdown.map(x => x.id)).toEqual(['main', 'wal', 'shm']);
  expect(result.pools.length).toBeGreaterThan(0);
});

test('missing, disabled and inaccessible database are distinguished without creating sidecars', async () => {
  const dbPath = path.join(root, 'missing');
  for (const [enabled, reason] of [[false, 'sensor_authority_disabled'], [true, 'database_missing']]) {
    const result = await measureBackupStorage(options({ sensorAuthorityConfig: { enabled, dbPath } }));
    expect(getCategory(result, "database_files")).toMatchObject({ status: 'missing', reason });
  }
  const io = { ...fs.promises, lstat: async (file, opts) => {
    if (file.endsWith('/missing')) throw Object.assign(Error(), { code: 'EACCES' });
    return fs.promises.lstat(file, opts);
  } };
  const result = await measureBackupStorage(options({ fsPromises: io, sensorAuthorityConfig: { dbPath } }));
  expect(getCategory(result, "database_files")).toMatchObject({ status: 'unavailable', reason: 'stat_failed' });
  expect(fs.existsSync(`${dbPath}-wal`)).toBe(false);
});

test('symlinks are omitted and limits truncate', async () => {
  put('orchid/config.json');
  fs.symlinkSync(root, path.join(root, 'orchid/loop'));
  fs.mkdirSync(path.join(root, 'frames'));
  fs.symlinkSync(root, path.join(root, 'frames/loop'));
  const result = await measureBackupStorage(options({ timelapseDir: path.join(root, 'frames') }));
  expect(getCategory(result, "care_records").omitted_entries).toBe(1);
  expect(getCategory(result, "media_raw_camera").status).toBe('unavailable');
  for (const limits of [{ maxEntries: 1 }, { maxDepth: 0 }, { maxDurationMs: 0 }]) {
    const limited = await measureBackupStorage(options({ limits }));
    expect(limited).toMatchObject({ status: 'partial', truncated: true });
  }
});

test('pool projection keeps unpooled readings separate', () => {
  const assessFutureAllocationsFn = jest.fn(() => ({
    pools: [{ id: 'pool-1', capacity_readings: 'divergent', available_bytes: null,
      process_identity: 'non_root', members: ['notes'], provisional_members_excluded: true }],
    members: [{ id: 'timelapse', filesystem_grouping: 'unpooled', available_bytes: '9007199254740993',
      provisional: true, process_identity: 'root' }]
  }));
  const pools = buildStoragePools({ notes: root, timelapse: root }, { assessFutureAllocationsFn });
  expect(pools[0].status).toBe('divergent');
  expect(pools[1]).toMatchObject({ status: 'provisional', reason: 'process_identity_root' });
  expect(JSON.stringify(pools)).toContain('9007199254740993');
});

test('handles empty registry, missing roots, abort and exact large bigint metadata', async () => {
  const empty = await measureBackupStorage(options({ notesDir: path.join(root, 'absent'),
    loadRegistry: () => ({ terrariums: [] }), timelapseDir: path.join(root, 'absent') }));
  expect(empty.registry_status).toBe('empty');
  expect(getCategory(empty, "care_records").status).toBe('missing');
  const controller = new AbortController();
  controller.abort();
  expect((await measureBackupStorage(options({ signal: controller.signal }))).truncated).toBe(true);
  put('orchid/config.json');
  const io = { ...fs.promises, lstat: async (file, opts) => {
    const stat = await fs.promises.lstat(file, opts);
    if (file.endsWith('config.json')) return { ...stat, size: 9007199254740993n,
      isFile: () => true, isDirectory: () => false, isSymbolicLink: () => false };
    return stat;
  } };
  const result = await measureBackupStorage(options({ fsPromises: io }));
  expect(JSON.stringify(result)).toContain('9007199254740993');
});

test('marks IO failures and special entries without following them', async () => {
  put('orchid/config.json');
  put('db/main');
  const dbPath = path.join(root, 'db/main');
  const io = { ...fs.promises, lstat: async (file, opts) => {
    if (file.endsWith('/main')) return { isSymbolicLink: () => true, isFile: () => false };
    if (file.endsWith('-wal')) throw Object.assign(Error(), { code: 'EACCES' });
    return fs.promises.lstat(file, opts);
  }, opendir: async file => {
    if ((await fs.promises.realpath(file)).endsWith('orchid')) throw Error();
    return fs.promises.opendir(file);
  } };
  const result = await measureBackupStorage(options({ fsPromises: io, sensorAuthorityConfig: { dbPath } }));
  expect(getCategory(result, "care_records")).toMatchObject({ status: 'partial', omitted_entries: 1 });
  expect(getCategory(result, "database_files")).toMatchObject({ status: 'partial', omitted_entries: 2 });
});

test('unpooled unavailable and ready members retain qualification', () => {
  const pools = buildStoragePools({ notes: root }, { assessFutureAllocationsFn: () => ({
    pools: [{ id: 'p', capacity_readings: 'consistent', members: ['notes'] }],
    members: [
      { id: 'a', filesystem_grouping: 'unpooled', available_bytes: null, reason_code: 'denied' },
      { id: 'b', filesystem_grouping: 'unpooled', available_bytes: '1', process_identity: 'non_root', provisional: false },
      { id: 'c', filesystem_grouping: 'pooled' }
    ]
  }) });
  expect(pools.map(x => x.status)).toEqual(['ready', 'unavailable', 'ready']);
  expect(pools[1].reason).toBe('denied');
});

test('legacy export options remain selectable and support both capacity branches', () => {
  const registry = { terrariums: [null, { id: '' }, { id: 'orchid', name: 'Orchid', role: 'plant' }, { id: 'moss' }] };
  const a = getBackupExportOptions(registry, { sensor_authority_available: true, exportStagingDir: root });
  expect(a.terrariums).toHaveLength(2);
  expect(a.categories.find(item => item.id === 'sensor_authority').available).toBe(true);
  const b = getBackupExportOptions(registry, { clock: () => 'now', effectiveUid: () => 1000 });
  expect(b.capacity.checked_at).toBe('now');
  expect(b.categories.find(item => item.id === 'sensor_authority').available).toBe(false);
  expect(getBackupExportOptions().terrariums).toEqual([]);
  const unavailable = getBackupExportOptions({}, { exportStagingDir: '/not/here',
    fs: { lstatSync: () => { throw Object.assign(Error(), { code: 'EACCES' }); }, statfsSync: () => {} } });
  expect(unavailable.capacity.reason).toBeDefined();
});

test('root and child stat faults and iteration faults degrade without throwing', async () => {
  put('orchid/config.json');
  const fault = Object.assign(Error(), { code: 'EACCES' });
  let io = { ...fs.promises, lstat: async () => { throw fault; } };
  let result = await measureBackupStorage(options({ fsPromises: io }));
  expect(getCategory(result, "care_records").status).toBe('unavailable');
  io = { ...fs.promises, lstat: async (file, opts) => {
    if (file.endsWith('config.json')) throw fault;
    return fs.promises.lstat(file, opts);
  } };
  result = await measureBackupStorage(options({ fsPromises: io }));
  expect(getCategory(result, "care_records").status).toBe('partial');
  io = { ...fs.promises, opendir: async file => {
    if ((await fs.promises.realpath(file)) === root) return {
      async *[Symbol.asyncIterator]() { throw fault; }, close: async () => {}
    };
    return fs.promises.opendir(file);
  } };
  result = await measureBackupStorage(options({ fsPromises: io }));
  expect(getCategory(result, "care_records").status).toBe('partial');
});

test('yields after 256 entries and excludes malformed paths', async () => {
  for (let i = 0; i < 260; i++) put(`orchid/residents/${i}.json`, '');
  put('orchid/residents/a\\b', 'private');
  const result = await measureBackupStorage(options());
  expect(getCategory(result, "care_records").file_count).toBe(260);
});

test('excluded entries remain bounded and yield', async () => {
  for (let i = 0; i < 260; i++) put(`excluded-${i}`, '');
  const result = await measureBackupStorage(options({ limits: { maxEntries: 270 } }));
  expect(result.truncated).toBe(false);
  expect((await measureBackupStorage(options({ limits: { maxEntries: 3 } }))).truncated).toBe(true);
});

test('descriptor-anchored traversal refuses a directory swapped for a symlink', async () => {
  put('orchid/config.json');
  const calls = [];
  const io = { ...fs.promises, open: async (file, flags) => {
    calls.push({ file, flags });
    if (file.endsWith('/orchid')) throw Object.assign(Error(), { code: 'ELOOP' });
    return fs.promises.open(file, flags);
  } };
  const result = await measureBackupStorage(options({ fsPromises: io }));
  expect(calls[0].flags & fs.constants.O_DIRECTORY).toBeTruthy();
  expect(calls[0].flags & fs.constants.O_NOFOLLOW).toBeTruthy();
  expect(calls.some(call => /^\/proc\/self\/fd\/\d+\/orchid$/.test(call.file))).toBe(true);
  expect(getCategory(result, 'care_records')).toMatchObject({ status: 'partial', omitted_entries: 1 });
});

test('wire states include missing notes, unavailable categories and ordered breakdowns', async () => {
  const missing = await measureBackupStorage(options({ notesDir: null }));
  expect(getCategory(missing, 'care_records').reason).toBe('root_missing');
  expect(missing.status).toBe('complete');
  expect(Object.isFrozen(missing.categories)).toBe(true);
  expect(missing.categories.map(item => item.id)).toEqual([
    'care_records', 'media_uploads', 'media_raw_camera', 'sensor_cache', 'database_files'
  ]);
  expect(missing.categories.every(item => Array.isArray(item.sub_breakdown))).toBe(true);
  const failed = await measureBackupStorage(options({
    loadRegistry: () => { throw Error(); }, timelapseDir: root,
    sensorAuthorityConfig: { dbPath: '/bad-db' },
    fsPromises: { ...fs.promises, lstat: async () => { throw Object.assign(Error(), { code: 'EACCES' }); } }
  }));
  expect(failed.status).toBe('unavailable');
  expect(failed.categories.every(item => item.file_count === null)).toBe(true);
});

test('pins registry reads and fails closed for invalid files', async () => {
  const run = () => measureBackupStorage({ notesDir: root });
  expect((await run()).registry_status).toBe('empty');
  put('terrariums.json', JSON.stringify({ terrariums: [{ id: 'fern' }] }));
  expect((await run()).registry_status).toBe('ok');
  put('terrariums.json', 'broken');
  expect((await run()).registry_status).toBe('unavailable');
  put('terrariums.json', 'x'.repeat(1048577));
  expect((await run()).registry_status).toBe('unavailable');
  fs.unlinkSync(path.join(root, 'terrariums.json'));
  fs.symlinkSync('/dev/null', path.join(root, 'terrariums.json'));
  expect((await run()).registry_status).toBe('unavailable');
});

test('strict registry rejects pending publications and invalid entries', async () => {
  const callback = jest.fn();
  const run = () => measureBackupStorage({ notesDir: root, onAdmittedRegistry: callback });
  for (const terrariums of [
    [{ id: 'a' }, { id: 'a' }], [{ id: 'a', camera_prefix: 1 }],
    [{ id: 'a', has_camera: 'yes' }], [{ id: 'a.b' }], [[]]
  ]) {
    put('terrariums.json', JSON.stringify({ terrariums }));
    expect((await run()).registry_status).toBe('unavailable');
    expect(callback).toHaveBeenLastCalledWith(null);
  }
  put('terrariums.json', JSON.stringify({ terrariums: [{ id: 'a', camera_prefix: null, has_camera: null }] }));
  put('terrariums.json.publication-journal');
  expect((await run()).registry_status).toBe('unavailable');
  fs.unlinkSync(path.join(root, 'terrariums.json.publication-journal'));
  expect((await run()).registry_status).toBe('ok');
  expect(callback).toHaveBeenLastCalledWith(expect.objectContaining({ terrariums: expect.any(Array) }));
});

test('refuses unsafe and overlapping roles before capacity probing', async () => {
  fs.mkdirSync(path.join(root, 'real'));
  fs.symlinkSync(path.join(root, 'real'), path.join(root, 'link'));
  const link = path.join(root, 'link');
  const assessFutureAllocationsFn = jest.fn(() => ({ pools: [], members: [] }));
  const result = await measureBackupStorage(options({
    notesDir: link, timelapseDir: link, exportStagingDir: link,
    sensorAuthorityConfig: { dbPath: path.join(link, 'db') }, assessFutureAllocationsFn
  }));
  expect(assessFutureAllocationsFn.mock.calls[0][0]).toEqual([]);
  for (const role of ['notes', 'timelapse', 'export_staging', 'sensor_db']) {
    expect(result.pools.find(pool => pool.roles.includes(role))).toMatchObject({
      status: 'unavailable', reason: 'root_admission_refused', available_bytes: null
    });
  }
  const io = { ...fs, statfsSync: jest.fn(fs.statfsSync) };
  await measureBackupStorage(options({
    fs: io, notesDir: link, timelapseDir: link, exportStagingDir: link,
    sensorAuthorityConfig: { dbPath: path.join(link, 'db') }
  }));
  expect(io.statfsSync).not.toHaveBeenCalled();
  const overlap = await measureBackupStorage(options({ timelapseDir: root, assessFutureAllocationsFn }));
  expect(overlap.pools.find(pool => pool.roles.includes('timelapse')).reason).toBe('overlapping_source_roots');
  expect(assessFutureAllocationsFn.mock.calls[1][0].some(item => item.id === 'timelapse')).toBe(false);
});

test('health options use the admitted snapshot without calling legacy registry and derive opt-in staging capacity from admitted pools', async () => {
  const registry = { terrariums: [{ id: 'fern' }] };
  const loadRegistry = jest.fn(() => { throw Error(); });
  const statfsSync = jest.fn(() => { throw Error('raw staging statfs must not run'); });
  const readyHealth = {
    storage: {
      measured_at: '2026-12-10T00:00:00.000Z',
      pools: [{
        pool_id: 'pool-1', status: 'ready', available_bytes: '4096', process_identity: 'non_root',
        provisional: false, roles: ['export_staging'], reason: null
      }]
    }
  };
  const backupHealth = { getHealthWithRegistry: jest.fn(async () => ({ registry, health: readyHealth })) };
  const handler = createBackupExportOptionsHandler({
    loadRegistry, backupHealth, exportStagingDir: root, fs: { ...fs, statfsSync },
    authorizeBackupHealth: async () => ({ ok: true }), dateFactory: () => new Date(0)
  });
  const res = { setHeader: jest.fn(), json: jest.fn() };
  await handler({ query: { include_health: '1' } }, res, jest.fn());
  expect(loadRegistry).not.toHaveBeenCalled();
  expect(statfsSync).not.toHaveBeenCalled();
  expect(res.json.mock.calls[0][0].terrariums[0].id).toBe('fern');
  expect(res.json.mock.calls[0][0].capacity).toMatchObject({
    status: 'advisory', available_bytes: '4096', target_state: 'ready', provisional: false, destination_ready: true
  });

  // Refused export_staging pool yields unknown top-level capacity without touching raw path
  const refusedHealth = {
    storage: {
      measured_at: '2026-12-10T00:00:00.000Z',
      pools: [{
        pool_id: 'unpooled-export_staging', status: 'unavailable', available_bytes: null,
        process_identity: 'non_root', provisional: false, roles: ['export_staging'], reason: 'root_admission_refused'
      }]
    }
  };
  backupHealth.getHealthWithRegistry.mockResolvedValueOnce({ registry: null, health: refusedHealth });
  const resRefused = { setHeader: jest.fn(), json: jest.fn() };
  await handler({ query: { include_health: '1' } }, resRefused, jest.fn());
  expect(statfsSync).not.toHaveBeenCalled();
  expect(resRefused.json.mock.calls[0][0].capacity).toMatchObject({
    status: 'unknown', available_bytes: null, destination_ready: false, reason: 'root_admission_refused'
  });

  // Provisional export_staging pool preserves provisional top-level capacity
  const provHealth = {
    storage: {
      measured_at: '2026-12-10T00:00:00.000Z',
      pools: [{
        pool_id: 'unpooled-export_staging', status: 'provisional', available_bytes: '8192',
        process_identity: 'non_root', provisional: true, roles: ['export_staging'], reason: 'provisional_target'
      }]
    }
  };
  backupHealth.getHealthWithRegistry.mockResolvedValueOnce({ registry, health: provHealth });
  const resProv = { setHeader: jest.fn(), json: jest.fn() };
  await handler({ query: { include_health: '1' } }, resProv, jest.fn());
  expect(resProv.json.mock.calls[0][0].capacity).toMatchObject({
    status: 'advisory', available_bytes: '8192', target_state: 'missing_target', provisional: true,
    destination_ready: false, reason: 'provisional_target'
  });
});

test('headroom sampling binds to pinned directory descriptors even if the pathname is replaced after scan', async () => {
  const realNotes = path.join(root, 'notes-pinned');
  const swappedTarget = path.join(root, 'swapped-target');
  fs.mkdirSync(realNotes, { mode: 0o700 });
  fs.mkdirSync(swappedTarget, { mode: 0o700 });
  const originalIdentity = fs.statSync(realNotes, { bigint: true });
  let sampledPath = null;
  let sampledStat = null;
  const assessFutureAllocationsFn = jest.fn(allocations => {
    const entry = allocations.find(item => item.id === 'notes');
    if (entry) {
      sampledPath = entry.targetPath;
      // Simulate concurrent replacement of the original pathname with a symlink right before sampling
      fs.renameSync(realNotes, path.join(root, 'notes-moved'));
      fs.symlinkSync(swappedTarget, realNotes);
      sampledStat = fs.statSync(entry.targetPath, { bigint: true });
      return {
        pools: [{ id: 'pool-1', available_bytes: '1024', process_identity: 'non_root', capacity_readings: 'consistent', provisional_members_excluded: false, members: ['notes'] }],
        members: []
      };
    }
    return { pools: [], members: [{ id: allocations[0].id, available_bytes: null, process_identity: 'non_root', reason_code: 'capacity_unavailable' }] };
  });
  const result = await measureBackupStorage({
    notesDir: realNotes,
    exportStagingDir: path.join(root, 'missing-staging-leaf'),
    assessFutureAllocationsFn
  });
  expect(sampledPath).toMatch(/^\/proc\/self\/fd\/\d+\/\.$/);
  expect(sampledStat.dev).toBe(originalIdentity.dev);
  expect(sampledStat.ino).toBe(originalIdentity.ino);
  const provCalls = assessFutureAllocationsFn.mock.calls.flatMap(call => call[0]);
  const stagingArg = provCalls.find(item => item.id === 'export_staging');
  expect(stagingArg.targetPath).toMatch(/^\/proc\/self\/fd\/\d+\/\.$/);
  expect(result.pools.find(p => p.roles.includes('notes')).available_bytes).toBe('1024');
  expect(result.pools.find(p => p.roles.includes('export_staging'))).toMatchObject({
    status: 'unavailable', provisional: false, reason: 'capacity_unavailable'
  });
});

test('real assessor keeps a missing target provisional even if a symlink appears before sampling', async () => {
  const stagingTarget = path.join(root, 'appearing-staging-leaf');
  const symlinkDest = path.join(root, 'symlink-target');
  fs.mkdirSync(symlinkDest, { mode: 0o700 });
  let createdSymlink = false;
  const io = {
    ...fs.promises,
    open: async (file, flags) => {
      try {
        return await fs.promises.open(file, flags);
      } catch (error) {
        if (error.code === 'ENOENT' && String(file).endsWith('/appearing-staging-leaf') && !createdSymlink) {
          createdSymlink = true;
          fs.symlinkSync(symlinkDest, stagingTarget);
        }
        throw error;
      }
    }
  };
  const result = await measureBackupStorage({
    notesDir: root,
    exportStagingDir: stagingTarget,
    fsPromises: io
  });
  expect(createdSymlink).toBe(true);
  const stagingPool = result.pools.find(pool => pool.roles.includes('export_staging'));
  expect(stagingPool).toMatchObject({
    pool_id: 'unpooled-export_staging',
    filesystem_identity: 'unpooled',
    status: 'provisional',
    provisional: true,
    reason: 'provisional_target'
  });
  expect(stagingPool.available_bytes).toMatch(/^\d+$/);
});

test('rechecks publication journal after reading terrariums.json and on ENOENT', async () => {
  put('terrariums.json', JSON.stringify({ terrariums: [{ id: 'fern' }] }));
  const journalPath = path.join(root, 'terrariums.json.publication-journal');
  const callback = jest.fn();
  const ioMidRead = {
    ...fs.promises,
    open: async (file, flags) => {
      const handle = await fs.promises.open(file, flags);
      if (String(file).endsWith('/terrariums.json')) {
        fs.writeFileSync(journalPath, '{"pending":true}\n');
      }
      return handle;
    }
  };
  const resMidRead = await measureBackupStorage({ notesDir: root, fsPromises: ioMidRead, onAdmittedRegistry: callback });
  expect(resMidRead.registry_status).toBe('unavailable');
  expect(callback).toHaveBeenLastCalledWith(null);
  fs.unlinkSync(journalPath);

  fs.unlinkSync(path.join(root, 'terrariums.json'));
  const ioEnoentRace = {
    ...fs.promises,
    lstat: async (file, opts) => {
      if (String(file).endsWith('/terrariums.json')) {
        fs.writeFileSync(journalPath, '{"pending":true}\n');
      }
      return fs.promises.lstat(file, opts);
    }
  };
  const resEnoentRace = await measureBackupStorage({ notesDir: root, fsPromises: ioEnoentRace, onAdmittedRegistry: callback });
  expect(resEnoentRace.registry_status).toBe('unavailable');
  expect(callback).toHaveBeenLastCalledWith(null);
  fs.unlinkSync(journalPath);

  const ioJournalFault = {
    ...fs.promises,
    lstat: async (file, opts) => {
      if (String(file).endsWith('.publication-journal')) throw Object.assign(Error('denied'), { code: 'EACCES' });
      return fs.promises.lstat(file, opts);
    }
  };
  const resFault = await measureBackupStorage({ notesDir: root, fsPromises: ioJournalFault, onAdmittedRegistry: callback });
  expect(resFault.registry_status).toBe('unavailable');
});

test('marks later camera root partial after notes scan truncates on maxDepth', async () => {
  put('orchid/photos/a/b/c/deep.jpg', 'img');
  const camDir = fs.mkdtempSync(path.join('/tmp', 'bw-c11-depth-cam-'));
  try {
    fs.writeFileSync(path.join(camDir, 'frame-1.jpg'), 'aaaa');
    fs.writeFileSync(path.join(camDir, 'frame-2.jpg'), 'bbbb');
    const result = await measureBackupStorage(options({
      timelapseDir: camDir,
      limits: { maxDepth: 2 }
    }));
    expect(result.truncated).toBe(true);
    expect(getCategory(result, 'media_raw_camera')).toMatchObject({
      status: 'partial',
      reason: 'scan_limit_reached'
    });
  } finally {
    fs.rmSync(camDir, { recursive: true, force: true });
  }
});

test('rejects symlink ancestors and overlapping roots', async () => {
  fs.mkdirSync(path.join(root, 'real'));
  fs.symlinkSync(path.join(root, 'real'), path.join(root, 'link'));
  const link = path.join(root, 'link');
  const result = await measureBackupStorage(options({ notesDir: link, timelapseDir: link,
    sensorAuthorityConfig: { dbPath: path.join(link, 'db') } }));
  expect(getCategory(result, 'care_records').status).toBe('unavailable');
  expect(getCategory(result, 'media_raw_camera').status).toBe('unavailable');
  expect(getCategory(result, 'database_files').status).toBe('unavailable');
  for (const dir of [root, path.join(root, 'real')]) {
    const overlap = await measureBackupStorage(options({ timelapseDir: dir }));
    expect(getCategory(overlap, 'media_raw_camera').reason).toBe('overlapping_source_roots');
  }
});

test('health handler denies without authorization and degrades registry failures', async () => {
  expect(getBackupExportOptions(null).terrariums).toEqual([]);
  const response = () => ({ setHeader: jest.fn(), status: jest.fn().mockReturnThis(),
    json: jest.fn().mockReturnThis(), on: jest.fn(), off: jest.fn() });
  const req = { query: { include_health: '1' } };
  const loadRegistry = jest.fn(() => { throw Error(); });
  const backupHealth = { getHealth: jest.fn(async () => ({ state: 'ready' })) };
  const base = { loadRegistry, backupHealth, dateFactory: () => new Date(0) };
  let res = response();
  await createBackupExportOptionsHandler(base)(req, res, jest.fn());
  expect(res.status).toHaveBeenCalledWith(403);
  expect(loadRegistry).not.toHaveBeenCalled();
  for (const decision of [null, { ok: false }, { ok: false, status: 401, error: 'denied', code: 'NO' }]) {
    res = response();
    await createBackupExportOptionsHandler({ ...base, authorizeBackupHealth: async () => decision })(req, res, jest.fn());
    expect(res.status).toHaveBeenCalledWith(decision?.status || 403);
  }
  res = response();
  await createBackupExportOptionsHandler({ ...base, authorizeBackupHealth: async () => ({ ok: true }) })(req, res, jest.fn());
  expect(res.json.mock.calls[0][0].health.state).toBe('ready');
  expect(backupHealth.getHealth).toHaveBeenCalled();
});

test('health handler handles validation, missing service, legacy and disconnect paths', async () => {
  const makeRes = () => ({ setHeader: jest.fn(), status: jest.fn().mockReturnThis(),
    json: jest.fn(), on: jest.fn(), off: jest.fn() });
  const base = { loadRegistry: () => ({}), dateFactory: () => new Date(0),
    authorizeBackupHealth: async () => ({ ok: true }) };
  let res = makeRes();
  await createBackupExportOptionsHandler(base)({ query: { include_health: '0' } }, res, jest.fn());
  expect(res.status).toHaveBeenCalledWith(400);
  res = makeRes();
  await createBackupExportOptionsHandler(base)({ query: { include_health: '1' } }, res, jest.fn());
  expect(res.status).toHaveBeenCalledWith(503);
  res = makeRes();
  await createBackupExportOptionsHandler(base)({ query: {} }, res, jest.fn());
  expect(res.json).toHaveBeenCalled();
  res = makeRes();
  res.headersSent = true;
  res.on.mockImplementation((event, callback) => callback());
  const backupHealth = { getHealth: jest.fn(async ({ signal }) => { expect(signal.aborted).toBe(true); return {}; }) };
  await createBackupExportOptionsHandler({ ...base, backupHealth })({ query: { include_health: '1' } }, res, jest.fn());
  expect(res.json).not.toHaveBeenCalled();
  const next = jest.fn();
  await createBackupExportOptionsHandler({ ...base, loadRegistry: () => { throw Error('bad'); } })({ query: {} }, makeRes(), next);
  expect(next).toHaveBeenCalled();
});

test('independent camera frames and registry validation failures', async () => {
  put('notes/orchid/config.json');
  put('frames/a.jpg');
  put('frames/video.mp4');
  fs.symlinkSync(root, path.join(root, 'frames/loop'));
  const result = await measureBackupStorage(options({ notesDir: path.join(root, 'notes'), timelapseDir: path.join(root, 'frames') }));
  expect(getCategory(result, 'media_raw_camera')).toMatchObject({ file_count: 1, status: 'partial', omitted_entries: 1 });
  for (const registry of [null, {}, { terrariums: [null] }, { terrariums: [{ id: '../x' }] }]) {
    expect((await measureBackupStorage(options({ loadRegistry: () => registry }))).registry_status).toBe('unavailable');
  }
  const callback = jest.fn();
  expect((await measureBackupStorage({ notesDir: path.join(root, 'missing'), onAdmittedRegistry: callback })).registry_status).toBe('empty');
  expect(callback).toHaveBeenCalledWith({ default_terrarium: null, terrariums: [] });
});

test('database missing directory distinguishes disabled and enabled', async () => {
  const dbPath = path.join(root, 'missing', 'db');
  for (const enabled of [true, false]) {
    const result = await measureBackupStorage(options({ sensorAuthorityConfig: { enabled, dbPath } }));
    expect(getCategory(result, 'database_files').reason).toBe(enabled ? 'database_missing' : 'sensor_authority_disabled');
  }
});

test('pin and registry failures remain bounded and close descriptors', async () => {
  put('terrariums.json', '{}');
  let io = { ...fs.promises, realpath: async () => { throw Error('failed'); } };
  expect(getCategory(await measureBackupStorage(options({ fsPromises: io })), 'care_records').status).toBe('unavailable');
  io = { ...fs.promises, open: async (file, flags) => {
    const handle = await fs.promises.open(file, flags);
    if (!file.endsWith('/terrariums.json')) return handle;
    return { fd: handle.fd, close: () => handle.close(),
      stat: async () => ({ isFile: () => false, size: 0n }) };
  } };
  expect((await measureBackupStorage({ notesDir: root, fsPromises: io })).registry_status).toBe('unavailable');
  io = { ...fs.promises, open: async (file, flags) => {
    const handle = await fs.promises.open(file, flags);
    if (!file.endsWith('/terrariums.json')) return handle;
    return { fd: handle.fd, close: () => handle.close(),
      stat: async () => ({ isFile: () => true, size: 0n }),
      read: async buffer => { buffer.fill(120); return { bytesRead: buffer.length }; } };
  } };
  expect((await measureBackupStorage({ notesDir: root, fsPromises: io })).registry_status).toBe('unavailable');
});

test('camera can scan independently of a missing notes root', async () => {
  put('frames/a.jpeg');
  const result = await measureBackupStorage(options({
    notesDir: path.join(root, 'missing'), timelapseDir: path.join(root, 'frames')
  }));
  expect(getCategory(result, 'media_raw_camera').logical_bytes).toBe('3');
});

test.each([
  [{}, true, false, false], [{ include_health: '1' }, true, true, false],
  [{ include_health: '1', include_camera_status: '1' }, true, true, true],
  [{ include_health: true }, false, false, false], [{ include_health: '0' }, false, false, false], [{ include_health: '' }, false, false, false],
  [{ include_health: ['1', '1'] }, false, false, false], [{ include_camera_status: '1' }, false, false, false],
  [{ include_health: '1', include_camera_status: 'true' }, false, false, false]
])('query validation %#', (query, ok, health, camera) => {
  const result = parseBackupExportOptionsQuery(query);
  expect(result.ok).toBe(ok);
  if (ok) expect(result).toMatchObject({ includeHealth: health, includeCameraStatus: camera });
  else expect(result).toMatchObject({ status: 400, code: 'BACKUP_HEALTH_QUERY_INVALID' });
});
