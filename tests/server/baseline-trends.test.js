'use strict';
const { path, fs, app, request, writeRegistry, defaultRegistry, installServerTestHooks } = require('./helpers');
const primaryDir = path.join(process.env.NOTES_DIR, 'primary');
installServerTestHooks({ primaryDir, photosDir: path.join(primaryDir, 'photos'), secondaryPhotosDir: path.join(process.env.NOTES_DIR, 'secondary/photos'),
  obsDir: path.join(primaryDir, 'observations'), secondaryObsDir: path.join(process.env.NOTES_DIR, 'secondary/observations'), stagingDir: path.join(process.env.NOTES_DIR, 'staging_photos') });
const id = 'orchid-mantis';
function registry() { writeRegistry({ ...defaultRegistry, terrariums: [...defaultRegistry.terrariums, { id, name: 'Orchid Mantis Nursery', resident: 'Mantis', species: 'Hymenopus coronatus', theme: 'tropical', has_sensors: false, has_camera: false }] }); }

test('config storage remains isolated for arbitrary enclosure IDs without retired instructions', async () => {
  registry();
  expect((await request(app).post('/api/config?terrarium=primary').send({ temperatureUnit: 'c' })).status).toBe(200);
  expect((await request(app).post(`/api/config?terrarium=${id}`).send({ temperatureUnit: 'f', uploadInstructions: 'retired' })).status).toBe(200);
  expect((await request(app).get('/api/config?terrarium=primary')).body.temperatureUnit).toBe('c');
  const config = await request(app).get(`/api/config?terrarium=${id}`);
  expect(config.body.temperatureUnit).toBe('f'); expect(config.body.uploadInstructions).toBeUndefined();
  expect(JSON.parse(fs.readFileSync(path.join(process.env.NOTES_DIR, id, 'config.json'))).temperatureUnit).toBe('f');
});

test('legacy lighting schedules load as canonical ranges', async () => {
  fs.writeFileSync(path.join(primaryDir, 'enclosure_baseline.json'), JSON.stringify({ schedules: {
    main_lights: [{ time: '7:00am', action: 'ON' }, { time: '7:00pm', action: 'OFF' }],
    uvb_lights: { timer: [{ time: '9:00am', action: 'ON' }, { time: '5:00pm', action: 'OFF' }] }
  } }));
  const response = await request(app).get('/api/baseline?terrarium=primary');
  expect(response.status).toBe(200);
  expect(response.body.schedules.main_lights).toMatchObject([{ start_time: '07:00', end_time: '19:00', duration_minutes: 720 }]);
  expect(response.body.schedules.uvb_lights.timer).toMatchObject([{ start_time: '09:00', end_time: '17:00', duration_minutes: 480 }]);
});

test('arbitrary-enclosure baseline save retains manual resident, targets and Markdown without observation fabrication', async () => {
  registry();
  const payload = { resident: { name: 'Mantis', species: 'Hymenopus coronatus', gender: 'female', gender_confirmed: true, dob: '2026-03-01', dob_confirmed: false, diet: ['flies'] },
    care_sheet: 'Keep warm, humid, and well ventilated.', enclosure: { dimensions: '12x12x18' },
    environment_targets: { temperature_day: { min_c: 22, max_c: 28 }, temperature_night: { min_c: 18, max_c: 22 }, temperature_basking: { min_c: 29, max_c: 32 }, humidity: { min_pct: 60, max_pct: 85 }, source: 'manual' },
    schedules: { uvb_lights: { bulb: 'Compact UVB', last_changed_date: '2026-06-20', timer: [] } } };
  expect((await request(app).post(`/api/baseline?terrarium=${id}`).send(payload)).status).toBe(200);
  const dir = path.join(process.env.NOTES_DIR, id);
  expect(fs.existsSync(path.join(dir, 'enclosure_baseline.json'))).toBe(true);
  const md = fs.readFileSync(path.join(dir, 'enclosure_baseline.txt'), 'utf8');
  for (const text of ['#Orchid Mantis Nursery#', '##Mantis Care Sheet##', 'Gender: Female (confirmed)', 'Estimated date of birth: 2026-03-01', 'Day temperature target: 22–28 °C', 'Basking temperature target: 29–32 °C', 'Humidity target: 60–85% RH', 'Last changed: 2026-06-20']) expect(md).toContain(text);
  expect(fs.existsSync(path.join(dir, 'observations'))).toBe(false);
  const response = await request(app).get(`/api/baseline?terrarium=${id}`);
  expect(response.status).toBe(200);
  expect(response.body.resident).toMatchObject({ name: 'Mantis', gender: 'female', gender_confirmed: true, dob_confirmed: false });
  expect(response.body.environment_targets.temperature_basking).toEqual({ min_c: 29, max_c: 32 });
  for (const key of ['humidity', 'humidity_day', 'humidity_night']) expect(response.body.environment_targets[key]).toEqual({ min_pct: 60, max_pct: 85 });
});
