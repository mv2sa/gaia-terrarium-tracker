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
    it('should proxy /api/sensors/latest to the Pi API', async () => {
      const mockLatest = { temp: 25.4, humidity: 62.1 };
      const originalFetch = global.fetch;
      global.fetch = jest.fn().mockImplementation(() => 
        Promise.resolve({
          ok: true,
          json: () => Promise.resolve(mockLatest)
        })
      );

      const response = await request(app).get('/api/sensors/latest?terrarium=primary');

      expect(response.status).toBe(200);
      expect(response.body).toEqual(mockLatest);
      expect(global.fetch).toHaveBeenCalledWith(
        `${app.__runtimeContext.services.piClient.baseUrl}/api/sensors/latest?terrarium=primary`,
        { signal: expect.any(AbortSignal) });
      expect(global.fetch.mock.calls[0][1].signal.aborted).toBe(false);

      global.fetch = originalFetch;
    });

    it('should return passive setup checks without live Pi calls or raw AI errors', async () => {
      const originalFetch = global.fetch;
      const originalPiApiUrl = process.env.PI_API_URL;
      delete process.env.PI_API_URL;
      global.fetch = jest.fn().mockRejectedValue(new Error('should not call live Pi'));
      const response = await request(app).get('/api/setup-checks');

      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({
        source: 'passive_setup_validation',
        live_checks_performed: false
      });
      expect(response.body.global_checks.some(check => check.id === 'storage-notes')).toBe(true);
      expect(response.body.global_checks.some(check => check.id === 'smtp-email-recovery')).toBe(true);
      expect(response.body.terrariums.find(t => t.terrarium_id === 'primary')).toBeTruthy();
      expect(JSON.stringify(response.body)).not.toContain(process.env.NOTES_DIR);
      expect(JSON.stringify(response.body)).not.toContain(process.env.TIMELAPSE_DIR);
      expect(JSON.stringify(response.body)).not.toContain(process.env.TIMELAPSE_HOST_DIR);
      expect(global.fetch).not.toHaveBeenCalled();

      global.fetch = originalFetch;
      if (originalPiApiUrl === undefined) {
        delete process.env.PI_API_URL;
      } else {
        process.env.PI_API_URL = originalPiApiUrl;
      }
    });

    it('should prefer live latest sensor timestamps over stale local setup cache when Pi is configured', async () => {
      const originalFetch = global.fetch;
      const originalPiApiUrl = process.env.PI_API_URL;
      process.env.PI_API_URL = 'http://pi.internal.example:8080';
      writeRegistry({
        default_terrarium: 'gaia',
        terrariums: [
          { id: 'gaia', name: 'Gaia', theme: 'tropical', has_sensors: true, has_camera: false },
          { id: 'bicho', name: 'Bicho', theme: 'savannah', has_sensors: true, has_camera: false },
          { id: 'manual', name: 'Manual', theme: 'treebark', has_sensors: false, has_camera: false }
        ]
      });
      ['gaia', 'bicho'].forEach(id => {
        const sensorDir = path.join(process.env.NOTES_DIR, id, 'sensors');
        fs.mkdirSync(sensorDir, { recursive: true });
        fs.writeFileSync(
          path.join(sensorDir, '2026-01-01-sensors.jsonl'),
          JSON.stringify({ timestamp: '2026-01-01T00:00:00.000Z', probes: { Upper: { temp_c: 20, humidity_pct: 70 } } }) + '\n',
          'utf8'
        );
      });
      global.fetch = jest.fn(async () => ({
        ok: true,
        json: () => Promise.resolve({
          timestamp: new Date().toISOString(),
          probes: {
            Upper: { temp_c: 24.2, humidity_pct: 78 }
          }
        })
      }));

      const response = await request(app).get('/api/setup-checks');

      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({
        source: 'live_setup_validation',
        live_checks_performed: true
      });
      const gaiaSensors = response.body.terrariums.find(t => t.terrarium_id === 'gaia').capability_checks.find(check => check.id === 'sensors');
      const bichoSensors = response.body.terrariums.find(t => t.terrarium_id === 'bicho').capability_checks.find(check => check.id === 'sensors');
      const manualSensors = response.body.terrariums.find(t => t.terrarium_id === 'manual').capability_checks.find(check => check.id === 'sensors');
      expect(gaiaSensors).toMatchObject({ status: 'ok' });
      expect(bichoSensors).toMatchObject({ status: 'ok' });
      expect(manualSensors).toMatchObject({ status: 'info' });
      expect(gaiaSensors.summary).toContain('live Pi latest reading');
      expect(JSON.stringify(response.body)).not.toContain(process.env.PI_API_URL);
      expect(JSON.stringify(response.body)).not.toContain('Error:');
      expect(global.fetch).toHaveBeenCalledTimes(2);
      expect(global.fetch.mock.calls[0][0]).toContain('/api/sensors/latest?terrarium=');
      expect(global.fetch.mock.calls[0][1].signal).toBeDefined();

      const checklist = await request(app).get('/api/onboarding-checklist');
      expect(checklist.status).toBe(200);
      expect(checklist.body.items.find(item => item.id === 'gaia:sensors')).toMatchObject({
        status: 'complete',
        complete: true
      });
      expect(checklist.body.items.find(item => item.id === 'bicho:sensors')).toMatchObject({
        status: 'complete',
        complete: true
      });
      expect(JSON.stringify(checklist.body)).not.toContain('Press Retest');

      global.fetch = originalFetch;
      if (originalPiApiUrl === undefined) {
        delete process.env.PI_API_URL;
      } else {
        process.env.PI_API_URL = originalPiApiUrl;
      }
    });

    it('should sanitize live latest sensor failures in setup validation', async () => {
      const originalFetch = global.fetch;
      const originalPiApiUrl = process.env.PI_API_URL;
      process.env.PI_API_URL = 'http://secret-pi.internal:8080';
      global.fetch = jest.fn().mockRejectedValue(new Error('connect ECONNREFUSED http://secret-pi.internal:8080/stack'));

      const response = await request(app).get('/api/setup-checks');

      expect(response.status).toBe(200);
      expect(response.body.live_checks_performed).toBe(true);
      const sensorCheck = response.body.terrariums.find(t => t.terrarium_id === 'primary').capability_checks.find(check => check.id === 'sensors');
      expect(sensorCheck).toMatchObject({ status: 'warning' });
      expect(sensorCheck.summary).toContain('could not be checked');
      expect(JSON.stringify(response.body)).not.toContain(process.env.PI_API_URL);
      expect(JSON.stringify(response.body)).not.toContain('ECONNREFUSED');
      expect(JSON.stringify(response.body)).not.toContain('stack');

      global.fetch = originalFetch;
      if (originalPiApiUrl === undefined) {
        delete process.env.PI_API_URL;
      } else {
        process.env.PI_API_URL = originalPiApiUrl;
      }
    });

    it('should retest setup validation checks with rate limiting and sanitized results', async () => {
      const response = await request(app)
        .post('/api/setup-checks/retest?terrarium=primary')
        .send({ checkId: 'storage-notes' });

      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({
        id: 'storage-notes',
        status: 'ok',
        live_check_performed: true
      });
      expect(JSON.stringify(response.body)).not.toContain(process.env.NOTES_DIR);

      const limited = await request(app)
        .post('/api/setup-checks/retest?terrarium=primary')
        .send({ checkId: 'storage-notes' });
      expect(limited.status).toBe(429);
      expect(limited.body.code).toBe('SETUP_RETEST_RATE_LIMITED');
    });

    it('builds the retained onboarding checklist without obsolete AI consent items', async () => {
      const checklist = await request(app).get('/api/onboarding-checklist');
      expect(checklist.status).toBe(200);
      expect(checklist.body).toMatchObject({
        source: 'onboarding_checklist',
        summary: expect.objectContaining({ total: expect.any(Number) })
      });
      expect(checklist.body.items.some(item => item.id === 'backup-understood')).toBe(false);
      expect(checklist.body.items.some(item => ['safety-language-reviewed', 'beta-privacy-notice-reviewed'].includes(item.id))).toBe(false);
    });

    it('should reject checklist acknowledgements without item ids', async () => {
      const response = await request(app).post('/api/onboarding-checklist/ack').send({});
      expect(response.status).toBe(404);
    });

    it('should reject manual acknowledgement of live setup validation items', async () => {
      const response = await request(app)
        .post('/api/onboarding-checklist/ack')
        .send({ itemId: 'storage-ready' });
      expect(response.status).toBe(404);
    });

    it('should retest camera and sensor setup without implying animal status', async () => {
      writeRegistry({ ...defaultRegistry, terrariums: [{ ...defaultRegistry.terrariums[0], camera_prefix: 'primary' }, defaultRegistry.terrariums[1]] });
      const dir = path.join(process.env.TIMELAPSE_DIR, '2026', '07', '02');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'primary_20260702120000.jpg'), 'jpeg');

      const camera = await request(app)
        .post('/api/setup-checks/retest?terrarium=primary')
        .send({ checkId: 'camera' });
      expect(camera.status).toBe(200);
      expect(camera.body).toMatchObject({
        id: 'camera',
        label: 'Camera connectivity',
        status: 'ok'
      });

      const sensors = await request(app)
        .post('/api/setup-checks/retest?terrarium=primary')
        .send({ checkId: 'sensors' });
      expect(sensors.status).toBe(200);
      expect(sensors.body).toMatchObject({
        id: 'sensors',
        label: 'Sensor connectivity status',
        status: 'warning'
      });
      expect(sensors.body.summary).toContain('PI_API_URL');
      expect(sensors.body.summary).not.toMatch(/safe|healthy|welfare/i);
    });

    it('should reject unknown setup validation retest ids', async () => {
      const response = await request(app)
        .post('/api/setup-checks/retest?terrarium=primary')
        .send({ checkId: 'does-not-exist' });
      expect(response.status).toBe(400);
      expect(response.body.code).toBe('UNKNOWN_SETUP_CHECK');
    });

    it('should allow dismissing optional items and filter them from the checklist and summary', async () => {
      // Ensure checklist state is clean
      saveChecklistState(checklistFilePath(process.env.NOTES_DIR), { acknowledged: [], dismissed: [] });

      const checklist = await request(app).get('/api/onboarding-checklist');
      expect(checklist.status).toBe(200);
      const optionalItem = checklist.body.items.find(item => item.id === 'recovery-path');
      expect(optionalItem).toBeDefined();
      expect(optionalItem.status).toBe('optional');
      const originalTotal = checklist.body.summary.total;

      // Try to dismiss a required item (should fail)
      const badDismissRequired = await request(app)
        .post('/api/onboarding-checklist/dismiss')
        .send({ itemId: 'storage-ready' });
      expect(badDismissRequired.status).toBe(400);
      expect(badDismissRequired.body.code).toBe('CHECKLIST_ITEM_NOT_DISMISSIBLE');

      // Try to dismiss a manual ack item (should fail)
      const badDismissManual = await request(app)
        .post('/api/onboarding-checklist/dismiss')
        .send({ itemId: 'safety-language-reviewed' });
      expect(badDismissManual.status).toBe(400);
      expect(badDismissManual.body.code).toBe('CHECKLIST_ITEM_NOT_DISMISSIBLE');

      // Dismiss the optional item
      const dismiss = await request(app)
        .post('/api/onboarding-checklist/dismiss')
        .send({ itemId: 'recovery-path' });
      expect(dismiss.status).toBe(200);
      expect(dismiss.body.items.find(item => item.id === 'recovery-path')).toBeUndefined();
      expect(dismiss.body.summary.total).toBe(originalTotal - 1);

      // Verify persistence
      const persisted = await request(app).get('/api/onboarding-checklist');
      expect(persisted.status).toBe(200);
      expect(persisted.body.items.find(item => item.id === 'recovery-path')).toBeUndefined();
      expect(persisted.body.summary.total).toBe(originalTotal - 1);

      // Try to dismiss the already dismissed item (should fail)
      const badDismissAlreadyDismissed = await request(app)
        .post('/api/onboarding-checklist/dismiss')
        .send({ itemId: 'recovery-path' });
      expect(badDismissAlreadyDismissed.status).toBe(400);
      expect(badDismissAlreadyDismissed.body.code).toBe('CHECKLIST_ITEM_NOT_DISMISSIBLE');
    });

  });
});
