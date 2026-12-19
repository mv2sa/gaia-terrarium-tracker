'use strict';

process.env.EVERGREEN_CUTOVER = '1';
const { path, fs, app, request, installServerTestHooks } = require('./helpers');
const { contextEpoch } = require('../../lib/occupancy-authority');

describe('authority baseline save terrarium scope', () => {
  const root = process.env.NOTES_DIR;
  const primaryDir = path.join(root, 'primary');
  const secondaryDir = path.join(root, 'secondary');
  installServerTestHooks({ primaryDir, photosDir: path.join(primaryDir, 'photos'),
    secondaryPhotosDir: path.join(secondaryDir, 'photos'), obsDir: path.join(primaryDir, 'observations'),
    secondaryObsDir: path.join(secondaryDir, 'observations'), stagingDir: path.join(root, 'staging_photos') });

  const file = id => path.join(root, id, 'enclosure_baseline.json');
  const state = target => fs.existsSync(target)
    ? { bytes: fs.readFileSync(target), mtime: fs.statSync(target).mtimeMs } : null;
  const payload = { resident: null, residents: [], primary_resident_id: null, care_profiles: [],
    schedules: { ventilation: { timer: [] }, fogger: [], mist_king: [] } };
  const save = (body, query = '') => request(app).post(`/api/baseline${query}`).send(body);

  test('body-only terrarium saves secondary without changing primary bytes or mtime', async () => {
    const authority = { schema_version: 1, installation_timezone: 'UTC', residents: [],
      primary_resident_id: null, periods: [], provenance: { source: 'test' }, care_profiles: [] };
    authority.context_epoch = contextEpoch(authority);
    fs.writeFileSync(file('secondary'), JSON.stringify(authority));
    const primaryBefore = state(file('primary'));
    expect(primaryBefore).not.toBeNull();
    const response = await save({ ...payload, terrarium: 'secondary', temperatureUnit: 'f' }).set('X-Baseline-Revision', authority.context_epoch);
    expect(response.status).toBe(200);
    expect(state(file('secondary'))).not.toBeNull();
    expect(JSON.parse(fs.readFileSync(file('secondary'))).temperatureUnit).toBe('f');
    expect(state(file('primary'))).toEqual(primaryBefore);
  });

  test('unknown and malformed terrarium identifiers are refused', async () => {
    const unknown = await save({ ...payload, terrarium: 'unknownid' });
    expect(unknown.status).toBe(404);
    expect(unknown.body.code).toBe('TERRARIUM_NOT_FOUND');
    for (const value of [['primary', 'secondary'], { id: 'primary' }, '../x']) {
      const response = await save({ ...payload, terrarium: value });
      expect(response.status).toBe(400);
      expect(response.body.code).toBe('TERRARIUM_INVALID');
    }
  });

  test('blank query terrarium with secondary body refuses instead of writing default', async () => {
    const before = state(file('primary'));
    const response = await save({ ...payload, terrarium: 'secondary', temperatureUnit: 'f' }, '?terrarium=');
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(state(file('primary'))).toEqual(before);
  });

  test('demo terrarium save never writes real terrarium baseline files', async () => {
    const primaryBefore = state(file('primary'));
    const secondaryBefore = state(file('secondary'));
    const response = await save({ ...payload, terrarium: 'demo-synthetic', temperatureUnit: 'f' });
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(state(file('primary'))).toEqual(primaryBefore);
    expect(state(file('secondary'))).toEqual(secondaryBefore);
  });
});
