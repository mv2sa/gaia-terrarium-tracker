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

  describe('Multi-Terrarium Support', () => {
    describe('Frontend generic shell', () => {
      it('should not pre-seed the switcher and should expose modal-local onboarding errors', () => {
        const html = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'index.html'), 'utf8');
        const switcherMatch = html.match(/<select id="terrarium-switcher"[^>]*>([\s\S]*?)<\/select>/);
        expect(switcherMatch).toBeTruthy();
        expect(switcherMatch[1].trim()).toBe('');
        expect(html).toContain('id="onboarding-error"');
        expect(html).toContain('id="onboarding-create" class="btn primary" hidden');
      });
    });

    it('should return the registered terrariums from /api/terrariums', async () => {
      const response = await request(app).get('/api/terrariums');
      expect(response.status).toBe(200);
      expect(response.body.terrariums.length).toBe(2);
      expect(response.body.terrariums[0].id).toBe('primary');
      expect(response.body.terrariums[1].id).toBe('secondary');
    });

    it('should load default configuration for secondary if it does not exist on disk', async () => {
      const response = await request(app).get('/api/config?terrarium=secondary');
      expect(response.status).toBe(200);
      expect(response.body.temperatureUnit).toBe('c');
    });

    it('should reject config POST when the query terrarium does not resolve to the active terrarium', async () => {
      const response = await request(app)
        .post('/api/config?terrarium=does-not-exist')
        .send({ uploadInstructions: 'should not apply' });
      expect(response.status).toBe(404);
      expect(response.body.error).toMatch(/Terrarium not found/);
    });

    describe('Fail-closed terrarium resolver', () => {
      it('should still use the default terrarium when no id is supplied at all', async () => {
        // Missing terrarium param must keep resolving to the default (regression guard for the
        // fail-closed change: only an EXPLICIT unknown id should be rejected).
        const response = await request(app).get('/api/config');
        expect(response.status).toBe(200);
      });

      it('should reject a GET config request with an explicit unknown terrarium id instead of leaking the default config', async () => {
        const response = await request(app).get('/api/config?terrarium=does-not-exist');
        expect(response.status).toBe(404);
        expect(response.body.error).toMatch(/Terrarium not found/);
      });

      it('should reject a GET observations request with an explicit unknown terrarium id instead of leaking the default terrarium\'s data', async () => {
        const response = await request(app).get('/api/observations?date=2026-06-19&terrarium=does-not-exist');
        expect(response.status).toBe(404);
        expect(response.body.error).toMatch(/Terrarium not found/);
      });

      it('should reject an uploaded-image GET request with an explicit unknown terrarium id', async () => {
        const response = await request(app).get('/api/images/uploaded/whatever.jpg?terrarium=does-not-exist');
        expect(response.status).toBe(404);
        expect(response.body.error).toMatch(/Terrarium not found/);
      });

      it('should reject a baseline POST with an explicit unknown terrarium id and write no file to disk', async () => {
        const unresolvedDir = path.join(process.env.NOTES_DIR, 'does-not-exist');
        const response = await request(app)
          .post('/api/baseline?terrarium=does-not-exist')
          .send({ resident: { name: 'Should Not Save' } });
        expect(response.status).toBe(404);
        expect(response.body.error).toMatch(/Terrarium not found/);
        expect(fs.existsSync(unresolvedDir)).toBe(false);
      });

      it('should reject an observations/delete POST with an explicit unknown terrarium id and leave the primary data untouched', async () => {
        const primaryObsFile = path.join(process.env.NOTES_DIR, 'primary', 'observations', '2026-06-19-observations.jsonl');
        fs.mkdirSync(path.dirname(primaryObsFile), { recursive: true });
        fs.writeFileSync(primaryObsFile, `${JSON.stringify({ observation: { timestamp: '12:00' }, image: '/photos/keep.jpg' })}\n`, 'utf8');
        const beforeContent = fs.readFileSync(primaryObsFile, 'utf8');

        const response = await request(app)
          .post('/api/observations/delete?terrarium=does-not-exist')
          .send({ image: '/photos/keep.jpg', datetime: '2026-06-19T12:00:00' });

        expect(response.status).toBe(404);
        expect(response.body.error).toMatch(/Terrarium not found/);
        expect(fs.readFileSync(primaryObsFile, 'utf8')).toBe(beforeContent);
      });

      it('should still allow requests with no terrarium param to reach write routes normally', async () => {
        const response = await request(app)
          .post('/api/config')
          .send({ uploadInstructions: 'default fallback still works' });
        expect(response.status).toBe(200);
        expect(response.body.uploadInstructions).toBe('default fallback still works');
      });

      it('should reject a repeated query terrarium param (collapsed by Express into an array) instead of defaulting', async () => {
        const response = await request(app).get('/api/config?terrarium=primary&terrarium=secondary');
        expect(response.status).toBe(400);
        expect(response.headers['cache-control']).toBe('no-store');
        expect(response.body).toEqual({
          code: 'TERRARIUM_INVALID',
          error: 'A valid terrarium identifier is required.',
          retryable: false
        });
      });

      it('should reject a JSON body terrarium value that is an array instead of defaulting', async () => {
        const response = await request(app)
          .post('/api/config')
          .send({ terrarium: ['primary', 'secondary'], uploadInstructions: 'should not apply' });
        expect(response.status).toBe(400);
        expect(response.headers['cache-control']).toBe('no-store');
        expect(response.body).toEqual({
          code: 'TERRARIUM_INVALID',
          error: 'A valid terrarium identifier is required.',
          retryable: false
        });
      });

      it('should reject a JSON body terrarium value that is an object instead of defaulting', async () => {
        const response = await request(app)
          .post('/api/config')
          .send({ terrarium: { id: 'primary' }, uploadInstructions: 'should not apply' });
        expect(response.status).toBe(400);
        expect(response.headers['cache-control']).toBe('no-store');
        expect(response.body).toEqual({
          code: 'TERRARIUM_INVALID',
          error: 'A valid terrarium identifier is required.',
          retryable: false
        });
      });

      it('should reject a body terrarium when the query terrarium is blank instead of defaulting', async () => {
        const response = await request(app)
          .post('/api/config?terrarium=')
          .send({ terrarium: 'does-not-exist', uploadInstructions: 'should not apply' });
        expect(response.status).toBe(404);
        expect(response.headers['cache-control']).toBe('no-store');
        expect(response.body).toEqual({
          code: 'TERRARIUM_NOT_FOUND',
          error: 'Terrarium not found: does-not-exist',
          retryable: false
        });
      });
    });

    it('should support saving config for a specific terrarium via body', async () => {
      const newConfig = {
        analysisMode: 'cv',
        llmMode: 'copilot-gpt-5.5-high',
        processingMode: 'batch',
        batchHour: 10,
        dailyReportHour: 15,
        temperatureUnit: 'f',
        uploadInstructions: 'Secondary instructions'
      };
      const response = await request(app)
        .post('/api/config')
        .send({
          terrarium: 'secondary',
          ...newConfig
        });

      expect(response.status).toBe(200);
      
      const secondaryConfigPath = path.join(process.env.NOTES_DIR, 'secondary', 'config.json');
      expect(fs.existsSync(secondaryConfigPath)).toBe(true);
      const saved = JSON.parse(fs.readFileSync(secondaryConfigPath, 'utf8'));
      expect(saved.uploadInstructions).toBeUndefined();
      // Issue #238 PR4C: removed config fields are stripped on save, never persisted.
      expect(saved.analysisMode).toBeUndefined();
      expect(saved.llmMode).toBeUndefined();
      expect(saved.temperatureUnit).toBe('f');
    });

    it('should bypass analysis in analyze-latest if the terrarium has no camera', async () => {
      const response = await request(app)
        .post('/api/analyze-latest')
        .query({ terrarium: 'secondary' });

      expect(response.status).toBe(404);
    });

    it('should expose arbitrary registered terrariums without hard-coded IDs', async () => {
      writeRegistry({
        default_terrarium: 'primary',
        terrariums: [
          ...defaultRegistry.terrariums,
          { id: 'orchid-mantis', name: 'Orchid Mantis Nursery', resident: 'Mantis', species: 'Hymenopus coronatus', theme: 'tropical', has_sensors: false, has_camera: false }
        ]
      });

      const response = await request(app).get('/api/terrariums');

      expect(response.status).toBe(200);
      expect(response.body.terrariums.map(t => t.id)).toContain('orchid-mantis');
    });

    it('should update terrarium display name, icon, theme, and camera prefix in the registry', async () => {
      const response = await request(app)
        .patch('/api/terrariums/primary')
        .send({ name: 'Primary Rainforest', icon: '🌿', theme: 'savannah', cameraPrefix: 'Primary Habitat 4k' });

      expect(response.status).toBe(200);
      const updatedPrimary = response.body.terrariums.find(t => t.id === 'primary');
      expect(updatedPrimary.name).toBe('Primary Rainforest');
      expect(updatedPrimary.icon).toBe('🌿');
      expect(updatedPrimary.theme).toBe('savannah');
      expect(updatedPrimary.camera_prefix).toBe('Primary Habitat 4k');

      const savedRegistry = JSON.parse(fs.readFileSync(path.join(process.env.NOTES_DIR, 'terrariums.json'), 'utf8'));
      const savedPrimary = savedRegistry.terrariums.find(t => t.id === 'primary');
      expect(savedPrimary.name).toBe('Primary Rainforest');
      expect(savedPrimary.icon).toBe('🌿');
      expect(savedPrimary.theme).toBe('savannah');
      expect(savedPrimary.camera_prefix).toBe('Primary Habitat 4k');
    });

    it('should preserve existing terrarium icon when icon is omitted from patch', async () => {
      writeRegistry({
        default_terrarium: 'primary',
        terrariums: [
          { ...defaultRegistry.terrariums[0], icon: '🌿' },
          defaultRegistry.terrariums[1]
        ]
      });

      const response = await request(app)
        .patch('/api/terrariums/primary')
        .send({ name: 'Primary Rainforest', theme: 'savannah' });

      expect(response.status).toBe(200);
      const updatedPrimary = response.body.terrariums.find(t => t.id === 'primary');
      expect(updatedPrimary.name).toBe('Primary Rainforest');
      expect(updatedPrimary.icon).toBe('🌿');
      expect(updatedPrimary.theme).toBe('savannah');
    });

    it('should clear existing terrarium icon when icon is explicitly blank', async () => {
      writeRegistry({
        default_terrarium: 'primary',
        terrariums: [
          { ...defaultRegistry.terrariums[0], icon: '🌿' },
          defaultRegistry.terrariums[1]
        ]
      });

      const response = await request(app)
        .patch('/api/terrariums/primary')
        .send({ name: 'Primary Rainforest', icon: '', theme: 'tropical' });

      expect(response.status).toBe(200);
      const updatedPrimary = response.body.terrariums.find(t => t.id === 'primary');
      expect(updatedPrimary.icon).toBeUndefined();
    });

    it.each([true, false])('removing an enclosure disconnects its live camera (preserve: %s)', async preserveData => {
      const { readCameraLiveConfig, writeCameraLiveConfig } = require('../../lib/camera-credentials');
      const camera = { authDir: path.join(process.env.NOTES_DIR, 'auth'), terrariumId: 'secondary' };
      writeCameraLiveConfig({ ...camera, host: 'fixture.invalid', username: 'example', password: 'synthetic' });
      const editor = await request(app).get('/api/cameras/secondary/config').expect(200);
      expect(editor.body.configured).toBe(true);
      const response = await request(app).delete('/api/terrariums/secondary').send({ preserveData }).expect(200);
      expect(response.body).toMatchObject({ removed: 'secondary', preservedData: preserveData });
      expect(response.body).not.toHaveProperty('cameraCleanupPending');
      expect(readCameraLiveConfig(camera)).toBeNull();
      await request(app).get('/api/cameras/secondary/config').expect(404);
      writeRegistry(defaultRegistry);
      const restored = await request(app).get('/api/cameras/secondary/config').expect(200);
      expect(restored.body.configured).toBe(false);
      expect(restored.headers['x-camera-revision']).not.toBe(editor.headers['x-camera-revision']);
      await request(app).delete('/api/cameras/secondary/config').set('X-Camera-Revision', editor.headers['x-camera-revision']).expect(409);
    });

    it('should remove a terrarium from the registry while preserving its data by default', async () => {
      const secondaryDir = path.join(process.env.NOTES_DIR, 'secondary');
      fs.mkdirSync(secondaryDir, { recursive: true });
      fs.writeFileSync(path.join(secondaryDir, 'config.json'), JSON.stringify({ uploadInstructions: 'keep me' }), 'utf8');

      const response = await request(app)
        .delete('/api/terrariums/secondary')
        .send({ preserveData: true });

      expect(response.status).toBe(200);
      expect(response.body.removed).toBe('secondary');
      expect(response.body.preservedData).toBe(true);
      expect(response.body.terrariums.map(t => t.id)).not.toContain('secondary');
      expect(fs.existsSync(path.join(secondaryDir, 'config.json'))).toBe(true);

      const savedRegistry = JSON.parse(fs.readFileSync(path.join(process.env.NOTES_DIR, 'terrariums.json'), 'utf8'));
      expect(savedRegistry.terrariums.map(t => t.id)).not.toContain('secondary');
    });

    it('should prevent removing the last remaining terrarium', async () => {
      writeRegistry({
        default_terrarium: 'primary',
        terrariums: [defaultRegistry.terrariums[0]]
      });

      const response = await request(app)
        .delete('/api/terrariums/primary')
        .send({ preserveData: true });

      expect(response.status).toBe(400);
      expect(response.body.error).toBe('At least one terrarium must remain configured');
    });

    it('should reject blank terrarium display names', async () => {
      const response = await request(app)
        .patch('/api/terrariums/primary')
        .send({ name: '   ', icon: '🌿' });

      expect(response.status).toBe(400);
      expect(response.body.error).toBe('Terrarium name is required');
    });

    it('should reject terrarium icons that are not a single emoji', async () => {
      const response = await request(app)
        .patch('/api/terrariums/primary')
        .send({ name: 'Primary Rainforest', icon: '<img>' });

      expect(response.status).toBe(400);
      expect(response.body.error).toBe('Terrarium icon must be a single emoji');
    });

    it('should accept the new tree bark and wetlands themes on update', async () => {
      const barkResponse = await request(app)
        .patch('/api/terrariums/primary')
        .send({ name: 'Primary Rainforest', theme: 'treebark' });
      expect(barkResponse.status).toBe(200);
      expect(barkResponse.body.terrariums.find(t => t.id === 'primary').theme).toBe('treebark');

      const wetResponse = await request(app)
        .patch('/api/terrariums/secondary')
        .send({ name: 'Secondary Bog', theme: 'wetlands' });
      expect(wetResponse.status).toBe(200);
      expect(wetResponse.body.terrariums.find(t => t.id === 'secondary').theme).toBe('wetlands');
    });

    it('should reject unsupported terrarium color themes', async () => {
      const response = await request(app)
        .patch('/api/terrariums/primary')
        .send({ name: 'Primary Rainforest', icon: '🌿', theme: 'neon' });

      expect(response.status).toBe(400);
      expect(response.body.error).toMatch(/theme must be one of/);
    });

  });
});
