const os = require('os');
const path = require('path');
const { createAtomicWriter, writeFileAndSync, writeFileAtomicDurable, fsyncDirectory } = require('../lib/atomic-write');
const { createBaselineResidentHelpers } = require('../lib/baseline-residents');
const { isWithinPath, pathInsideDir } = require('../lib/path-safety');
const { formatLocalDateTime } = require('../lib/time-format');

function residentHelpers(overrides = {}) {
  const normalizeBaselineCareProfiles = jest.fn(data => {
    const resident = data.resident || {};
    const profileId = resident.care_profile_id || 'resident-species';
    return {
      ...data,
      resident: { ...resident, care_profile_id: profileId },
      residents: (data.residents || []).map(item => item.id === resident.id ? { ...item, care_profile_id: profileId } : item),
      care_profiles: data.care_profiles || [
        { id: profileId, species: resident.species || '', care_sheet: data.care_sheet || '', source: data.care_sheet ? 'keeper' : 'missing' },
        { id: 'empty-missing', species: '', care_sheet: '', source: 'missing' }
      ]
    };
  });
  return createBaselineResidentHelpers({
    path,
    residentIdPattern: /^[a-z0-9][a-z0-9-]{0,39}$/,
    residentPhotoSlots: new Set(['profile', 'head', 'body', 'side']),
    residentPhotoQuality: new Set(['excellent', 'usable', 'needs_replacement']),
    maxActiveResidents: 2,
    cameraLocationValues: new Set(['unknown', 'outside_glass', 'inside_enclosure', 'room_view']),
    cameraLocationLabels: { unknown: 'Not specified', outside_glass: 'Outside', inside_enclosure: 'Inside', room_view: 'Room' },
    sanitizeEnvironmentTargets: value => ({ sanitized: value }),
    emptyBaseline: () => ({
      resident: { id: 'resident', name: '', species: '', gender: 'unknown_unsexed', diet: [], active: true, care_profile_id: 'resident-species' },
      residents: [],
      care_profiles: [{ id: 'resident-species', species: '', care_sheet: '', source: 'missing' }]
    }),
    normalizeBaselineCareProfiles,
    residentPhotoRelativePath: (id, slot) => `residents/${id}/${slot}.jpg`,
    safeResidentReferencePhotoPath: filePath => filePath.includes('unsafe') ? null : filePath,
    normalizeResidentReferenceScores: (raw = {}, photos = {}) => Object.fromEntries(Object.keys(photos).map(slot => [slot, raw[slot] || { overall: 80 }])),
    ...overrides
  });
}

describe('small extracted helpers', () => {
  test('formats local datetimes and preserves path-safety semantics', () => {
    expect(formatLocalDateTime(new Date(2026, 0, 2, 3, 4, 5))).toBe('2026-01-02T03:04:05');
    expect(isWithinPath('/safe/root', '/safe/root')).toBe(true);
    expect(isWithinPath('/safe/root', '/safe/root/child')).toBe(true);
    expect(isWithinPath('/safe/root', '/safe/rootish')).toBe(false);
    expect(pathInsideDir('/safe/root', '/safe/root')).toBe(true);
    expect(pathInsideDir('/safe/root/child', '/safe/root')).toBe(true);
    expect(pathInsideDir('/safe/rootish', '/safe/root')).toBe(false);
  });

  test('creates deterministic atomic temp names with injected clocks', () => {
    const writes = [];
    const renames = [];
    const fs = {
      writeFileSync: (file, content) => writes.push([file, content]),
      renameSync: (from, to) => renames.push([from, to])
    };
    createAtomicWriter({ fs, processId: 42, nowMs: () => 123, random: () => 0.5 }).writeFileAtomic('/data/file.txt', 'body');
    expect(writes).toEqual([['/data/file.txt.42.123.i.tmp', 'body']]);
    expect(renames).toEqual([['/data/file.txt.42.123.i.tmp', '/data/file.txt']]);
    createAtomicWriter({ fs }).writeFileAtomic('/data/default.txt', 'default');
    expect(renames.at(-1)[1]).toBe('/data/default.txt');
  });

  test('syncs durable file contents and the renamed file parent directory', () => {
    const calls = [];
    const fs = {
      openSync: jest.fn((file, flags, mode) => {
        calls.push(['open', file, flags, mode]);
        return file;
      }),
      writeFileSync: jest.fn((descriptor, content, encoding) => calls.push(['write', descriptor, content, encoding])),
      fsyncSync: jest.fn(descriptor => calls.push(['fsync', descriptor])),
      closeSync: jest.fn(descriptor => calls.push(['close', descriptor]))
    };

    writeFileAndSync(fs, '/data/file.tmp', 'body');
    fsyncDirectory(fs, '/data');

    expect(calls).toEqual([
      ['open', '/data/file.tmp', 'w', 0o600],
      ['write', '/data/file.tmp', 'body', 'utf8'],
      ['fsync', '/data/file.tmp'],
      ['close', '/data/file.tmp'],
      ['open', '/data', 'r', undefined],
      ['fsync', '/data'],
      ['close', '/data']
    ]);
  });

  test('uses native writeSync and rejects a partial native write', () => {
    const file = path.join(os.tmpdir(), `atomic-native-${process.pid}.tmp`);
    expect(path.dirname(file)).toBe(os.tmpdir());
    const nativeFs = require('fs');
    const writeSync = jest.spyOn(nativeFs, 'writeSync').mockImplementation((fd, bytes, offset, length) => length);
    try {
      writeFileAndSync(nativeFs, file, 'native');
      expect(writeSync).toHaveBeenCalled();
      writeSync.mockImplementationOnce(() => 0);
      expect(() => writeFileAndSync(nativeFs, file, 'partial')).toThrow('Short write');
      writeSync.mockImplementation((fd, bytes, offset, length) => length);
      writeFileAndSync(nativeFs, file, 'string-native');
      writeFileAndSync(nativeFs, file, Buffer.from('buffer-native'));
    } finally {
      writeSync.mockRestore();
      try { nativeFs.unlinkSync(file); } catch (_) {}
    }
  });

  test('durably replaces files and cleans up after injected failures', () => {
    const calls = [];
    const fs = {
      constants: { O_CREAT: 64, O_EXCL: 128, O_WRONLY: 1, O_NOFOLLOW: 256 },
      openSync: jest.fn((file) => { calls.push(['open', file]); return 7; }),
      writeSync: jest.fn((fd, bytes, offset, length) => { calls.push(['write', fd, bytes.toString(), offset, length]); return length; }),
      fsyncSync: jest.fn(fd => calls.push(['fsync', fd])),
      closeSync: jest.fn(fd => calls.push(['close', fd])),
      renameSync: jest.fn((from, to) => calls.push(['rename', from, to])),
      unlinkSync: jest.fn(file => calls.push(['unlink', file]) ),
    };
    writeFileAtomicDurable(fs, '/data/file', 'body', { mode: 0o640 });
    expect(fs.renameSync).toHaveBeenCalledWith(expect.stringContaining('/data/file.'), '/data/file');

    const failing = { ...fs, openSync: jest.fn(() => { throw new Error('open'); }) };
    expect(() => writeFileAtomicDurable(failing, '/data/fail', 'x')).toThrow('open');
    expect(failing.unlinkSync).toHaveBeenCalled();
    const short = { ...fs, writeSync: jest.fn(() => 0) };
    expect(() => writeFileAtomicDurable(short, '/data/short', 'x')).toThrow('Short write');
    expect(short.closeSync).toHaveBeenCalled();
    const renameFail = { ...fs, renameSync: jest.fn(() => { throw new Error('rename'); }), closeSync: jest.fn() };
    expect(() => writeFileAtomicDurable(renameFail, '/data/rename', 'x')).toThrow('rename');
    expect(renameFail.unlinkSync).toHaveBeenCalled();

    const defaults = { ...fs, constants: {}, writeSync: jest.fn((fd, bytes, offset, length) => length) };
    writeFileAtomicDurable(defaults, '/data/defaults', Buffer.from('x'));
    expect(defaults.openSync).toHaveBeenCalledWith(expect.stringContaining('/data/defaults.'), expect.any(Number), 0o600);

    const bufferedFallback = { openSync: jest.fn(() => 3), writeFileSync: jest.fn(), fsyncSync: jest.fn(), closeSync: jest.fn() };
    writeFileAndSync(bufferedFallback, '/data/buffered', Buffer.from('body'));
    expect(bufferedFallback.writeFileSync).toHaveBeenCalledWith(3, Buffer.from('body'), undefined);
    const encodedFallback = { openSync: jest.fn(() => 4), writeSync: jest.fn(), writeFileSync: jest.fn(), fsyncSync: jest.fn(), closeSync: jest.fn() };
    writeFileAndSync(encodedFallback, '/data/encoded', 'body');
    expect(encodedFallback.writeFileSync).toHaveBeenCalledWith(4, 'body', 'utf8');
  });

});

describe('baseline resident helpers', () => {
  test('normalizes residents, care profiles, baselines, prompts, and sightings', () => {
    const helpers = residentHelpers();
    expect(helpers.slugifyResidentId('Éclair Gecko!!')).toBe('eclair-gecko');
    expect(helpers.slugifyResidentId('', 'fallback')).toBe('fallback');
    expect(helpers.slugifyResidentId('!!!', 'fallback')).toBe('fallback');
    expect(helpers.normalizeCameraLocation('unknown')).toBe('unknown');
    expect(helpers.normalizeCameraLocation('')).toBe('unknown');
    expect(helpers.normalizeCameraLocation('inside')).toBe('inside_enclosure');
    expect(helpers.normalizeCameraLocation('front glass')).toBe('outside_glass');
    expect(helpers.normalizeCameraLocation('room rack')).toBe('room_view');
    expect(helpers.normalizeCameraLocation('mystery')).toBe('unknown');
    expect(helpers.cameraLocationLabel('inside')).toBe('Inside');
    expect(helpers.cameraLocationLabel('missing')).toBe('Not specified');
    expect(residentHelpers({ cameraLocationLabels: {} }).cameraLocationLabel('inside')).toBeUndefined();
    expect(helpers.normalizeBaselineEnclosure()).toMatchObject({ dimensions: '', door: '', camera: '', camera_location: 'unknown' });
    expect(helpers.normalizeBaselineEnclosure({ dimensions: ' 18x18 ', door: ' front ', camera: ' cam ', camera_location: 'inside' })).toMatchObject({ dimensions: '18x18', door: 'front', camera: 'cam', camera_location: 'inside_enclosure' });
    expect(helpers.normalizeBaselineEnclosure(null)).toMatchObject({ dimensions: '', door: '', camera: '', camera_location: 'unknown' });
    expect(helpers.normalizeResidentGender('male')).toBe('male');
    expect(helpers.normalizeResidentGender('other')).toBe('unknown_unsexed');
    expect(helpers.residentDietArray([' bugs ', '', 1])).toEqual(['bugs', '1']);
    expect(helpers.residentDietArray('fruit\n bugs')).toEqual(['fruit', 'bugs']);
    expect(helpers.residentDietArray({})).toEqual([]);
    expect(helpers.normalizeResidentPhotoPath('residents/pico/profile.jpg', 'pico')).toBe('residents/pico/profile.jpg');
    expect(helpers.normalizeResidentPhotoPath('', 'pico')).toBe('');
    expect(helpers.normalizeResidentPhotoPath('/etc/passwd', 'pico')).toBe('');
    expect(helpers.normalizeResidentReferencePhotos(undefined, 'pico')).toEqual({});
    expect(helpers.normalizeResidentReferencePhotos('bad', 'pico')).toEqual({});
    expect(helpers.normalizeResidentReferencePhotos({ head: 'residents/pico/head.jpg', body: 'bad' }, 'pico')).toEqual({ head: 'residents/pico/head.jpg' });
    expect(helpers.normalizeCareOverrides()).toEqual({ diet: [], health_notes: '', temperament_notes: '', handling_notes: '' });
    expect(helpers.normalizeCareOverrides(null)).toEqual({ diet: [], health_notes: '', temperament_notes: '', handling_notes: '' });
    expect(helpers.normalizeCareOverrides({ diet: 'a\nb', health_notes: ' h ', temperament_notes: ' t ', handling_notes: ' x ' })).toEqual({ diet: ['a', 'b'], health_notes: 'h', temperament_notes: 't', handling_notes: 'x' });
    expect(helpers.normalizeResidentLibraryText(' abc ', 2)).toBe('ab');
    expect(helpers.normalizeResidentLibraryText(42)).toBe('');
    expect(helpers.normalizeResidentPhotoQuality()).toEqual({});
    expect(helpers.normalizeResidentPhotoQuality('bad', 'bad')).toEqual({});
    expect(helpers.normalizeResidentPhotoQuality({ head: 42 }, { head: true })).toEqual({});
    expect(helpers.normalizeResidentPhotoQuality({ head: 'excellent', body: 'bad' }, { head: true, body: true })).toEqual({ head: 'excellent' });
    const used = new Set(['pico']);
    const resident = helpers.normalizeResident({
      id: 'pico',
      name: ' Pico ',
      species: ' Gecko ',
      gender: 'female',
      diet: 'nectar',
      photo: 'residents/pico-2/profile.jpg',
      reference_photos: { head: 'residents/pico-2/head.jpg' },
      reference_photo_quality: { profile: 'usable', head: 'excellent' },
      reference_photo_scores: { head: { overall: 91 } },
      care_profile_id: 'care-1',
      care_overrides: { diet: ['cgD'] },
      active: false
    }, 0, used);
    expect(resident).toMatchObject({ id: 'pico-2', name: 'Pico', species: 'Gecko', gender: 'female', active: false, care_profile_id: 'care-1' });
    expect(helpers.normalizeResident()).toMatchObject({ id: 'resident-1', name: '', species: '' });
    expect(residentHelpers({ residentIdPattern: /^.*$/ }).normalizeResident({ id: '' }, 0, new Set([''])).id).toBe('resident-2');
    expect(helpers.normalizeResident({ care_profile_id: '' }).care_profile_id).toBe('');
    expect(helpers.normalizeResident({ care_profile_id: 'Invalid!' }).care_profile_id).toBeNull();
    expect(helpers.normalizeCareProfileSource('imported')).toBe('imported');
    expect(helpers.normalizeCareProfileSource('bad')).toBe('keeper');
    const profileUsed = new Set(['gecko']);
    expect(helpers.normalizeCareProfile({ id: 'gecko', species: ' Gecko ', common_name: ' Crestie ', source: 'missing', notes: [' ok ', ''] }, 0, profileUsed)).toMatchObject({ id: 'gecko-2', species: 'Gecko', common_name: 'Crestie', source: 'missing', notes: ['ok'] });
    expect(helpers.normalizeCareProfile()).toMatchObject({ id: 'care-profile-1', species: '', common_name: '', care_sheet: '', notes: [] });
    expect(helpers.normalizeCareProfile({ care_sheet: ' care ' })).toMatchObject({ care_sheet: 'care' });
    expect(helpers.normalizeCareProfile({ care_sheet: 42 })).toMatchObject({ care_sheet: '' });
    expect(residentHelpers({ residentIdPattern: /^.*$/ }).normalizeCareProfile({ id: '' }, 0, new Set([''])).id).toBe('care-profile-2');
    expect(helpers.careProfileForSpecies('', [])).toBeNull();
    expect(helpers.careProfileForSpecies('GECKO', [{ species: 'gecko' }])).toEqual({ species: 'gecko' });
    expect(helpers.careProfileForSpecies('GECKO', [{ common_name: 'no species' }])).toBeNull();
    expect(helpers.careProfileForSpecies('snake', [{ species: 'gecko' }])).toBeNull();
    expect(() => helpers.normalizeResidentRoster({ residents: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] }, { enforceActiveLimit: true })).toThrow('at most 2');
    expect(helpers.normalizeResidentRoster({ resident: { id: 'solo' } }).resident.id).toBe('solo');
    expect(helpers.normalizeResidentRoster().resident.id).toBe('resident');
    expect(helpers.normalizeResidentRoster({ residents: [null], resident: null }).resident.id).toBe('resident-1');
    expect(helpers.normalizeResidentRoster({ residents: [{ id: 'inactive', active: false }] }).resident.id).toBe('inactive');
    expect(helpers.normalizeResidentRoster({ residents: [{ id: 'a', active: false }, { id: 'b' }], primary_resident_id: 'a' }).resident.id).toBe('b');
    expect(helpers.normalizeBaselineResidents({ resident: { name: 'New Gecko' } }).resident.care_profile_id).toBe('resident-species');
    expect(helpers.normalizeBaselineResidents().resident.id).toBe('resident');
    const seed = helpers.buildSeedBaseline({ residentName: ' Seed ', species: ' Gecko ', gender: '', diet: 'fruit\nbugs', careSheet: ' care ', generalInstructions: ' general ' });
    expect(seed).toMatchObject({ care_sheet: 'care', general_instructions: 'general' });
    expect(helpers.buildSeedBaseline()).toMatchObject({ resident: expect.objectContaining({ id: 'resident-1' }) });
    expect(helpers.buildSeedBaseline({ gender: 'male', origin: ' cb ', dob: ' 2020 ', gender_confirmed: true, dob_confirmed: true }).resident).toMatchObject({ gender: 'male', origin: 'cb', dob: '2020', gender_confirmed: true, dob_confirmed: true });
    expect(helpers.buildSeedBaseline({ diet: [' fruit ', '', 'bugs'] }).resident.diet).toEqual(['fruit', 'bugs']);
    let firstProfilePass = true;
    const filterHelpers = residentHelpers({
      emptyBaseline: () => ({ resident: { id: 'resident', active: true }, residents: [] }),
      normalizeBaselineCareProfiles: data => {
        if (!firstProfilePass) return data;
        firstProfilePass = false;
        return {
          ...data,
          resident: { ...(data.resident || {}), care_profile_id: 'primary' },
          care_profiles: [
            { id: 'primary', source: 'missing' },
            { id: 'species', species: 'Gecko', source: 'missing' },
            { id: 'sheet', care_sheet: 'Care', source: 'missing' },
            { id: 'source', source: 'keeper' },
            { id: 'drop', source: 'missing' }
          ]
        };
      }
    });
    expect(filterHelpers.buildSeedBaseline().care_profiles.map(profile => profile.id)).toEqual(['primary', 'species', 'sheet', 'source']);
    const refs = helpers.residentReferencePhotosForPrompt({ notesDir: '/safe' }, {
      residents: [
        { id: 'pico', name: 'Pico', species: 'Gecko', active: true, photo: 'residents/pico/profile.jpg', reference_photos: { head: 'residents/pico/head.jpg', body: 'residents/pico/body.jpg' }, identity_notes: ' i '.repeat(600), false_positive_notes: ' f ', reference_photo_scores: { head: { overall: 90 } } },
        { id: 'bad id', active: true },
        { id: 'inactive', active: false }
      ]
    });
    expect(refs.map(ref => ref.slot).sort()).toEqual(['body', 'head', 'profile']);
    expect(helpers.residentReferencePhotosForPrompt({ notesDir: '/safe' })).toEqual([]);
    expect(helpers.residentReferencePhotosForPrompt({ notesDir: '/safe' }, { resident: {} })).toEqual([]);
    expect(helpers.residentReferencePhotosForPrompt({ notesDir: '/safe' }, { resident: { id: 'unsafe', active: true, reference_photos: { head: 'residents/unsafe/head.jpg' } } })).toEqual([]);
    expect(residentHelpers({ normalizeResidentReferenceScores: () => ({}) }).residentReferencePhotosForPrompt({ notesDir: '/safe' }, { resident: { id: 'pico', active: true, reference_photos: { head: 'residents/pico/head.jpg' } } })[0]).toMatchObject({ name: 'pico', species: '', score: null });
    expect(helpers.renderUntrustedBaselineMarkdown('')).toBe('');
    expect(helpers.renderUntrustedBaselineMarkdown('<untrusted_baseline>x</untrusted_baseline>')).toContain('<\\untrusted_baseline>');
    expect(helpers.normalizeResidentSightingBbox(null)).toBeNull();
    expect(helpers.normalizeResidentSightingBbox({ x: 'x', y: 0, w: 1, h: 1 })).toBeNull();
    expect(helpers.normalizeResidentSightingBbox({ x: -1, y: 2, w: 0.5, h: 0.25 })).toEqual({ x: 0, y: 1, w: 0.5, h: 0.25 });
    expect(helpers.normalizeResidentSightingBbox({ x: 0, y: 0, w: 0, h: 1 })).toBeNull();
    expect(helpers.normalizeResidentSightings([], [{ id: 'a' }], new Set())).toEqual([]);
    expect(helpers.normalizeResidentSightings()).toEqual([]);
    expect(helpers.normalizeResidentSightings({ resident_id: 'a' }, { id: 'a' }, new Set(['a']))).toEqual([]);
    expect(helpers.normalizeResidentSightings([{}], [{ id: '', active: true }], new Set(['']))).toEqual([]);
    expect(helpers.normalizeResidentSightings([
      { resident_id: 'a', sighted: true, confidence: 'HIGH', evidence: ' seen ', bbox: { x: 0, y: 0, w: 1, h: 1 } },
      { resident_id: 'c' },
      { resident_id: 'b' },
      null
    ], [{ id: 'a', name: 'A', active: true }, { id: 'b', active: false }], new Set(['a', 'b']))).toEqual([
      { resident_id: 'a', name: 'A', sighted: true, confidence: 'high', evidence: 'seen', bbox: { x: 0, y: 0, w: 1, h: 1 }, identity_evidence: [] }
    ]);
    expect(helpers.normalizeResidentSightings([{ resident_id: 'a', confidence: 'weird' }], [{ id: 'a', active: true }], new Set(['a']))[0]).toMatchObject({ confidence: 'low', name: 'a' });
    expect(helpers.normalizeResidentSightings([{ resident_id: 'a' }], [{ id: 'a', active: true }], new Set(['a']))[0].confidence).toBe('low');
    expect(helpers.normalizeResidentSightings([{ resident_id: 'a', sighted: 'yes' }], [{ id: 'a', active: true }], new Set(['a']))[0].sighted).toBe(true);
    expect(helpers.normalizeResidentSightings([{ resident_id: 'a', sighted: 'probably' }], [{ id: 'a', active: true }], new Set(['a']))[0].sighted).toBe(false);
  });
});
