const {
  path,
  fs,
  os,
  http,
  createZipBuffer,
  readZipEntryBuffer,
  listZipEntries,
  sha256Hex,
  createBackupArchive,
  checklistFilePath,
  saveChecklistState,
  testTempDir,
  primaryNotesDir,
  defaultRegistry,
  writeRegistry,
  writeTinyJpeg,
  binaryParser,
  waitForRenderToFinish,
  waitForBackupJob,
  app,
  request,
  childProcess,
  installServerTestHooks
} = require('./helpers');

describe('Gaia Terrarium Tracker Test Suite', () => {
  const primaryDir = path.join(process.env.NOTES_DIR, 'primary');
  const secondaryDir = path.join(process.env.NOTES_DIR, 'secondary');
  const photosDir = path.join(primaryDir, 'photos');
  const secondaryPhotosDir = path.join(secondaryDir, 'photos');
  const obsDir = path.join(primaryDir, 'observations');
  const secondaryObsDir = path.join(secondaryDir, 'observations');
  const stagingDir = path.join(process.env.NOTES_DIR, 'staging_photos');

  installServerTestHooks({ primaryDir, photosDir, secondaryPhotosDir, obsDir, secondaryObsDir, stagingDir });

  describe('GET /style-guide', () => {
    it('serves the static style guide before the SPA fallback', async () => {
      fs.writeFileSync(path.join(process.env.PUBLIC_DIR, 'style-guide.html'), '<!doctype html><title>Style Guide</title>', 'utf8');
      fs.writeFileSync(path.join(process.env.PUBLIC_DIR, 'index.html'), '<!doctype html><title>App Shell</title>', 'utf8');

      const response = await request(app).get('/style-guide');

      expect(response.status).toBe(200);
      expect(response.text).toContain('Style Guide');
      expect(response.text).not.toContain('App Shell');
    });
  });


    describe('Shared mutation guard for /api routes', () => {
    it('rejects a cross-origin POST to a previously-unguarded /api route', async () => {
      const before = JSON.parse(fs.readFileSync(path.join(process.env.NOTES_DIR, 'terrariums.json'), 'utf8'));

      const response = await request(app)
        .post('/api/terrariums')
        .set('Origin', 'https://evil.example')
        .send({ name: 'Evil Vivarium', species: 'Test Gecko' });

      expect(response.status).toBe(403);
      expect(response.body.error).toBeTruthy();
      expect(response.body.error).not.toMatch(/photo/i);

      const after = JSON.parse(fs.readFileSync(path.join(process.env.NOTES_DIR, 'terrariums.json'), 'utf8'));
      expect(after).toEqual(before);
    });

    it('rejects a cross-origin mixed-case /API mutation because Express routes are case-insensitive', async () => {
      const response = await request(app)
        .post('/API/baseline/reconcile?terrarium=primary')
        .set('Origin', 'https://evil.example')
        .send({});

      expect(response.status).toBe(403);
    });

    it('rejects a cross-origin DELETE to a previously-unguarded /api route', async () => {
      writeRegistry();

      const response = await request(app)
        .delete('/api/terrariums/secondary')
        .set('Origin', 'https://evil.example');

      expect(response.status).toBe(403);
      const registry = JSON.parse(fs.readFileSync(path.join(process.env.NOTES_DIR, 'terrariums.json'), 'utf8'));
      expect(registry.terrariums.some(t => t.id === 'secondary')).toBe(true);
    });

    it('rejects a malformed Origin header on a mutating /api route', async () => {
      const response = await request(app)
        .post('/api/config')
        .set('Origin', 'not-a-valid-url')
        .send({ analysisMode: 'llm' });

      expect(response.status).toBe(403);
    });

    it('allows requests with no Origin/Referer to pass through by default', async () => {
      const response = await request(app)
        .post('/api/config')
        .send({ analysisMode: 'llm' });

      expect(response.status).toBe(200);
    });

    it('allows a genuine same-origin mutating request (matching Origin and Host)', async () => {
      const server = http.createServer(app);
      await new Promise(resolve => server.listen(0, resolve));
      try {
        const { port } = server.address();
        const response = await request(server)
          .post('/api/config')
          .set('Origin', `http://127.0.0.1:${port}`)
          .send({ analysisMode: 'llm' });

        expect(response.status).toBe(200);
      } finally {
        await new Promise(resolve => server.close(resolve));
      }
    });

    it('does not affect GET /api routes or static routes under cross-origin requests', async () => {
      const apiResponse = await request(app)
        .get('/api/terrariums')
        .set('Origin', 'https://evil.example');
      expect(apiResponse.status).toBe(200);

      fs.writeFileSync(path.join(process.env.PUBLIC_DIR, 'style-guide.html'), '<!doctype html><title>Style Guide</title>', 'utf8');
      const staticResponse = await request(app)
        .get('/style-guide')
        .set('Origin', 'https://evil.example');
      expect(staticResponse.status).toBe(200);
    });
  });
});
