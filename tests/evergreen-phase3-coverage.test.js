'use strict';

const express = require('express');
const request = require('supertest');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createResidentProfileRouter } = require('../routes/resident-profile');
const { buildProtectedResidentManifest, protectedManifestBytes, sha256, validateProtectedResidentManifest } = require('../lib/protected-resident-manifest');
const { assertResidentProfileAuthorityLayout, effectiveResidentProfileIsolationRoots } = require('../lib/resident-profile-config');
const { deriveResidentIndex, projectResidentHistory, validateResidentHistory } = require('../lib/resident-history-projection');
const { contextEpoch } = require('../lib/occupancy-authority');
const { createResidentReferenceMediaService } = require('../lib/services/resident-reference-media');
const {
  acquireRestoreLock, createRestoreUploadStorage, readRestoreJobRecord, restoreJobExpired, restoreJobPaths, restoreJobTtlMs,
  sweepRestoreStagingDir, releaseRestoreLock, restoreLockPath, writeRestoreJobRecord
} = require('../lib/restore-jobs');
const { createProtectedResidentExportService } = require('../lib/services/protected-resident-export');
const { createResidentProfileAuthorityService } = require('../lib/services/resident-profile-authority');
const { makeProfile, profileHash } = require('../lib/resident-profile-schema');
const { createRoutesBackupFixtures } = require('./routes-backup-demo-fixtures');
const { serializeRestoreJob } = require('../lib/restore-job-routes');
const { createProtectedResidentProfileGroup } = require('../lib/server-wiring/protected-resident-profile-group');

const epoch = 'a'.repeat(64);
const baseFiles = [
  { path: 'protected/resident-history.json', category: 'resident_history', size: 0, sha256: '1'.repeat(64) },
  { path: 'protected/resident-profile.json', category: 'resident_profile', size: 0, sha256: '2'.repeat(64) },
  { path: 'protected/chronology.md', category: 'derived_index', size: 0, sha256: '3'.repeat(64) }
];

function manifest() {
  return buildProtectedResidentManifest({ generatedAt: '2026-08-14T12:00:00.000Z', terrariumId: 'forest-1', residentId: 'fern', sourceContextEpoch: epoch, files: baseFiles });
}

describe('EV-02 phase 3 public defensive coverage', () => {
  test('maps every stable resident-profile route error and media error', async () => {
    const codes = ['PROFILE_ID_INVALID', 'PROFILE_VALUE_INVALID', 'PROFILE_HIGHLIGHT_INVALID', 'PROFILE_UNKNOWN_FIELD', 'PROFILE_FORMAT_INVALID',
      'PROFILE_RESIDENT_NOT_ARCHIVED', 'PROFILE_EPOCH_CONFLICT', 'PROFILE_REVISION_CONFLICT', 'SOMETHING_ELSE'];
    const app = express(); app.use(express.json());
    let code = codes[0];
    app.use(createResidentProfileRouter({
      profileService: {
        get: jest.fn(async () => { throw Object.assign(new Error('private'), { code }); }),
        put: jest.fn(async () => { throw Object.assign(new Error('private'), { code }); }),
        delete: jest.fn(async () => { throw Object.assign(new Error('private'), { code }); })
      },
      mediaService: { catalogueFor: jest.fn(() => [{ media_id: 'resident-reference:profile', slot: 'profile',
        relativePath: 'residents/fern/profile.jpg', identity: { dev: 1, ino: 1, size: 1, mtimeMs: 1, ctimeMs: 1 } }]) },
      references: { issue: jest.fn(() => { throw Object.assign(new Error('private'), { code }); }) },
      resolveScope: () => ({ key: 'real', generation: 1, id: 'forest-1' })
    }));
    for (const item of codes.slice(0, 5)) { code = item; expect((await request(app).get('/api/residents/fern/profile?terrarium=forest-1')).status).toBe(400); }
    for (const item of codes.slice(5, 9)) {
      code = item;
      expect((await request(app).get('/api/residents/fern/profile?terrarium=forest-1')).status).toBe(item === 'SOMETHING_ELSE' ? 500 : 409);
      expect((await request(app).put('/api/residents/fern/profile?terrarium=forest-1').send({ context_epoch: epoch, expected_revision: null, story: '', highlights: [] })).status).toBe(item === 'SOMETHING_ELSE' ? 500 : 409);
      expect((await request(app).delete('/api/residents/fern/profile?terrarium=forest-1').send({ context_epoch: epoch, expected_revision: null })).status).toBe(item === 'SOMETHING_ELSE' ? 500 : 409);
      expect((await request(app).get('/api/residents/fern/media-catalogue?terrarium=forest-1')).status).toBe(item === 'SOMETHING_ELSE' ? 500 : 409);
    }
  });

  test('covers resident-profile missing-query and uncoded-error defaults', async () => {
    const app = express(); app.use(express.json());
    app.use(createResidentProfileRouter({
      profileService: { get: async () => { throw new Error('private'); }, put: async () => ({}), delete: async () => ({}) },
      mediaService: { catalogueFor: () => [] }
    }));
    expect((await request(app).get('/api/residents/fern/profile')).body.code).toBe('TERRARIUM_ID_REQUIRED');
    expect((await request(app).get('/api/residents/fern/profile?terrarium=forest&extra=x')).body.code).toBe('TERRARIUM_ID_REQUIRED');
    expect((await request(app).get('/api/residents/fern/profile?terrarium=forest')).body.code).toBe('RESIDENT_PROFILE_UNAVAILABLE');
    expect((await request(app).get('/api/residents/fern/media-catalogue')).body.code).toBe('TERRARIUM_ID_REQUIRED');
  });

  test('covers manifest payload closure and malformed file branches', () => {
    const value = manifest();
    expect(validateProtectedResidentManifest(value, 'not-an-array').error).toBe('PROTECTED_PAYLOAD_CLOSURE');
    expect(validateProtectedResidentManifest(value, ['backup-manifest.json', ...value.files.map(f => f.path), 'protected/']).error).toBe('PROTECTED_PAYLOAD_CLOSURE');
    expect(validateProtectedResidentManifest({ ...value, omissions: null }).error).toBe('PROTECTED_OMISSION_INVALID');
    expect(validateProtectedResidentManifest({ ...value, files: [...value.files, { ...value.files[0], path: 'other', category: 'resident_history' }] }).error).toBe('PROTECTED_CATEGORY_INVALID');
    expect(validateProtectedResidentManifest({ ...value, files: [...value.files, { path: 'protected/x', category: 'resident_media', size: 0, sha256: '4'.repeat(64), media_id: 'resident-reference:profile' }] }).error).toBe('PROTECTED_MEDIA_INVALID');
  });

  test('covers every protected manifest subject, omission, file and closure rejection class', () => {
    const value = manifest();
    const invalidSubjects = [
      null,
      { ...value.subject, terrarium_id: '' },
      { ...value.subject, resident_id: 'UPPER' },
      { ...value.subject, source_context_epoch: 'bad' }
    ];
    invalidSubjects.forEach(subject => expect(validateProtectedResidentManifest({ ...value, subject }).error).toBe('PROTECTED_SUBJECT_INVALID'));
    expect(validateProtectedResidentManifest({ ...value, generated_at: null }).error).toBe('PROTECTED_GENERATED_AT_INVALID');
    expect(validateProtectedResidentManifest({ ...value, exclusions: null }).error).toBe('PROTECTED_EXCLUSIONS_INVALID');
    expect(validateProtectedResidentManifest({ ...value, exclusions: value.exclusions.slice(1) }).error).toBe('PROTECTED_EXCLUSIONS_INVALID');
    expect(validateProtectedResidentManifest({ ...value, omissions: Array(5).fill({ media_id: 'resident-reference:head', reason: 'selected-media-missing' }) }).error).toBe('PROTECTED_OMISSION_INVALID');
    expect(validateProtectedResidentManifest({ ...value, omissions: [{ media_id: 'resident-reference:head', reason: 'wrong' }] }).error).toBe('PROTECTED_OMISSION_INVALID');
    expect(validateProtectedResidentManifest({ ...value, omissions: [{ media_id: undefined, reason: 'selected-media-missing' }] }).error).toBe('PROTECTED_OMISSION_INVALID');
    expect(validateProtectedResidentManifest({ ...value, omissions: [{ media_id: 'resident-reference:head', reason: 'selected-media-missing' }, { media_id: 'resident-reference:head', reason: 'selected-media-missing' }] }).error).toBe('PROTECTED_OMISSION_INVALID');
    expect(validateProtectedResidentManifest({ ...value, files: Array(8).fill(baseFiles[0]) }).error).toBe('PROTECTED_FILES_INVALID');
    for (const file of [
      null,
      { ...baseFiles[0], size: 0.5 },
      { ...baseFiles[0], size: 50 * 1024 * 1024 + 1 },
      { ...baseFiles[0], sha256: 'bad' },
      { ...baseFiles[0], path: 3 }
    ]) expect(validateProtectedResidentManifest({ ...value, files: [file, ...baseFiles.slice(1)] }).error).toBe('PROTECTED_FILE_INVALID');
    const media = { path: 'protected/media/profile.jpg', category: 'resident_media', size: 0, sha256: '4'.repeat(64), media_id: 'resident-reference:profile' };
    expect(validateProtectedResidentManifest({ ...value, files: [...baseFiles, media, { ...media, path: 'protected/media/head.jpg', media_id: 'resident-reference:profile' }] }).error).toBe('PROTECTED_MEDIA_INVALID');
    expect(validateProtectedResidentManifest({ ...value, omissions: [{ media_id: media.media_id, reason: 'selected-media-missing' }], files: [...baseFiles, media] }).error).toBe('PROTECTED_MEDIA_INVALID');
    expect(validateProtectedResidentManifest(value, ['backup-manifest.json', ...value.files.map(file => file.path).slice(1)])).toMatchObject({ error: 'PROTECTED_PAYLOAD_CLOSURE' });
    expect(validateProtectedResidentManifest(value, value.files.map(file => file.path))).toMatchObject({ error: 'PROTECTED_PAYLOAD_CLOSURE' });
    expect(validateProtectedResidentManifest(value, ['backup-manifest.json', ...value.files.map(file => file.path), 'extra'])).toMatchObject({ error: 'PROTECTED_PAYLOAD_CLOSURE' });
    const sorted = buildProtectedResidentManifest({ generatedAt: value.generated_at, terrariumId: 'forest-1', residentId: 'fern', sourceContextEpoch: epoch,
      omissions: [{ media_id: 'resident-reference:side' }, { media_id: 'resident-reference:head' }], files: [...baseFiles, media].reverse() });
    expect(sorted.omissions.map(item => item.media_id)).toEqual(['resident-reference:head', 'resident-reference:side']);
    expect(sorted.files.at(-1).media_id).toBe(media.media_id);
    const twoMedia = buildProtectedResidentManifest({ generatedAt: value.generated_at, terrariumId: 'forest-1', residentId: 'fern', sourceContextEpoch: epoch,
      files: [...baseFiles, media, { ...media, path: 'protected/media/head.jpg', media_id: 'resident-reference:head' }] });
    expect(twoMedia.files.slice(-2).map(file => file.media_id)).toEqual(['resident-reference:head', 'resident-reference:profile']);
    expect(() => buildProtectedResidentManifest({ generatedAt: 'bad', terrariumId: 'forest-1', residentId: 'fern', sourceContextEpoch: epoch })).toThrow('PROTECTED_GENERATED_AT_INVALID');
    expect(protectedManifestBytes(value).at(-1)).toBe(10);
    expect(sha256(Buffer.alloc(0))).toHaveLength(64);
    expect(validateProtectedResidentManifest({ ...value, subject: { terrarium_id: 'forest-1', resident_id: 'fern' } }).error).toBe('PROTECTED_SUBJECT_INVALID');
    expect(validateProtectedResidentManifest({ ...value, subject: { ...value.subject, resident_id: undefined } }).error).toBe('PROTECTED_SUBJECT_INVALID');
    expect(validateProtectedResidentManifest({ ...value, files: [{ ...baseFiles[0], sha256: null }, ...baseFiles.slice(1)] }).error).toBe('PROTECTED_FILE_INVALID');
  });

  test('covers resident history projection, strict validation and chronology branches', () => {
    const resident = { id: 'fern', name: 'Fern', species: 'Abronia', active: false, arrival_date: null, departure_date: null, archive_reason: null };
    const period = { resident_id: 'fern', start_at: null, end_at: '2024-01-01T00:00:00.000Z', arrival_date: null,
      departure_date: null, archive_reason: null, recognition_namespace: 'occ-fern-12345678', primary: false };
    const authority = { schema_version: 2, installation_timezone: 'UTC', provenance: {}, residents: [resident], primary_resident_id: null, periods: [period] };
    authority.context_epoch = contextEpoch(authority);
    const history = projectResidentHistory(authority, 'fern', 'forest-1');
    expect(history.periods[0].start_at).toBeNull();
    expect(() => projectResidentHistory(authority, 'missing', 'forest-1')).toThrow('RESIDENT_HISTORY_RESIDENT_MISSING');
    expect(() => projectResidentHistory(authority, 'fern', '../bad')).toThrow('RESIDENT_HISTORY_AUTHORITY_INVALID');
    const noPeriods = { ...authority, periods: [] }; noPeriods.context_epoch = contextEpoch(noPeriods);
    expect(() => projectResidentHistory(noPeriods, 'fern', 'forest-1')).toThrow('RESIDENT_HISTORY_PERIOD_MISSING');
    const active = { ...authority, residents: [{ ...resident, active: true }], primary_resident_id: 'fern', periods: [{ ...period, end_at: null, primary: true }] }; active.context_epoch = contextEpoch(active);
    expect(() => projectResidentHistory(active, 'fern', 'forest-1')).toThrow('RESIDENT_HISTORY_AUTHORITY_INVALID');
    expect(validateResidentHistory({ ...history, identity: { ...history.identity, name: '' } }).error).toBe('RESIDENT_HISTORY_INVALID');
    expect(validateResidentHistory({ ...history, periods: [{ ...history.periods[0], start_at: 'not-time' }] }).error).toBe('RESIDENT_HISTORY_PERIOD_INVALID');
    expect(validateResidentHistory({ ...history, periods: [{ ...history.periods[0], recognition_namespace: 'bad' }] }).error).toBe('RESIDENT_HISTORY_PERIOD_INVALID');
    expect(validateResidentHistory({ ...history, arrival_date: '2020-01-01' }).error).toBe('RESIDENT_HISTORY_PROJECTION_MISMATCH');
    expect(deriveResidentIndex(history, { story: 'Story', highlights: [{ date: '2020-01-01', text: 'Fact' }] }, [{ slot: 'head' }])).toContain('Highlight date 2020\\-01\\-01');
    expect(() => deriveResidentIndex(history, null, [{ slot: 'head' }, { slot: 'head' }])).toThrow('RESIDENT_HISTORY_MEDIA_INVALID');
    const activeAuthority = { schema_version: 2, installation_timezone: 'UTC', provenance: {},
      residents: [{ id: 'live', name: 'Live', species: 'Anolis', active: true }], primary_resident_id: 'live',
      periods: [{ resident_id: 'live', start_at: '2020-01-01T00:00:00.000Z', end_at: null,
        arrival_date: null, departure_date: null, recognition_namespace: 'occ-live-12345678', primary: true }] };
    activeAuthority.context_epoch = contextEpoch(activeAuthority);
    expect(() => projectResidentHistory(activeAuthority, 'live', 'forest-1')).toThrow('RESIDENT_HISTORY_RESIDENT_ACTIVE');
    const openArchived = { ...authority, periods: [{ ...period, end_at: null }] }; openArchived.context_epoch = contextEpoch(openArchived);
    expect(() => projectResidentHistory(openArchived, 'fern', 'forest-1')).toThrow();
    const twoPeriods = { ...authority, periods: [{ ...period, start_at: '2020-01-01T00:00:00.000Z', primary: false }, { ...period, start_at: '2010-01-01T00:00:00.000Z', end_at: '2011-01-01T00:00:00.000Z', recognition_namespace: 'occ-fern-87654321', primary: true }] };
    twoPeriods.context_epoch = contextEpoch(twoPeriods);
    expect(projectResidentHistory(twoPeriods, 'fern', 'forest-1').periods[0].end_at).toBe('2011-01-01T00:00:00.000Z');
    const reversedNull = { ...authority, periods: [
      { ...period, start_at: '2020-01-01T00:00:00.000Z', end_at: '2021-01-01T00:00:00.000Z', recognition_namespace: 'occ-fern-87654321' },
      { ...period, start_at: null, end_at: '2011-01-01T00:00:00.000Z' }
    ] };
    reversedNull.context_epoch = contextEpoch(reversedNull);
    expect(projectResidentHistory(reversedNull, 'fern', 'forest-1').periods[0].start_at).toBeNull();
    expect(() => deriveResidentIndex({ ...history, active: true })).toThrow('RESIDENT_HISTORY_INVALID');
    const malformedIdentity = { ...authority, residents: [{ ...resident, gender_confirmed: 'yes' }] };
    malformedIdentity.context_epoch = contextEpoch(malformedIdentity);
    expect(() => projectResidentHistory(malformedIdentity, 'fern', 'forest-1')).toThrow('RESIDENT_HISTORY_IDENTITY_INVALID');
  });

  test('covers host layout resolution and missing realpath tolerance', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ev02-layout-'));
    const authority = path.join(root, 'profiles');
    const fakeFs = { realpathSync(value) { if (value === authority) { const e = new Error('missing'); e.code = 'ENOENT'; throw e; } return value; } };
    expect(assertResidentProfileAuthorityLayout({ authorityDir: authority, dataRoots: [path.join(root, 'notes')], fs: fakeFs })).toBe(true);
    expect(assertResidentProfileAuthorityLayout({ authorityDir: path.join(root, 'profiles2'), dataRoots: [], fs: fakeFs, env: {
      RESIDENT_PROFILE_AUTHORITY_HOST_DIR: '/srv/profiles', NOTES_HOST_DIR: '/srv/notes', RESIDENT_PROFILE_AUTHORITY_HOST_BASE_DIR: '/srv'
    }})).toBe(true);
  });

  test('covers realpath overlap and root-base host comparison', () => {
    const fakePath = require('path').posix;
    expect(() => assertResidentProfileAuthorityLayout({ authorityDir: '/a', dataRoots: ['/b'], path: fakePath,
      fs: { realpathSync(value) { return value === '/a' ? '/same' : '/same/child'; } } })).toThrow('resolves across');
    expect(assertResidentProfileAuthorityLayout({ authorityDir: '/a', dataRoots: [], path: fakePath, fs,
      env: { RESIDENT_PROFILE_AUTHORITY_HOST_DIR: 'profiles', NOTES_HOST_DIR: 'notes' } })).toBe(true);
  });

  test('covers profile layout realpath faults and all effective-root overrides', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ev02-layout-extra-'));
    const authority = path.join(root, 'profiles'); const notes = path.join(root, 'notes'); fs.mkdirSync(authority); fs.mkdirSync(notes);
    expect(() => assertResidentProfileAuthorityLayout({ authorityDir: authority, dataRoots: [notes], fs: {
      realpathSync(value) { if (value === notes) throw Object.assign(new Error('denied'), { code: 'EACCES' }); return value; }
    }})).toThrow('denied');
    expect(assertResidentProfileAuthorityLayout({ authorityDir: authority, dataRoots: [], fs, env: {} })).toBe(true);
    expect(effectiveResidentProfileIsolationRoots({ runtimeConstants: { NOTES_DIR: '/n', DEMO_NOTES_DIR: null, TIMELAPSE_DIR: null,
      PUBLIC_DIR: null }, uploadStagingDir: null,
      env: { SENSOR_AUTHORITY_DIR: '/sensor-x', BACKUP_EXPORT_STAGING_DIR: '/export-x', BACKUP_RESTORE_STAGING_DIR: '/restore-x' } }))
      .toEqual(expect.arrayContaining(['/sensor-x', '/export-x', '/restore-x']));
    expect(effectiveResidentProfileIsolationRoots({ runtimeConstants: { NOTES_DIR: '/n' }, uploadStagingDir: null }))
      .toEqual(expect.arrayContaining(['/sensor-authority', '/backup-export-staging', '/backup-restore-staging']));
  });

  test('constructs protected profile group with default data root', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ev02-group-')); const notesDir = path.join(root, 'notes'); fs.mkdirSync(notesDir);
    const authority = { schema_version: 2, installation_timezone: 'UTC', provenance: {}, residents: [], primary_resident_id: null, periods: [] };
    authority.context_epoch = contextEpoch(authority);
    const group = createProtectedResidentProfileGroup({ fs, profileRoot: path.join(root, 'profiles'), notesDir,
      loadAuthority: () => authority, tPathsFor: id => ({ baselineJsonFile: path.join(notesDir, id, 'enclosure_baseline.json'), notesDir: path.join(notesDir, id) }),
      createResidentProfileAuthorityService, createResidentReferenceMediaService,
      createProtectedResidentExportService });
    expect(group).toEqual(expect.objectContaining({ profileService: expect.any(Object), mediaService: expect.any(Object), exportService: expect.any(Object) }));
  });

  test('covers media service invalid authorities, slots and descriptor failures', () => {
    expect(() => createResidentReferenceMediaService({})).toThrow('RESIDENT_REFERENCE_MEDIA_DEPENDENCY_INVALID');
    const service = createResidentReferenceMediaService({ loadAuthority: () => ({ schema_version: 1 }), tPathsFor: () => null });
    expect(service.catalogueFor({ terrariumId: 4, residentId: 'fern' })).toEqual([]);
    expect(service.catalogueFor({ terrariumId: 'forest', residentId: 'UPPER' })).toEqual([]);
    expect(service.catalogueFor({ terrariumId: 'forest', residentId: 'fern' })).toEqual([]);
    expect(service.resolve({ terrariumId: 'forest', residentId: 'fern', mediaId: 'bad' })).toBeNull();
    const resident = { id: 'fern', active: false, reference_photos: { head: 'residents/fern/head.jpg' } };
    const frozen = createResidentReferenceMediaService({ loadAuthority: () => null, tPathsFor: () => null });
    expect(frozen.catalogueFor({ terrariumId: 'forest', residentId: 'fern' })).toEqual([]);
    expect(frozen.referenceFor({ terrariumId: 'forest', residentId: 'fern', slot: 'head' })).toBeNull();
    expect(frozen.resolveFrozen({ terrariumId: 'forest', residentId: 'fern', mediaId: 'resident-reference:head', resident, tPaths: null })).toBeNull();
    const valid = { schema_version: 2, installation_timezone: 'UTC', provenance: {}, residents: [], primary_resident_id: null, periods: [] };
    valid.context_epoch = contextEpoch(valid);
    const absent = createResidentReferenceMediaService({ loadAuthority: () => valid, tPathsFor: () => ({}) });
    expect(absent.catalogueFor({ terrariumId: 'forest', residentId: 'fern' })).toEqual([]);
  });

  test('covers restore record, TTL, lock cleanup and upload storage callbacks', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ev02-restore-'));
    const recordPath = path.join(dir, 'restore-job-a.json');
    expect(readRestoreJobRecord(path.join(dir, 'missing'))).toBeNull();
    fs.writeFileSync(recordPath, '{bad'); expect(readRestoreJobRecord(recordPath)).toBeNull();
    expect(restoreJobExpired(null, 1, 1)).toBe(false);
    expect(restoreJobExpired({ createdAt: 1 }, 3, 2)).toBe(true);
    expect(restoreJobTtlMs({ BACKUP_RESTORE_JOB_TTL_MS: '-1' })).toBe(15 * 60 * 1000);
    writeRestoreJobRecord(recordPath, { id: 'a', createdAt: 1 });
    fs.writeFileSync(path.join(dir, 'restore-upload-deadbeef.tmp'), 'x');
    expect(sweepRestoreStagingDir(dir).jobs).toEqual([]);
    expect(releaseRestoreLock(restoreLockPath(dir), null)).toBe(false);
    const storage = createRestoreUploadStorage({ stagingDir: dir });
    const stream = require('stream').Readable.from([Buffer.from('abc')]);
    const result = await new Promise((resolve, reject) => storage._handleFile({}, { stream }, (err, value) => err ? reject(err) : resolve(value)));
    expect(result.size).toBe(3);
    await new Promise((resolve, reject) => storage._removeFile({}, { path: result.path }, err => err ? reject(err) : resolve()));
  });

  test('covers restore lock takeover, tokenless reacquire, corrupt release, and protected sweep mismatch', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ev02-lock-extra-')); const lockFile = restoreLockPath(dir);
    const first = acquireRestoreLock(lockFile, 'job-a');
    expect(acquireRestoreLock(lockFile, 'job-a')).toEqual(first);
    releaseRestoreLock(lockFile, 'job-a', first.token);
    fs.writeFileSync(lockFile, JSON.stringify({ jobId: 'job-a', pid: 99999999, token: 'old', operationToken: 'old-op' }));
    const takeover = acquireRestoreLock(lockFile, 'job-a', 'new-op');
    expect(takeover.operationToken).toBe('new-op');
    releaseRestoreLock(lockFile, 'job-a', takeover.token);
    fs.writeFileSync(lockFile, '{bad');
    expect(releaseRestoreLock(lockFile)).toBe(false);
    fs.writeFileSync(lockFile, JSON.stringify({ jobId: 'other', pid: process.pid, token: 't' }));
    expect(() => releaseRestoreLock(lockFile, 'job-a')).toThrow('owned by another job');
    fs.unlinkSync(lockFile);

    const id = 'deadbeef'; const paths = restoreJobPaths(dir, id);
    fs.writeFileSync(paths.uploadPath, 'upload');
    const sidecar = path.join(dir, `restore-protected-${id}.d`); fs.mkdirSync(sidecar);
    writeRestoreJobRecord(paths.recordPath, { id, createdAt: 1, protectedPlan: { version: 1, archive_sha256: 'a'.repeat(64), subject: { terrarium_id: 'forest' } },
      protectedSidecar: { name: `restore-protected-${id}.d`, files: {} } });
    expect(sweepRestoreStagingDir(dir, { now: 100, ttlMs: 1 }).jobs).toEqual([]);
  });

  test('covers restore lock read errors, sidecar cleanup faults, and ownership mismatch recovery', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ev02-lock-fault-')); const lockFile = restoreLockPath(dir);
    fs.writeFileSync(lockFile, '{}');
    const readSpy = jest.spyOn(fs, 'readFileSync').mockImplementationOnce(() => { throw Object.assign(new Error('read denied'), { code: 'EACCES' }); });
    try { expect(() => releaseRestoreLock(lockFile, 'job')).toThrow('read denied'); } finally { readSpy.mockRestore(); }
    fs.rmSync(lockFile, { force: true });

    fs.writeFileSync(lockFile, '{}');
    const fallbackReadSpy = jest.spyOn(fs, 'readFileSync').mockImplementationOnce(() => { throw Object.assign(new Error('read denied'), { code: 'EACCES' }); });
    try { expect(releaseRestoreLock(lockFile)).toBe(true); } finally { fallbackReadSpy.mockRestore(); }

    const id = 'cafe'; const paths = restoreJobPaths(dir, id); fs.writeFileSync(paths.uploadPath, 'upload');
    const sidecar = path.join(dir, `restore-protected-${id}.d`); fs.mkdirSync(sidecar);
    const record = { id, createdAt: Date.now(), protectedOperationToken: 'record-token',
      protectedPlan: { version: 1, archive_sha256: 'a'.repeat(64), subject: { terrarium_id: 'forest' } },
      protectedSidecar: { name: `restore-protected-${id}.d`, files: {} } };
    writeRestoreJobRecord(paths.recordPath, record);
    const lock = acquireRestoreLock(lockFile, id, 'lock-token');
    const recovered = sweepRestoreStagingDir(dir).jobs[0];
    expect(recovered).toMatchObject({ recoveryAbortRequired: true, error: { code: 'RESTORE_JOB_RECOVERY_ABORT_REQUIRED' } });
    releaseRestoreLock(lockFile, id, lock.token);

    const rmSpy = jest.spyOn(fs, 'rmSync').mockImplementationOnce(() => { throw Object.assign(new Error('rm denied'), { code: 'EACCES' }); });
    try { expect(() => require('../lib/restore-jobs').removeRestoreJobFiles(dir, id)).toThrow('rm denied'); }
    finally { rmSpy.mockRestore(); }
  });

  test('rejects array-valued protected sidecar file metadata during restart sweep', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ev02-sidecar-shape-')); const id = 'abcdef12';
    const paths = restoreJobPaths(dir, id); fs.writeFileSync(paths.uploadPath, 'upload');
    const sidecar = path.join(dir, `restore-protected-${id}.d`); fs.mkdirSync(sidecar);
    writeRestoreJobRecord(paths.recordPath, { id, createdAt: Date.now(),
      protectedPlan: { version: 1, archive_sha256: 'a'.repeat(64), subject: { terrarium_id: 'forest' } },
      protectedSidecar: { name: `restore-protected-${id}.d`, files: [] } });
    expect(sweepRestoreStagingDir(dir).jobs).toEqual([]);
    const absentHashId = 'abcdef13'; const absentHashPaths = restoreJobPaths(dir, absentHashId);
    fs.writeFileSync(absentHashPaths.uploadPath, 'upload'); fs.mkdirSync(path.join(dir, `restore-protected-${absentHashId}.d`));
    writeRestoreJobRecord(absentHashPaths.recordPath, { id: absentHashId, createdAt: Date.now(), protectedPlan: { version: 1,
      subject: { terrarium_id: 'forest' } }, protectedSidecar: { name: `restore-protected-${absentHashId}.d`, files: {} } });
    expect(sweepRestoreStagingDir(dir).jobs).toEqual([]);
  });

  test('covers protected restore serializer sanitization variants', () => {
    expect(serializeRestoreJob({ id: 'p', status: 'interrupted', sha256: 'x', size: 1, createdAt: 1, previewedAt: 2,
      appliedAt: null, mode: 'additive', filesWritten: [], protectedArchiveDetected: true, error: {} })).toMatchObject({
      error: { code: 'RESTORE_PROTECTED_FAILED', message: 'Protected restore requires review or recovery.' }
    });
    expect(serializeRestoreJob({ id: 'p', status: 'interrupted', sha256: 'x', size: 1, createdAt: 1, previewedAt: 2,
      appliedAt: null, mode: 'additive', filesWritten: [], protectedPlan: { archive_scope: 'protected_resident_profile' },
      recoveryRequired: true, protectedCheckpoint: { phase: 'media:profile' }, error: { code: 'PRIVATE', message: '/secret' } })).toMatchObject({
      protected_scope: 'protected_resident_profile', recovery_required: true, checkpoint_phase: 'media:profile',
      error: { code: 'PRIVATE', message: 'Protected restore requires review or recovery.' }
    });
  });

  test('covers protected export missing service, active conflict, vanished job, and unsupported restore routes', async () => {
    const fixtures = createRoutesBackupFixtures('temp_routes_ev02_phase3_coverage');
    fixtures.resetFixtures();
    try {
      const missing = fixtures.mountedBackup();
      expect((await missing.client.post('/api/backup/export/jobs/protected-resident-profile').send({
        terrarium_id: 'forest-1', resident_id: 'fern', expected_revision: null, media_ids: [], sensitive_media_acknowledged: true
      })).status).toBe(400);
      const scheduled = [];
      const group = { profileService: {}, mediaService: {}, exportService: {} };
      const active = fixtures.mountedBackup({ protectedResidentProfileGroup: group,
        createProtectedResidentArchive: async () => ({ path: '/x', size: 1, sha256: 'a'.repeat(64), subject: {}, omissions: [] }),
        setImmediateFn: fn => scheduled.push(fn) });
      const body = { terrarium_id: 'forest-1', resident_id: 'fern', expected_revision: null, media_ids: [], sensitive_media_acknowledged: true };
      const started = await active.client.post('/api/backup/export/jobs/protected-resident-profile').send(body);
      expect(started.status).toBe(202);
      expect((await active.client.post('/api/backup/export/jobs/protected-resident-profile').send(body))).toMatchObject({ status: 409 });
      active.router.backupExportJobs.delete(started.body.job_id);
      await scheduled[0]();

      const unsupported = await fixtures.createZipBuffer([{ name: 'backup-manifest.json', content: JSON.stringify({ format: 'terrarium-tracker-backup', version: 3 }) }]);
      expect((await missing.client.post('/api/backup/restore/dry-run').send({ archiveBase64: unsupported.buffer.toString('base64') }))).toMatchObject({ status: 409 });
      expect((await missing.client.post('/api/backup/restore/apply').send({ archiveBase64: unsupported.buffer.toString('base64') }))).toMatchObject({ status: 409 });
      const malformed = await missing.client.post('/api/backup/restore/apply').send({ archiveBase64: '@@@' });
      expect(malformed.status).toBe(500);
      const badPreview = fixtures.mountedBackup({ buildRestorePreview: async () => { throw new Error('unexpected preview'); } });
      expect((await badPreview.client.post('/api/backup/restore/dry-run').send({ archiveBase64: Buffer.from('not zip').toString('base64') })).status).toBe(500);
      const badApply = fixtures.mountedBackup({ decodeBackupBase64: () => { throw new Error('decode failed'); } });
      expect((await badApply.client.post('/api/backup/restore/apply').send({ archiveBase64: 'x' })).status).toBe(500);
    } finally { fixtures.cleanTestDir(); }
  });

  test('rejects protected export timestamps before touching archive output', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ev02-export-'));
    await expect(createProtectedResidentExportService().createArchive({ generatedAt: 'bad', scratchDir: path.join(root, 'scratch'), tmpPath: path.join(root, 'tmp'), destPath: path.join(root, 'out'), mediaIds: [] })).rejects.toMatchObject({ code: 'PROTECTED_GENERATED_AT_INVALID' });
  });

  test('preserves protected export cleanup failures and owned scratch evidence', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ev02-export-cleanup-')); const scratchDir = path.join(root, 'scratch');
    const profileService = { withArchivedProfile: async (_args, callback) => callback({ authority: {
      schema_version: 2, installation_timezone: 'UTC', provenance: {}, context_epoch: epoch,
      residents: [{ id: 'fern', name: 'Fern', species: 'Abronia', active: false }], primary_resident_id: null,
      periods: [{ resident_id: 'fern', start_at: '2020-01-01T00:00:00.000Z', end_at: '2021-01-01T00:00:00.000Z', arrival_date: null, departure_date: null, recognition_namespace: 'occ-fern-12345678' }]
    }, profile: makeProfile({ terrariumId: 'forest', residentId: 'fern' }), tPaths: {} }) };
    profileService.withArchivedProfile = async (_args, callback) => {
      const authority = { schema_version: 2, installation_timezone: 'UTC', provenance: {},
        residents: [{ id: 'fern', name: 'Fern', species: 'Abronia', active: false }], primary_resident_id: null,
        periods: [{ resident_id: 'fern', start_at: '2020-01-01T00:00:00.000Z', end_at: '2021-01-01T00:00:00.000Z', arrival_date: null, departure_date: null, recognition_namespace: 'occ-fern-12345678' }] };
      authority.context_epoch = contextEpoch(authority);
      return callback({ authority, profile: makeProfile({ terrariumId: 'forest', residentId: 'fern' }), tPaths: {} });
    };
    const cleanup = Object.assign(new Error('cleanup failed'), { code: 'EACCES' });
    await expect(createProtectedResidentExportService().createArchive({ profileService, mediaService: { resolveFrozen: () => null },
      expectedRevision: makeProfile({ terrariumId: 'forest', residentId: 'fern' }).revision,
      terrariumId: 'forest', residentId: 'fern', mediaIds: [], generatedAt: '2026-08-14T12:00:00.000Z', scratchDir,
      tmpPath: path.join(root, 'tmp'), destPath: path.join(root, 'out'), stageFile: async () => { throw new Error('stage failed'); },
      removeScratch: () => { throw cleanup; } })).rejects.toMatchObject({ backupExportOwnedScratchDir: scratchDir });
  });

  test('reports a cleanup-only protected export failure after successful archive creation', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ev02-export-cleanup-only-')); const scratchDir = path.join(root, 'scratch');
    const authority = { schema_version: 2, installation_timezone: 'UTC', provenance: {},
      residents: [{ id: 'fern', name: 'Fern', species: 'Abronia', active: false }], primary_resident_id: null,
      periods: [{ resident_id: 'fern', start_at: '2020-01-01T00:00:00.000Z', end_at: '2021-01-01T00:00:00.000Z',
        arrival_date: null, departure_date: null, recognition_namespace: 'occ-fern-12345678' }] };
    authority.context_epoch = contextEpoch(authority);
    const cleanup = Object.assign(new Error('cleanup only'), { code: 'EACCES' });
    await expect(createProtectedResidentExportService().createArchive({
      expectedRevision: makeProfile({ terrariumId: 'forest', residentId: 'fern' }).revision,
      profileService: { withArchivedProfile: async (_args, callback) => callback({ authority,
        profile: makeProfile({ terrariumId: 'forest', residentId: 'fern' }), tPaths: {} }) },
      mediaService: { resolveFrozen: () => null }, terrariumId: 'forest', residentId: 'fern', mediaIds: [],
      generatedAt: '2026-08-14T12:00:00.000Z', scratchDir, tmpPath: path.join(root, 'tmp.zip'), destPath: path.join(root, 'out.zip'),
      removeScratch: () => { throw cleanup; }
    })).rejects.toMatchObject({ code: 'EACCES', backupExportOwnedScratchDir: scratchDir });
  });

  test('covers profile authority invalid archived state, corrupt files and write cleanup', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ev02-profile-coverage-'));
    const notesDir = path.join(root, 'notes'); const profileRoot = path.join(root, 'profiles'); const terrariumDir = path.join(notesDir, 'forest');
    fs.mkdirSync(terrariumDir, { recursive: true });
    const tPaths = { baselineJsonFile: path.join(terrariumDir, 'enclosure_baseline.json'), notesDir: terrariumDir };
    const archived = { schema_version: 2, installation_timezone: 'UTC', provenance: {}, residents: [{ id: 'fern', name: 'Fern', species: 'Abronia', active: false }], primary_resident_id: null, periods: [{ resident_id: 'fern', start_at: '2020-01-01T00:00:00.000Z', end_at: '2021-01-01T00:00:00.000Z', arrival_date: null, departure_date: null, recognition_namespace: 'occ-fern-12345678' }] };
    archived.context_epoch = contextEpoch(archived);
    let current = archived;
    const service = createResidentProfileAuthorityService({ profileRoot, notesDir, loadAuthority: () => current, tPathsFor: () => tPaths,
      withBaselineMutationLock: (_lock, fn) => fn() });
    await expect(service.get({ terrariumId: 'forest', residentId: 'missing' })).rejects.toMatchObject({ code: 'PROFILE_RESIDENT_NOT_ARCHIVED' });
    current = { ...archived, schema_version: 3, context_epoch: contextEpoch({ ...archived, schema_version: 3 }) };
    await expect(service.get({ terrariumId: 'forest', residentId: 'fern' })).rejects.toMatchObject({ code: 'PROFILE_AUTHORITY_UNAVAILABLE' });
    current = archived;
    const profile = makeProfile({ terrariumId: 'forest', residentId: 'fern' });
    const file = service.fileFor('forest', 'fern'); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, `${JSON.stringify(profile)}\n`);
    await expect(service.delete({ terrariumId: 'forest', residentId: 'fern', context_epoch: '0'.repeat(64), expected_revision: profile.revision })).rejects.toMatchObject({ code: 'PROFILE_EPOCH_CONFLICT' });
    await expect(service.delete({ terrariumId: 'forest', residentId: 'fern', context_epoch: archived.context_epoch, expected_revision: '0'.repeat(64) })).rejects.toMatchObject({ code: 'PROFILE_REVISION_CONFLICT' });
    fs.writeFileSync(file, `${JSON.stringify({ ...profile, revision: '0'.repeat(64) })}\n`);
    await expect(service.get({ terrariumId: 'forest', residentId: 'fern' })).rejects.toMatchObject({ code: 'PROFILE_REVISION_INVALID' });
    expect(profileHash(null)).toHaveLength(64);
  });

  test('covers profile authority injected short write and unsafe directory errors', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ev02-profile-fault-')); const notesDir = path.join(root, 'notes'); fs.mkdirSync(notesDir);
    const authority = { schema_version: 2, installation_timezone: 'UTC', provenance: {}, residents: [{ id: 'fern', name: 'Fern', species: 'Abronia', active: false }], primary_resident_id: null,
      periods: [{ resident_id: 'fern', start_at: '2020-01-01T00:00:00.000Z', end_at: '2021-01-01T00:00:00.000Z', arrival_date: null, departure_date: null, recognition_namespace: 'occ-fern-12345678' }] };
    authority.context_epoch = contextEpoch(authority);
    const tPaths = { baselineJsonFile: path.join(notesDir, 'forest', 'enclosure_baseline.json') };
    const shortFs = { ...fs, constants: fs.constants, writeSync: () => 0 };
    const service = createResidentProfileAuthorityService({ fs: shortFs, profileRoot: path.join(root, 'profiles'), notesDir, loadAuthority: () => authority, tPathsFor: () => tPaths,
      withBaselineMutationLock: (_lock, fn) => fn() });
    await expect(service.put({ terrariumId: 'forest', residentId: 'fern', context_epoch: authority.context_epoch, expected_revision: null, story: '', highlights: [] })).rejects.toThrow('Short write');
    const symlinkRoot = path.join(root, 'symlink-profiles'); fs.symlinkSync(notesDir, symlinkRoot);
    expect(() => createResidentProfileAuthorityService({ profileRoot: path.join(notesDir, 'inside'), notesDir, loadAuthority: () => authority, tPathsFor: () => tPaths })).toThrow('must not overlap');

    const deniedFs = { ...fs, constants: fs.constants, mkdirSync(target, options) {
      if (String(target).startsWith('/proc/self/fd/') && String(target).endsWith('/forest')) {
        throw Object.assign(new Error('denied'), { code: 'EACCES' });
      }
      return fs.mkdirSync(target, options);
    } };
    const denied = createResidentProfileAuthorityService({ fs: deniedFs, profileRoot: path.join(root, 'denied-profiles'), notesDir,
      loadAuthority: () => authority, tPathsFor: () => tPaths, withBaselineMutationLock: (_lock, fn) => fn() });
    await expect(denied.put({ terrariumId: 'forest', residentId: 'fern', context_epoch: authority.context_epoch,
      expected_revision: null, story: '', highlights: [] })).rejects.toMatchObject({ code: 'EACCES' });
  });

  test('drives resident delete request validation', async () => {
    const app = express(); app.use(express.json());
    app.use(createResidentProfileRouter({ profileService: { delete: jest.fn() }, mediaService: { catalogue: jest.fn(() => []) } }));
    expect((await request(app).delete('/api/residents/fern/profile?terrarium=forest-1').send({})).status).toBe(400);
  });

  test('drives protected backup duplicate-media validation and outer decode failure', async () => {
    const fixtures = createRoutesBackupFixtures('temp_routes_ev02_phase3');
    try {
      fixtures.resetFixtures();
      const { client } = fixtures.mountedBackup({
        protectedResidentProfileGroup: { profileService: {}, mediaService: {}, exportService: {} }
      });
      const duplicate = await client.post('/api/backup/export/jobs/protected-resident-profile').send({
        terrarium_id: 'forest-1', resident_id: 'fern', expected_revision: null, media_ids: ['resident-reference:profile', 'resident-reference:profile'], sensitive_media_acknowledged: true
      });
      expect(duplicate.status).toBe(400);
      const invalidMedia = await client.post('/api/backup/export/jobs/protected-resident-profile').send({
        terrarium_id: 'forest-1', resident_id: 'fern', expected_revision: null, media_ids: ['invalid-media'], sensitive_media_acknowledged: true
      });
      expect(invalidMedia.status).toBe(400);
      expect((await client.post('/api/backup/export/jobs/protected-resident-profile').send({
        terrarium_id: null, resident_id: null, expected_revision: null, media_ids: [], sensitive_media_acknowledged: true
      })).status).toBe(400);
      expect((await client.post('/api/backup/export/jobs/protected-resident-profile').send({
        terrarium_id: 'forest-1', resident_id: null, expected_revision: null, media_ids: [], sensitive_media_acknowledged: true
      })).status).toBe(400);
      const malformed = await client.post('/api/backup/restore/apply').send({ archiveBase64: Buffer.from('PK\u0003\u0004').toString('base64') });
      expect(malformed.status).toBe(500);
      expect(malformed.body.code).toBe('RESTORE_APPLY_FAILED');
    } finally {
      fixtures.cleanTestDir();
    }
  });

  test('executes protected export progress callback through the backup route', async () => {
    const fixtures = createRoutesBackupFixtures('temp_routes_ev02_progress');
    try {
      fixtures.resetFixtures();
      const scheduled = [];
      const { client } = fixtures.mountedBackup({
        protectedResidentProfileGroup: { profileService: {}, mediaService: {}, exportService: {} },
        createProtectedResidentArchive: jest.fn(async ({ onProgress, destPath }) => {
          onProgress({ phase: 'scanning', filesProcessed: 0, filesTotal: 1, bytesProcessed: 0, bytesTotal: 1 });
          fs.writeFileSync(destPath, 'zip');
          return { path: destPath, size: 3, sha256: 'a'.repeat(64), subject: { terrarium_id: 'forest-1', resident_id: 'fern', source_context_epoch: epoch }, omissions: [] };
        }),
        setImmediateFn: callback => scheduled.push(callback)
      });
      const response = await client.post('/api/backup/export/jobs/protected-resident-profile').send({
        terrarium_id: 'forest-1', resident_id: 'fern', expected_revision: null, media_ids: [], sensitive_media_acknowledged: true
      });
      expect(response.status).toBe(202);
      await scheduled[0]();
      expect((await client.get(`/api/backup/export/jobs/${response.body.job_id}`)).body.status).toBe('ready');
    } finally {
      fixtures.cleanTestDir();
    }
  });

  test('does not clear a newer protected export singleton owner when an older job finishes', async () => {
    const fixtures = createRoutesBackupFixtures('temp_routes_ev02_owner_handoff');
    try {
      fixtures.resetFixtures(); const scheduled = []; let router;
      const mounted = fixtures.mountedBackup({ protectedResidentProfileGroup: { profileService: {}, mediaService: {}, exportService: {} },
        createProtectedResidentArchive: async ({ destPath }) => {
          router.backupExportState.activeJobId = 'newer-job'; fs.writeFileSync(destPath, 'zip');
          return { path: destPath, size: 3, sha256: 'a'.repeat(64), subject: {}, omissions: [] };
        }, setImmediateFn: callback => scheduled.push(callback) });
      router = mounted.router;
      const started = await mounted.client.post('/api/backup/export/jobs/protected-resident-profile').send({
        terrarium_id: 'forest-1', resident_id: 'fern', expected_revision: null, media_ids: [], sensitive_media_acknowledged: true
      });
      expect(started.status).toBe(202); await scheduled[0]();
      expect(router.backupExportState.activeJobId).toBe('newer-job');
    } finally { fixtures.cleanTestDir(); }
  });

  test('covers legacy restore route unsupported and typed preview failures', async () => {
    const fixtures = createRoutesBackupFixtures('temp_routes_ev02_legacy_errors');
    try {
      fixtures.resetFixtures();
      const unsupported = await fixtures.createZipBuffer([{ name: 'backup-manifest.json', content: JSON.stringify({ format: 'terrarium-tracker-backup', version: 99 }) }]);
      let mounted = fixtures.mountedBackup();
      expect((await mounted.client.post('/api/backup/restore/dry-run').send({ archiveBase64: unsupported.buffer.toString('base64') })).status).toBe(409);
      expect((await mounted.client.post('/api/backup/restore/apply').send({ archiveBase64: unsupported.buffer.toString('base64') })).status).toBe(409);

      const typed = Object.assign(new Error('typed preview'), { name: 'ArchiveValidationError', code: 'ARCHIVE_BAD', status: 422 });
      mounted = fixtures.mountedBackup({ buildRestorePreview: jest.fn(async () => { throw typed; }) });
      const validLegacy = await fixtures.archiveFor({ files: [{ path: 'notes/primary/config.json', buffer: Buffer.from('{"ok":true}') }] });
      expect((await mounted.client.post('/api/backup/restore/dry-run').send({ archiveBase64: validLegacy.buffer.toString('base64') })).status).toBe(422);

      const decodeError = Object.assign(new Error('decode'), { name: 'ProtectedRestorePreviewError', code: 'DECODE_BAD', status: 409 });
      mounted = fixtures.mountedBackup({ decodeBackupBase64: () => { throw decodeError; } });
      expect((await mounted.client.post('/api/backup/restore/apply').send({ archiveBase64: 'x' })).status).toBe(409);
      const defaultTyped = Object.assign(new Error('typed default'), { name: 'ArchiveValidationError' });
      mounted = fixtures.mountedBackup({ decodeBackupBase64: () => { throw defaultTyped; } });
      expect((await mounted.client.post('/api/backup/restore/apply').send({ archiveBase64: 'x' }))).toMatchObject({
        status: 400, body: { code: 'RESTORE_APPLY_FAILED' }
      });
      const protectedDefault = Object.assign(new Error('protected default'), { name: 'ProtectedRestorePreviewError' });
      mounted = fixtures.mountedBackup({ buildRestorePreview: jest.fn(async () => { throw protectedDefault; }) });
      expect((await mounted.client.post('/api/backup/restore/dry-run').send({ archiveBase64: validLegacy.buffer.toString('base64') }))).toMatchObject({
        status: 409, body: { code: 'RESTORE_PREVIEW_FAILED' }
      });
    } finally {
      fixtures.cleanTestDir();
    }
  });
});
