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

  function writeConfiguredCameraRegistry() {
    writeRegistry({
      ...defaultRegistry,
      terrariums: defaultRegistry.terrariums.map(terrarium =>
        terrarium.id === 'primary'
          ? { ...terrarium, camera_prefix: 'primary' }
          : terrarium)
    });
  }

  installServerTestHooks({ primaryDir, photosDir, secondaryPhotosDir, obsDir, secondaryObsDir, stagingDir });

  describe('Multi-Terrarium Support', () => {
    it('should export V2 excluding auth while retaining stored disabled-capability data with notices', async () => {
      fs.writeFileSync(path.join(process.env.NOTES_DIR, 'setup-token.txt'), 'secret-token', 'utf8');
      fs.mkdirSync(path.join(process.env.NOTES_DIR, 'auth'), { recursive: true });
      fs.writeFileSync(path.join(process.env.NOTES_DIR, 'auth', 'local-auth.json'), '{}', 'utf8');
      fs.mkdirSync(path.join(process.env.NOTES_DIR, 'primary', 'photos'), { recursive: true });
      fs.writeFileSync(path.join(process.env.NOTES_DIR, 'primary', 'photos', 'a.jpg'), 'jpg-primary', 'utf8');
      fs.mkdirSync(path.join(process.env.NOTES_DIR, 'secondary', 'photos'), { recursive: true });
      fs.writeFileSync(path.join(process.env.NOTES_DIR, 'secondary', 'photos', 'skip.jpg'), 'jpg-secondary', 'utf8');

      const response = await request(app)
        .get('/api/backup/export')
        .buffer(true)
        .parse(binaryParser);

      expect(response.status).toBe(200);
      expect(response.headers['content-type']).toContain('application/zip');
      expect(response.headers['x-backup-sha256']).toMatch(/^[a-f0-9]{64}$/);
      const entries = (await listZipEntries(response.body)).map(entry => entry.name).sort();
      expect(entries).toContain('backup-manifest.json');
      expect(entries).toContain('notes/primary/photos/a.jpg');
      expect(entries).toContain('notes/terrariums.json');
      expect(entries).not.toContain('notes/setup-token.txt');
      expect(entries).not.toContain('notes/auth/local-auth.json');
      expect(entries).toContain('notes/secondary/photos/skip.jpg');
      const manifest = JSON.parse((await readZipEntryBuffer(response.body, 'backup-manifest.json')).toString('utf8'));
      expect(manifest.exclusions).toContain('auth-protected-paths');
      expect(manifest).toMatchObject({ version: 2, archive_scope: 'selective' });
      expect(manifest.omissions).toContainEqual(expect.objectContaining({ path: 'notes/secondary/photos/skip.jpg', reason: 'stored-photos-retained-camera-disabled' }));
      expect(manifest.files.some(file => file.path === 'notes/primary/photos/a.jpg')).toBe(true);
    });

    it('should run a backup export job through progress, ready status, download, and TTL cleanup', async () => {
      fs.writeFileSync(path.join(process.env.NOTES_DIR, 'setup-token.txt'), 'secret-token', 'utf8');
      fs.mkdirSync(path.join(process.env.NOTES_DIR, 'primary', 'photos'), { recursive: true });
      fs.writeFileSync(path.join(process.env.NOTES_DIR, 'primary', 'photos', 'a.jpg'), 'jpg-primary', 'utf8');
      fs.mkdirSync(path.join(process.env.NOTES_DIR, 'secondary', 'photos'), { recursive: true });
      fs.writeFileSync(path.join(process.env.NOTES_DIR, 'secondary', 'photos', 'skip.jpg'), 'jpg-secondary', 'utf8');

      const started = await request(app)
        .post('/api/backup/export/jobs')
        .send({});

      expect(started.status).toBe(202);
      expect(started.body).toMatchObject({
        status: 'queued',
        phase: 'queued',
        counts: { files_processed: 0, files_total: 0 },
        bytes: { processed: 0, total: 0, archive: 0 },
        current_item: null,
        error: null
      });
      expect(started.body.job_id).toMatch(/^[0-9a-f-]{36}$/);
      expect(started.text).not.toContain(process.env.NOTES_DIR);

      const status = await waitForBackupJob(app, started.body.job_id);
      expect(status.status).toBe(200);
      expect(status.body).toMatchObject({
        job_id: started.body.job_id,
        status: 'ready',
        phase: 'ready',
        current_item: null,
        error: null
      });
      expect(status.body.counts.files_total).toBeGreaterThanOrEqual(2);
      expect(status.body.counts.files_processed).toBe(status.body.counts.files_total);
      expect(status.body.bytes.processed).toBeGreaterThan(0);
      expect(status.body.bytes.total).toBe(status.body.bytes.processed);
      expect(status.body.bytes.archive).toBeGreaterThan(0);
      expect(status.body.elapsed_ms).toBeGreaterThanOrEqual(0);
      expect(status.body.excluded_roots).toEqual(expect.arrayContaining([
        { root: 'setup-token.txt', reason: 'root-file-not-in-backup-scope' },
        { root: 'staging_photos/', reason: 'staging-photos' }
      ]));
      expect(JSON.stringify(status.body)).not.toContain(process.env.NOTES_DIR);

      const download = await request(app)
        .get(`/api/backup/export/jobs/${started.body.job_id}/download`)
        .buffer(true)
        .parse(binaryParser);

      expect(download.status).toBe(200);
      expect(download.headers['content-type']).toContain('application/zip');
      expect(download.headers['x-backup-sha256']).toMatch(/^[a-f0-9]{64}$/);
      const entries = (await listZipEntries(download.body)).map(entry => entry.name).sort();
      expect(entries).toContain('backup-manifest.json');
      expect(entries).toContain('notes/primary/photos/a.jpg');
      expect(entries).toContain('notes/terrariums.json');
      expect(entries).not.toContain('notes/setup-token.txt');
      expect(entries).toContain('notes/secondary/photos/skip.jpg');
      expect(status.body.archive_scope).toBe('selective');
      expect(status.body.omissions).toContainEqual(expect.objectContaining({ path: 'notes/secondary/photos/skip.jpg', reason: 'stored-photos-retained-camera-disabled' }));

      const afterDownload = await request(app).get(`/api/backup/export/jobs/${started.body.job_id}`);
      expect(afterDownload.body).toMatchObject({
        status: 'downloaded',
        phase: 'downloaded',
        bytes: expect.objectContaining({ archive: download.body.length })
      });
      const secondDownload = await request(app).get(`/api/backup/export/jobs/${started.body.job_id}/download`);
      expect(secondDownload.status).toBe(409);
      expect(secondDownload.body.code).toBe('BACKUP_EXPORT_JOB_NOT_READY');

      const staleScope = await request(app).post('/api/backup/export/jobs?terrarium=does-not-exist').send({});
      expect(staleScope.status).toBe(202);
      const staleStatus = await waitForBackupJob(app, staleScope.body.job_id);
      expect(staleStatus.body.status).toBe('ready');
      await request(app).get(`/api/backup/export/jobs/${staleScope.body.job_id}/download`);

      const previousTtl = process.env.BACKUP_EXPORT_JOB_TTL_MS;
      process.env.BACKUP_EXPORT_JOB_TTL_MS = '0';
      app.locals.cleanupBackupExportJobs();
      if (previousTtl === undefined) {
        delete process.env.BACKUP_EXPORT_JOB_TTL_MS;
      } else {
        process.env.BACKUP_EXPORT_JOB_TTL_MS = previousTtl;
      }
      const expired = await request(app).get(`/api/backup/export/jobs/${started.body.job_id}`);
      expect(expired.status).toBe(404);
      expect(app.locals.backupExportJobs.has(started.body.job_id)).toBe(false);
    });

    it('should reject concurrent active backup export jobs clearly', async () => {
      const [first, second] = await Promise.all([
        request(app).post('/api/backup/export/jobs').send({}),
        request(app).post('/api/backup/export/jobs').send({})
      ]);

      expect([first.status, second.status].sort()).toEqual([202, 409]);
      const accepted = [first, second].find(response => response.status === 202);
      const rejected = [first, second].find(response => response.status === 409);
      expect(accepted.body.job_id).toMatch(/^[0-9a-f-]{36}$/);
      expect(rejected.body).toMatchObject({
        code: 'BACKUP_EXPORT_JOB_ACTIVE',
        active_job_id: accepted.body.job_id
      });
      await waitForBackupJob(app, accepted.body.job_id);
    });

    it('should expose failed backup export jobs without leaking raw private paths', async () => {
      // The file-backed export job path opens each source file synchronously up front, via
      // fs.openSync() with O_NOFOLLOW (see openRegularFileReadStream() in lib/backup-export.js),
      // rather than lazily through fs.createReadStream(filePath); a real unreadable-file failure
      // therefore now surfaces at that openSync() call, not later via the stream's 'error' event.
      const realOpenSync = fs.openSync;
      const openSpy = jest.spyOn(fs, 'openSync').mockImplementation((filePath, ...args) => {
        if (String(filePath).endsWith(path.join('primary', 'config.json'))) {
          const err = new Error(`${process.env.NOTES_DIR}/primary/config.json cannot be read`);
          err.code = 'EACCES';
          throw err;
        }
        return realOpenSync.call(fs, filePath, ...args);
      });
      const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

      try {
        const started = await request(app)
          .post('/api/backup/export/jobs')
          .send({});

        expect(started.status).toBe(202);
        const status = await waitForBackupJob(app, started.body.job_id);
        expect(status.status).toBe(200);
        expect(status.body).toMatchObject({
          job_id: started.body.job_id,
          status: 'failed',
          phase: 'failed',
          current_item: null,
          error: { code: 'BACKUP_EXPORT_FAILED', message: 'Failed to create backup archive.' }
        });
        expect(JSON.stringify(status.body)).not.toContain(process.env.NOTES_DIR);

        const download = await request(app).get(`/api/backup/export/jobs/${started.body.job_id}/download`);
        expect(download.status).toBe(409);
        expect(download.body.code).toBe('BACKUP_EXPORT_JOB_NOT_READY');
      } finally {
        openSpy.mockRestore();
        consoleSpy.mockRestore();
      }
    });

    it('should preview restore archives without writing files', async () => {
      const payload = Buffer.from('{"restored":true}', 'utf8');
      const manifest = {
        format: 'terrarium-tracker-backup',
        version: 1,
        terrariums: [{ id: 'restored-tank', name: 'Restored Tank', role: 'animal' }],
        files: [{ path: 'notes/restored-tank/config.json', size: payload.length, sha256: sha256Hex(payload) }]
      };
      const archive = await createZipBuffer([
        { name: 'backup-manifest.json', content: JSON.stringify(manifest) },
        { name: 'notes/restored-tank/config.json', buffer: payload }
      ]);

      const response = await request(app)
        .post('/api/backup/restore/dry-run')
        .send({ archiveBase64: archive.buffer.toString('base64') });

      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({
        source: 'restore_dry_run',
        live_writes_performed: false,
        checksum_verified: true
      });
      expect(response.body.terrariums).toEqual([expect.objectContaining({ id: 'restored-tank', action: 'create' })]);
      expect(response.body.files).toEqual([expect.objectContaining({ path: 'notes/restored-tank/config.json', action: 'write' })]);
      expect(fs.existsSync(path.join(process.env.NOTES_DIR, 'restored-tank', 'config.json'))).toBe(false);
    });

    it('should accept restore dry-run archives larger than Express default JSON body limit', async () => {
      const payload = Buffer.alloc(140 * 1024, 'x');
      const archive = await createZipBuffer([
        { name: 'backup-manifest.json', content: JSON.stringify({
          format: 'terrarium-tracker-backup',
          version: 1,
          terrariums: [{ id: 'large', name: 'Large', role: 'animal' }],
          files: [{ path: 'notes/large/blob.bin', size: payload.length, sha256: sha256Hex(payload) }]
        }) },
        { name: 'notes/large/blob.bin', buffer: payload }
      ]);

      const response = await request(app)
        .post('/api/backup/restore/dry-run')
        .attach('archive', archive.buffer, { filename: 'backup.zip', contentType: 'application/zip' });

      expect(response.status).toBe(200);
      expect(response.body.archive.files).toBe(1);
      expect(response.body.live_writes_performed).toBe(false);
    });

    it('should reject restore dry-run archives with checksum mismatches', async () => {
      const payload = Buffer.from('{"restored":true}', 'utf8');
      const archive = await createZipBuffer([
        { name: 'backup-manifest.json', content: JSON.stringify({
          format: 'terrarium-tracker-backup',
          version: 1,
          files: [{ path: 'notes/restored-tank/config.json', size: payload.length, sha256: 'bad' }]
        }) },
        { name: 'notes/restored-tank/config.json', buffer: payload }
      ]);
      const response = await request(app)
        .post('/api/backup/restore/dry-run')
        .send({ archiveBase64: archive.buffer.toString('base64') });
      expect(response.status).toBe(400);
      expect(response.body.code).toBe('CHECKSUM_MISMATCH');
    });

    it('should create a redacted diagnostics bundle with optional feedback note isolated from logs', async () => {
      const feedbackNote = 'Private keeper note for support only.';
      const response = await request(app)
        .post('/api/diagnostics/bundle')
        .send({ feedbackNote })
        .buffer(true)
        .parse(binaryParser);

      expect(response.status).toBe(200);
      expect(response.headers['content-type']).toContain('application/zip');
      expect(response.headers['x-diagnostics-sha256']).toMatch(/^[a-f0-9]{64}$/);
      const entries = (await listZipEntries(response.body)).map(entry => entry.name).sort();
      expect(entries).toEqual([
        'feedback-note.txt',
        'logs/recent-redacted.log',
        'manifest.json',
        'setup-checks.json',
        'summary.json'
      ]);
      const setup = JSON.parse((await readZipEntryBuffer(response.body, 'setup-checks.json')).toString('utf8'));
      expect(setup.source).toBe('passive_setup_validation');
      expect(JSON.stringify(setup)).not.toContain(process.env.TIMELAPSE_HOST_DIR);
      const log = (await readZipEntryBuffer(response.body, 'logs/recent-redacted.log')).toString('utf8');
      expect(log).not.toContain(feedbackNote);
      expect((await readZipEntryBuffer(response.body, 'feedback-note.txt')).toString('utf8')).toBe(`${feedbackNote}\n`);
      const manifest = JSON.parse((await readZipEntryBuffer(response.body, 'manifest.json')).toString('utf8'));
      expect(manifest.privacy).toMatchObject({
        raw_photos_included: false,
        raw_observations_included: false,
        auth_state_included: false,
        env_included: false,
        auto_uploaded: false
      });
    });

    it('should provision, reset, and delete an isolated demo workspace without touching real notes', async () => {
      // Project Arcadia: Demo Mode now requires an authenticated Local Auth session (the demo
      // workspace key is derived from req.auth.session.id). This test's shared `app` fixture
      // runs with Local Auth disabled (the default under Jest -- see server.js's
      // LOCAL_AUTH_ENABLED computation), so every /api/demo/* lifecycle call must fail closed
      // with 403 rather than silently falling back to a real, unscoped demo workspace. The full
      // authenticated provision -> status -> reset -> delete lifecycle is covered end-to-end
      // over real HTTP by tests/arcadia/testkit-live-demo-lifecycle.test.js and at the service
      // layer by tests/services-demo-lifecycle.test.js.
      const realMarker = path.join(process.env.NOTES_DIR, 'real-marker.txt');
      fs.writeFileSync(realMarker, 'real', 'utf8');
      const statusBefore = await request(app).get('/api/demo/status');
      expect(statusBefore.status).toBe(403);
      expect(statusBefore.body.code).toBe('DEMO_REQUIRES_LOCAL_AUTH');

      const provision = await request(app).post('/api/demo/provision').send({});
      expect(provision.status).toBe(403);
      expect(provision.body.code).toBe('DEMO_REQUIRES_LOCAL_AUTH');
      expect(fs.existsSync(realMarker)).toBe(true);

      const reset = await request(app).post('/api/demo/reset').send({});
      expect(reset.status).toBe(403);

      const del = await request(app).delete('/api/demo');
      expect(del.status).toBe(403);
      expect(fs.existsSync(realMarker)).toBe(true);

      const scopedDelete = await request(app).delete('/api/demo?terrarium=demo-arcadia');
      expect(scopedDelete.status).toBe(403);
    });

    it('should expose demo read surfaces from deterministic fixtures without live calls', async () => {
      // The current session-scoped /api/demo/fixtures read also requires Local Auth (see above).
      // The legacy fixture-shaped read routes (terrariums/baseline/observations/sensors/setup-checks)
      // were retired outright to 410 Gone regardless of authentication -- see routes/demo.js's
      // LEGACY_FIXTURE_READ_ROUTES/rejectLegacyFixtureRead.
      const originalFetch = global.fetch;
      global.fetch = jest.fn().mockRejectedValue(new Error('should not call live Pi'));
      const fixtures = await request(app).get('/api/demo/fixtures');
      expect(fixtures.status).toBe(403);
      expect(fixtures.body.code).toBe('DEMO_REQUIRES_LOCAL_AUTH');

      const terrariums = await request(app).get('/api/demo/terrariums');
      expect(terrariums.status).toBe(410);
      expect(terrariums.body.code).toBe('DEMO_LEGACY_ROUTE_RETIRED');
      const baseline = await request(app).get('/api/demo/baseline');
      expect(baseline.status).toBe(410);
      const observations = await request(app).get('/api/demo/observations');
      expect(observations.status).toBe(410);
      const sensors = await request(app).get('/api/demo/sensors/history');
      expect(sensors.status).toBe(410);
      const checks = await request(app).get('/api/demo/setup-checks');
      expect(checks.status).toBe(410);
      const scopedObservations = await request(app).get('/api/demo/observations?terrarium=demo-arcadia');
      expect(scopedObservations.status).toBe(410);
      expect(global.fetch).not.toHaveBeenCalled();
      global.fetch = originalFetch;
    });

    it('should apply additive restore archives without overwriting existing data', async () => {
      writeConfiguredCameraRegistry();
      const payload = Buffer.from('{"restored":true}', 'utf8');
      const registryPayload = Buffer.from(JSON.stringify({
        default_terrarium: 'restored-tank',
        terrariums: [{
          id: 'restored-tank',
          name: 'Restored Tank',
          resident: 'Luana',
          species: 'Crested gecko',
          theme: 'treebark',
          icon: '🦎',
          has_camera: true,
          has_sensors: true,
          camera_prefix: 'Luana Habitat'
        }]
      }), 'utf8');
      const manifest = {
        format: 'terrarium-tracker-backup',
        version: 1,
        default_terrarium: 'restored-tank',
        terrariums: [{ id: 'restored-tank', name: 'Restored Tank', role: 'animal', theme: 'tropical' }],
        files: [
          { path: 'notes/terrariums.json', size: registryPayload.length, sha256: sha256Hex(registryPayload) },
          { path: 'notes/restored-tank/config.json', size: payload.length, sha256: sha256Hex(payload) }
        ]
      };
      const archive = await createZipBuffer([
        { name: 'backup-manifest.json', content: JSON.stringify(manifest) },
        { name: 'notes/terrariums.json', buffer: registryPayload },
        { name: 'notes/restored-tank/config.json', buffer: payload }
      ]);

      const response = await request(app)
        .post('/api/backup/restore/apply')
        .send({ archiveBase64: archive.buffer.toString('base64') });

      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({
        success: true,
        mode: 'additive',
        terrariums_created: ['restored-tank'],
        files_written: ['notes/restored-tank/config.json']
      });
      expect(JSON.parse(fs.readFileSync(path.join(process.env.NOTES_DIR, 'restored-tank', 'config.json'), 'utf8'))).toEqual({ restored: true });
      const registry = JSON.parse(fs.readFileSync(path.join(process.env.NOTES_DIR, 'terrariums.json'), 'utf8'));
      expect(registry.terrariums.find(t => t.id === 'restored-tank')).toMatchObject({
        name: 'Restored Tank',
        resident: 'Luana',
        species: 'Crested gecko',
        theme: 'treebark',
        icon: '🦎',
        camera_prefix: 'Luana Habitat'
      });
    });

    it('should restore a backup archive into an empty fresh-install target with uploaded images and sensor cache trends', async () => {
      const sourceDir = path.join(testTempDir, 'source-fresh-restore');
      fs.rmSync(sourceDir, { recursive: true, force: true });
      fs.mkdirSync(path.join(sourceDir, 'fresh-tank', 'photos'), { recursive: true });
      fs.mkdirSync(path.join(sourceDir, 'fresh-tank', 'observations'), { recursive: true });
      fs.mkdirSync(path.join(sourceDir, 'fresh-tank', 'sensors'), { recursive: true });
      const sourceRegistry = {
        default_terrarium: 'fresh-tank',
        terrariums: [{
          id: 'fresh-tank',
          name: 'Fresh Restore Tank',
          resident: 'Luana',
          species: 'Crested gecko',
          theme: 'treebark',
          has_camera: true,
          has_sensors: true
        }]
      };
      fs.writeFileSync(path.join(sourceDir, 'terrariums.json'), JSON.stringify(sourceRegistry, null, 2), 'utf8');
      fs.writeFileSync(path.join(sourceDir, 'fresh-tank', 'photos', 'uploaded_2026-06-22T08-30-00-000Z.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
      fs.writeFileSync(path.join(sourceDir, 'fresh-tank', 'observations', '2026-06-22-observations.jsonl'), JSON.stringify({
        image: path.join(sourceDir, 'fresh-tank', 'photos', 'uploaded_2026-06-22T08-30-00-000Z.jpg'),
        observation: { summary: 'Restored observation' }
      }) + '\n', 'utf8');
      fs.writeFileSync(path.join(sourceDir, 'fresh-tank', 'sensors', '2026-06-22-sensors.jsonl'), JSON.stringify({
        timestamp: '2026-06-22T08:00:00.000Z',
        heater_active: false,
        probes: { Top: { temp_c: 24, humidity_pct: 62 } }
      }) + '\n', 'utf8');
      const archive = await createBackupArchive({ notesDir: sourceDir, registry: sourceRegistry });

      fs.rmSync(process.env.NOTES_DIR, { recursive: true, force: true });
      fs.mkdirSync(process.env.NOTES_DIR, { recursive: true });
      try {
        const uploaded = await request(app)
          .post('/api/backup/restore/jobs')
          .attach('archive', archive.buffer, { filename: 'fresh-backup.zip', contentType: 'application/zip' });
        expect(uploaded.status).toBe(201);
        const dryRun = await request(app).post(`/api/backup/restore/jobs/${uploaded.body.id}/preview`);
        expect(dryRun.status).toBe(200);
        expect(dryRun.body.restore_scope).toBe('selective');
        expect(dryRun.body.preview.terrariums).toEqual([expect.objectContaining({ id: 'fresh-tank', action: 'create' })]);
        expect(dryRun.body.preview.files).toEqual(expect.arrayContaining([
          expect.objectContaining({ path: 'notes/fresh-tank/photos/uploaded_2026-06-22T08-30-00-000Z.jpg', action: 'write' }),
          expect.objectContaining({ path: 'notes/fresh-tank/sensors/2026-06-22-sensors.jsonl', action: 'write' })
        ]));

        const applied = await request(app)
          .post(`/api/backup/restore/jobs/${uploaded.body.id}/apply`)
          .send({ sha256: uploaded.body.sha256, mode: 'additive' });
        expect(applied.status).toBe(200);
        expect(applied.body.restore_audit).toMatchObject({
          terrarium_count: 1,
          observation_count: 1,
          uploaded_image_count: 1,
          sensor_history_day_count: 1,
          latest_data_date: '2026-06-22',
          view_latest_data_date: '2026-06-22'
        });
        expect(fs.existsSync(path.join(process.env.NOTES_DIR, 'auth'))).toBe(false);
        // Frozen pre-retirement install-wide path must never be restored from enclosure backup.
        expect(fs.existsSync(path.join(process.env.NOTES_DIR, 'safety-acceptance.json'))).toBe(false);
        expect(fs.existsSync(checklistFilePath(process.env.NOTES_DIR))).toBe(false);

        const registryResponse = await request(app).get('/api/terrariums');
        expect(registryResponse.status).toBe(200);
        expect(registryResponse.body.terrariums[0]).toMatchObject({ id: 'fresh-tank', resident: 'Luana', species: 'Crested gecko' });
        const imageResponse = await request(app).get('/api/images/uploaded/uploaded_2026-06-22T08-30-00-000Z.jpg?terrarium=fresh-tank');
        expect(imageResponse.status).toBe(200);

        const originalFetch = global.fetch;
        try {
          global.fetch = jest.fn().mockRejectedValue(new Error('Pi offline'));
          const trends = await request(app).get('/api/sensor-trends?terrarium=fresh-tank&range=1d&end=2026-06-22');
          expect(trends.status).toBe(200);
          expect(trends.body.buckets[0]).toMatchObject({ temp_c: 24, humidity_pct: 62 });
          expect(trends.body.metadata.source_policy).toBe('restored_sensor_cache');
        } finally {
          global.fetch = originalFetch;
        }
      } finally {
        fs.mkdirSync(process.env.NOTES_DIR, { recursive: true });
        writeRegistry();
      }
    });

    it('should report restored data counts and latest restored date after apply', async () => {
      writeConfiguredCameraRegistry();
      const observationPayload = Buffer.from([
        JSON.stringify({ image: '/tmp/restored-1.jpg', observation: { summary: 'one' } }),
        JSON.stringify({ image: '/tmp/restored-2.jpg', observation: { summary: 'two' } })
      ].join('\n') + '\n', 'utf8');
      const reportPayload = Buffer.from(JSON.stringify({ title: 'Restored daily report' }), 'utf8');
      const imagePayload = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
      const sensorPayload = Buffer.from(JSON.stringify({
        timestamp: '2026-06-20T08:00:00.000Z',
        heater_active: false,
        probes: { Top: { temp_c: 25, humidity_pct: 60 } }
      }) + '\n', 'utf8');
      const files = [
        { path: 'notes/restored-tank/observations/2026-06-20-observations.jsonl', buffer: observationPayload },
        { path: 'notes/restored-tank/observations/2026-06-20-daily-report.json', buffer: reportPayload },
        { path: 'notes/restored-tank/photos/uploaded_2026-06-20.jpg', buffer: imagePayload },
        { path: 'notes/restored-tank/sensors/2026-06-20-sensors.jsonl', buffer: sensorPayload }
      ];
      const archive = await createZipBuffer([
        { name: 'backup-manifest.json', content: JSON.stringify({
          format: 'terrarium-tracker-backup',
          version: 1,
          default_terrarium: 'restored-tank',
          terrariums: [{
            id: 'restored-tank',
            name: 'Restored Tank',
            role: 'animal',
            has_camera: true,
            has_sensors: true,
            camera_prefix: 'restored'
          }],
          files: files.map(file => ({ path: file.path, size: file.buffer.length, sha256: sha256Hex(file.buffer) }))
        }) },
        ...files.map(file => ({ name: file.path, buffer: file.buffer }))
      ]);

      const response = await request(app)
        .post('/api/backup/restore/apply')
        .send({ archiveBase64: archive.buffer.toString('base64') });

      expect(response.status).toBe(200);
      expect(response.body.restore_audit).toMatchObject({
        terrarium_count: 1,
        observation_count: 2,
        report_count: 1,
        uploaded_image_count: 1,
        sensor_history_day_count: 1,
        earliest_restored_date: '2026-06-20',
        latest_restored_date: '2026-06-20',
        latest_data_date: '2026-06-20',
        view_latest_data_date: '2026-06-20'
      });
    });

    it('should derive restore audit dates from uploaded-photo-only archives', async () => {
      writeConfiguredCameraRegistry();
      const imagePayload = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
      const archive = await createZipBuffer([
        { name: 'backup-manifest.json', content: JSON.stringify({
          format: 'terrarium-tracker-backup',
          version: 1,
          default_terrarium: 'photo-tank',
          terrariums: [{
            id: 'photo-tank',
            name: 'Photo Tank',
            role: 'animal',
            has_camera: true,
            has_sensors: false,
            camera_prefix: 'photo'
          }],
          files: [{
            path: 'notes/photo-tank/photos/uploaded_2026-06-22T08-30-00-000Z.jpg',
            size: imagePayload.length,
            sha256: sha256Hex(imagePayload)
          }]
        }) },
        { name: 'notes/photo-tank/photos/uploaded_2026-06-22T08-30-00-000Z.jpg', buffer: imagePayload }
      ]);

      const response = await request(app)
        .post('/api/backup/restore/apply')
        .send({ archiveBase64: archive.buffer.toString('base64') });

      expect(response.status).toBe(200);
      expect(response.body.restore_audit).toMatchObject({
        uploaded_image_count: 1,
        earliest_restored_date: '2026-06-22',
        latest_restored_date: '2026-06-22',
        latest_data_date: '2026-06-22',
        view_latest_data_date: '2026-06-22'
      });
    });

    it('should derive restore audit dates from quarterly report archives', async () => {
      const reportPayload = Buffer.from(JSON.stringify({ title: 'Q2 restored report' }), 'utf8');
      const archive = await createZipBuffer([
        { name: 'backup-manifest.json', content: JSON.stringify({
          format: 'terrarium-tracker-backup',
          version: 1,
          default_terrarium: 'quarterly-tank',
          terrariums: [{ id: 'quarterly-tank', name: 'Quarterly Tank', role: 'animal', has_camera: false, has_sensors: false }],
          files: [{
            path: 'notes/quarterly-tank/observations/2026-Q2-quarterly-report.json',
            size: reportPayload.length,
            sha256: sha256Hex(reportPayload)
          }]
        }) },
        { name: 'notes/quarterly-tank/observations/2026-Q2-quarterly-report.json', buffer: reportPayload }
      ]);

      const response = await request(app)
        .post('/api/backup/restore/apply')
        .send({ archiveBase64: archive.buffer.toString('base64') });

      expect(response.status).toBe(200);
      expect(response.body.restore_audit).toMatchObject({
        report_count: 1,
        earliest_restored_date: '2026-04-01',
        latest_restored_date: '2026-04-01',
        latest_data_date: '2026-04-01',
        view_latest_data_date: '2026-04-01'
      });
    });

    it('should block additive restore when terrarium or file conflicts exist', async () => {
      const payload = Buffer.from('{"conflict":true}', 'utf8');
      const archive = await createZipBuffer([
        { name: 'backup-manifest.json', content: JSON.stringify({
          format: 'terrarium-tracker-backup',
          version: 1,
          terrariums: [{ id: 'primary', name: 'Primary', role: 'animal' }],
          files: [{ path: 'notes/primary/config.json', size: payload.length, sha256: sha256Hex(payload) }]
        }) },
        { name: 'notes/primary/config.json', buffer: payload }
      ]);

      const response = await request(app)
        .post('/api/backup/restore/apply')
        .send({ archiveBase64: archive.buffer.toString('base64') });

      expect(response.status).toBe(409);
      expect(response.body.code).toBe('RESTORE_CONFLICT');
      expect(response.body.terrarium_conflicts).toContain('primary');
      expect(response.body.file_conflicts).toContain('notes/primary/config.json');
    });

    it('should reject restore writes through symlinked destination components', async () => {
      const outsideDir = path.join(testTempDir, 'restore-symlink-outside');
      fs.rmSync(outsideDir, { recursive: true, force: true });
      fs.mkdirSync(outsideDir, { recursive: true });
      const symlinkRoot = path.join(process.env.NOTES_DIR, 'symlink-tank');
      fs.rmSync(symlinkRoot, { recursive: true, force: true });
      fs.symlinkSync(outsideDir, symlinkRoot, 'dir');
      const payload = Buffer.from('{"escape":true}', 'utf8');
      const archive = await createZipBuffer([
        { name: 'backup-manifest.json', content: JSON.stringify({
          format: 'terrarium-tracker-backup',
          version: 1,
          terrariums: [{
            id: 'symlink-tank',
            name: 'Symlink Tank',
            role: 'animal',
            has_camera: false
          }],
          files: [{ path: 'notes/symlink-tank/config.json', size: payload.length, sha256: sha256Hex(payload) }]
        }) },
        { name: 'notes/symlink-tank/config.json', buffer: payload }
      ]);

      const response = await request(app)
        .post('/api/backup/restore/apply')
        .send({ archiveBase64: archive.buffer.toString('base64') });

      expect(response.status).toBe(400);
      expect(response.body.code).toBe('DESTINATION_SYMLINK');
      expect(fs.existsSync(path.join(outsideDir, 'config.json'))).toBe(false);
    });

    it('should overwrite explicitly and correct legacy JSON path values without rewriting prose', async () => {
      const legacyImage = '/old/timelapse/2026/07/03/cam.jpg';
      const payload = Buffer.from(JSON.stringify({
        image: legacyImage,
        observation: {
          narrative: `Prose keeps ${legacyImage}`,
          path: '/old/timelapse/reports/day.json'
        }
      }, null, 2), 'utf8');
      const archive = await createZipBuffer([
        { name: 'backup-manifest.json', content: JSON.stringify({
          format: 'terrarium-tracker-backup',
          version: 1,
          terrariums: [{ id: 'primary', name: 'Primary overwritten', role: 'animal' }],
          files: [{ path: 'notes/primary/config.json', size: payload.length, sha256: sha256Hex(payload) }]
        }) },
        { name: 'notes/primary/config.json', buffer: payload }
      ]);

      const response = await request(app)
        .post('/api/backup/restore/apply')
        .send({
          mode: 'overwrite',
          archiveBase64: archive.buffer.toString('base64'),
          legacyPathRewrites: [{ from: '/old/timelapse', to: '/data/timelapse' }]
        });

      expect(response.status).toBe(200);
      expect(response.body.mode).toBe('overwrite');
      expect(response.body.terrariums_updated).toEqual(['primary']);
      expect(response.body.legacy_path_corrections).toEqual([
        expect.objectContaining({ file: 'notes/primary/config.json', path: 'image' }),
        expect.objectContaining({ file: 'notes/primary/config.json', path: 'observation.path' })
      ]);
      const saved = JSON.parse(fs.readFileSync(path.join(process.env.NOTES_DIR, 'primary', 'config.json'), 'utf8'));
      expect(saved.image).toBe('/data/timelapse/2026/07/03/cam.jpg');
      expect(saved.observation.path).toBe('/data/timelapse/reports/day.json');
      expect(saved.observation.narrative).toContain('/old/timelapse/2026/07/03/cam.jpg');
      const registry = JSON.parse(fs.readFileSync(path.join(process.env.NOTES_DIR, 'terrariums.json'), 'utf8'));
      expect(registry.terrariums.find(t => t.id === 'primary').name).toBe('Primary overwritten');
    });

    it('should reject overwrite restore when a Room Reference role conflicts', async () => {
      const payload = Buffer.from('{}', 'utf8');
      const archive = await createZipBuffer([
        { name: 'backup-manifest.json', content: JSON.stringify({
          format: 'terrarium-tracker-backup',
          version: 1,
          terrariums: [{ id: 'primary', name: 'Wrong role', role: 'reference' }],
          files: [{ path: 'notes/primary/new.json', size: payload.length, sha256: sha256Hex(payload) }]
        }) },
        { name: 'notes/primary/new.json', buffer: payload }
      ]);
      const response = await request(app)
        .post('/api/backup/restore/apply')
        .send({ mode: 'overwrite', archiveBase64: archive.buffer.toString('base64') });
      expect(response.status).toBe(409);
      expect(response.body.code).toBe('RESTORE_ROLE_CONFLICT');
    });

  });
});
