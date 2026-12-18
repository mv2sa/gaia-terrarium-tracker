'use strict';
const { path, fs, app, request, writeTinyJpeg, childProcess, installServerTestHooks } = require('./helpers');
const primaryDir = path.join(process.env.NOTES_DIR, 'primary');
const photosDir = path.join(primaryDir, 'photos');
const secondaryPhotosDir = path.join(process.env.NOTES_DIR, 'secondary/photos');
const obsDir = path.join(primaryDir, 'observations');
const stagingDir = path.join(process.env.NOTES_DIR, 'staging_photos');
installServerTestHooks({ primaryDir, photosDir, secondaryPhotosDir, obsDir, secondaryObsDir: path.join(process.env.NOTES_DIR, 'secondary/observations'), stagingDir });
beforeEach(() => { for (const id of ['primary', 'secondary']) fs.rmSync(path.join(process.env.NOTES_DIR, id, 'residents'), { recursive: true, force: true }); });
function fixture(name = 'fixture.jpg') { const file = path.join(process.env.NOTES_DIR, name); writeTinyJpeg(file); return file; }

test('owned multipart storage reports destination failure without leaving a parser owner', async () => {
  const express = require('express');
  const { createUploadMiddleware } = require('../../lib/upload-delete-manager');
  const { createRuntimeLifecycle } = require('../../lib/runtime-lifecycle');
  const runtimeLifecycle = createRuntimeLifecycle();
  const blocker = path.join(process.env.NOTES_DIR, 'not-a-directory');
  fs.writeFileSync(blocker, 'synthetic');
  const isolated = express();
  isolated.post('/upload', createUploadMiddleware(blocker, { runtimeLifecycle }));
  isolated.use((error, req, res, next) => res.status(500).end());
  try {
    expect((await request(isolated).post('/upload').attach('photo', Buffer.from([255, 216, 255]), 'test.jpg')).status).toBe(500);
    expect((await runtimeLifecycle.shutdown('test')).status).toBe('drained');
  } finally { fs.unlinkSync(blocker); }
});

test('raw upload preserves original bytes and capture times, lists scoped metadata and never appends analysis', async () => {
  const file = fixture(); const time = '2026-06-18T20:00:00.000Z';
  for (let i = 0; i < 2; i++) {
    const response = await request(app).post('/api/upload').field('lastModified', String(Date.parse(time))).attach('photo', file);
    expect(response.status).toBe(200); expect(response.body).toMatchObject({ success: true, taken_at: time, filename: expect.stringMatching(/^uploaded_/), url: expect.stringContaining('terrarium=primary') });
    expect(response.body).not.toHaveProperty('analysis_status');
    expect(fs.readFileSync(path.join(photosDir, response.body.filename))).toEqual(fs.readFileSync(file));
    expect((await request(app).get(response.body.url)).status).toBe(200);
  }
  expect(fs.readdirSync(photosDir).sort()).toEqual(['uploaded_2026-06-18T20-00-00-000Z-1.jpg', 'uploaded_2026-06-18T20-00-00-000Z.jpg']);
  expect(fs.readdirSync(obsDir)).toEqual([]);
  const listed = await request(app).get('/api/uploads'); expect(listed.body).toHaveLength(2);
  for (const row of listed.body) expect(Object.keys(row).sort()).toEqual(['filename', 'taken_at', 'uploaded_at', 'url']);
  expect(childProcess.execFile).not.toHaveBeenCalled();
  expect(childProcess.spawn.mock.calls.every(([command, args]) => command === 'python3' && args[1].includes('from PIL import Image'))).toBe(true);
});

test('rejects unsupported MIME, invalid JPEG bytes and oversize files with staging cleanup', async () => {
  for (const [bytes, name, type, status, message] of [
    [Buffer.from([137, 80, 78, 71]), 'image.png', 'image/png', 400, 'JPEG'],
    [Buffer.from('not actually jpeg'), 'image.jpg', 'image/jpeg', 400, 'valid JPEG'],
    [Buffer.concat([Buffer.from([255, 216, 255]), Buffer.alloc(25 * 1024 * 1024)]), 'large.jpg', 'image/jpeg', 413, 'Choose a JPEG up to 25 MiB.']
  ]) {
    const response = await request(app).post('/api/upload').attach('photo', bytes, { filename: name, contentType: type });
    expect(response.status).toBe(status); expect(response.body.error).toContain(message);
    expect(fs.readdirSync(photosDir)).toEqual([]); expect(fs.readdirSync(stagingDir)).toEqual([]);
  }
});

test('multipart scope cannot fall back to another enclosure for uploads or resident reference photos', async () => {
  const file = fixture();
  for (const endpoint of ['/api/upload', '/api/residents/picasso/photo']) {
    for (const query of ['', '?terrarium=missing']) {
      const response = await request(app).post(endpoint + query).field('terrarium', 'missing').attach('photo', file);
      expect(response.status).toBe(404); expect(response.body.error).toMatch(/Terrarium not found/); expect(fs.readdirSync(stagingDir)).toEqual([]);
    }
    const response = await request(app).post(endpoint + '?terrarium=').field('terrarium', 'secondary').attach('photo', file);
    expect(response.status).toBe(200); expect(fs.readdirSync(photosDir)).toEqual([]);
  }
  expect(fs.readdirSync(secondaryPhotosDir)).toHaveLength(2);
  expect(fs.existsSync(path.join(primaryDir, 'residents/picasso/profile.jpg'))).toBe(false);
  expect(fs.existsSync(path.join(process.env.NOTES_DIR, 'secondary/residents/picasso/profile.jpg'))).toBe(true);
});

test.each(['profile', 'head'])('reference %s photo storage, stale metadata cleanup and deletion retain the raw upload artifact', async slot => {
  const file = fixture(); const resident = { id: 'picasso', name: 'Picasso', species: 'Example', active: true,
    photo: 'residents/picasso/profile.jpg', reference_photos: { [slot]: `residents/picasso/${slot}.jpg` },
    reference_photo_quality: { [slot]: 'old' }, reference_photo_scores: { [slot]: { overall: 80 } } };
  const baselineFile = path.join(primaryDir, 'enclosure_baseline.json'); fs.writeFileSync(baselineFile, JSON.stringify({ resident, residents: [resident], primary_resident_id: 'picasso' }));
  const response = await request(app).post(`/api/residents/picasso/photo?terrarium=primary&slot=${slot}`).attach('photo', file);
  expect(response.status).toBe(200); expect(response.body).toMatchObject({ ok: true, resident_id: 'picasso', slot, reference_photo: `residents/picasso/${slot}.jpg`, photo: slot === 'profile' ? 'residents/picasso/profile.jpg' : '' });
  expect(response.body.url).toBeUndefined();
  expect(response.body.photo_fingerprint).toBeTruthy();
  const saved = path.join(primaryDir, `residents/picasso/${slot}.jpg`); expect(fs.readFileSync(saved)).toEqual(fs.readFileSync(file));
  expect(fs.readdirSync(photosDir)).toHaveLength(1); expect(fs.readdirSync(photosDir)[0]).toMatch(/^uploaded_.*\.jpg$/);
  const afterUpload = JSON.parse(fs.readFileSync(baselineFile));
  expect(afterUpload.residents[0].reference_photo_quality?.[slot]).toBeUndefined(); expect(afterUpload.residents[0].reference_photo_scores?.[slot]).toBeUndefined();
  const removed = await request(app).delete(`/api/residents/picasso/photo?terrarium=primary&slot=${slot}`);
  expect(removed.status).toBe(200); expect(removed.body).toMatchObject({ ok: true, deleted: true, slot });
  expect(fs.existsSync(saved)).toBe(false); expect(fs.readdirSync(photosDir)).toHaveLength(1);
  const afterDelete = JSON.parse(fs.readFileSync(baselineFile));
  expect(afterDelete.residents[0].reference_photos?.[slot]).toBeUndefined();
  if (slot === 'profile') { expect(afterDelete.resident.photo).toBe(''); expect(afterDelete.residents[0].photo).toBe(''); }
  expect(fs.readdirSync(obsDir)).toEqual([]);
});

test('invalid slots, symlinks and cross-origin mutations fail closed without touching source media', async () => {
  const file = fixture();
  const invalid = await request(app).post('/api/residents/picasso/photo?slot=../../profile').attach('photo', file);
  expect(invalid.status).toBe(400); expect(invalid.body.error).toContain('Invalid resident photo slot');
  expect((await request(app).delete('/api/residents/picasso/photo?slot=../../profile')).status).toBe(400);
  const dir = path.join(primaryDir, 'residents/picasso'); fs.mkdirSync(dir, { recursive: true }); fs.symlinkSync(file, path.join(dir, 'side.jpg'));
  expect((await request(app).post('/api/residents/picasso/photo?slot=side').attach('photo', file)).status).toBe(400);
  expect((await request(app).delete('/api/residents/picasso/photo?slot=side')).body.deleted).toBe(true); expect(fs.existsSync(file)).toBe(true);
  expect((await request(app).post('/api/residents/picasso/photo').set('Origin', 'https://evil.example').attach('photo', file)).status).toBe(403);
  const saved = path.join(dir, 'profile.jpg'); writeTinyJpeg(saved);
  expect((await request(app).delete('/api/residents/picasso/photo').set('Origin', 'https://evil.example')).status).toBe(403); expect(fs.existsSync(saved)).toBe(true);
  expect(fs.readdirSync(stagingDir)).toEqual([]);
});

test('uploaded image serving rejects traversal and explicit unknown scopes', async () => {
  writeTinyJpeg(path.join(photosDir, 'uploaded_safe.jpg'));
  expect((await request(app).get('/api/images/uploaded/..%2Fconfig.json')).status).toBe(400);
  expect((await request(app).get('/api/images/uploaded/config.json')).status).toBe(400);
  expect((await request(app).get('/api/images/uploaded/uploaded_safe.jpg?terrarium=missing')).status).toBe(404);
  expect((await request(app).get('/api/images/uploaded/uploaded_safe.jpg?terrarium=secondary')).status).toBe(404);
});

test('aborting a partial multipart upload leaves no staged photo', async () => {
  const http = require('http');
  const express = require('express');
  const { createUploadMiddleware } = require('../../lib/upload-delete-manager');
  const { createRuntimeLifecycle } = require('../../lib/runtime-lifecycle');
  const runtimeLifecycle = createRuntimeLifecycle();
  const isolatedApp = express();
  isolatedApp.post('/upload', createUploadMiddleware(stagingDir, { runtimeLifecycle }), (_req, res) => res.end());
  const server = isolatedApp.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const boundary = 'retained-upload-boundary';
  const req = http.request({ hostname: '127.0.0.1', port: server.address().port, path: '/upload', method: 'POST',
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}`, 'content-length': '100000' } });
  req.on('error', () => {});
  try {
    req.write(`--${boundary}\r\nContent-Disposition: form-data; name="photo"; filename="partial.jpg"\r\nContent-Type: image/jpeg\r\n\r\n`);
    req.write(Buffer.from([255, 216, 255, 0]));
    for (let attempt = 0; attempt < 100 && fs.readdirSync(stagingDir).length === 0; attempt++) await new Promise(resolve => setTimeout(resolve, 20));
    expect(fs.readdirSync(stagingDir)).toHaveLength(1);
    req.destroy();
    for (let attempt = 0; attempt < 100 && fs.readdirSync(stagingDir).length; attempt++) await new Promise(resolve => setTimeout(resolve, 20));
    expect(fs.readdirSync(stagingDir)).toEqual([]);
    expect(fs.readdirSync(photosDir)).toEqual([]);
    expect((await runtimeLifecycle.shutdown('test')).status).toBe('drained');
  } finally {
    req.destroy(); await new Promise(resolve => server.close(resolve));
  }
});
