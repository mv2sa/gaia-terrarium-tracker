'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const request = require('supertest');
const { mountOverviewTimelineRoutes } = require('../lib/route-wiring/overview-timeline-routes');
const { createOverviewTimelineCameras } = require('../lib/overview-timeline-cameras');
const { createMediaOriginals } = require('../lib/media-originals');
const { createRoutesBackupFixtures } = require('./routes-backup-demo-fixtures');
const { buildRouteWiringDeps } = require('../lib/server-wiring/route-wiring-deps');

describe('EX03 composition security remediation', () => {
  let root, mounted, deps, raw;
  const jpeg = Buffer.from([255, 216, 255, 217]);
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'ex03-remediation-'));
    for (const directory of ['notes/one/photos', 'notes/two/photos', 'demo', 'camera', 'public', 'scratch']) {
      fs.mkdirSync(path.join(root, directory), { recursive: true });
    }
    raw = { terrariums: [{ id: 'one', name: 'One', camera_prefix: 'one', has_camera: false, has_sensors: false },
      { id: 'two', name: 'Two', camera_prefix: 'two', has_camera: true, has_sensors: false }] };
    deps = { core: { fs, path, os: { tmpdir: () => path.join(root, 'scratch') }, crypto, spawn() { throw new Error('No worker'); } },
      paths: { NOTES_DIR: path.join(root, 'notes'), DEMO_NOTES_DIR: path.join(root, 'demo'),
        TIMELAPSE_DIR: path.join(root, 'camera'), PUBLIC_DIR: path.join(root, 'public'), STAGING_DIR: path.join(root, 'staging') },
      constants: { INSTALLATION_TIMEZONE: 'UTC' }, restoreBlocked: () => false,
      auth: { localAuthEnabled: () => false }, infrastructure: {},
      registry: { loadRegistry: () => raw, isReferenceZone: row => row.role === 'reference',
        getTerrariumPaths: id => ({ terrariumId: id, photosDir: path.join(root, 'notes', id, 'photos'),
          observationsDir: path.join(root, 'notes', id, 'observations'), baselineJsonFile: path.join(root, 'notes', id, 'baseline.json') }) },
      services: { careService: { sanitizeEnvironmentTargets: () => ({}) } } };
    deps.persistentRoots = Object.values(deps.paths);
  });
  afterEach(async () => {
    await mounted?.close(); mounted = null;
    fs.rmSync(root, { recursive: true, force: true });
    jest.restoreAllMocks();
  });
  function mount() { mounted = mountOverviewTimelineRoutes(deps, () => {}); return mounted; }
  function writeFrame(date, name) {
    const directory = path.join(deps.paths.TIMELAPSE_DIR, date.replaceAll('-', '/'));
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, name), jpeg);
    return directory;
  }

  test.each(['notes', 'demo', 'cameras', 'public/generated', 'resident-profile-authority', 'sensor-authority',
    'evergreen-installation-state', 'backup-export-staging', 'backup-restore-staging'])('allocation under %s is rejected before any write', async name => {
    const authority = path.join(root, name), scratch = path.join(authority, 'scratch');
    fs.mkdirSync(scratch, { recursive: true });
    deps.persistentRoots.push(authority);
    deps.core.os.tmpdir = () => scratch;
    const allocate = jest.spyOn(fs, 'mkdtempSync');
    const mkdir = jest.spyOn(fs, 'mkdirSync');
    const result = mount();
    expect(result.cacheRoot).toBeUndefined();
    expect(allocate).not.toHaveBeenCalled(); expect(mkdir).not.toHaveBeenCalled();
    expect(fs.readdirSync(scratch)).toEqual([]);
    expect((await result.close()).status).toBe(200);
  });

  test('allocation namespace and missing descendant aliases are checked before mkdtemp', () => {
    const scratch = path.join(root, 'scratch');
    fs.symlinkSync(scratch, path.join(root, 'alias'));
    deps.persistentRoots.push(path.join(root, 'alias/gaia-overview-timeline-reserved/missing/state'));
    const allocate = jest.spyOn(fs, 'mkdtempSync');
    expect(mount().cacheRoot).toBeUndefined();
    expect(allocate).not.toHaveBeenCalled();
    expect(fs.readdirSync(scratch)).toEqual([]);
  });

  test('missing persistent inventory or unreadable canonical root allocates nothing; missing coordinator blocks reads', () => {
    deps.persistentRoots = undefined; deps.restoreBlocked = undefined;
    const allocate = jest.spyOn(fs, 'mkdtempSync');
    expect(mount().cacheRoot).toBeUndefined();
    expect(() => mounted.scopes.request({}, true)).toThrow();
    deps.persistentRoots = [path.join(root, 'unreadable')];
    deps.core.fs = { ...fs, realpathSync(file) {
      if (file.endsWith('unreadable')) throw Object.assign(new Error('denied'), { code: 'EACCES' });
      return fs.realpathSync(file);
    } };
    expect(mount().cacheRoot).toBeUndefined();
    expect(allocate).not.toHaveBeenCalled();
  });

  test('cleanup rechecks directory entry after pinned unlink, leaving a late replacement untouched', async () => {
    const io = { ...fs }; deps.core.fs = io;
    const result = mount(), directory = path.join(result.cacheRoot, 'thumbnails');
    const name = `.thumbnail-${'a'.repeat(32)}.tmp`;
    fs.writeFileSync(path.join(directory, name), 'owned', { mode: 0o600 });
    io.unlinkSync = file => {
      fs.unlinkSync(file);
      fs.renameSync(directory, `${directory}-saved`);
      fs.mkdirSync(directory, { mode: 0o700 });
      fs.writeFileSync(path.join(directory, name), 'foreign', { mode: 0o600 });
    };
    expect((await result.close()).status).toBe(503);
    expect(fs.readFileSync(path.join(directory, name), 'utf8')).toBe('foreign');
  });

  test('cleanup pins and checks outer root again after initial pathname check', async () => {
    const io = { ...fs }; deps.core.fs = io;
    const result = mount();
    let changed = false;
    io.openSync = (file, ...args) => {
      if (!changed && file.endsWith(path.basename(result.cacheRoot))) {
        changed = true; fs.renameSync(result.cacheRoot, `${result.cacheRoot}-saved`);
        fs.mkdirSync(result.cacheRoot); fs.writeFileSync(path.join(result.cacheRoot, 'sentinel'), 'foreign');
      }
      return fs.openSync(file, ...args);
    };
    expect((await result.close()).status).toBe(503);
    expect(fs.readFileSync(path.join(result.cacheRoot, 'sentinel'), 'utf8')).toBe('foreign');
  });

  test('composition root inventory includes configured and dormant default authority/staging aliases', () => {
    const previous = { ...process.env };
    try {
      Object.assign(process.env, { SENSOR_AUTHORITY_DIR: path.join(root, 'configured-sensor'),
        EVERGREEN_INSTALLATION_STATE_DIR: path.join(root, 'configured-install'),
        BACKUP_EXPORT_STAGING_DIR: path.join(root, 'configured-export'), BACKUP_RESTORE_STAGING_DIR: path.join(root, 'configured-restore') });
      const result = buildRouteWiringDeps({ rootDir: root, runtimeConstants: { ...deps.paths,
        RESIDENT_PROFILE_AUTHORITY_DIR: path.join(root, 'configured-profile'), LEGACY_TIMELAPSE_DIRS: [path.join(root, 'host-camera')] },
        machineAuthority: { config: { authorityDir: path.join(root, 'active-sensor') } }, mediaSensorsGroup: {}, careBaselineConfigGroup: {} });
      for (const name of ['configured-profile', 'active-sensor', 'configured-sensor', 'configured-install', 'configured-export',
        'configured-restore', 'resident-profile-authority', 'sensor-authority', 'evergreen-installation-state', 'backup-export-staging',
        'backup-restore-staging', 'terrarium-demo-notes', 'public', 'data/timelapse', 'host-camera']) {
        expect(result.persistentRoots).toContain(path.join(root, name));
      }
    } finally { process.env = previous; }
  });

  test.each(['symlink', 'directory'])('close leaves foreign matching files untouched after thumbnail subtree %s replacement', async kind => {
    const result = mount(), directory = path.join(result.cacheRoot, 'thumbnails');
    const foreign = path.join(root, 'foreign'); fs.mkdirSync(foreign, { mode: 0o700 });
    const filename = `camera-upload-jpeg-thumb-v1-pillow1230-${'a'.repeat(64)}-${'b'.repeat(64)}.jpg`;
    fs.writeFileSync(path.join(foreign, filename), 'foreign bytes', { mode: 0o600 });
    fs.renameSync(directory, path.join(result.cacheRoot, 'saved-thumbnails'));
    if (kind === 'symlink') fs.symlinkSync(foreign, directory);
    else fs.renameSync(foreign, directory);
    expect((await result.close()).status).toBe(503);
    expect(fs.readFileSync(path.join(kind === 'symlink' ? foreign : directory, filename), 'utf8')).toBe('foreign bytes');
  });

  function cameras(fakeFs = fs) {
    return createOverviewTimelineCameras({ fs: fakeFs, path, root: deps.paths.TIMELAPSE_DIR,
      scope: { current: () => ({ raw, demo: false }) }, originals: createMediaOriginals({ fs, path }) });
  }
  function enormousOldHistory() {
    const old = writeFrame('2025-01-01', 'one_20250101120000.jpg');
    let oldEntries = 0;
    const close = jest.fn();
    const opendir = jest.fn((directory, options) => {
      if (directory === old) return {
        readSync() {
          if (oldEntries >= 100100) return null;
          return { name: `irrelevant-${oldEntries++}`, isSymbolicLink: () => false };
        },
        closeSync: close
      };
      return fs.opendirSync(directory, options);
    });
    const io = { ...fs, opendirSync: opendir, lstatSync(file) {
      if (path.dirname(file) === old && /^irrelevant-\d+$/.test(path.basename(file))) {
        return { isFile: () => true, isDirectory: () => false, isSymbolicLink: () => false };
      }
      return fs.lstatSync(file);
    } };
    return { fs: io, opendir, close, old, count: () => oldEntries };
  }

  test('newest-first resolution stops before huge old history, uses canonical timestamp rather than copied mtime', async () => {
    const recent = writeFrame('2026-09-07', 'one_20260907120000.jpg');
    writeFrame('2026-09-07', 'one_20260907130000.jpg');
    writeFrame('2026-09-07', 'two_20260907140000.jpg');
    fs.utimesSync(path.join(recent, 'one_20260907120000.jpg'), new Date(), new Date(Date.now() + 100000));
    const history = enormousOldHistory();
    const result = await cameras(history.fs).latest({}, ['one', 'two']);
    expect(result.one).toMatchObject({ status: 'available', filename: 'one_20260907130000.jpg' });
    expect(result.two.status).toBe('available');
    expect(history.count()).toBe(0);
    expect(history.opendir.mock.calls.map(call => call[0])).not.toContain(history.old);
    expect(history.close).not.toHaveBeenCalled();
  });

  test('budget exhaustion preserves resolved owner and marks only unresolved owner unavailable', async () => {
    writeFrame('2026-09-07', 'one_20260907120000.jpg');
    const history = enormousOldHistory();
    const result = await cameras(history.fs).latest({}, ['one', 'two']);
    expect(result.one.status).toBe('available');
    expect(result.two.status).toBe('unavailable');
    expect(history.count()).toBeGreaterThan(99000);
    expect(history.count()).toBeLessThanOrEqual(100001);
    expect(history.close).toHaveBeenCalledTimes(1);
  });

  test('retained camera prefix with has_camera=false remains available in composed overview', async () => {
    writeFrame('2026-09-07', 'one_20260907120000.jpg');
    const result = mount();
    const scope = result.scopes.request({}, true);
    const overview = await result.overview.list(scope);
    expect(overview.status).toBe(200);
    expect(overview.body.items.find(row => row.terrarium.id === 'one').camera.status).toBe('available');
  });
});

describe('restore coordinator mutation fence', () => {
  const fixture = createRoutesBackupFixtures('temp_ex03_remediation_restore');
  let mounted;
  beforeEach(() => fixture.resetFixtures());
  afterEach(async () => { await mounted?.close(); mounted = null; fixture.cleanTestDir(); });
  function models(router) {
    const { notesDir, testDir } = fixture;
    const deps = { core: { fs, path, os, crypto }, paths: { NOTES_DIR: notesDir, DEMO_NOTES_DIR: path.join(testDir, 'demo'),
      TIMELAPSE_DIR: path.join(testDir, 'camera'), PUBLIC_DIR: path.join(testDir, 'public'), STAGING_DIR: path.join(testDir, 'stage') },
      constants: {}, registry: { loadRegistry: fixture.loadRegistry, isReferenceZone: () => false,
        getTerrariumPaths: id => ({ terrariumId: id, photosDir: path.join(notesDir, id, 'photos') }) },
      services: { careService: { sanitizeEnvironmentTargets: () => ({}) } }, infrastructure: {}, auth: { localAuthEnabled: () => false },
      persistentRoots: [testDir], restoreBlocked: router.restoreBlocked };
    mounted = mountOverviewTimelineRoutes(deps, () => {});
    router.onRestoreMutation = () => mounted.scopes.revokeAll();
    return mounted;
  }
  function capture(model) {
    const scope = model.scopes.request({ query: { terrarium: 'primary' } });
    const source = createMediaOriginals({ fs, path }).open({ root: path.join(fixture.notesDir, 'primary/photos'), relativePath: 'keeper.jpg', lazy: true });
    source.close();
    return { scope, reference: model.references.issue(scope, { kind: 'upload', relativePath: 'keeper.jpg', identity: source.identity }) };
  }
  async function archive() {
    return fixture.archiveFor({ terrariums: fixture.loadRegistry().terrariums.filter(row => row.id === 'primary'),
      files: [{ path: 'notes/primary/config.json', buffer: Buffer.from('{"restored":true}') },
        { path: 'notes/primary/second.json', buffer: Buffer.from('{"second":true}') }] });
  }

  test.each(['legacy', 'durable'])('%s apply preflight keeps captured refs, mutation boundary revokes before partial 500', async kind => {
    let model, captured, atBoundary = false, writes = 0;
    const { router, client } = fixture.mountedBackup({ writeFileAtomic(file, content) {
      expect(atBoundary).toBe(true);
      expect(model.scopes.validate(captured.scope)).toBe(false);
      // The first callback can write a staging file. Fail on the next write
      // so both legacy and staged restores have published the first file.
      if (++writes === 2) throw new Error('Synthetic failure after first real data write');
      fixture.writeFileAtomic(file, content);
    } });
    model = models(router); captured = capture(model);
    const fleet = model.scopes.request({}, true);
    const page = await model.overview.list(fleet, { limit: 1 });
    expect(page.status).toBe(200); expect(page.body.next_cursor).toBeTruthy();
    const input = await archive();
    const preview = await client.post('/api/backup/restore/dry-run').send({ archiveBase64: input.buffer.toString('base64') });
    expect(preview.status).toBe(200);
    expect(model.scopes.validate(captured.scope)).toBe(true);
    model.references.open(captured.scope, captured.reference.id).close();
    const rejected = await client.post('/api/backup/restore/apply').send({ archiveBase64: input.buffer.toString('base64'), mode: 'invalid' });
    expect(rejected.status).toBe(400); expect(model.scopes.validate(captured.scope)).toBe(true);
    const conflict = await client.post('/api/backup/restore/apply').send({ archiveBase64: input.buffer.toString('base64'), mode: 'additive' });
    expect(conflict.status).toBe(409); expect(conflict.body.code).toBe('RESTORE_CONFLICT');
    expect(atBoundary).toBe(false);
    expect((await model.overview.list(fleet, { limit: 1, cursor: page.body.next_cursor })).status).toBe(200);
    model.references.open(captured.scope, captured.reference.id).close();
    router.onRestoreMutation = () => { atBoundary = true; model.scopes.revokeAll(); };
    let response;
    if (kind === 'legacy') response = await client.post('/api/backup/restore/apply').send({ archiveBase64: input.buffer.toString('base64'), mode: 'overwrite' });
    else {
      const upload = await client.post('/api/backup/restore/jobs').attach('archive', input.buffer, 'archive.zip');
      expect(upload.status).toBe(201);
      expect((await client.post(`/api/backup/restore/jobs/${upload.body.id}/preview`).send({})).status).toBe(200);
      response = await client.post(`/api/backup/restore/jobs/${upload.body.id}/apply`).send({ sha256: upload.body.sha256, mode: 'overwrite' });
    }
    expect(response.status).toBe(500); expect(atBoundary).toBe(true);
    expect(writes).toBe(2);
    expect(fs.readFileSync(path.join(fixture.notesDir, 'primary/config.json'), 'utf8')).toBe('{"restored":true}');
    expect(fs.existsSync(path.join(fixture.notesDir, 'primary/second.json'))).toBe(false);
    expect(model.scopes.validate(captured.scope)).toBe(false);
    expect((await model.overview.list(fleet, { limit: 1, cursor: page.body.next_cursor })).status).not.toBe(200);
    expect(() => model.references.open(captured.scope, captured.reference.id)).toThrow();
    if (kind === 'durable') expect(router.restoreBlocked()).toBe(true);
    else expect(router.restoreBlocked()).toBe(false);
  });

  test('legacy active, durable interrupted and unreadable coordinator states fail closed without revoking nonmutating scopes', () => {
    let denied = false;
    const { router } = fixture.mountedBackup({ fs: { ...fs, lstatSync(file) {
      if (denied && file.endsWith('restore.lock')) throw Object.assign(new Error('denied'), { code: 'EACCES' });
      return fs.lstatSync(file);
    } } });
    const model = models(router), captured = capture(model);
    router.restoreLockState.activeJobId = 'legacy-active';
    expect(model.scopes.validate(captured.scope)).toBe(false);
    router.restoreLockState.activeJobId = null;
    expect(model.scopes.validate(captured.scope)).toBe(true);
    router.restoreJobs.set('interrupted', { status: 'interrupted' });
    expect(model.scopes.validate(captured.scope)).toBe(false);
    router.restoreJobs.clear(); denied = true;
    expect(model.scopes.validate(captured.scope)).toBe(false);
  });
});

describe('composed logout revocation independent of cookie rejection', () => {
  test('captured demo scope and original reference are revoked by the actual logout mount', async () => {
    jest.resetModules();
    const previous = { ...process.env }, root = fs.mkdtempSync(path.join(os.tmpdir(), 'ex03-logout-'));
    let app;
    try {
      for (const name of ['notes', 'demo', 'camera', 'public']) fs.mkdirSync(path.join(root, name));
      fs.writeFileSync(path.join(root, 'notes/terrariums.json'), JSON.stringify({ terrariums: [{ id: 'real', name: 'Real', has_camera: false, has_sensors: false }] }));
      Object.assign(process.env, { NOTES_DIR: path.join(root, 'notes'), DEMO_NOTES_DIR: path.join(root, 'demo'),
        TIMELAPSE_DIR: path.join(root, 'camera'), PUBLIC_DIR: path.join(root, 'public'), LOCAL_AUTH_ENABLED: '1', TERRARIUM_HELPERS_ONLY: '1' });
      app = require('../server');
      await request(app).get('/api/auth/status');
      const setupToken = fs.readFileSync(path.join(root, 'notes/setup-token.txt'), 'utf8').trim();
      const login = await request(app).post('/api/auth/setup').send({ setupToken, username: 'Owner', email: 'owner@example.com', password: 'long-enough-password', confirmPassword: 'long-enough-password' });
      const cookie = login.headers['set-cookie'][0];
      expect((await request(app).post('/api/demo/provision').set('Cookie', cookie).send({ anchorDate: '2026-09-07' })).status).toBe(201);
      const registry = await request(app).get('/api/terrariums').set('Cookie', cookie);
      expect(registry.status).toBe(200);
      expect(registry.body.scope).toBe('demo');
      expect(registry.body.terrariums.map(row => row.id)).toEqual(['demo-arcadia']);
      expect(registry.body.default_terrarium).toBe('demo-arcadia');
      const model = app.locals.overviewTimeline;
      let captured;
      const issue = model.references.issue;
      const spy = jest.spyOn(model.references, 'issue').mockImplementation((scope, reference) => {
        const result = issue(scope, reference); captured = { scope, id: result.id }; return result;
      });
      expect((await request(app).get('/api/overview').set('Cookie', cookie)).status).toBe(200);
      expect(captured).toBeDefined();
      expect(model.scopes.validate(captured.scope)).toBe(true);
      model.references.open(captured.scope, captured.id).close();
      expect((await request(app).post('/api/auth/logout').set('Cookie', cookie)).status).toBe(200);
      expect(model.scopes.validate(captured.scope)).toBe(false);
      expect(() => model.references.open(captured.scope, captured.id)).toThrow();
      spy.mockRestore();
    } finally { await app?.locals.overviewTimeline?.close(); fs.rmSync(root, { recursive: true, force: true }); process.env = previous; }
  }, 20000);
});
