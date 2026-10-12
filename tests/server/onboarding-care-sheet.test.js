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
    describe('Onboarding: baseline at creation', () => {
      it('should build a baseline at creation seeded with resident details (no 404)', async () => {
        const response = await request(app)
          .post('/api/terrariums')
          .send({
            name: 'Onboard Tank',
            species: 'Testus exampleus',
            resident: 'Testy',
            gender: 'female',
            gender_confirmed: true,
            origin: 'Captive bred',
            dob: '2025-01-15',
            dob_confirmed: true,
            diet: 'Crickets\nDubia roaches'
          });
        expect(response.status).toBe(201);

        const baselineJsonPath = path.join(process.env.NOTES_DIR, 'onboard-tank', 'enclosure_baseline.json');
        expect(fs.existsSync(baselineJsonPath)).toBe(true);

        const loadResponse = await request(app).get('/api/baseline?terrarium=onboard-tank');
        expect(loadResponse.status).toBe(200);
        expect(loadResponse.body.resident.species).toBe('Testus exampleus');
        expect(loadResponse.body.resident.name).toBe('Testy');
        expect(loadResponse.body.resident.gender).toBe('female');
        expect(loadResponse.body.resident.gender_confirmed).toBe(true);
        expect(loadResponse.body.resident.origin).toBe('Captive bred');
        expect(loadResponse.body.resident.dob).toBe('2025-01-15');
        expect(loadResponse.body.resident.dob_confirmed).toBe(true);
        expect(loadResponse.body.resident.diet).toEqual(['Crickets', 'Dubia roaches']);
        expect(loadResponse.body.primary_resident_id).toBe(loadResponse.body.resident.id);
        expect(loadResponse.body.residents).toHaveLength(1);
        expect(loadResponse.body.residents[0]).toMatchObject({
          name: 'Testy',
          species: 'Testus exampleus',
          active: true
        });
        expect(loadResponse.body.care_profiles).toHaveLength(1);
        expect(loadResponse.body.care_profiles[0].species).toBe('Testus exampleus');
        expect(loadResponse.body.care_profiles[0].id).not.toBe('resident-species');
        // Hardware/schedules are NOT pre-filled with assumptions.
        expect(loadResponse.body.enclosure.dimensions).toBe('');
        expect(loadResponse.body.schedules.main_lights).toEqual([]);
        expect(loadResponse.body.schedules.fogger).toEqual([]);
      });

      it('should seed a generic, species-agnostic default for general instructions', async () => {
        const response = await request(app).post('/api/terrariums').send({ name: 'Generic Tank', species: 'Some species' });
        expect(response.status).toBe(201);
        const baseline = (await request(app).get('/api/baseline?terrarium=generic-tank')).body;
        // No provider prompt or species assumptions are seeded into new manual context.
        expect(baseline.general_instructions).toBeUndefined();
      });
    });

    describe('GET /api/baseline scaffold', () => {
      it('should return an empty scaffold (200) instead of 404 when no baseline exists', async () => {
        writeRegistry({
          default_terrarium: 'primary',
          terrariums: [
            ...defaultRegistry.terrariums,
            { id: 'no-baseline', name: 'No Baseline', theme: 'tropical', has_sensors: false, has_camera: false }
          ]
        });
        const response = await request(app).get('/api/baseline?terrarium=no-baseline');
        expect(response.status).toBe(200);
        expect(response.body.resident).toBeDefined();
        expect(response.body.schedules).toBeDefined();
        expect(response.body.resident.species).toBe('');
        expect(response.body.resident.gender).toBe('unknown_unsexed');
        expect(response.body.resident.gender_confirmed).toBe(false);
        expect(response.body.resident.dob_confirmed).toBe(false);
        expect(response.body.environment_targets.temperature_basking).toEqual({ min_c: null, max_c: null });
        expect(response.body.residents).toHaveLength(1);
        expect(response.body.primary_resident_id).toBe(response.body.resident.id);
      });
    });

    describe('First-run setup', () => {
      it('should report needs_setup when no registry file exists, and false after first create', async () => {
        fs.rmSync(path.join(process.env.NOTES_DIR, 'terrariums.json'), { force: true });

        const fresh = await request(app).get('/api/terrariums');
        expect(fresh.status).toBe(200);
        expect(fresh.body.needs_setup).toBe(true);
        expect(fresh.body.terrariums).toEqual([]);

        const created = await request(app).post('/api/terrariums').send({ name: 'First Tank', species: 'Sp' });
        expect(created.status).toBe(201);
        expect(created.body.created).toBe('first-tank');

        // A fresh install must NOT seed the sample primary/secondary terrariums: the first created
        // terrarium is the only one, and it becomes the default.
        expect(created.body.terrariums.map(t => t.id)).toEqual(['first-tank']);
        expect(created.body.default_terrarium).toBe('first-tank');

        const after = await request(app).get('/api/terrariums');
        expect(after.body.needs_setup).toBe(false);
        expect(after.body.terrariums.map(t => t.id)).toEqual(['first-tank']);
        expect(after.body.default_terrarium).toBe('first-tank');

        // The persisted registry on disk contains only the first terrarium — no primary/secondary.
        const savedRegistry = JSON.parse(fs.readFileSync(path.join(process.env.NOTES_DIR, 'terrariums.json'), 'utf8'));
        expect(savedRegistry.terrariums.map(t => t.id)).toEqual(['first-tank']);
        expect(savedRegistry.default_terrarium).toBe('first-tank');
      });
    });


  });
});
