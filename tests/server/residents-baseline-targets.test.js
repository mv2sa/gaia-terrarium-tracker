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
const { baselineRevision } = require('../helpers/baseline-revision');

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
    const url = '/api/baseline?terrarium=primary';
    const save = async data => request(app).post(url).set('X-Baseline-Revision', await baselineRevision(request(app), url)).send(data);
    it('should save up to five active residents while preserving the primary resident alias', async () => {
      const longIdentityNotes = `Bright dorsal markings ${'x'.repeat(1200)}`;
      const saveResponse = await save({
          residents: [
            {
              id: 'picasso',
              name: 'Picasso',
              species: 'Correlophus ciliatus',
              gender: 'female',
              gender_confirmed: true,
              diet: ['Pangea'],
              identity_notes: longIdentityNotes,
              false_positive_notes: 'Leaf shadows near cork',
              active: true,
              photo: 'residents/picasso/profile.jpg',
              reference_photo_quality: { profile: 'excellent', head: 'usable' }
            },
            { id: 'mango', name: 'Mango', species: 'Correlophus ciliatus', gender: 'male', active: true },
            { id: 'fig', name: 'Fig', species: 'Correlophus ciliatus', gender: 'unknown_unsexed', active: true },
            { id: 'olive', name: 'Olive', species: 'Correlophus ciliatus', gender: 'female', active: true },
            { id: 'juniper', name: 'Juniper', species: 'Correlophus ciliatus', gender: 'male', active: true }
          ],
          primary_resident_id: 'mango',
          schedules: { ventilation: { timer: [] }, fogger: [], mist_king: [] }
        });

      expect(saveResponse.status).toBe(200);
      const loadResponse = await request(app).get('/api/baseline?terrarium=primary');
      expect(loadResponse.status).toBe(200);
      expect(loadResponse.body.primary_resident_id).toBe('mango');
      expect(loadResponse.body.resident).toMatchObject({ id: 'mango', name: 'Mango', active: true });
      expect(loadResponse.body.residents.filter(r => r.active !== false)).toHaveLength(5);
      expect(loadResponse.body.residents.find(r => r.id === 'picasso')).toMatchObject({
        identity_notes: longIdentityNotes,
        false_positive_notes: 'Leaf shadows near cork',
        reference_photo_quality: { profile: 'excellent' }
      });
      expect(loadResponse.body.residents.find(r => r.id === 'picasso').reference_photo_quality.head).toBeUndefined();

      const markdown = fs.readFileSync(path.join(process.env.NOTES_DIR, 'primary', 'enclosure_baseline.txt'), 'utf8');
      expect(markdown).toContain('##Primary resident - Correlophus ciliatus##');
      expect(markdown).toContain('Name: Mango');
      expect(markdown).toContain('##Additional residents##');
      expect(markdown).toContain('###Picasso###');
      expect(markdown).toContain('###Fig###');
      expect(markdown).toContain('###Olive###');
      expect(markdown).toContain('###Juniper###');

      const registry = JSON.parse(fs.readFileSync(path.join(process.env.NOTES_DIR, 'terrariums.json'), 'utf8'));
      expect(registry.terrariums.find(t => t.id === 'primary')).toMatchObject({
        resident: 'Mango',
        species: 'Correlophus ciliatus'
      });
    });

    it('should reject more than five active residents', async () => {
      const saveResponse = await save({
          residents: [
            { id: 'one', species: 'Species', active: true },
            { id: 'two', species: 'Species', active: true },
            { id: 'three', species: 'Species', active: true },
            { id: 'four', species: 'Species', active: true },
            { id: 'five', species: 'Species', active: true },
            { id: 'six', species: 'Species', active: true }
          ],
          primary_resident_id: 'one'
        });

      expect(saveResponse.status).toBe(400);
      expect(saveResponse.body.error).toMatch(/at most 5 active residents/i);
    });

    it('should clear stale legacy registry resident name when the primary resident name is blank', async () => {
      fs.writeFileSync(path.join(primaryDir, 'enclosure_baseline.json'), JSON.stringify({ resident: { id: 'primary-resident', name: 'Old', species: 'Example species' } }));
      const saveResponse = await save({
          resident: { id: 'primary-resident', name: '', species: 'Example species', active: true },
          schedules: { ventilation: { timer: [] }, fogger: [], mist_king: [] }
        });

      expect(saveResponse.status).toBe(200);
      const registry = JSON.parse(fs.readFileSync(path.join(process.env.NOTES_DIR, 'terrariums.json'), 'utf8'));
      const primary = registry.terrariums.find(t => t.id === 'primary');
      expect(primary).not.toHaveProperty('resident');
      expect(primary.species).toBe('Example species');
    });

    it('should reject cross-origin baseline roster mutations', async () => {
      const baselinePath = path.join(process.env.NOTES_DIR, 'primary', 'enclosure_baseline.json');
      fs.writeFileSync(baselinePath, JSON.stringify({
        resident: { id: 'safe', name: 'Safe', species: 'Example species', active: true },
        residents: [{ id: 'safe', name: 'Safe', species: 'Example species', active: true }],
        primary_resident_id: 'safe'
      }, null, 2), 'utf8');

      const response = await request(app)
        .post('/api/baseline?terrarium=primary')
        .set('Origin', 'https://evil.example')
        .send({
          resident: { id: 'evil', name: 'Evil', species: 'Injected species', active: true },
          residents: [{ id: 'evil', name: 'Evil', species: 'Injected species', active: true }],
          primary_resident_id: 'evil'
        });

      expect(response.status).toBe(403);
      const saved = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
      expect(saved.primary_resident_id).toBe('safe');
      expect(saved.resident.name).toBe('Safe');
    });

    it('should save distinct humidity_day/humidity_night ranges and derive the legacy humidity field for Markdown/back-compat', async () => {
      const baselinePayload = {
        resident: { name: 'Picasso', species: 'Correlophus ciliatus', gender: 'unknown_unsexed', gender_confirmed: false, diet: [] },
        environment_targets: {
          temperature_day: { min_c: 22, max_c: 26 },
          temperature_night: { min_c: 18, max_c: 22 },
          humidity_day: { min_pct: 55, max_pct: 70 },
          humidity_night: { min_pct: 75, max_pct: 90 },
          source: 'manual'
        }
      };

      const saveResponse = await save(baselinePayload);

      expect(saveResponse.status).toBe(200);

      const baselineTextPath = path.join(process.env.NOTES_DIR, 'primary', 'enclosure_baseline.txt');
      const markdown = fs.readFileSync(baselineTextPath, 'utf8');
      expect(markdown).toContain('Day humidity target: 55–70% RH');
      expect(markdown).toContain('Night humidity target: 75–90% RH');

      const loadResponse = await request(app).get('/api/baseline?terrarium=primary');
      expect(loadResponse.status).toBe(200);
      expect(loadResponse.body.environment_targets.humidity_day).toEqual({ min_pct: 55, max_pct: 70 });
      expect(loadResponse.body.environment_targets.humidity_night).toEqual({ min_pct: 75, max_pct: 90 });
      // Legacy `humidity` field derives from the day band so older clients/UI keep working.
      expect(loadResponse.body.environment_targets.humidity).toEqual({ min_pct: 55, max_pct: 70 });
    });

    it('should persist camera placement as first-class baseline context', async () => {
      const saveResponse = await save({
          resident: { name: 'Picasso', species: 'Correlophus ciliatus', gender: 'unknown_unsexed', gender_confirmed: false, diet: [] },
          enclosure: {
            dimensions: '30x30x38 PVC',
            door: 'Sliding glass',
            camera: 'Reolink Lumus Pro',
            camera_location: 'inside'
          }
        });

      expect(saveResponse.status).toBe(200);
      expect(saveResponse.body.baseline.enclosure.camera_location).toBe('inside_enclosure');
      const markdown = fs.readFileSync(path.join(process.env.NOTES_DIR, 'primary', 'enclosure_baseline.txt'), 'utf8');
      expect(markdown).toContain('Camera placement: Inside enclosure');
    });

    it('should reject an out-of-bounds humidity_night range while keeping humidity_day intact', async () => {
      const baselinePath = path.join(primaryDir, 'enclosure_baseline.json');
      const day = { min_pct: 60, max_pct: 80 };
      const night = { min_pct: 70, max_pct: 85 };
      fs.writeFileSync(baselinePath, JSON.stringify({ resident: null, residents: [], primary_resident_id: null,
        environment_targets: { humidity_day: day, humidity_night: night } }));
      const prior = fs.readFileSync(baselinePath);
      const saveResponse = await save({
          environment_targets: {
            humidity_day: { min_pct: 55, max_pct: 75 },
            humidity_night: { min_pct: 60, max_pct: 130 }
          }
        });

      expect(saveResponse.status).toBe(400);
      expect(saveResponse.body).toMatchObject({ code: 'BASELINE_TARGET_INVALID', field: 'environment_targets.humidity_night.max_pct' });
      expect(fs.readFileSync(baselinePath)).toEqual(prior);

      const loadResponse = await request(app).get('/api/baseline?terrarium=primary');
      expect(loadResponse.status).toBe(200);
      expect(loadResponse.body.environment_targets.humidity_day).toEqual(day);
      expect(loadResponse.body.environment_targets.humidity_night).toEqual(night);
      expect(loadResponse.body.environment_targets.humidity).toEqual(day);
    });


  });
});
