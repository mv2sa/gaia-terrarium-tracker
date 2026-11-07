'use strict';

const { buildReadonlyComputeDeps } = require('../lib/server-wiring/report-worker-entry');

describe('read-only report worker resident photo metadata', () => {
  const deps = () => buildReadonlyComputeDeps({ notesDir: '/synthetic-notes', registryFile: '/synthetic-notes/terrariums.json' });
  test.each(['profile', 'head', 'body', 'side'])('normalizes %s reference metadata without opening photos', slot => {
    const baseline = {
      residents: [{ id: 'resident-a', name: 'Synthetic Resident', active: true,
        reference_photos: { [slot]: `residents/resident-a/${slot}.jpg` } }],
      primary_resident_id: 'resident-a'
    };
    const before = JSON.stringify(baseline);
    const normalized = deps().normalizeBaselineResidents(baseline);
    expect(normalized.resident.id).toBe('resident-a');
    expect(JSON.stringify(baseline)).toBe(before);
    expect(normalized.resident.reference_photos[slot]).toBe(`residents/resident-a/${slot}.jpg`);
  });

  test('rejects foreign and traversal metadata without changing the input', () => {
    const baseline = { residents: [{ id: 'resident-a', reference_photos: {
      profile: 'residents/resident-b/profile.jpg', head: '../private.jpg', body: '/private/body.jpg', side: 'residents/resident-a/side.jpg'
    } }] };
    const before = JSON.stringify(baseline);
    expect(deps().normalizeBaselineResidents(baseline).resident.reference_photos).toEqual({ side: 'residents/resident-a/side.jpg' });
    expect(JSON.stringify(baseline)).toBe(before);
  });

  test('keeps active and archived records with valid reference metadata', () => {
    const baseline = { primary_resident_id: 'resident-b', residents: [
      { id: 'resident-a', active: false, reference_photos: { profile: 'residents/resident-a/profile.jpg' } },
      { id: 'resident-b', active: true, reference_photos: { profile: 'residents/resident-b/profile.jpg' } }
    ] };
    const normalized = deps().normalizeBaselineResidents(baseline);
    expect(normalized.residents.map(resident => resident.id)).toEqual(['resident-a', 'resident-b']);
    expect(normalized.residents[0].active).toBe(false);
    expect(normalized.primary_resident_id).toBe('resident-b');
    expect(normalized.residents[1].reference_photos.profile).toBe('residents/resident-b/profile.jpg');
  });
});
