'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  makeProfile,
  canonical,
  exactDate,
  hasExactKeys,
  profileHash,
  validateProfile
} = require('../lib/resident-profile-schema');
const { contextEpoch } = require('../lib/occupancy-authority');
const { createResidentProfileAuthorityService } = require('../lib/services/resident-profile-authority');
const { createResidentReferenceMediaService } = require('../lib/services/resident-reference-media');
const {
  deriveResidentIndex,
  markdownText,
  projectResidentHistory,
  validateResidentHistory
} = require('../lib/resident-history-projection');

const HIGHLIGHT_ID = '123e4567-e89b-42d3-a456-426614174000';

function tempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'evergreen-ev02-'));
}

function authority(overrides = {}) {
  const resident = {
    id: 'fern',
    name: 'Fern',
    species: 'Abronia graminea',
    active: false,
    arrival_date: null,
    departure_date: null,
    archive_reason: null,
    ...overrides.resident
  };
  const period = {
    resident_id: resident.id,
    start_at: '2020-01-01T00:00:00.000Z',
    end_at: '2024-01-01T00:00:00.000Z',
    arrival_date: null,
    departure_date: null,
    recognition_namespace: 'occ-12345678',
    primary: true,
    ...overrides.period
  };
  const value = {
    schema_version: 2,
    installation_timezone: 'UTC',
    provenance: { source: 'test' },
    residents: [resident],
    primary_resident_id: null,
    periods: [period],
    ...overrides.authority
  };
  value.context_epoch = contextEpoch(value);
  return value;
}

function profileArgs(value = {}) {
  return {
    terrariumId: 'forest-1',
    residentId: 'fern',
    story: 'A factual story.',
    highlights: [{ id: HIGHLIGHT_ID, date: null, text: 'Moved to the upper canopy.' }],
    ...value
  };
}

function serviceFixture(options = {}) {
  const root = tempRoot();
  const notesDir = path.join(root, 'notes');
  const terrariumDir = path.join(notesDir, 'forest-1');
  const profileRoot = path.join(root, 'resident-profile-authority');
  fs.mkdirSync(terrariumDir, { recursive: true });
  const current = options.authority || authority();
  const loadAuthority = jest.fn(() => current);
  const lifecycleRepairFence = jest.fn(async () => {});
  const withBaselineMutationLock = jest.fn(async (_lock, callback) => callback());
  const tPaths = { notesDir: terrariumDir, baselineJsonFile: path.join(terrariumDir, 'enclosure_baseline.json') };
  const service = createResidentProfileAuthorityService({
    notesDir,
    profileRoot,
    loadAuthority,
    tPathsFor: () => tPaths,
    lifecycleRepairFence,
    withBaselineMutationLock,
    ...options.deps
  });
  return { current, lifecycleRepairFence, loadAuthority, notesDir, profileRoot, root, service, tPaths, withBaselineMutationLock };
}

describe('EV-02 protected profile schema', () => {
  test('creates canonical profiles and validates exact, bounded content', () => {
    const value = makeProfile(profileArgs());
    expect(validateProfile(value, { terrariumId: 'forest-1', residentId: 'fern' })).toEqual({ valid: true, value });
    expect(profileHash({ ...value, revision: '0'.repeat(64) })).toBe(value.revision);
    expect(() => makeProfile(profileArgs({ highlights: [{ id: HIGHLIGHT_ID, date: '2024-02-30', text: 'x' }] }))).toThrow('PROFILE_HIGHLIGHT_INVALID');
    expect(() => makeProfile(profileArgs({ story: 'x'.repeat(12001) }))).toThrow('PROFILE_VALUE_INVALID');
    expect(exactDate(null)).toBe(true);
    expect(exactDate(1)).toBe(false);
    expect(exactDate('bad')).toBe(false);
    expect(exactDate('2024-02-29')).toBe(true);
    expect(canonical([1, { b: true, a: null }])).toBe('[1,{"a":null,"b":true}]');
    expect(hasExactKeys([], [])).toBe(false);
  });

  test.each([
    [{}, 'PROFILE_UNKNOWN_FIELD'],
    [{ ...makeProfile(profileArgs()), extra: true }, 'PROFILE_UNKNOWN_FIELD'],
    [{ ...makeProfile(profileArgs()), format: 'wrong' }, 'PROFILE_FORMAT_INVALID'],
    [{ ...makeProfile(profileArgs()), terrarium_id: '../bad' }, 'PROFILE_VALUE_INVALID'],
    [{ ...makeProfile(profileArgs()), revision: 'bad' }, 'PROFILE_VALUE_INVALID'],
    [{ ...makeProfile(profileArgs()), highlights: [{ id: HIGHLIGHT_ID, date: null, text: '' }] }, 'PROFILE_HIGHLIGHT_INVALID'],
    [{ ...makeProfile(profileArgs()), revision: '0'.repeat(64) }, 'PROFILE_REVISION_INVALID']
  ])('rejects invalid profile %#', (value, error) => {
    expect(validateProfile(value)).toEqual({ valid: false, error });
  });

  test('rejects duplicate highlights and subject mismatches', () => {
    const highlight = { id: HIGHLIGHT_ID, date: '2024-02-29', text: 'Fact' };
    const duplicate = makeProfile(profileArgs({ highlights: [highlight] }));
    duplicate.highlights = [highlight, highlight];
    duplicate.revision = profileHash(duplicate);
    expect(validateProfile(duplicate).error).toBe('PROFILE_HIGHLIGHT_INVALID');
    const value = makeProfile(profileArgs({ highlights: [highlight] }));
    expect(validateProfile(value, { terrariumId: 'other' }).error).toBe('PROFILE_TERRARIUM_MISMATCH');
    expect(validateProfile(value, { residentId: 'other' }).error).toBe('PROFILE_RESIDENT_MISMATCH');
  });
});

describe('EV-02 protected profile authority service', () => {
  test('persists and deletes under the exact baseline lock with epoch/revision CAS', async () => {
    const fixture = serviceFixture();
    const created = await fixture.service.put({ ...profileArgs(), context_epoch: fixture.current.context_epoch });
    expect(fixture.withBaselineMutationLock).toHaveBeenCalledWith(`${fixture.tPaths.baselineJsonFile}.mutation-lock`, expect.any(Function));
    expect(fixture.lifecycleRepairFence).toHaveBeenCalledWith(fixture.tPaths);
    expect(fixture.loadAuthority).toHaveBeenCalledTimes(1);
    await expect(fixture.service.get(profileArgs())).resolves.toEqual(created);
    const stat = fs.statSync(fixture.service.fileFor('forest-1', 'fern'));
    expect(stat.mode & 0o777).toBe(0o600);

    await expect(fixture.service.put({ ...profileArgs(), context_epoch: fixture.current.context_epoch, expected_revision: '0'.repeat(64) }))
      .rejects.toMatchObject({ code: 'PROFILE_REVISION_CONFLICT' });
    await expect(fixture.service.put({ ...profileArgs(), context_epoch: '0'.repeat(64), expected_revision: created.revision }))
      .rejects.toMatchObject({ code: 'PROFILE_EPOCH_CONFLICT' });
    await expect(fixture.service.delete({ ...profileArgs(), context_epoch: fixture.current.context_epoch, expected_revision: created.revision }))
      .resolves.toEqual({ deleted: true, revision: null });
    await expect(fixture.service.delete({ ...profileArgs(), context_epoch: fixture.current.context_epoch }))
      .resolves.toEqual({ deleted: false, revision: null });
  });

  test('fails closed for invalid, active, malformed, and corrupt authorities/profiles', async () => {
    const fixture = serviceFixture();
    expect(() => fixture.service.fileFor('../bad', 'fern')).toThrow(expect.objectContaining({ code: 'PROFILE_ID_INVALID' }));
    fixture.current.residents[0].active = true;
    fixture.current.residents[0].departure_date = null;
    fixture.current.residents[0].archive_reason = null;
    fixture.current.periods[0].end_at = null;
    delete fixture.current.periods[0].archive_reason;
    fixture.current.periods[0].primary = true;
    fixture.current.primary_resident_id = 'fern';
    fixture.current.context_epoch = contextEpoch(fixture.current);
    await expect(fixture.service.put({ ...profileArgs(), context_epoch: fixture.current.context_epoch }))
      .rejects.toMatchObject({ code: 'PROFILE_RESIDENT_NOT_ARCHIVED' });
    fixture.current.schema_version = 3;
    fixture.current.context_epoch = contextEpoch(fixture.current);
    await expect(fixture.service.put({ ...profileArgs(), context_epoch: fixture.current.context_epoch }))
      .rejects.toMatchObject({ code: 'PROFILE_AUTHORITY_UNAVAILABLE' });

    fixture.current.schema_version = 2;
    fixture.current.residents[0].active = false;
    fixture.current.primary_resident_id = null;
    fixture.current.periods[0].end_at = '2024-01-01T00:00:00.000Z';
    fixture.current.periods[0].departure_date = null;
    delete fixture.current.periods[0].archive_reason;
    fixture.current.context_epoch = contextEpoch(fixture.current);
    const file = fixture.service.fileFor('forest-1', 'fern');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{bad', { mode: 0o600 });
    await expect(fixture.service.get(profileArgs())).rejects.toMatchObject({ code: 'PROFILE_UNAVAILABLE' });
  });

  test('rejects unsafe authority roots and symlinked subject directories', async () => {
    const root = tempRoot();
    const notesDir = path.join(root, 'notes');
    fs.mkdirSync(notesDir);
    expect(() => createResidentProfileAuthorityService({
      notesDir,
      profileRoot: path.join(notesDir, 'profiles'),
      loadAuthority: () => authority(),
      tPathsFor: () => ({ baselineJsonFile: path.join(notesDir, 'baseline.json') })
    })).toThrow('Resident profile authority and NOTES_DIR must not overlap');

    const fixture = serviceFixture();
    fs.mkdirSync(fixture.profileRoot);
    fs.symlinkSync(fixture.root, path.join(fixture.profileRoot, 'forest-1'));
    await expect(fixture.service.put({ ...profileArgs(), context_epoch: fixture.current.context_epoch }))
      .rejects.toMatchObject({ code: 'RESIDENT_PROFILE_AUTHORITY_SYMLINK' });
  });

  test('rejects incomplete dependencies and unavailable baseline paths', async () => {
    expect(() => createResidentProfileAuthorityService({})).toThrow(expect.objectContaining({ code: 'PROFILE_DEPENDENCY_INVALID' }));
    const fixture = serviceFixture({ deps: { tPathsFor: () => null } });
    await expect(fixture.service.put({ ...profileArgs(), context_epoch: fixture.current.context_epoch }))
      .rejects.toMatchObject({ code: 'PROFILE_AUTHORITY_UNAVAILABLE' });
  });

  test('uses a single locked authority read so reactivation cannot interleave', async () => {
    const fixture = serviceFixture();
    await fixture.service.put({ ...profileArgs(), context_epoch: fixture.current.context_epoch });
    expect(fixture.loadAuthority).toHaveBeenCalledTimes(1);
  });

  test('locks and revalidates archived state for GET and DELETE', async () => {
    const fixture = serviceFixture();
    const created = await fixture.service.put({ ...profileArgs(), context_epoch: fixture.current.context_epoch });
    fixture.withBaselineMutationLock.mockClear();
    fixture.lifecycleRepairFence.mockClear();
    fixture.loadAuthority.mockClear();

    await expect(fixture.service.get(profileArgs())).resolves.toEqual(created);
    expect(fixture.withBaselineMutationLock).toHaveBeenCalledWith(`${fixture.tPaths.baselineJsonFile}.mutation-lock`, expect.any(Function));
    expect(fixture.lifecycleRepairFence).toHaveBeenCalledWith(fixture.tPaths);
    expect(fixture.loadAuthority).toHaveBeenCalledTimes(1);

    fixture.current.residents[0].active = true;
    fixture.current.primary_resident_id = 'fern';
    fixture.current.periods[0].end_at = null;
    fixture.current.periods[0].departure_date = null;
    delete fixture.current.periods[0].archive_reason;
    fixture.current.context_epoch = contextEpoch(fixture.current);
    await expect(fixture.service.get(profileArgs())).rejects.toMatchObject({ code: 'PROFILE_RESIDENT_NOT_ARCHIVED' });
    await expect(fixture.service.delete({ ...profileArgs(), context_epoch: fixture.current.context_epoch, expected_revision: created.revision }))
      .rejects.toMatchObject({ code: 'PROFILE_RESIDENT_NOT_ARCHIVED' });
    expect(fs.existsSync(fixture.service.fileFor('forest-1', 'fern'))).toBe(true);

    fixture.current.residents[0].active = false;
    fixture.current.primary_resident_id = null;
    fixture.current.periods[0].end_at = '2024-01-01T00:00:00.000Z';
    fixture.current.context_epoch = contextEpoch(fixture.current);
    fixture.withBaselineMutationLock.mockClear();
    fixture.lifecycleRepairFence.mockClear();
    fixture.loadAuthority.mockClear();
    await expect(fixture.service.delete({ ...profileArgs(), context_epoch: fixture.current.context_epoch, expected_revision: created.revision }))
      .resolves.toEqual({ deleted: true, revision: null });
    expect(fixture.withBaselineMutationLock).toHaveBeenCalledWith(`${fixture.tPaths.baselineJsonFile}.mutation-lock`, expect.any(Function));
    expect(fixture.lifecycleRepairFence).toHaveBeenCalledWith(fixture.tPaths);
    expect(fixture.loadAuthority).toHaveBeenCalledTimes(1);
  });

  test('rejects reverse root overlap, realpath aliases, and final-file symlinks', async () => {
    const root = tempRoot();
    const notesDir = path.join(root, 'notes');
    fs.mkdirSync(notesDir);
    expect(() => createResidentProfileAuthorityService({
      notesDir,
      profileRoot: root,
      loadAuthority: () => authority(),
      tPathsFor: () => ({ baselineJsonFile: path.join(notesDir, 'baseline.json') })
    })).toThrow(expect.objectContaining({ code: 'RESIDENT_PROFILE_AUTHORITY_ROOT_UNSAFE' }));

    const aliasRoot = path.join(root, 'alias-root');
    fs.symlinkSync(notesDir, aliasRoot);
    const aliased = createResidentProfileAuthorityService({
      notesDir,
      profileRoot: aliasRoot,
      loadAuthority: () => authority(),
      tPathsFor: () => ({ notesDir, baselineJsonFile: path.join(notesDir, 'baseline.json') }),
      withBaselineMutationLock: (_lock, callback) => callback()
    });
    await expect(aliased.get(profileArgs())).rejects.toMatchObject({ code: 'RESIDENT_PROFILE_AUTHORITY_SYMLINK' });

    const fixture = serviceFixture();
    const created = await fixture.service.put({ ...profileArgs(), context_epoch: fixture.current.context_epoch });
    const profileFile = fixture.service.fileFor('forest-1', 'fern');
    const external = path.join(fixture.root, 'external-profile.json');
    fs.renameSync(profileFile, external);
    fs.symlinkSync(external, profileFile);
    await expect(fixture.service.get(profileArgs())).rejects.toMatchObject({ code: 'PROFILE_UNAVAILABLE' });
    await expect(fixture.service.delete({ ...profileArgs(), context_epoch: fixture.current.context_epoch, expected_revision: created.revision }))
      .rejects.toMatchObject({ code: 'PROFILE_UNAVAILABLE' });
    expect(fs.lstatSync(profileFile).isSymbolicLink()).toBe(true);
  });

  test('rejects descriptor-realpath overlap independently of lexical and symlink checks', async () => {
    const root = tempRoot();
    const notesDir = path.join(root, 'notes');
    const profileRoot = path.join(root, 'profiles');
    fs.mkdirSync(notesDir);
    fs.mkdirSync(profileRoot);
    const fsImpl = {
      ...fs,
      constants: fs.constants,
      realpathSync: jest.fn(value => String(value).startsWith('/proc/self/fd/') ? notesDir : fs.realpathSync(value))
    };
    const service = createResidentProfileAuthorityService({
      fs: fsImpl,
      notesDir,
      profileRoot,
      loadAuthority: () => authority(),
      tPathsFor: () => ({ notesDir, baselineJsonFile: path.join(notesDir, 'baseline.json') }),
      withBaselineMutationLock: (_lock, callback) => callback()
    });
    await expect(service.get(profileArgs())).rejects.toMatchObject({ code: 'RESIDENT_PROFILE_AUTHORITY_ROOT_UNSAFE' });
    expect(fsImpl.realpathSync).toHaveBeenCalledWith(expect.stringMatching(/^\/proc\/self\/fd\//));
  });

  test('rejects a valid same-directory final-file symlink through O_NOFOLLOW', async () => {
    const fixture = serviceFixture();
    const created = await fixture.service.put({ ...profileArgs(), context_epoch: fixture.current.context_epoch });
    const profileFile = fixture.service.fileFor('forest-1', 'fern');
    const sibling = path.join(path.dirname(profileFile), 'sibling.json');
    fs.writeFileSync(sibling, `${JSON.stringify(created)}\n`, { mode: 0o600 });
    fs.unlinkSync(profileFile);
    fs.symlinkSync('sibling.json', profileFile);
    await expect(fixture.service.get(profileArgs())).rejects.toMatchObject({ code: 'PROFILE_UNAVAILABLE' });
    expect(fs.lstatSync(profileFile).isSymbolicLink()).toBe(true);
  });

  test('fsyncs directory creation, file publication, and deletion', async () => {
    const fsImpl = { ...fs, constants: fs.constants, fsyncSync: jest.fn(descriptor => fs.fsyncSync(descriptor)) };
    const fixture = serviceFixture({ deps: { fs: fsImpl } });
    const created = await fixture.service.put({ ...profileArgs(), context_epoch: fixture.current.context_epoch });
    const publishSyncs = fsImpl.fsyncSync.mock.calls.length;
    expect(publishSyncs).toBeGreaterThanOrEqual(4);
    await fixture.service.delete({ ...profileArgs(), context_epoch: fixture.current.context_epoch, expected_revision: created.revision });
    expect(fsImpl.fsyncSync.mock.calls.length).toBeGreaterThan(publishSyncs);
  });
});

describe('EV-02 selected reference media', () => {
  function mediaFixture(overrides = {}) {
    const root = tempRoot();
    const notesDir = path.join(root, 'notes', 'forest-1');
    const file = path.join(notesDir, 'residents', 'fern', 'profile.jpg');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, Buffer.from([0xff, 0xd8, 0xff, 1]));
    const current = authority({ resident: { photo: 'residents/fern/profile.jpg', reference_photos: {} } });
    const service = createResidentReferenceMediaService({
      loadAuthority: () => current,
      tPathsFor: () => ({ notesDir }),
      ...overrides
    });
    return { current, file, notesDir, root, service };
  }

  test('catalogues canonical slots and returns a caller-owned verified descriptor', () => {
    const fixture = mediaFixture();
    const catalogue = fixture.service.catalogueFor({ terrariumId: 'forest-1', residentId: 'fern' });
    expect(catalogue).toHaveLength(1);
    expect(catalogue[0]).toMatchObject({
      media_id: 'resident-reference:profile',
      slot: 'profile',
      relativePath: 'residents/fern/profile.jpg'
    });
    const resolved = fixture.service.resolve({ terrariumId: 'forest-1', residentId: 'fern', mediaId: 'resident-reference:profile' });
    expect(resolved).toMatchObject({ media_id: 'resident-reference:profile', slot: 'profile', size: 4 });
    expect(fs.fstatSync(resolved.descriptor).isFile()).toBe(true);
    resolved.close();
    resolved.close();
    expect(() => fs.fstatSync(resolved.descriptor)).toThrow();
  });

  test('referenceFor returns the canonical root, relative path and FILE_KEYS identity', () => {
    const fixture = mediaFixture();
    const reference = fixture.service.referenceFor({ terrariumId: 'forest-1', residentId: 'fern', slot: 'profile' });
    expect(reference.root).toBe(fixture.notesDir);
    expect(reference.relativePath).toBe('residents/fern/profile.jpg');
    expect(Object.keys(reference.identity).sort()).toEqual(['ctimeMs', 'dev', 'ino', 'mtimeMs', 'size']);
    expect(reference.identity.size).toBe(4);
    expect(fixture.service.referenceFor({ terrariumId: 'forest-1', residentId: 'fern', slot: 'head' })).toBeNull();
    expect(fixture.service.referenceFor({ terrariumId: 'forest-1', residentId: 'moss', slot: 'profile' })).toBeNull();
    expect(fixture.service.referenceFor({ terrariumId: 'forest-1', residentId: 'fern', slot: '../profile' })).toBeNull();
  });

  test('catalogueFor exposes canonical rows with identity and no display_url', () => {
    const fixture = mediaFixture();
    const reference = fixture.service.referenceFor({ terrariumId: 'forest-1', residentId: 'fern', slot: 'profile' });
    expect(fixture.service.catalogueFor({ terrariumId: 'forest-1', residentId: 'fern' })).toEqual([{
      media_id: 'resident-reference:profile',
      slot: 'profile',
      relativePath: 'residents/fern/profile.jpg',
      identity: reference.identity
    }]);
    // The catalogue exposes no display_url; the retired /api/images/residents route is gone.
    expect(fixture.service.catalogueFor({ terrariumId: 'forest-1', residentId: 'fern' })[0]).not.toHaveProperty('display_url');
    expect(fixture.service.catalogueFor({ terrariumId: 'forest-1', residentId: 'moss' })).toEqual([]);
  });

  test('catalogueFor skips a canonical slot whose file is missing or invalid', () => {
    const fixture = mediaFixture();
    // The resident still declares the canonical slot value, but the file is gone: the row is
    // skipped rather than emitting a reference for a non-existent photo.
    fs.unlinkSync(fixture.file);
    expect(fixture.service.catalogueFor({ terrariumId: 'forest-1', residentId: 'fern' })).toEqual([]);
  });

  test('referenceFor reuses the frozen guards for symlinks, content and non-archived residents', () => {
    const fixture = mediaFixture();
    fs.unlinkSync(fixture.file);
    fs.symlinkSync(path.join(fixture.root, 'outside.jpg'), fixture.file);
    fs.writeFileSync(path.join(fixture.root, 'outside.jpg'), Buffer.from([0xff, 0xd8, 0xff, 1]));
    expect(fixture.service.referenceFor({ terrariumId: 'forest-1', residentId: 'fern', slot: 'profile' })).toBeNull();
    fs.rmSync(fixture.file, { force: true });
    fs.writeFileSync(fixture.file, Buffer.from([0xff, 0xd8]));
    expect(fixture.service.referenceFor({ terrariumId: 'forest-1', residentId: 'fern', slot: 'profile' })).toBeNull();
    fs.writeFileSync(fixture.file, 'not jpeg');
    expect(fixture.service.referenceFor({ terrariumId: 'forest-1', residentId: 'fern', slot: 'profile' })).toBeNull();
    fixture.current.residents[0].active = true;
    fixture.current.context_epoch = contextEpoch(fixture.current);
    expect(fixture.service.referenceFor({ terrariumId: 'forest-1', residentId: 'fern', slot: 'profile' })).toBeNull();
  });

  test('fails closed for invalid IDs, metadata, authority, content, and symlinks', () => {
    const fixture = mediaFixture();
    expect(fixture.service.resolve({ terrariumId: 'forest-1', residentId: 'fern', mediaId: 'bad' })).toBeNull();
    fixture.current.residents[0].photo = 'photos/other.jpg';
    fixture.current.context_epoch = contextEpoch(fixture.current);
    expect(fixture.service.catalogueFor({ terrariumId: 'forest-1', residentId: 'fern' })).toEqual([]);
    expect(fixture.service.resolve({ terrariumId: 'forest-1', residentId: 'fern', mediaId: 'resident-reference:profile' })).toBeNull();

    fixture.current.residents[0].photo = 'residents/fern/profile.jpg';
    fixture.current.context_epoch = contextEpoch(fixture.current);
    fs.writeFileSync(fixture.file, 'not jpeg');
    expect(fixture.service.resolve({ terrariumId: 'forest-1', residentId: 'fern', mediaId: 'resident-reference:profile' })).toBeNull();
    fs.unlinkSync(fixture.file);
    fs.symlinkSync(path.join(fixture.root, 'outside.jpg'), fixture.file);
    fs.writeFileSync(path.join(fixture.root, 'outside.jpg'), Buffer.from([0xff, 0xd8, 0xff, 1]));
    expect(fixture.service.resolve({ terrariumId: 'forest-1', residentId: 'fern', mediaId: 'resident-reference:profile' })).toBeNull();
    fs.rmSync(path.dirname(fixture.file), { recursive: true, force: true });
    fs.mkdirSync(path.dirname(fixture.file), { recursive: true });
    fs.mkdirSync(fixture.file);
    expect(fixture.service.resolve({ terrariumId: 'forest-1', residentId: 'fern', mediaId: 'resident-reference:profile' })).toBeNull();
    fs.rmSync(fixture.file, { recursive: true });
    fs.writeFileSync(fixture.file, Buffer.from([0xff, 0xd8]));
    expect(fixture.service.resolve({ terrariumId: 'forest-1', residentId: 'fern', mediaId: 'resident-reference:profile' })).toBeNull();
    fs.writeFileSync(fixture.file, Buffer.from([0xff, 0xd8, 0xff, 1]));
    const realpath = fs.realpathSync;
    let procCalls = 0;
    const fakeFs = { ...fs, constants: fs.constants, realpathSync(value) {
      if (String(value).startsWith('/proc/self/fd/')) { procCalls += 1; return procCalls === 2 ? path.join(fixture.notesDir, 'other.jpg') : realpath(value); }
      return realpath(value);
    } };
    const escaped = createResidentReferenceMediaService({ fs: fakeFs, loadAuthority: () => fixture.current,
      tPathsFor: () => ({ notesDir: fixture.notesDir }) });
    expect(escaped.resolve({ terrariumId: 'forest-1', residentId: 'fern', mediaId: 'resident-reference:profile' })).toBeNull();
  });

  test('honors auth and operational exclusion callbacks', () => {
    const auth = mediaFixture({ authProtected: () => true });
    expect(auth.service.resolve({ terrariumId: 'forest-1', residentId: 'fern', mediaId: 'resident-reference:profile' })).toBeNull();
    const operational = mediaFixture({ operationalReason: () => 'excluded' });
    expect(operational.service.resolve({ terrariumId: 'forest-1', residentId: 'fern', mediaId: 'resident-reference:profile' })).toBeNull();
  });

  test('rejects incomplete dependencies, invalid subjects, and intermediate symlink escapes', () => {
    expect(() => createResidentReferenceMediaService({})).toThrow('RESIDENT_REFERENCE_MEDIA_DEPENDENCY_INVALID');
    const fixture = mediaFixture();
    expect(fixture.service.catalogueFor({ terrariumId: '../bad', residentId: 'fern' })).toEqual([]);
    const outside = path.join(fixture.root, 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'profile.jpg'), Buffer.from([0xff, 0xd8, 0xff, 1]));
    fs.rmSync(path.join(fixture.notesDir, 'residents'), { recursive: true });
    fs.symlinkSync(outside, path.join(fixture.notesDir, 'residents'));
    expect(fixture.service.resolve({ terrariumId: 'forest-1', residentId: 'fern', mediaId: 'resident-reference:profile' })).toBeNull();
  });
});

describe('EV-02 resident history and chronology', () => {
  test('projects only archived lifecycle identity and renders escaped factual chronology', () => {
    const current = authority({
      resident: { identity_notes: 'private', false_positive_notes: 'private', care_profile_id: 'care-1' },
      period: { arrival_date: null, departure_date: null, archive_reason: undefined }
    });
    const history = projectResidentHistory(current, 'fern', 'forest-1');
    expect(history.identity).not.toHaveProperty('identity_notes');
    expect(history.identity).not.toHaveProperty('false_positive_notes');
    expect(history.identity).not.toHaveProperty('care_profile_id');
    expect(validateResidentHistory(history)).toEqual({ valid: true, value: history });
    const markdown = deriveResidentIndex(history, {
      story: 'Line one\n# not a heading',
      highlights: [{ id: HIGHLIGHT_ID, date: null, text: '*factual*' }]
    }, [{ slot: 'profile' }]);
    expect(markdown).toContain('Arrival date not recorded → Departure date not recorded — Reason not recorded');
    expect(markdown).toContain('Highlight date not recorded: \\*factual\\*');
    expect(markdown).toContain('Line one \\# not a heading');
    expect(markdown).toContain('[profile](media/profile.jpg)');
  });

  test('rejects active, missing, open, malformed, and unknown history', () => {
    expect(() => projectResidentHistory(authority({ resident: { active: true }, period: { end_at: null, departure_date: null } }), 'fern', 'forest-1')).toThrow();
    expect(() => projectResidentHistory(authority(), 'missing', 'forest-1')).toThrow('RESIDENT_HISTORY_RESIDENT_MISSING');
    const open = authority({ period: { end_at: null, departure_date: null, archive_reason: undefined } });
    open.residents[0].active = false;
    open.context_epoch = contextEpoch(open);
    expect(() => projectResidentHistory(open, 'fern', 'forest-1')).toThrow();
    const history = projectResidentHistory(authority(), 'fern', 'forest-1');
    expect(validateResidentHistory({ ...history, extra: true }).error).toBe('RESIDENT_HISTORY_INVALID');
    expect(validateResidentHistory({ ...history, periods: [{ ...history.periods[0], unknown: true }] }).error).toBe('RESIDENT_HISTORY_PERIOD_INVALID');
    expect(() => deriveResidentIndex(history, null, [{ slot: 'unknown' }])).toThrow('RESIDENT_HISTORY_MEDIA_INVALID');
    expect(() => deriveResidentIndex(history, null, [{ slot: 'profile' }, { slot: 'profile' }])).toThrow('RESIDENT_HISTORY_MEDIA_INVALID');
  });

  test('validates identity, lifecycle, archive reasons, and direct Markdown helpers', () => {
    const base = projectResidentHistory(authority(), 'fern', 'forest-1');
    expect(markdownText(null)).toBe('');
    expect(validateResidentHistory({ ...base, identity: { ...base.identity, gender_confirmed: 'yes' } }).error).toBe('RESIDENT_HISTORY_INVALID');
    expect(validateResidentHistory({ ...base, archive_reason: 'unknown' }).error).toBe('RESIDENT_HISTORY_INVALID');
    expect(validateResidentHistory({ ...base, periods: [{ ...base.periods[0], end_at: 'bad' }] }).error).toBe('RESIDENT_HISTORY_PERIOD_INVALID');
    const reasons = ['deceased', 'rehomed', 'other', null];
    const history = { ...base, periods: reasons.map((reason, index) => ({
      ...base.periods[0],
      start_at: `202${index}-01-01T00:00:00.000Z`,
      end_at: `202${index}-02-01T00:00:00.000Z`,
      archive_reason: reason,
      recognition_namespace: `occ-1234567${index}`
    })) };
    const markdown = deriveResidentIndex(history);
    expect(markdown).toContain('Deceased');
    expect(markdown).toContain('Rehomed');
    expect(markdown).toContain('Other');
    expect(markdown).toContain('Reason not recorded');
  });

  test('canonicalizes date-only schema-v2 boundaries and sorts periods', () => {
    const current = authority({
      resident: { arrival_date: '2022-01-01', departure_date: '2022-12-31', archive_reason: 'rehomed' },
      authority: { periods: [
        {
          resident_id: 'fern', start_date: '2022-01-01', end_date: '2023-01-01',
          arrival_date: '2022-01-01', departure_date: '2022-12-31', archive_reason: 'rehomed',
          recognition_namespace: 'occ-22222222', primary: true
        },
        {
          resident_id: 'fern', start_date: '2020-01-01', end_date: '2021-01-01',
          arrival_date: '2020-01-01', departure_date: '2020-12-31', archive_reason: 'other',
          recognition_namespace: 'occ-11111111', primary: true
        }
      ] }
    });
    current.context_epoch = contextEpoch(current);
    const history = projectResidentHistory(current, 'fern', 'forest-1');
    expect(history.periods.map(period => [period.start_at, period.end_at])).toEqual([
      ['2020-01-01T00:00:00.000Z', '2021-01-01T00:00:00.000Z'],
      ['2022-01-01T00:00:00.000Z', '2023-01-01T00:00:00.000Z']
    ]);
    expect(history).toMatchObject({ arrival_date: '2022-01-01', departure_date: '2022-12-31', archive_reason: 'rehomed' });
  });

  test('rejects overlapping, noncanonical, unsorted, and projection-inconsistent portable history', () => {
    const base = projectResidentHistory(authority(), 'fern', 'forest-1');
    const earlier = { ...base.periods[0], start_at: '2019-01-01T00:00:00.000Z', end_at: '2020-06-01T00:00:00.000Z', recognition_namespace: 'occ-earlier1' };
    const overlapping = { ...base.periods[0], start_at: '2020-01-01T00:00:00.000Z', end_at: '2021-01-01T00:00:00.000Z', recognition_namespace: 'occ-overlap1' };
    expect(validateResidentHistory({ ...base, periods: [earlier, overlapping] }).error).toBe('RESIDENT_HISTORY_PERIOD_INVALID');
    expect(validateResidentHistory({ ...base, periods: [{ ...base.periods[0], start_at: '2020-01-01T00:00:00Z' }] }).error)
      .toBe('RESIDENT_HISTORY_PERIOD_INVALID');
    const late = { ...base.periods[0], start_at: '2025-01-01T00:00:00.000Z', end_at: '2026-01-01T00:00:00.000Z', recognition_namespace: 'occ-later111' };
    expect(validateResidentHistory({ ...base, periods: [late, earlier], arrival_date: earlier.arrival_date,
      departure_date: earlier.departure_date, archive_reason: earlier.archive_reason }).error).toBe('RESIDENT_HISTORY_PERIOD_INVALID');
    expect(validateResidentHistory({ ...base, departure_date: '2023-12-31' }).error).toBe('RESIDENT_HISTORY_PROJECTION_MISMATCH');
    expect(validateResidentHistory({ ...base, arrival_date: '2019-12-31' }).error).toBe('RESIDENT_HISTORY_PROJECTION_MISMATCH');
    expect(validateResidentHistory({ ...base, archive_reason: 'other' }).error).toBe('RESIDENT_HISTORY_PROJECTION_MISMATCH');
  });
});
