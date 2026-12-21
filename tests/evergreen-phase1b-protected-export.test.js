'use strict';

const express = require('express');
const fs = require('fs');
const os = require('os');
const path = require('path');
const request = require('supertest');
const { createZipStream, listZipEntries, readZipEntryBuffer } = require('../lib/archive-helper');
const { contextEpoch } = require('../lib/occupancy-authority');
const { withFileMutationLock } = require('../lib/fs-mutation-lock');
const { createResidentProfileRouter } = require('../routes/resident-profile');
const { createResidentProfileAuthorityService } = require('../lib/services/resident-profile-authority');
const { createResidentReferenceMediaService } = require('../lib/services/resident-reference-media');
const { createProtectedResidentExportService } = require('../lib/services/protected-resident-export');
const {
  buildProtectedResidentManifest,
  protectedManifestBytes,
  sha256,
  validateProtectedResidentManifest
} = require('../lib/protected-resident-manifest');
const { assertResidentProfileAuthorityLayout } = require('../lib/resident-profile-config');
const { effectiveResidentProfileIsolationRoots } = require('../lib/resident-profile-config');
const { createRoutesBackupFixtures } = require('./routes-backup-demo-fixtures');

const SOURCE_EPOCH = 'a'.repeat(64);
const GOLDEN_MANIFEST = '{"archive_scope":"protected_resident_profile","exclusions":["auth","account-attribution","care-profiles","pending-candidates","observations","external-camera-frames"],"files":[{"category":"resident_history","path":"protected/resident-history.json","sha256":"1111111111111111111111111111111111111111111111111111111111111111","size":1},{"category":"resident_profile","path":"protected/resident-profile.json","sha256":"2222222222222222222222222222222222222222222222222222222222222222","size":2},{"category":"derived_index","path":"protected/chronology.md","sha256":"3333333333333333333333333333333333333333333333333333333333333333","size":3}],"format":"terrarium-tracker-backup","generated_at":"2026-08-14T12:00:00.000Z","omissions":[],"subject":{"resident_id":"fern","source_context_epoch":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","terrarium_id":"forest-1"},"version":2}\n';
const BASE_FILES = [
  { path: 'protected/resident-history.json', category: 'resident_history', size: 1, sha256: '1'.repeat(64) },
  { path: 'protected/resident-profile.json', category: 'resident_profile', size: 2, sha256: '2'.repeat(64) },
  { path: 'protected/chronology.md', category: 'derived_index', size: 3, sha256: '3'.repeat(64) }
];

function manifest(overrides = {}) {
  return buildProtectedResidentManifest({
    generatedAt: '2026-08-14T12:00:00.000Z',
    terrariumId: 'forest-1',
    residentId: 'fern',
    sourceContextEpoch: SOURCE_EPOCH,
    files: BASE_FILES,
    ...overrides
  });
}

function authority() {
  const value = {
    schema_version: 2,
    installation_timezone: 'UTC',
    provenance: { source: 'test' },
    residents: [{
      id: 'fern', name: 'Fern', species: 'Abronia graminea', active: false,
      arrival_date: '2020-01-01', departure_date: '2024-01-01', archive_reason: 'rehomed',
      photo: 'residents/fern/profile.jpg', reference_photos: {}
    }],
    primary_resident_id: null,
    periods: [{
      resident_id: 'fern', start_at: '2020-01-01T00:00:00.000Z', end_at: '2024-01-02T00:00:00.000Z',
      arrival_date: '2020-01-01', departure_date: '2024-01-01', archive_reason: 'rehomed',
      recognition_namespace: 'occ-12345678', primary: true
    }]
  };
  value.context_epoch = contextEpoch(value);
  return value;
}

function tempFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ev02-phase1b-'));
  const notesRoot = path.join(root, 'notes');
  const terrariumDir = path.join(notesRoot, 'forest-1');
  const residentsDir = path.join(terrariumDir, 'residents');
  const profileRoot = path.join(root, 'profiles');
  fs.mkdirSync(path.join(residentsDir, 'fern'), { recursive: true });
  const current = authority();
  const tPaths = {
    notesDir: terrariumDir,
    residentsDir,
    baselineJsonFile: path.join(terrariumDir, 'enclosure_baseline.json')
  };
  const loadAuthority = jest.fn(() => current);
  const profileService = createResidentProfileAuthorityService({
    profileRoot,
    notesDir: notesRoot,
    loadAuthority,
    tPathsFor: () => tPaths,
    withBaselineMutationLock: (_lock, callback) => callback()
  });
  const mediaService = createResidentReferenceMediaService({ loadAuthority, tPathsFor: () => tPaths });
  return { current, loadAuthority, mediaService, notesRoot, profileRoot, profileService, residentsDir, root, tPaths };
}

describe('EV-02 protected v2 manifest', () => {
  test('builds deterministic canonical exact manifests and validates ZIP closure', () => {
    const media = { path: 'protected/media/profile.jpg', category: 'resident_media', size: 4,
      sha256: '4'.repeat(64), media_id: 'resident-reference:profile' };
    const value = manifest({ files: [media, ...BASE_FILES], omissions: [{ media_id: 'resident-reference:head' }] });
    expect(value.files.map(file => file.category)).toEqual(['resident_history', 'resident_profile', 'derived_index', 'resident_media']);
    expect(protectedManifestBytes(value)).toEqual(protectedManifestBytes(JSON.parse(JSON.stringify(value))));
    expect(validateProtectedResidentManifest(value, ['backup-manifest.json', ...value.files.map(file => file.path)]))
      .toEqual({ valid: true, value });
    expect(sha256(Buffer.from('x'))).toMatch(/^[a-f0-9]{64}$/);
  });

  test('matches the frozen no-media wire fixture exactly', () => {
    expect(protectedManifestBytes(manifest()).toString()).toBe(GOLDEN_MANIFEST);
  });

  test.each([
    [value => ({ ...value, extra: true }), 'PROTECTED_MANIFEST_INVALID'],
    [value => ({ ...value, generated_at: '2026-08-14T12:00:00Z' }), 'PROTECTED_GENERATED_AT_INVALID'],
    [value => ({ ...value, subject: { ...value.subject, terrarium_id: '../bad' } }), 'PROTECTED_SUBJECT_INVALID'],
    [value => ({ ...value, exclusions: [...value.exclusions].reverse() }), 'PROTECTED_EXCLUSIONS_INVALID'],
    [value => ({ ...value, omissions: [{ media_id: 'bad', reason: 'selected-media-missing' }] }), 'PROTECTED_OMISSION_INVALID'],
    [value => ({ ...value, files: 'bad' }), 'PROTECTED_FILES_INVALID'],
    [value => ({ ...value, files: value.files.map((file, index) => index ? file : { ...file, size: -1 }) }), 'PROTECTED_FILE_INVALID'],
    [value => ({ ...value, files: value.files.map((file, index) => index ? file : { ...file, category: 'wrong' }) }), 'PROTECTED_CATEGORY_INVALID'],
    [value => ({ ...value, files: value.files.slice(1) }), 'PROTECTED_REQUIRED_FILE_MISSING']
  ])('rejects invalid manifest %#', (mutate, error) => {
    expect(validateProtectedResidentManifest(mutate(manifest())).error).toBe(error);
  });

  test('rejects duplicate/media conflicts and exact payload closure failures', () => {
    const media = { path: 'protected/media/profile.jpg', category: 'resident_media', size: 4,
      sha256: '4'.repeat(64), media_id: 'resident-reference:profile' };
    expect(validateProtectedResidentManifest({ ...manifest(), files: [...BASE_FILES, media, media] }).error).toBe('PROTECTED_FILE_INVALID');
    expect(() => manifest({ files: [...BASE_FILES, media], omissions: [{ media_id: media.media_id }] }))
      .toThrow('PROTECTED_MEDIA_INVALID');
    const value = manifest();
    expect(validateProtectedResidentManifest(value, [])).toEqual({ valid: false, error: 'PROTECTED_PAYLOAD_CLOSURE' });
    expect(validateProtectedResidentManifest(value, ['backup-manifest.json', ...value.files.map(file => file.path), 'extra'])).toEqual({ valid: false, error: 'PROTECTED_PAYLOAD_CLOSURE' });
    expect(validateProtectedResidentManifest(value, ['backup-manifest.json', ...value.files.map(file => file.path), value.files[0].path])).toEqual({ valid: false, error: 'PROTECTED_PAYLOAD_CLOSURE' });
  });
});

describe('EV-02 resident profile routes', () => {
  function client(services = {}) {
    const app = express();
    app.use(express.json());
    app.use(createResidentProfileRouter({
      profileService: {
        get: jest.fn(async () => null), put: jest.fn(async args => ({ revision: 'r', ...args })),
        delete: jest.fn(async () => ({ deleted: true, revision: null })),
        ...services.profileService
      },
      mediaService: { catalogueFor: jest.fn(() => []), ...services.mediaService },
      references: { issue: jest.fn(() => ({ original_url: '/api/media/original', thumbnail_url: '/api/media/thumb' })) },
      resolveScope: () => ({ key: 'real', generation: 1, id: 'forest-1' })
    }));
    return request(app);
  }

  test('requires exact explicit query/body and prevents identity override', async () => {
    const put = jest.fn(async args => args);
    const api = client({ profileService: { put } });
    expect((await api.get('/api/residents/fern/profile')).status).toBe(400);
    expect((await api.get('/api/residents/fern/profile?terrarium=forest-1&extra=x')).status).toBe(400);
    expect((await api.put('/api/residents/fern/profile?terrarium=forest-1').send({})).status).toBe(400);
    expect((await api.put('/api/residents/fern/profile?terrarium=forest-1').send({ context_epoch: SOURCE_EPOCH,
      expected_revision: null, story: '', highlights: [], terrariumId: 'other' })).status).toBe(400);
    const valid = await api.put('/api/residents/fern/profile?terrarium=forest-1').send({
      context_epoch: SOURCE_EPOCH, expected_revision: null, story: '', highlights: []
    });
    expect(valid.status).toBe(200);
    expect(put).toHaveBeenCalledWith(expect.objectContaining({ terrariumId: 'forest-1', residentId: 'fern' }));
  });

  test('returns stable profile/catalogue/delete shapes and sanitized failures', async () => {
    const api = client();
    expect((await api.get('/api/residents/fern/profile?terrarium=forest-1')).body).toEqual({ profile: null });
    expect((await api.get('/api/residents/fern/media-catalogue?terrarium=forest-1')).body).toEqual({ media: [] });
    expect((await api.delete('/api/residents/fern/profile?terrarium=forest-1').send({ context_epoch: SOURCE_EPOCH, expected_revision: null })).body)
      .toEqual({ deleted: true, revision: null });
    const failed = client({ profileService: { get: jest.fn(async () => { throw Object.assign(new Error('/private/path'), { code: 'EIO' }); }) } });
    const response = await failed.get('/api/residents/fern/profile?terrarium=forest-1');
    expect(response.status).toBe(500);
    expect(response.body).toEqual({ code: 'RESIDENT_PROFILE_UNAVAILABLE', error: 'Resident profile is unavailable.' });
    expect(JSON.stringify(response.body)).not.toContain('/private/path');
  });

  test('media catalogue issues scoped resident references without display_url or filesystem paths', async () => {
    const identity = { dev: 1, ino: 2, size: 4, mtimeMs: 3, ctimeMs: 3 };
    const references = { issue: jest.fn((scope, reference) => ({
      original_url: `/api/media/original?terrarium=${scope.id}`,
      thumbnail_url: `/api/media/thumb?terrarium=${scope.id}`
    })) };
    const app = express();
    app.use(express.json());
    app.use(createResidentProfileRouter({
      profileService: {},
      mediaService: { catalogueFor: () => [{ media_id: 'resident-reference:profile', slot: 'profile',
        relativePath: 'residents/fern/profile.jpg', identity }] },
      references,
      resolveScope: () => ({ key: 'real', generation: 1, id: 'forest-1' })
    }));
    const response = await request(app).get('/api/residents/fern/media-catalogue?terrarium=forest-1');
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ media: [{ media_id: 'resident-reference:profile', slot: 'profile',
      original_url: '/api/media/original?terrarium=forest-1', thumbnail_url: '/api/media/thumb?terrarium=forest-1' }] });
    expect(JSON.stringify(response.body)).not.toContain('display_url');
    expect(JSON.stringify(response.body)).not.toContain('/notes');
    expect(references.issue).toHaveBeenCalledWith({ key: 'real', generation: 1, id: 'forest-1' },
      { kind: 'resident_reference', relativePath: 'residents/fern/profile.jpg', identity });
  });

  test('media catalogue propagates adapter failures through the existing error mapping', async () => {
    const app = express();
    app.use(express.json());
    app.use(createResidentProfileRouter({
      profileService: {},
      mediaService: { catalogueFor: () => { throw Object.assign(new Error('private'), { code: 'SOMETHING_ELSE' }); } },
      references: { issue: jest.fn() },
      resolveScope: () => ({ key: 'real', generation: 1, id: 'forest-1' })
    }));
    const response = await request(app).get('/api/residents/fern/media-catalogue?terrarium=forest-1');
    expect(response.status).toBe(500);
    expect(response.body.code).toBe('RESIDENT_PROFILE_UNAVAILABLE');
    expect(JSON.stringify(response.body)).not.toContain('private');
  });

  test('media catalogue fails closed when the reference wiring is missing', async () => {
    const app = express();
    app.use(express.json());
    app.use(createResidentProfileRouter({
      profileService: {},
      mediaService: { catalogueFor: () => [{ media_id: 'resident-reference:profile', slot: 'profile',
        relativePath: 'residents/fern/profile.jpg', identity: { dev: 1, ino: 1, size: 1, mtimeMs: 1, ctimeMs: 1 } }] }
    }));
    const response = await request(app).get('/api/residents/fern/media-catalogue?terrarium=forest-1');
    expect(response.status).toBe(503);
    expect(response.body.code).toBe('MEDIA_CATALOGUE_UNAVAILABLE');
    expect(JSON.stringify(response.body)).not.toContain('relativePath');
  });
});

describe('EV-02 protected export service', () => {
  test.each([false, true])('rejects a profile changed after review before staging any bytes (existing: %s)', async existing => {
    const fixture = tempFixture();
    const subject = { terrariumId: 'forest-1', residentId: 'fern', context_epoch: fixture.current.context_epoch };
    const reviewed = existing ? await fixture.profileService.put({ ...subject, expected_revision: null, story: 'Reviewed' }) : null;
    const expectedRevision = reviewed?.revision ?? null;
    await fixture.profileService.put({ ...subject, expected_revision: expectedRevision, story: 'Changed in another tab' });
    const stageFile = jest.fn();
    const destPath = path.join(fixture.root, 'protected.zip');
    const scratchDir = path.join(fixture.root, 'scratch');
    await expect(createProtectedResidentExportService().createArchive({ ...subject, expectedRevision,
      profileService: fixture.profileService, mediaService: fixture.mediaService, mediaIds: [],
      stageFile, destPath, scratchDir, tmpPath: `${destPath}.tmp`, generatedAt: '2026-08-14T12:00:00.000Z'
    })).rejects.toMatchObject({ code: 'PROFILE_REVISION_CONFLICT' });
    expect(stageFile).not.toHaveBeenCalled();
    expect(fs.existsSync(destPath)).toBe(false);
    expect(fs.existsSync(scratchDir)).toBe(false);
  });

  test('exports immutable selected bytes, omissions, and strict ZIP payload', async () => {
    const fixture = tempFixture();
    const original = Buffer.from([0xff, 0xd8, 0xff, 1, 2, 3]);
    const mediaFile = path.join(fixture.residentsDir, 'fern', 'profile.jpg');
    fs.writeFileSync(mediaFile, original);
    const staging = path.join(fixture.root, 'staging');
    fs.mkdirSync(staging);
    const service = createProtectedResidentExportService();
    const archive = await service.createArchive({
      expectedRevision: null,
      profileService: fixture.profileService,
      mediaService: fixture.mediaService,
      terrariumId: 'forest-1', residentId: 'fern',
      mediaIds: ['resident-reference:profile', 'resident-reference:head'],
      scratchDir: path.join(staging, 'job.d'), tmpPath: path.join(staging, 'job.zip.tmp'),
      destPath: path.join(staging, 'job.zip'), generatedAt: '2026-08-14T12:00:00.000Z',
      onProgress: event => { if (event.phase === 'archiving') fs.writeFileSync(mediaFile, Buffer.from([0xff, 0xd8, 0xff, 9])); }
    });
    expect(archive.subject).toEqual({ terrarium_id: 'forest-1', resident_id: 'fern', source_context_epoch: fixture.current.context_epoch });
    expect(archive.omissions).toEqual([{ media_id: 'resident-reference:head', reason: 'selected-media-missing' }]);
    const entries = await listZipEntries(archive.path);
    const names = entries.map(entry => entry.name);
    expect(validateProtectedResidentManifest(archive.manifest, names).valid).toBe(true);
    expect(await readZipEntryBuffer(archive.path, 'protected/media/profile.jpg')).toEqual(original);
    for (const file of archive.manifest.files) {
      const bytes = await readZipEntryBuffer(archive.path, file.path);
      expect(bytes.length).toBe(file.size);
      expect(sha256(bytes)).toBe(file.sha256);
    }
    expect(fs.existsSync(path.join(staging, 'job.d'))).toBe(false);
  });

  test('holds the real baseline lock until all selected media are staged', async () => {
    const fixture = tempFixture();
    const mediaFile = path.join(fixture.residentsDir, 'fern', 'profile.jpg');
    fs.writeFileSync(mediaFile, Buffer.from([0xff, 0xd8, 0xff, 1]));
    let entered;
    const enteredPromise = new Promise(resolve => { entered = resolve; });
    const lockedProfileService = createResidentProfileAuthorityService({
      profileRoot: fixture.profileRoot, notesDir: fixture.notesRoot, loadAuthority: fixture.loadAuthority,
      tPathsFor: () => fixture.tPaths
    });
    const staging = path.join(fixture.root, 'lock-staging');
    fs.mkdirSync(staging);
    const promise = createProtectedResidentExportService().createArchive({
      expectedRevision: null,
      profileService: lockedProfileService, mediaService: fixture.mediaService,
      terrariumId: 'forest-1', residentId: 'fern', mediaIds: ['resident-reference:profile'],
      scratchDir: path.join(staging, 'job.d'), tmpPath: path.join(staging, 'job.zip.tmp'), destPath: path.join(staging, 'job.zip'),
      generatedAt: '2026-08-14T12:00:00.000Z',
      onProgress: event => { if (event.phase === 'scanning') entered(); }
    });
    await enteredPromise;
    const competingMutation = jest.fn();
    await expect(withFileMutationLock(`${fixture.tPaths.baselineJsonFile}.mutation-lock`, competingMutation))
      .rejects.toMatchObject({ code: 'FILE_LOCK_BUSY' });
    expect(competingMutation).not.toHaveBeenCalled();
    await promise;
  });

  test('preserves staging failure when descriptor close also fails', async () => {
    const fixture = tempFixture();
    const primary = Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    const opened = { slot: 'profile', descriptor: fs.openSync('/dev/null', 'r'), close: () => { throw new Error('close failed'); } };
    const mediaService = { resolveFrozen: () => opened };
    const staging = path.join(fixture.root, 'close-staging');
    fs.mkdirSync(staging);
    const scratchDir = path.join(staging, 'job.d');
    await expect(createProtectedResidentExportService().createArchive({
      expectedRevision: null,
      profileService: fixture.profileService, mediaService,
      terrariumId: 'forest-1', residentId: 'fern', mediaIds: ['resident-reference:profile'],
      scratchDir, tmpPath: path.join(staging, 'job.zip.tmp'), destPath: path.join(staging, 'job.zip'),
      generatedAt: '2026-08-14T12:00:00.000Z', stageFile: async () => { throw primary; }
    })).rejects.toMatchObject({ code: 'BACKUP_EXPORT_DISK_FULL', cause: expect.objectContaining({ code: 'BACKUP_EXPORT_DISK_FULL' }) });
    expect(fs.existsSync(scratchDir)).toBe(false);
    fs.closeSync(opened.descriptor);
  });

  test('preserves a descriptor close-only failure after successful staging', async () => {
    const fixture = tempFixture();
    const mediaFile = path.join(fixture.residentsDir, 'fern', 'profile.jpg');
    fs.writeFileSync(mediaFile, Buffer.from([0xff, 0xd8, 0xff, 1]));
    const opened = fixture.mediaService.resolve({ terrariumId: 'forest-1', residentId: 'fern', mediaId: 'resident-reference:profile' });
    const originalClose = opened.close;
    opened.close = () => { originalClose(); throw Object.assign(new Error('close only failed'), { code: 'EIO' }); };
    const root = path.join(fixture.root, 'close-only'); fs.mkdirSync(root);
    await expect(createProtectedResidentExportService().createArchive({
      expectedRevision: null,
      profileService: fixture.profileService, mediaService: { resolveFrozen: () => opened },
      terrariumId: 'forest-1', residentId: 'fern', mediaIds: ['resident-reference:profile'],
      scratchDir: path.join(root, 'job.d'), tmpPath: path.join(root, 'job.zip.tmp'), destPath: path.join(root, 'job.zip'),
      generatedAt: '2026-08-14T12:00:00.000Z'
    })).rejects.toMatchObject({ code: 'EIO' });
  });

  test('rejects an in-root symlink substituted for the canonical residents directory', () => {
    const fixture = tempFixture();
    const authLike = path.join(fixture.tPaths.notesDir, 'auth');
    fs.mkdirSync(authLike);
    fs.writeFileSync(path.join(authLike, 'profile.jpg'), Buffer.from([0xff, 0xd8, 0xff, 1]));
    fs.rmSync(fixture.residentsDir, { recursive: true });
    fs.symlinkSync(authLike, fixture.residentsDir);
    expect(fixture.mediaService.resolve({ terrariumId: 'forest-1', residentId: 'fern', mediaId: 'resident-reference:profile' }))
      .toBeNull();
  });

  test('cleans scratch and closes descriptors on ZIP publication failure', async () => {
    const fixture = tempFixture();
    fs.writeFileSync(path.join(fixture.residentsDir, 'fern', 'profile.jpg'), Buffer.from([0xff, 0xd8, 0xff, 1]));
    const staging = path.join(fixture.root, 'staging');
    fs.mkdirSync(staging);
    const service = createProtectedResidentExportService();
    const scratchDir = path.join(staging, 'job.d');
    fs.writeFileSync(path.join(staging, 'job.zip.tmp'), 'occupied');
    await expect(service.createArchive({
      expectedRevision: null,
      profileService: fixture.profileService, mediaService: fixture.mediaService,
      terrariumId: 'forest-1', residentId: 'fern', mediaIds: ['resident-reference:profile'],
      scratchDir, tmpPath: path.join(staging, 'job.zip.tmp'), destPath: path.join(staging, 'job.zip'),
      generatedAt: '2026-08-14T12:00:00.000Z'
    })).rejects.toThrow();
    expect(fs.existsSync(scratchDir)).toBe(false);
  });
});

describe('EV-02 protected export HTTP jobs', () => {
  const fixtures = createRoutesBackupFixtures('temp_routes_ev02_protected_export');
  afterAll(() => fixtures.cleanTestDir());
  beforeEach(() => fixtures.resetFixtures());

  function protectedGroup() {
    return { profileService: {}, mediaService: {}, exportService: {} };
  }

  test('requires a reviewed revision and reports a stale version without releasing a download', async () => {
    const scheduled = [];
    const createArchive = jest.fn(async () => { throw Object.assign(new Error('private'), { code: 'PROFILE_REVISION_CONFLICT' }); });
    const { client } = fixtures.mountedBackup({ protectedResidentProfileGroup: protectedGroup(),
      createProtectedResidentArchive: createArchive, setImmediateFn: callback => scheduled.push(callback) });
    const url = '/api/backup/export/jobs/protected-resident-profile';
    const request = { terrarium_id: 'forest-1', resident_id: 'fern', media_ids: [], sensitive_media_acknowledged: true };
    for (const expected_revision of [undefined, 'short', ['a'.repeat(64)]]) {
      expect((await client.post(url).send({ ...request, expected_revision })).status).toBe(400);
    }
    expect(scheduled).toHaveLength(0);
    const started = await client.post(url).send({ ...request, expected_revision: 'a'.repeat(64) });
    expect(started.status).toBe(202);
    await scheduled[0]();
    expect(createArchive).toHaveBeenCalledWith(expect.objectContaining({ expectedRevision: 'a'.repeat(64) }));
    const job = await client.get(`/api/backup/export/jobs/${started.body.job_id}`);
    expect(job.body).toMatchObject({ status: 'failed', error: { code: 'PROFILE_REVISION_CONFLICT', message: expect.stringContaining('Reopen') } });
    expect(JSON.stringify(job.body)).not.toContain('private');
  });

  test('requires exact sensitive-media request and shares the active-job singleton', async () => {
    const scheduled = [];
    const createArchive = jest.fn(async ({ destPath }) => {
      fs.writeFileSync(destPath, 'protected-zip');
      return {
        path: destPath, size: 13, sha256: 'b'.repeat(64),
        subject: { terrarium_id: 'forest-1', resident_id: 'fern', source_context_epoch: SOURCE_EPOCH },
        omissions: []
      };
    });
    const { client } = fixtures.mountedBackup({
      protectedResidentProfileGroup: protectedGroup(),
      createProtectedResidentArchive: createArchive,
      setImmediateFn: callback => scheduled.push(callback)
    });
    const endpoint = '/api/backup/export/jobs/protected-resident-profile';
    expect((await client.post(endpoint).send({})).status).toBe(400);
    expect((await client.post(endpoint).send({ terrarium_id: 'forest-1', resident_id: 'fern', expected_revision: null, media_ids: [], sensitive_media_acknowledged: false })).status).toBe(400);
    expect((await client.post(endpoint).send({ terrarium_id: '../bad', resident_id: 'fern', expected_revision: null, media_ids: [], sensitive_media_acknowledged: true })).status).toBe(400);
    expect((await client.post(endpoint).send({ terrarium_id: 'forest-1', resident_id: 'fern', expected_revision: null, media_ids: ['resident-reference:profile', 'resident-reference:profile'], sensitive_media_acknowledged: true })).status).toBe(400);

    const started = await client.post(endpoint).send({
      terrarium_id: 'forest-1', resident_id: 'fern', expected_revision: null, media_ids: [], sensitive_media_acknowledged: true
    });
    expect(started.status).toBe(202);
    expect(started.body).toMatchObject({
      status: 'queued', archive_scope: 'protected_resident_profile',
      subject: { terrarium_id: 'forest-1', resident_id: 'fern', source_context_epoch: null }, omissions: []
    });
    expect((await client.post('/api/backup/export/jobs').send({})).status).toBe(409);
    await scheduled[0]();
    const ready = await client.get(`/api/backup/export/jobs/${started.body.job_id}`);
    expect(ready.body).toMatchObject({
      status: 'ready', archive_scope: 'protected_resident_profile',
      subject: { source_context_epoch: SOURCE_EPOCH }, omissions: []
    });
    const download = await client.get(`/api/backup/export/jobs/${started.body.job_id}/download`).buffer(true).parse(fixtures.binaryParser);
    expect(download.status).toBe(200);
    expect(download.body.toString()).toBe('protected-zip');
    expect(createArchive).toHaveBeenCalledWith(expect.objectContaining({
      terrariumId: 'forest-1', residentId: 'fern', expectedRevision: null, mediaIds: [],
      profileService: expect.any(Object), mediaService: expect.any(Object)
    }));
  });

  test('uses standard failure classification and cleanup for protected jobs', async () => {
    const scheduled = [];
    const { client } = fixtures.mountedBackup({
      protectedResidentProfileGroup: protectedGroup(),
      createProtectedResidentArchive: jest.fn(async () => { throw Object.assign(new Error('full /private/path'), { code: 'ENOSPC' }); }),
      setImmediateFn: callback => scheduled.push(callback)
    });
    const started = await client.post('/api/backup/export/jobs/protected-resident-profile').send({
      terrarium_id: 'forest-1', resident_id: 'fern', expected_revision: null, media_ids: [], sensitive_media_acknowledged: true
    });
    await scheduled[0]();
    const failed = await client.get(`/api/backup/export/jobs/${started.body.job_id}`);
    expect(failed.body).toMatchObject({
      status: 'failed', error: { code: 'BACKUP_EXPORT_DISK_FULL', message: 'Backup export failed because the disk is full.' }
    });
    expect(JSON.stringify(failed.body)).not.toContain('/private/path');
  });
});

describe('EV-02 profile root layout', () => {
  test('rejects runtime and host overlaps including ambiguous mixed paths', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ev02-layout-'));
    const notes = path.join(root, 'notes');
    fs.mkdirSync(notes);
    expect(() => assertResidentProfileAuthorityLayout({ authorityDir: path.join(notes, 'profiles'), dataRoots: [notes], fs }))
      .toThrow(expect.objectContaining({ code: 'RESIDENT_PROFILE_AUTHORITY_ROOT_UNSAFE' }));
    expect(() => assertResidentProfileAuthorityLayout({
      authorityDir: path.join(root, 'profiles'), dataRoots: [notes], fs,
      env: { RESIDENT_PROFILE_AUTHORITY_HOST_DIR: '/absolute/profiles', NOTES_HOST_DIR: './notes' }
    })).toThrow('Mixed host data paths require');
  });

  test('resolves every effective runtime root including default sensor/export/restore siblings', () => {
    const runtimeConstants = {
      NOTES_DIR: '/data/notes', DEMO_NOTES_DIR: '/data/demo', TIMELAPSE_DIR: '/data/camera',
      PUBLIC_DIR: '/app/public'
    };
    expect(effectiveResidentProfileIsolationRoots({ runtimeConstants, env: {}, uploadStagingDir: '/data/uploads' }))
      .toEqual(expect.arrayContaining(['/data/sensor-authority', '/data/backup-export-staging', '/data/backup-restore-staging', '/data/uploads', '/app/public']));
    for (const candidate of ['/data/sensor-authority', '/data', '/data/sensor-authority/child']) {
      expect(() => assertResidentProfileAuthorityLayout({ authorityDir: candidate,
        dataRoots: effectiveResidentProfileIsolationRoots({ runtimeConstants, env: {}, uploadStagingDir: '/data/uploads' }), fs })).toThrow();
    }
    for (const publicCandidate of ['/app/public', '/app/public/private-profiles', '/app/public/timelapse.mp4']) {
      expect(() => assertResidentProfileAuthorityLayout({ authorityDir: publicCandidate,
        dataRoots: effectiveResidentProfileIsolationRoots({ runtimeConstants, env: {}, uploadStagingDir: '/data/uploads' }), fs })).toThrow();
    }
  });
});
