'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createZipBuffer, readZipEntryBuffer, sha256Hex } = require('../lib/archive-helper');
const { contextEpoch } = require('../lib/occupancy-authority');
const { buildProtectedResidentManifest, protectedManifestBytes, sha256 } = require('../lib/protected-resident-manifest');
const { deriveResidentIndex, projectResidentHistory } = require('../lib/resident-history-projection');
const { makeProfile } = require('../lib/resident-profile-schema');
const { buildProtectedRestorePreview, classifyRestoreManifest } = require('../lib/restore-protected-preview');
const { createResidentProfileAuthorityService } = require('../lib/services/resident-profile-authority');
const { createRoutesBackupFixtures } = require('./routes-backup-demo-fixtures');
const { restoreJobPaths } = require('../lib/restore-jobs');

const GENERATED_AT = '2026-08-14T12:00:00.000Z';

function versionedAuthority({ residentId = 'fern', reason = 'rehomed', arrival = '2020-01-01', departure = '2024-01-01', active = false } = {}) {
  const resident = {
    id: residentId, name: 'Fern', species: 'Abronia graminea', active,
    arrival_date: arrival, departure_date: active ? null : departure, archive_reason: active ? null : reason
  };
  const authority = {
    schema_version: 2, installation_timezone: 'UTC', provenance: { source: 'test' },
    residents: [resident], primary_resident_id: active ? residentId : null,
    periods: [{
      resident_id: residentId, start_at: `${arrival || '2020-01-01'}T00:00:00.000Z`,
      end_at: active ? null : '2024-01-02T00:00:00.000Z', arrival_date: arrival,
      departure_date: active ? null : departure, recognition_namespace: `occ-${residentId}-12345678`,
      ...(active ? { primary: true } : { archive_reason: reason, primary: true })
    }]
  };
  authority.context_epoch = contextEpoch(authority);
  return authority;
}

function targetAuthority() {
  const authority = {
    schema_version: 2, installation_timezone: 'UTC', provenance: { source: 'target' },
    residents: [{ id: 'current', name: 'Current', species: 'Anolis', active: true, arrival_date: '2025-01-01', departure_date: null, archive_reason: null }],
    primary_resident_id: 'current',
    periods: [{ resident_id: 'current', start_at: '2025-01-01T00:00:00.000Z', end_at: null,
      arrival_date: '2025-01-01', departure_date: null, recognition_namespace: 'occ-current-12345678', primary: true }],
    environment: { targets: { temperature_day: [22, 26] } },
    care_profiles: [{ id: 'care', markdown: 'private care' }]
  };
  authority.context_epoch = contextEpoch(authority);
  return authority;
}

async function protectedArchive({ source = versionedAuthority(), media = [], profile, mutateManifest, extraEntries = [], directories = [] } = {}) {
  const residentId = source.residents[0].id;
  const history = projectResidentHistory(source, residentId, 'forest-1');
  const portableProfile = profile || makeProfile({ terrariumId: 'forest-1', residentId, story: 'A factual story.', highlights: [] });
  const historyBytes = Buffer.from(`${JSON.stringify(history)}\n`);
  const profileBytes = Buffer.from(`${JSON.stringify(portableProfile)}\n`);
  const chronologyBytes = Buffer.from(deriveResidentIndex(history, portableProfile, media.map(item => ({ slot: item.slot }))));
  const payloads = [
    { path: 'protected/resident-history.json', category: 'resident_history', bytes: historyBytes },
    { path: 'protected/resident-profile.json', category: 'resident_profile', bytes: profileBytes },
    { path: 'protected/chronology.md', category: 'derived_index', bytes: chronologyBytes },
    ...media.map(item => ({ path: `protected/media/${item.slot}.jpg`, category: 'resident_media',
      media_id: `resident-reference:${item.slot}`, bytes: item.bytes }))
  ];
  let manifest = buildProtectedResidentManifest({ generatedAt: GENERATED_AT, terrariumId: 'forest-1', residentId,
    sourceContextEpoch: source.context_epoch, omissions: [], files: payloads.map(item => ({
      path: item.path, category: item.category, size: item.bytes.length, sha256: sha256(item.bytes),
      ...(item.media_id ? { media_id: item.media_id } : {})
    })) });
  if (mutateManifest) manifest = mutateManifest(manifest, payloads);
  const archive = await createZipBuffer([
    { name: 'backup-manifest.json', buffer: protectedManifestBytes(manifest) },
    ...directories.map(name => ({ name, isDirectory: true })),
    ...payloads.map(item => ({ name: item.path, buffer: item.bytes })),
    ...extraEntries
  ]);
  return { ...archive, history, profile: portableProfile, manifest, payloads };
}

function targetFixture({ baseline = targetAuthority(), registry, profile } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ev02-preview-'));
  const notesDir = path.join(root, 'notes');
  const terrariumDir = path.join(notesDir, 'forest-1');
  const profileRoot = path.join(root, 'profiles');
  fs.mkdirSync(terrariumDir, { recursive: true });
  const baselineJsonFile = path.join(terrariumDir, 'enclosure_baseline.json');
  fs.writeFileSync(baselineJsonFile, JSON.stringify(baseline));
  const registryValue = registry || { default_terrarium: 'forest-1', terrariums: [{ id: 'forest-1', role: 'animal', name: 'Forest' }] };
  const registryRawBytes = Buffer.from(JSON.stringify(registryValue, null, 2));
  const tPaths = { terrariumId: 'forest-1', notesDir: terrariumDir, residentsDir: path.join(terrariumDir, 'residents'),
    baselineJsonFile, baselineFile: path.join(terrariumDir, 'enclosure_baseline.txt') };
  const profileService = createResidentProfileAuthorityService({ profileRoot, notesDir,
    loadAuthority: () => JSON.parse(fs.readFileSync(baselineJsonFile)), tPathsFor: () => tPaths,
    withBaselineMutationLock: (_lock, callback) => callback() });
  if (profile) {
    const file = profileService.fileFor('forest-1', profile.resident_id);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(profile)}\n`, { mode: 0o600 });
  }
  return { root, notesDir, profileRoot, profileService, registry: registryValue, registryRawBytes, tPaths,
    getTerrariumPathsStrict: id => id === 'forest-1' ? tPaths : (() => { throw new Error('unexpected fallback'); })() };
}

async function previewArchive(archive, fixture) {
  return buildProtectedRestorePreview({ archive: archive.buffer, archiveSha256: archive.sha256,
    notesDir: fixture.notesDir, registry: fixture.registry, registryRawBytes: fixture.registryRawBytes,
    profileService: fixture.profileService, getTerrariumPathsStrict: fixture.getTerrariumPathsStrict,
    generateBaselineMarkdown: value => `# ${value.primary_resident_id || 'No active residents'}\n` });
}

describe('EV-02 Phase 2a classification and strict parsing', () => {
  test('classifies exact v1, exact protected v2, malformed, and unsupported manifests without fallthrough', async () => {
    const protectedValue = await protectedArchive();
    expect((await classifyRestoreManifest(protectedValue.buffer)).kind).toBe('protected');
    const v1 = await createZipBuffer([{ name: 'backup-manifest.json', content: JSON.stringify({ format: 'terrarium-tracker-backup', version: 1 }) }]);
    expect((await classifyRestoreManifest(v1.buffer)).kind).toBe('v1');
    const v1Extra = await createZipBuffer([{ name: 'backup-manifest.json', content: JSON.stringify({ format: 'terrarium-tracker-backup', version: 1, archive_scope: 'ignored-by-v1' }) }]);
    expect((await classifyRestoreManifest(v1Extra.buffer)).kind).toBe('v1');
    const malformed = await createZipBuffer([{ name: 'backup-manifest.json', content: '{bad' }]);
    expect(await classifyRestoreManifest(malformed.buffer)).toMatchObject({ kind: 'unsupported', code: 'UNSUPPORTED_MANIFEST' });
    const unknown = await createZipBuffer([{ name: 'backup-manifest.json', content: JSON.stringify({ format: 'terrarium-tracker-backup', version: 3 }) }]);
    expect((await classifyRestoreManifest(unknown.buffer)).kind).toBe('unsupported');
    await expect(classifyRestoreManifest(Buffer.from('not zip'))).resolves.toEqual({ kind: 'not_archive' });
  });

  test('rejects duplicate manifest/payload, symlink, extra payload, checksum, size, subject, chronology, and JPEG faults', async () => {
    const base = await protectedArchive();
    const duplicateManifest = await createZipBuffer([
      { name: 'backup-manifest.json', buffer: protectedManifestBytes(base.manifest) },
      { name: 'backup-manifest.json', buffer: protectedManifestBytes(base.manifest) }
    ]);
    await expect(classifyRestoreManifest(duplicateManifest.buffer)).rejects.toMatchObject({ code: 'PROTECTED_PAYLOAD_CLOSURE' });
    const extra = await protectedArchive({ extraEntries: [{ name: 'protected/extra.txt', content: 'extra' }] });
    expect((await classifyRestoreManifest(extra.buffer)).kind).toBe('unsupported');
    const symlink = await protectedArchive({ extraEntries: [{ name: 'protected/link', symlinkTarget: '../auth' }] });
    await expect(classifyRestoreManifest(symlink.buffer)).rejects.toMatchObject({ code: 'SYMLINK_ENTRY' });
    const badHash = await protectedArchive({ mutateManifest: value => ({ ...value,
      files: value.files.map((file, index) => index ? file : { ...file, sha256: '0'.repeat(64) }) }) });
    await expect(previewArchive(badHash, targetFixture())).rejects.toMatchObject({ code: 'CHECKSUM_MISMATCH' });
    const badSize = await protectedArchive({ mutateManifest: value => ({ ...value,
      files: value.files.map((file, index) => index ? file : { ...file, size: file.size + 1 }) }) });
    await expect(previewArchive(badSize, targetFixture())).rejects.toMatchObject({ code: 'SIZE_MISMATCH' });
    const badSubject = await protectedArchive({ mutateManifest: value => ({ ...value,
      subject: { ...value.subject, source_context_epoch: '0'.repeat(64) } }) });
    await expect(previewArchive(badSubject, targetFixture())).rejects.toMatchObject({ code: 'PROTECTED_HISTORY_MISMATCH' });
    const badIndex = await protectedArchive({ mutateManifest: (value, payloads) => {
      const index = payloads.find(item => item.category === 'derived_index');
      index.bytes = Buffer.from('wrong chronology');
      return { ...value, files: value.files.map(file => file.category === 'derived_index'
        ? { ...file, size: index.bytes.length, sha256: sha256(index.bytes) } : file) };
    } });
    await expect(previewArchive(badIndex, targetFixture())).rejects.toMatchObject({ code: 'PROTECTED_INDEX_MISMATCH' });
    const badJpeg = await protectedArchive({ media: [{ slot: 'profile', bytes: Buffer.from('not jpeg') }] });
    await expect(previewArchive(badJpeg, targetFixture())).rejects.toMatchObject({ code: 'PROTECTED_MEDIA_INVALID' });
  });

  test('rejects every unmanifested directory entry, including canonical implied paths', async () => {
    const archive = await protectedArchive({ directories: ['protected/', 'protected/media/'] });
    expect(await classifyRestoreManifest(archive.buffer)).toMatchObject({ kind: 'unsupported', code: 'PROTECTED_PAYLOAD_CLOSURE' });
    const arbitrary = await protectedArchive({ directories: ['unmanifested/'] });
    expect(await classifyRestoreManifest(arbitrary.buffer)).toMatchObject({ kind: 'unsupported', code: 'PROTECTED_PAYLOAD_CLOSURE' });
  });

  test('covers v1-without-manifest and protected preview dependency failures', async () => {
    const noManifest = await createZipBuffer([{ name: 'notes/terrariums.json', content: '{}' }]);
    expect((await classifyRestoreManifest(noManifest.buffer)).kind).toBe('v1');
    const archive = await protectedArchive(); const fixture = targetFixture();
    await expect(buildProtectedRestorePreview({ archive: archive.buffer, archiveSha256: archive.sha256,
      notesDir: fixture.notesDir, registry: { terrariums: 'bad' }, registryRawBytes: Buffer.from('{"terrariums":"bad"}'),
      profileService: fixture.profileService, getTerrariumPathsStrict: fixture.getTerrariumPathsStrict,
      generateBaselineMarkdown: () => '' })).rejects.toMatchObject({ code: 'PROTECTED_TERRARIUM_NOT_FOUND' });
    await expect(buildProtectedRestorePreview({ archive: noManifest.buffer, archiveSha256: noManifest.sha256,
      notesDir: fixture.notesDir, registry: fixture.registry, registryRawBytes: fixture.registryRawBytes,
      profileService: fixture.profileService, getTerrariumPathsStrict: fixture.getTerrariumPathsStrict,
      generateBaselineMarkdown: () => '' })).rejects.toMatchObject({ code: 'UNSUPPORTED_MANIFEST' });
    await expect(buildProtectedRestorePreview({ archive: archive.buffer, archiveSha256: archive.sha256,
      notesDir: fixture.notesDir, registry: fixture.registry, registryRawBytes: fixture.registryRawBytes,
      profileService: fixture.profileService, generateBaselineMarkdown: () => '' })).rejects.toMatchObject({ code: 'PROTECTED_TARGET_PATH_UNAVAILABLE' });
    await expect(buildProtectedRestorePreview({ archive: archive.buffer, archiveSha256: archive.sha256,
      notesDir: fixture.notesDir, registry: fixture.registry, registryRawBytes: fixture.registryRawBytes,
      profileService: fixture.profileService, getTerrariumPathsStrict: () => ({ ...fixture.tPaths, terrariumId: 'wrong' }),
      generateBaselineMarkdown: () => '' })).rejects.toMatchObject({ code: 'PROTECTED_TARGET_PATH_UNAVAILABLE' });
    await expect(buildProtectedRestorePreview({ archive: archive.buffer, archiveSha256: archive.sha256,
      notesDir: fixture.notesDir, registry: fixture.registry, registryRawBytes: fixture.registryRawBytes,
      profileService: fixture.profileService, getTerrariumPathsStrict: fixture.getTerrariumPathsStrict })).rejects.toMatchObject({ code: 'PROTECTED_BASELINE_RENDERER_REQUIRED' });
    await expect(buildProtectedRestorePreview({ archive: archive.buffer, archiveSha256: archive.sha256,
      notesDir: fixture.notesDir, registry: fixture.registry, registryRawBytes: null,
      profileService: fixture.profileService, getTerrariumPathsStrict: fixture.getTerrariumPathsStrict,
      generateBaselineMarkdown: () => '' })).rejects.toMatchObject({ code: 'PROTECTED_REGISTRY_SNAPSHOT_REQUIRED' });
    await expect(buildProtectedRestorePreview({ archive: archive.buffer, archiveSha256: archive.sha256,
      notesDir: fixture.notesDir, registry: fixture.registry, registryRawBytes: Buffer.from('{bad'),
      profileService: fixture.profileService, getTerrariumPathsStrict: fixture.getTerrariumPathsStrict,
      generateBaselineMarkdown: () => '' })).rejects.toMatchObject({ code: 'PROTECTED_REGISTRY_SNAPSHOT_REQUIRED' });
  });

  test('rejects malformed profile payload, invalid baseline epoch, and existing-history projection failure', async () => {
    const malformed = await protectedArchive({ mutateManifest: (value, payloads) => {
      const profilePayload = payloads.find(item => item.category === 'resident_profile'); profilePayload.bytes = Buffer.from('{bad');
      return { ...value, files: value.files.map(file => file.category === 'resident_profile'
        ? { ...file, size: profilePayload.bytes.length, sha256: sha256(profilePayload.bytes) } : file) };
    } });
    await expect(previewArchive(malformed, targetFixture())).rejects.toMatchObject({ code: 'PROTECTED_PROFILE_INVALID' });
    const invalidProfile = await protectedArchive({ profile: { ...makeProfile({ terrariumId: 'forest-1', residentId: 'fern' }), story: 42 } });
    await expect(previewArchive(invalidProfile, targetFixture())).rejects.toMatchObject({ code: 'PROTECTED_PROFILE_INVALID' });
    const archive = await protectedArchive(); const mismatch = targetFixture();
    const live = JSON.parse(fs.readFileSync(mismatch.tPaths.baselineJsonFile)); live.context_epoch = '0'.repeat(64);
    fs.writeFileSync(mismatch.tPaths.baselineJsonFile, JSON.stringify(live));
    await expect(previewArchive(archive, mismatch)).rejects.toMatchObject({ code: 'PROFILE_AUTHORITY_UNAVAILABLE' });
    const source = versionedAuthority(); const existing = JSON.parse(JSON.stringify(source)); existing.periods[0].recognition_namespace = 'bad'; existing.context_epoch = contextEpoch(existing);
    await expect(previewArchive(await protectedArchive({ source }), targetFixture({ baseline: existing }))).rejects.toMatchObject({ code: 'PROFILE_AUTHORITY_UNAVAILABLE' });
  });

  test('fails closed when the required target baseline disappears before its anchored snapshot', async () => {
    const archive = await protectedArchive(); const fixture = targetFixture();
    fs.unlinkSync(fixture.tPaths.baselineJsonFile);
    await expect(previewArchive(archive, fixture)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  test('propagates a generic anchored target read error', async () => {
    const archive = await protectedArchive(); const fixture = targetFixture(); const original = fs.openSync;
    const baseline = JSON.parse(fs.readFileSync(fixture.tPaths.baselineJsonFile));
    const profileService = { withRestoreTarget: async (_args, callback) => callback({ authority: baseline, resident: null, profile: null,
      profilePreimage: { exists: false, size: 0, sha256: null }, profileBytes: null }) };
    const open = jest.spyOn(fs, 'openSync').mockImplementation((file, ...args) => {
      if (String(file).endsWith('/enclosure_baseline.json')) throw Object.assign(new Error('denied'), { code: 'EACCES' });
      return original.call(fs, file, ...args);
    });
    try {
      await expect(buildProtectedRestorePreview({ archive: archive.buffer, archiveSha256: archive.sha256, notesDir: fixture.notesDir,
        registry: fixture.registry, registryRawBytes: fixture.registryRawBytes, profileService,
        getTerrariumPathsStrict: fixture.getTerrariumPathsStrict, generateBaselineMarkdown: () => '' })).rejects.toMatchObject({ code: 'EACCES' });
    }
    finally { open.mockRestore(); }
  });
});

describe('EV-02 Phase 2a merge planning and invariants', () => {
  test.each([
    ['deceased', '2020-01-01', '2024-01-01'],
    ['rehomed', null, null],
    ['other', '2020-01-01', null]
  ])('plans archived resident addition for reason/date combination %#', async (reason, arrival, departure) => {
    const archive = await protectedArchive({ source: versionedAuthority({ reason, arrival, departure }) });
    const fixture = targetFixture();
    const beforeRegistry = Buffer.from(fixture.registryRawBytes);
    const beforeBaseline = fs.readFileSync(fixture.tPaths.baselineJsonFile);
    const result = await previewArchive(archive, fixture);
    expect(result.publicPreview).toMatchObject({ action: 'add_archived_resident', profile_action: 'write',
      confirmation_hash: archive.sha256, live_writes_performed: false, derived_index_verified: true });
    expect(result.publicPreview).not.toHaveProperty('preimages');
    expect(result.publicPreview).not.toHaveProperty('plan_hash');
    expect(JSON.stringify(result.publicPreview)).not.toContain(fixture.root);
    expect(Buffer.from(fixture.registryRawBytes)).toEqual(beforeRegistry);
    expect(fs.readFileSync(fixture.tPaths.baselineJsonFile)).toEqual(beforeBaseline);
    expect(JSON.stringify(result.plan)).not.toContain(fixture.root);
    expect(result.plan).not.toHaveProperty('merged_baseline_bytes');
    expect(result.plan.archive_sha256).toBe(archive.sha256);
    expect(result.plan.invariant_proof).toEqual(expect.objectContaining({ registry_unchanged: true, active_targets_unchanged: true }));
  });

  test('plans idempotent archived profile/media and rejects active or mismatched history', async () => {
    const source = versionedAuthority();
    const archive = await protectedArchive({ source, media: [{ slot: 'profile', bytes: Buffer.from([0xff, 0xd8, 0xff, 1]) }] });
    const matching = targetFixture({ baseline: JSON.parse(JSON.stringify(source)), profile: archive.profile });
    const result = await previewArchive(archive, matching);
    expect(result.publicPreview).toMatchObject({ action: 'profile_media_only', profile_action: 'no_change',
      media_actions: [{ slot: 'profile', action: 'write' }] });
    const active = targetFixture({ baseline: versionedAuthority({ active: true }) });
    await expect(previewArchive(archive, active)).rejects.toMatchObject({ code: 'PROFILE_RESIDENT_NOT_ARCHIVED' });
    const changed = versionedAuthority();
    changed.residents[0].name = 'Different';
    changed.context_epoch = contextEpoch(changed);
    await expect(previewArchive(archive, targetFixture({ baseline: changed }))).rejects.toMatchObject({ code: 'PROTECTED_RESIDENT_CONFLICT' });

    const withUnrelated = JSON.parse(JSON.stringify(source));
    withUnrelated.residents.push({ id: 'other', name: 'Other', species: 'Anolis', active: false });
    withUnrelated.periods.push({ resident_id: 'other', start_at: '2010-01-01T00:00:00.000Z', end_at: '2011-01-01T00:00:00.000Z',
      arrival_date: null, departure_date: null, recognition_namespace: 'occ-other-12345678', primary: false });
    withUnrelated.context_epoch = contextEpoch(withUnrelated);
    await expect(previewArchive(archive, targetFixture({ baseline: withUnrelated }))).resolves.toMatchObject({
      publicPreview: { action: 'profile_media_only' }
    });
  });

  test('rejects profile/media conflicts, destination symlinks, missing exact targets, aliases, and references', async () => {
    const source = versionedAuthority();
    const media = [{ slot: 'profile', bytes: Buffer.from([0xff, 0xd8, 0xff, 1]) }];
    const archive = await protectedArchive({ source, media });
    const conflictingProfile = makeProfile({ terrariumId: 'forest-1', residentId: 'fern', story: 'different', highlights: [] });
    await expect(previewArchive(archive, targetFixture({ baseline: source, profile: conflictingProfile })))
      .rejects.toMatchObject({ code: 'PROTECTED_PROFILE_CONFLICT' });
    const mediaConflict = targetFixture();
    const mediaFile = path.join(mediaConflict.tPaths.residentsDir, 'fern', 'profile.jpg');
    fs.mkdirSync(path.dirname(mediaFile), { recursive: true });
    fs.writeFileSync(mediaFile, Buffer.from([0xff, 0xd8, 0xff, 9]));
    await expect(previewArchive(archive, mediaConflict)).rejects.toMatchObject({ code: 'PROTECTED_MEDIA_CONFLICT' });
    fs.unlinkSync(mediaFile);
    fs.symlinkSync(path.join(mediaConflict.root, 'outside.jpg'), mediaFile);
    await expect(previewArchive(archive, mediaConflict)).rejects.toMatchObject({ code: 'DESTINATION_SYMLINK' });
    const missing = targetFixture({ registry: { default_terrarium: 'other', terrariums: [{ id: 'other', aliases: ['forest-1'], role: 'animal' }] } });
    await expect(previewArchive(archive, missing)).rejects.toMatchObject({ code: 'PROTECTED_TERRARIUM_NOT_FOUND' });
    const reference = targetFixture({ registry: { default_terrarium: 'forest-1', terrariums: [{ id: 'forest-1', role: 'reference' }] } });
    await expect(previewArchive(archive, reference)).rejects.toMatchObject({ code: 'PROTECTED_REFERENCE_TERRARIUM' });
  });

  test('plans non-profile media references, no-change bytes, and rejects existing conflicting references', async () => {
    const source = versionedAuthority();
    source.residents[0].reference_photos = { head: 'residents/fern/head.jpg' };
    source.context_epoch = contextEpoch(source);
    const bytes = Buffer.from([0xff, 0xd8, 0xff, 2]);
    const archive = await protectedArchive({ source, media: [{ slot: 'head', bytes }] });
    const matching = targetFixture({ baseline: source });
    const file = path.join(matching.tPaths.residentsDir, 'fern', 'head.jpg'); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, bytes);
    const result = await previewArchive(archive, matching);
    expect(result.publicPreview.media_actions).toEqual([{ slot: 'head', action: 'no_change' }]);
    const conflicting = versionedAuthority(); conflicting.residents[0].reference_photos = { head: 'residents/fern/other.jpg' }; conflicting.context_epoch = contextEpoch(conflicting);
    await expect(previewArchive(archive, targetFixture({ baseline: conflicting }))).rejects.toMatchObject({ code: 'PROTECTED_MEDIA_REFERENCE_CONFLICT' });

    const withoutReferences = versionedAuthority();
    const additive = await protectedArchive({ source: withoutReferences, media: [{ slot: 'head', bytes }] });
    const added = await previewArchive(additive, targetFixture());
    expect(added.publicPreview.media_actions).toEqual([{ slot: 'head', action: 'write' }]);
  });

  test('accepts equivalent reordered profile bytes and binds no-change output to target preimage', async () => {
    const source = versionedAuthority();
    const archive = await protectedArchive({ source });
    const reordered = Object.fromEntries(Object.entries(archive.profile).reverse());
    const fixture = targetFixture({ baseline: source, profile: reordered });
    const result = await previewArchive(archive, fixture);
    expect(result.publicPreview.profile_action).toBe('no_change');
    expect(result.plan.output.profile_sha256).toBe(result.plan.target.profile_sha256);
  });

  test('rejects mismatched raw/parsed registry generation and target path symlinks even without media', async () => {
    const archive = await protectedArchive();
    const mismatch = targetFixture();
    mismatch.registryRawBytes = Buffer.from(JSON.stringify({ default_terrarium: 'other', terrariums: [{ id: 'other' }] }));
    await expect(previewArchive(archive, mismatch)).rejects.toMatchObject({ code: 'PROTECTED_REGISTRY_SNAPSHOT_MISMATCH' });
    const symlinkFixture = targetFixture();
    const realBaseline = path.join(symlinkFixture.root, 'real-baseline.json');
    fs.renameSync(symlinkFixture.tPaths.baselineJsonFile, realBaseline);
    fs.symlinkSync(realBaseline, symlinkFixture.tPaths.baselineJsonFile);
    await expect(previewArchive(archive, symlinkFixture)).rejects.toMatchObject({ code: 'PROTECTED_TARGET_PATH_UNSAFE' });
    const directoryFixture = targetFixture();
    const originalTerrarium = directoryFixture.tPaths.notesDir;
    const movedTerrarium = path.join(directoryFixture.root, 'moved-terrarium');
    fs.renameSync(originalTerrarium, movedTerrarium);
    fs.symlinkSync(movedTerrarium, originalTerrarium);
    await expect(previewArchive(archive, directoryFixture)).rejects.toMatchObject({ code: 'PROTECTED_TARGET_PATH_UNSAFE' });
  });
});

describe('EV-02 Phase 2a HTTP/job dispatch', () => {
  const fixtures = createRoutesBackupFixtures('temp_routes_ev02_phase2a');
  beforeEach(() => fixtures.resetFixtures());
  afterAll(() => fixtures.cleanTestDir());

  test('synchronous valid protected restore requires a job without acquiring or leaking the legacy guard', async () => {
    const archive = await protectedArchive();
    const { client, router } = fixtures.mountedBackup();
    const body = { archiveBase64: archive.buffer.toString('base64') };
    const dryRun = await client.post('/api/backup/restore/dry-run').send(body);
    expect(dryRun).toMatchObject({ status: 409, body: { code: 'PROTECTED_RESTORE_JOB_REQUIRED' } });
    const apply = await client.post('/api/backup/restore/apply').send(body);
    expect(apply).toMatchObject({ status: 409, body: { code: 'PROTECTED_RESTORE_JOB_REQUIRED' } });
    expect(router.restoreLockState.activeJobId).toBeNull();
  });

  test('synchronous missing/malformed archives retain typed errors without lock leakage', async () => {
    const { client, router } = fixtures.mountedBackup();
    const missing = await client.post('/api/backup/restore/apply').send({});
    expect(missing.status).toBeGreaterThanOrEqual(400);
    const malformed = await client.post('/api/backup/restore/apply').send({ archiveBase64: Buffer.from('not zip').toString('base64') });
    expect(malformed.status).toBeGreaterThanOrEqual(400);
    expect(router.restoreLockState.activeJobId).toBeNull();
  });

  async function stageProtected(withProof = false, acquireRestoreFenceFn) {
    const archive = await protectedArchive();
    const baseline = targetAuthority();
    fixtures.writeRegistry({ default_terrarium: 'forest-1', terrariums: [{ id: 'forest-1', role: 'animal', name: 'Forest' }] });
    const terrariumDir = path.join(fixtures.notesDir, 'forest-1');
    fs.mkdirSync(terrariumDir, { recursive: true });
    fs.writeFileSync(path.join(terrariumDir, 'enclosure_baseline.json'), JSON.stringify(baseline));
    const profileRoot = path.join(fixtures.testDir, 'profiles');
    const tPaths = { terrariumId: 'forest-1', notesDir: terrariumDir, residentsDir: path.join(terrariumDir, 'residents'),
      baselineJsonFile: path.join(terrariumDir, 'enclosure_baseline.json'), baselineFile: path.join(terrariumDir, 'enclosure_baseline.txt') };
    const profileService = createResidentProfileAuthorityService({ profileRoot, notesDir: fixtures.notesDir,
      loadAuthority: () => JSON.parse(fs.readFileSync(tPaths.baselineJsonFile)), tPathsFor: () => tPaths,
      withBaselineMutationLock: (_lock, callback) => callback() });
    const mount = () => {
      const readRegistryPublicationState = () => null;
      const readRegistrySnapshot = () => ({ registry: fixtures.loadRegistry(), sha256: sha256Hex(fs.readFileSync(path.join(fixtures.notesDir, 'terrariums.json'))) });
      const options = withProof ? {
        nowFn: Date.now, readRegistryPublicationState, readRestoreRegistrySnapshot: readRegistrySnapshot,
        reportRestoreFence: { epoch: () => 0, isBlocked: () => instance.router.restoreBlocked() },
        registryRestoreRecovery: require('../lib/restore-job/registry-recovery').createRegistryRestoreRecovery({
          stagingDir: require('../lib/restore-jobs').resolveRestoreStagingDir({ notesDir: fixtures.notesDir, env: {} }),
          notesDir: fixtures.notesDir, readRegistryPublicationState, readRegistrySnapshot
        })
      } : {};
      const instance = fixtures.mountedBackup({
        ...options, acquireRestoreFenceFn,
        registryFile: path.join(fixtures.notesDir, 'terrariums.json'),
        getTerrariumPathsStrict: id => id === 'forest-1' ? tPaths : null,
        generateBaselineMarkdown: value => `# ${value.primary_resident_id || 'No active residents'}\n`,
        persistBaseline: ({ jsonFile, markdownFile, jsonContent, markdown }) => { fs.writeFileSync(jsonFile, jsonContent); fs.writeFileSync(markdownFile, markdown); },
        protectedResidentProfileGroup: { profileService, mediaService: {}, exportService: {} }
      });
      return instance;
    };
    const { client, router } = mount();
    const upload = await client.post('/api/backup/restore/jobs').attach('archive', archive.buffer, 'protected.zip');
    const response = await client.post(`/api/backup/restore/jobs/${upload.body.id}/preview`).send({});
    expect(response.status).toBe(200);
    return { client, router, upload, response, mount, tPaths };
  }

  test('job preview persists bounded immutable plan but returns only keeper-safe preview', async () => {
    const { response, upload, router } = await stageProtected();
    expect(response.body.preview).toMatchObject({ confirmation_hash: upload.body.sha256, action: 'add_archived_resident' });
    expect(response.body.preview).not.toHaveProperty('preimages');
    expect(response.body.preview).not.toHaveProperty('plan_hash');
    const job = router.restoreJobs.get(upload.body.id);
    expect(job.protectedPlan).toMatchObject({ archive_sha256: upload.body.sha256, plan_hash: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(JSON.stringify(job.protectedPlan)).not.toContain(fixtures.testDir);
    expect(JSON.stringify(job.protectedPlan)).not.toContain('merged_baseline_bytes');
    const record = JSON.parse(fs.readFileSync(restoreJobPaths(router.restoreStagingDir, upload.body.id).recordPath));
    expect(record.protectedPlan).toEqual(job.protectedPlan);
  });

  test.each(['clean', 'removal', 'removal and marker'])('peer restore proof after protected abort: %s', async fault => {
    const fails = fault !== 'clean';
    const { router, client, upload, mount, tPaths } = await stageProtected(true);
    const { id } = upload.body;
    const { recordPath, uploadPath } = restoreJobPaths(router.restoreStagingDir, id);
    const sidecar = path.join(router.restoreStagingDir, `restore-protected-${id}.d`);
    const baseline = fs.readFileSync(tPaths.baselineJsonFile);
    const sibling = path.join(fixtures.notesDir, 'primary/photos/keeper.jpg');
    const base = '/api/backup/restore/jobs';
    const missing = require('node:crypto').randomUUID();
    const header = 'X-Restore-Reload';
    const proof = async current => {
      const app = require('express')();
      app.use((req, res, next) => {
        req.auth = { user: { id: 'synthetic', role: 'owner' }, session: { id: 'fixture' } };
        next();
      });
      app.use(current);
      const result = await fixtures.request(app).get(`${base}/${missing}`).set(header,
        encodeURIComponent(JSON.stringify(['b'.repeat(32), 'synthetic', 'forest-1', 'a'.repeat(64), 'overwrite']))).expect(404);
      return result.headers[header.toLowerCase()];
    };
    expect(await proof(router)).toBeDefined();
    expect(fs.existsSync(sidecar)).toBe(true);
    expect(router.restoreJobs.get(id).protectedCheckpoint).toBeFalsy();
    const remove = fs.rmSync;
    const write = fs.writeFileSync;
    const disk = jest.spyOn(fs, 'writeFileSync').mockImplementation((name, bytes, options) => {
      if (fault === 'removal and marker' && String(name).startsWith(`${recordPath}.`) && JSON.parse(bytes).cleanupPending) {
        throw Object.assign(new Error('full'), { code: 'ENOSPC' });
      }
      return write(name, bytes, options);
    });
    const spy = jest.spyOn(fs, 'rmSync').mockImplementation((name, options) => {
      if (fails && name === sidecar) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      return remove(name, options);
    });
    try {
      const result = await client.post(`${base}/${id}/abort`).expect(200);
      expect(result.body.status).toBe('aborted');
    } finally { spy.mockRestore(); disk.mockRestore(); }
    const stamps = [];
    let current = router;
    for (let i = 0; i < 3; i++) {
      if (i) current = mount().router;
      for (const name of [recordPath, uploadPath, sidecar]) expect(fs.existsSync(name)).toBe(fails);
      if (fails) {
        const record = JSON.parse(fs.readFileSync(recordPath));
        expect(record.status).toBe('aborted');
        expect(Boolean(record.cleanupPending)).toBe(fault === 'removal');
        expect(Boolean(current.restoreJobs.get(id).cleanupPending)).toBe(!i || fault === 'removal');
      } else expect(current.restoreJobs.get(id)?.cleanupPending).toBeUndefined();
      expect(current.restoreBlocked()).toBe(false);
      stamps.push(await proof(current), await proof(current));
    }
    await current.cleanupRestoreJobs(Date.now() + require('../lib/restore-jobs').restoreJobTtlMs({}));
    for (const name of [recordPath, uploadPath, sidecar]) expect(fs.existsSync(name)).toBe(false);
    expect(await proof(current)).toBeDefined();
    expect(fs.readFileSync(tPaths.baselineJsonFile)).toEqual(baseline);
    expect(fs.readFileSync(sibling, 'utf8')).toBe('photo');
    expect(stamps).toEqual(Array(6).fill(fails ? undefined : expect.any(String)));
  });

  test.each([
    ['typed', Object.assign(new Error('/private typed'), { name: 'ProtectedRestorePreviewError', code: 'PRIVATE_TYPED', status: 409 }), 409],
    ['generic', new Error('/private generic'), 500]
  ])('protected preview %s staging failure is sanitized and discards in-memory plan aliases', async (_kind, failure, status) => {
    const archive = await protectedArchive(); const baseline = targetAuthority();
    fixtures.writeRegistry({ default_terrarium: 'forest-1', terrariums: [{ id: 'forest-1', role: 'animal' }] });
    const terrariumDir = path.join(fixtures.notesDir, 'forest-1'); fs.mkdirSync(terrariumDir, { recursive: true });
    const baselineJsonFile = path.join(terrariumDir, 'enclosure_baseline.json');
    fs.writeFileSync(baselineJsonFile, JSON.stringify(baseline));
    const tPaths = { terrariumId: 'forest-1', notesDir: terrariumDir, residentsDir: path.join(terrariumDir, 'residents'),
      baselineJsonFile, baselineFile: path.join(terrariumDir, 'enclosure_baseline.txt') };
    const profileService = createResidentProfileAuthorityService({ profileRoot: path.join(fixtures.testDir, `preview-failure-${status}`), notesDir: fixtures.notesDir,
      loadAuthority: () => baseline, tPathsFor: () => tPaths, withBaselineMutationLock: (_lock, callback) => callback() });
    const { client, router } = fixtures.mountedBackup({ registryFile: path.join(fixtures.notesDir, 'terrariums.json'), getTerrariumPathsStrict: () => tPaths,
      generateBaselineMarkdown: () => '# baseline\n', protectedResidentProfileGroup: { profileService, mediaService: {}, exportService: {} },
      protectedRestoreApply: { stagePreview: () => { throw failure; }, preflight: jest.fn(), apply: jest.fn(), abort: jest.fn() } });
    const upload = await client.post('/api/backup/restore/jobs').attach('archive', archive.buffer, 'protected.zip');
    const response = await client.post(`/api/backup/restore/jobs/${upload.body.id}/preview`).send({});
    expect(response.status).toBe(status); expect(JSON.stringify(response.body)).not.toContain('/private');
    expect(router.restoreJobs.get(upload.body.id).protectedPlan).toBeUndefined();
    expect(router.restoreJobs.get(upload.body.id).protectedPreview).toBeUndefined();
  });

  test('protected job apply rejection leaves both lock representations absent', async () => {
    const archive = await protectedArchive();
    const baseline = targetAuthority();
    fixtures.writeRegistry({ default_terrarium: 'forest-1', terrariums: [{ id: 'forest-1', role: 'animal' }] });
    const terrariumDir = path.join(fixtures.notesDir, 'forest-1');
    fs.mkdirSync(terrariumDir, { recursive: true });
    fs.writeFileSync(path.join(terrariumDir, 'enclosure_baseline.json'), JSON.stringify(baseline));
    const tPaths = { terrariumId: 'forest-1', notesDir: terrariumDir, residentsDir: path.join(terrariumDir, 'residents'),
      baselineJsonFile: path.join(terrariumDir, 'enclosure_baseline.json'), baselineFile: path.join(terrariumDir, 'enclosure_baseline.txt') };
    const profileService = createResidentProfileAuthorityService({ profileRoot: path.join(fixtures.testDir, 'apply-profiles'), notesDir: fixtures.notesDir,
      loadAuthority: () => baseline, tPathsFor: () => tPaths, withBaselineMutationLock: (_lock, callback) => callback() });
    const { client, router } = fixtures.mountedBackup({ registryFile: path.join(fixtures.notesDir, 'terrariums.json'),
      getTerrariumPathsStrict: () => tPaths,
      generateBaselineMarkdown: value => `# ${value.primary_resident_id || 'No active residents'}\n`,
      persistBaseline: ({ jsonFile, markdownFile, jsonContent, markdown }) => { fs.writeFileSync(jsonFile, jsonContent); fs.writeFileSync(markdownFile, markdown); },
      protectedResidentProfileGroup: { profileService, mediaService: {}, exportService: {} } });
    const upload = await client.post('/api/backup/restore/jobs').attach('archive', archive.buffer, 'protected.zip');
    const preview = await client.post(`/api/backup/restore/jobs/${upload.body.id}/preview`).send({});
    expect(preview.body).toEqual(expect.objectContaining({ preview: expect.any(Object) }));
    const apply = await client.post(`/api/backup/restore/jobs/${upload.body.id}/apply`).send({ sha256: upload.body.sha256, mode: 'additive' });
    expect(apply.body).toEqual(expect.objectContaining({ success: true }));
    expect(router.restoreLockState.activeJobId).toBeNull();
    expect(fs.existsSync(path.join(router.restoreStagingDir, 'restore.lock'))).toBe(false);
  });

  test.each(['in-process', 'router-restart'])('actual route apply interruption resumes via %s with the same durable token', async (recoveryMode) => {
    const archive = await protectedArchive({ media: [{ slot: 'profile', bytes: Buffer.from([0xff, 0xd8, 0xff, 1]) }] });
    const baseline = targetAuthority();
    fixtures.writeRegistry({ default_terrarium: 'forest-1', terrariums: [{ id: 'forest-1', role: 'animal' }] });
    const terrariumDir = path.join(fixtures.notesDir, 'forest-1'); fs.mkdirSync(terrariumDir, { recursive: true });
    const baselineJsonFile = path.join(terrariumDir, 'enclosure_baseline.json'); const baselineFile = path.join(terrariumDir, 'enclosure_baseline.txt');
    fs.writeFileSync(baselineJsonFile, JSON.stringify(baseline)); fs.writeFileSync(baselineFile, '# initial\n');
    const tPaths = { terrariumId: 'forest-1', notesDir: terrariumDir, residentsDir: path.join(terrariumDir, 'residents'), baselineJsonFile, baselineFile };
    let liveAuthority = baseline; let failOnce = true;
    const makeOverrides = fault => {
      const profileService = createResidentProfileAuthorityService({ profileRoot: path.join(fixtures.testDir, 'route-resume-profiles'), notesDir: fixtures.notesDir,
        loadAuthority: () => liveAuthority, tPathsFor: () => tPaths, withBaselineMutationLock: (_lock, callback) => callback() });
      return { registryFile: path.join(fixtures.notesDir, 'terrariums.json'), getTerrariumPathsStrict: () => tPaths,
        generateBaselineMarkdown: value => `# ${value.primary_resident_id || 'No active residents'}\n`,
        persistBaseline: ({ jsonFile, markdownFile, jsonContent, markdown }) => { fs.writeFileSync(jsonFile, jsonContent); fs.writeFileSync(markdownFile, markdown); liveAuthority = JSON.parse(jsonContent); },
        protectedRestoreFault: fault, protectedResidentProfileGroup: { profileService, mediaService: {}, exportService: {} } };
    };
    const first = fixtures.mountedBackup(makeOverrides(phase => { if (phase === 'media:profile' && failOnce) { failOnce = false; throw new Error('simulated crash'); } }));
    const upload = await first.client.post('/api/backup/restore/jobs').attach('archive', archive.buffer, 'protected.zip');
    expect(upload.status).toBe(201);
    expect(upload.body).toMatchObject({ id: expect.any(String), sha256: archive.sha256 });
    const preview = await first.client.post(`/api/backup/restore/jobs/${upload.body.id}/preview`).send({});
    expect(preview).toMatchObject({ status: 200, body: { preview: expect.any(Object) } });
    const interrupted = await first.client.post(`/api/backup/restore/jobs/${upload.body.id}/apply`).send({ sha256: upload.body.sha256, mode: 'additive' });
    expect(interrupted).toMatchObject({ status: 500, body: { code: expect.any(String) } });
    const interruptedJob = first.router.restoreJobs.get(upload.body.id);
    expect(interruptedJob).toMatchObject({ status: 'interrupted', protectedOperationToken: expect.any(String) });
    const token = interruptedJob.protectedOperationToken;
    const resumeRouter = recoveryMode === 'in-process' ? first : fixtures.mountedBackup(makeOverrides(undefined));
    expect(resumeRouter.router.restoreJobs.get(upload.body.id)).toMatchObject({ status: 'interrupted', protectedOperationToken: token });
    const resumed = await resumeRouter.client.post(`/api/backup/restore/jobs/${upload.body.id}/apply`).send({ sha256: upload.body.sha256, mode: 'additive' });
    expect(resumed).toMatchObject({ status: 200, body: { success: true } });
    expect(resumeRouter.router.restoreJobs.get(upload.body.id)).toMatchObject({ status: 'applied' });
  });

  test.each(['before', 'during'])('clean release %s protected admission prevents even the operation token', async when => {
    const { acquireRestoreStagingSharedFenceAsync } = require('../lib/backup-retention-fences');
    const { createKeeperContinuityService } = require('../lib/services/keeper-continuity');
    const { buildKeeperContinuityArchiveForEvents } = require('../lib/continuity-archive');
    let interrupt;
    const acquire = jest.fn(async options => {
      const fence = await acquireRestoreStagingSharedFenceAsync(options);
      if (interrupt) await interrupt();
      return fence;
    });
    const { client, router, upload, tPaths } = await stageProtected(true, acquire);
    const { id, sha256 } = upload.body;
    const base = '/api/backup/restore/jobs';
    const apply = () => client.post(`${base}/${id}/apply`).send({ sha256, mode: 'additive' });
    const dir = router.restoreStagingDir;
    const lock = require('../lib/restore-jobs').restoreLockPath(dir);
    const { recordPath, uploadPath } = restoreJobPaths(dir, id);
    const evidence = () => [recordPath, uploadPath, tPaths.baselineJsonFile].map(file => fs.readFileSync(file));
    const original = evidence();
    const source = createKeeperContinuityService({ notesDir: path.join(fixtures.testDir, 'source') });
    const event = { event_id: '550e8400-e29b-41d4-a716-446655440000', timestamp: '2026-08-14T11:59:00.000Z',
      transition: 'self_owner_demoted', actor_label: 'Keeper', subject_label: 'Keeper' };
    await source.applyMerge([event]);
    const archive = await buildKeeperContinuityArchiveForEvents({ continuityService: source,
      eventIds: [event.event_id], generatedAt: GENERATED_AT });
    const continuityService = createKeeperContinuityService({ notesDir: fixtures.notesDir });
    const writer = fixtures.mountedBackup({ continuityService, crypto: require('node:crypto'), nowFn: Date.now });
    const other = (await writer.client.post(base).attach('archive', archive.buffer, 'synthetic.zip').expect(201)).body;
    const url = `${base}/${other.id}`;
    const intent = restoreJobPaths(dir, other.id).recordPath;
    await writer.client.post(`${url}/preview`).send({}).expect(200);
    const publishDebt = async () => {
      const { writeFileSync, unlinkSync, fsyncSync } = fs;
      const directory = fs.statSync(dir);
      let unlinked = false;
      const write = jest.spyOn(fs, 'writeFileSync').mockImplementation((file, data, ...args) => {
        if (require('./helpers/restore-write-target')(file).startsWith(`${intent}.`) && JSON.parse(data).status === 'applying') throw new Error('checkpoint');
        return writeFileSync(file, data, ...args);
      });
      const unlink = jest.spyOn(fs, 'unlinkSync').mockImplementation(file => {
        unlinkSync(file);
        if (String(file).startsWith(`${lock}.releasing-${other.id}-`)) unlinked = true;
      });
      const sync = jest.spyOn(fs, 'fsyncSync').mockImplementation(fd => {
        if (unlinked && fs.fstatSync(fd).ino === directory.ino) throw new Error('release sync');
        return fsyncSync(fd);
      });
      let rejected;
      try { rejected = await writer.client.post(`${url}/apply`).send({ sha256: other.sha256, mode: 'additive' }); }
      finally { sync.mockRestore(); unlink.mockRestore(); write.mockRestore(); }
      expect([unlinked, rejected.status >= 400, JSON.parse(fs.readFileSync(intent)).continuityRelease.binding.length])
        .toEqual([true, true, 64]);
    };
    if (when === 'before') await publishDebt();
    else interrupt = publishDebt;
    acquire.mockClear();
    const response = await apply();
    interrupt = null;
    expect(response).toMatchObject({ status: 409, body: { code: 'RESTORE_LOCKED', held_by: other.id } });
    expect(acquire).toHaveBeenCalledTimes(when === 'before' ? 0 : 1);
    expect([router.restoreBlocked(), fs.existsSync(lock), evidence(), router.restoreJobs.get(id).protectedOperationToken])
      .toEqual([true, false, original, undefined]);
    await writer.client.post(`${url}/preview`).send({}).expect(200);
    expect([router.restoreBlocked(), writer.router.restoreBlocked(), (await continuityService.snapshot()).events])
      .toEqual([false, false, []]);
    expect((await apply().expect(200)).body.success).toBe(true);
    expect(JSON.parse(fs.readFileSync(recordPath)).status).toBe('applied');
  }, 15000);
});
