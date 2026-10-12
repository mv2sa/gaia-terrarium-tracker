'use strict';
const { path, fs, app, request, writeRegistry, writeTinyJpeg, childProcess, installServerTestHooks } = require('./helpers');
const primaryDir = path.join(process.env.NOTES_DIR, 'primary');
const obsDir = path.join(primaryDir, 'observations');
installServerTestHooks({ primaryDir, photosDir: path.join(primaryDir, 'photos'), secondaryPhotosDir: path.join(process.env.NOTES_DIR, 'secondary/photos'),
  obsDir, secondaryObsDir: path.join(process.env.NOTES_DIR, 'secondary/observations'), stagingDir: path.join(process.env.NOTES_DIR, 'staging_photos') });
const date = '2026-06-18';
const file = path.join(obsDir, `${date}-observations.jsonl`);

test('raw observations validate dates and do not depend on analysis records', async () => {
  expect((await request(app).get('/api/observations?date=bad')).status).toBe(400);
  expect((await request(app).get(`/api/observations?date=${date}`)).body).toEqual([]);
  const dir = path.join(process.env.TIMELAPSE_DIR, '2026/06/18'); fs.mkdirSync(dir, { recursive: true });
  writeTinyJpeg(path.join(dir, 'camera-a_20260618120000.jpg'));
  writeRegistry({ default_terrarium: 'primary', terrariums: [{ id: 'primary', has_camera: false, camera_prefix: 'camera-a' }] });
  const response = await request(app).get(`/api/observations?date=${date}`);
  expect(response.status).toBe(200); expect(response.body).toHaveLength(1);
  expect(response.body[0]).toMatchObject({ type: 'camera_frame' });
  expect(response.body[0]).not.toHaveProperty('resident_sighted');
  expect(response.body[0]).not.toHaveProperty('pending_analysis');
  expect(fs.existsSync(file)).toBe(false); expect(childProcess.spawn).not.toHaveBeenCalled();
});

test('manual notes validate requests, append text only, preserve old bytes and read the latest note', async () => {
  expect((await request(app).get('/api/caretaker-note')).status).toBe(400);
  expect((await request(app).get('/api/caretaker-note?date=bad')).status).toBe(400);
  expect((await request(app).get(`/api/caretaker-note?date=${date}`)).body).toEqual({ note: '' });
  for (const body of [{}, { date: 'bad' }]) expect((await request(app).post('/api/caretaker-note').send(body)).status).toBe(400);
  const bytes = '\n' + JSON.stringify({ image: 'historic.jpg', resident_sighted: true }) + '\n'; fs.writeFileSync(file, bytes);
  const first = await request(app).post('/api/caretaker-note').send({ date, note: 'first', actions: { misted: true } });
  expect(first.status).toBe(200); expect(first.body.entry).toMatchObject({ note: 'first' }); expect(first.body.entry.actions).toBeUndefined();
  const second = await request(app).post('/api/caretaker-note').send({ date, note: 'second' }); expect(second.status).toBe(200);
  expect(fs.readFileSync(file, 'utf8').startsWith(bytes)).toBe(true);
  expect(fs.readFileSync(file, 'utf8')).toContain('first');
  expect((await request(app).get(`/api/caretaker-note?date=${date}`)).body.note).toBe('second');
  expect(childProcess.execFile).not.toHaveBeenCalled();
  fs.appendFileSync(file, '{bad\n');
  const beforeRead = fs.readFileSync(file);
  const recovered = await request(app).get(`/api/caretaker-note?date=${date}`);
  expect(recovered.status).toBe(200);
  expect(recovered.body.note).toBe('second');
  expect(fs.readFileSync(file)).toEqual(beforeRead);
});

test('retired observation mutation and feedback routes cannot alter archived records', async () => {
  const bytes = '{"image":"historic.jpg","resident_sighted":true}\n'; fs.writeFileSync(file, bytes);
  for (const endpoint of ['/api/observations/delete', '/api/observation/edit', '/api/observation/reanalyze', '/api/feedback', '/api/feedback/batch']) {
    expect((await request(app).post(endpoint).send({ date, image: 'historic.jpg' })).status).toBe(404);
  }
  expect(fs.readFileSync(file, 'utf8')).toBe(bytes);
});
