'use strict';

process.env.EVERGREEN_CUTOVER = '1';
const { path, fs, app, request, installServerTestHooks } = require('./helpers');
const { contextEpoch } = require('../../lib/occupancy-authority');

const root = process.env.NOTES_DIR;
const primaryDir = path.join(root, 'primary');
const secondaryDir = path.join(root, 'secondary');
installServerTestHooks({ primaryDir, photosDir: path.join(primaryDir, 'photos'),
  secondaryPhotosDir: path.join(secondaryDir, 'photos'), obsDir: path.join(primaryDir, 'observations'),
  secondaryObsDir: path.join(secondaryDir, 'observations'), stagingDir: path.join(root, 'staging_photos') });

test('the production cutover returns the occupied wizard data on a fresh scoped GET', async () => {
  const careSheet = '# Keeper sheet\n\nLine two';
  const details = { gender: 'female', gender_confirmed: true, origin: 'Rescue', dob: '2024-01-02', dob_confirmed: true };
  const result = await request(app).post('/api/terrariums').send({ name: 'Canopy', resident: 'Fern',
    species: 'Fixture species', ...details, diet: 'One\nTwo', careSheet, theme: 'savannah', hasSensors: true });
  expect(result.status).toBe(201);
  expect(result.body.created).toBe('canopy');
  const read = await request(app).get('/api/baseline?terrarium=canopy');
  expect(read.status).toBe(200);
  const { data } = read.body;
  expect(data.resident).toMatchObject({ id: 'fern', name: 'Fern', species: 'Fixture species', ...details, diet: ['One', 'Two'] });
  expect(data.residents).toEqual([data.resident]);
  expect(data.care_profiles).toMatchObject([{ id: data.resident.care_profile_id, care_sheet: careSheet }]);
  expect(data.care_sheet).toBe(careSheet);
});

test('two rosters in opposite orders keep each note in its exact enclosure and resident history', async () => {
  const ids = ['rex--a', 'rex-a'];
  for (const terrarium of ['primary', 'secondary']) {
    const order = terrarium === 'primary' ? ids : [...ids].reverse();
    const authority = { schema_version: 1, installation_timezone: 'UTC', primary_resident_id: order[0],
      residents: order.map(id => ({ id, active: true, name: id === 'rex--a' ? 'First' : 'Second' })),
      periods: order.map(id => ({ resident_id: id, primary: id === order[0], start_at: '2025-01-01T00:00:00Z', end_at: null })),
      provenance: { source: 'test' } };
    authority.context_epoch = contextEpoch(authority);
    fs.writeFileSync(path.join(root, terrarium, 'enclosure_baseline.json'), JSON.stringify(authority));
    const read = await request(app).get(`/api/baseline?terrarium=${terrarium}`);
    expect(read.status).toBe(200);
    expect(read.body.data.residents).toEqual(authority.residents);
    for (const [index, resident] of read.body.data.residents.entries()) {
      const posted = await request(app).post(`/api/resident-notes?terrarium=${terrarium}&resident_id=${resident.id}`)
        .send({ operation_id: `123e4567-e89b-42d3-a456-42661417400${index}`, context_epoch: read.body.data.context_epoch,
          date: '2026-01-03', note: `${terrarium}: ${resident.name}` });
      expect(posted.status).toBe(201);
    }
  }
  for (const terrarium of ['primary', 'secondary']) {
    for (const id of ids) {
      const read = await request(app).get(`/api/resident-notes?terrarium=${terrarium}&resident_id=${id}`);
      expect(read.body).toMatchObject({ resident_id: id, terrarium_id: terrarium,
        items: [{ note: `${terrarium}: ${id === 'rex--a' ? 'First' : 'Second'}` }] });
    }
  }
});
