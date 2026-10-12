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
    describe('POST /api/terrariums (create & restore)', () => {
      it('should create a new terrarium with a slugified id and capabilities OFF by default', async () => {
        const response = await request(app)
          .post('/api/terrariums')
          .send({ name: "Sol's Desert Vivarium!", species: 'Test Gecko' });

        expect(response.status).toBe(201);
        expect(response.body.created).toBe('sol-s-desert-vivarium');
        expect(response.body.restoredData).toBe(false);
        const created = response.body.terrariums.find(t => t.id === 'sol-s-desert-vivarium');
        expect(created).toBeTruthy();
        expect(created.name).toBe("Sol's Desert Vivarium!");
        expect(created.theme).toBe('tropical');
        expect(created.has_camera).toBe(false);
        expect(created.has_sensors).toBe(false);

        const savedRegistry = JSON.parse(fs.readFileSync(path.join(process.env.NOTES_DIR, 'terrariums.json'), 'utf8'));
        expect(savedRegistry.terrariums.map(t => t.id)).toContain('sol-s-desert-vivarium');
        expect(fs.existsSync(path.join(process.env.NOTES_DIR, 'sol-s-desert-vivarium'))).toBe(true);
      });

      it('should honor explicit capability flags and theme when creating', async () => {
        writeRegistry({
          ...defaultRegistry,
          terrariums: [
            { ...defaultRegistry.terrariums[0], camera_prefix: 'Primary Habitat' },
            defaultRegistry.terrariums[1]
          ]
        });
        const response = await request(app)
          .post('/api/terrariums')
          .send({ name: 'Camera Tank', theme: 'savannah', hasCamera: true, hasSensors: true, cameraPrefix: 'Camera Tank', species: 'Test Gecko' });

        expect(response.status).toBe(201);
        const created = response.body.terrariums.find(t => t.id === 'camera-tank');
        expect(created.theme).toBe('savannah');
        expect(created.has_camera).toBe(true);
        expect(created.has_sensors).toBe(true);
      });

      it('should default capabilities OFF when creating a terrarium', async () => {
        // Remove the primary fixture first so it can be created fresh.
        writeRegistry({ default_terrarium: 'secondary', terrariums: [defaultRegistry.terrariums[1]] });

        const response = await request(app)
          .post('/api/terrariums')
          .send({ name: 'primary', species: 'Test Gecko' });

        expect(response.status).toBe(201);
        expect(response.body.created).toBe('primary');
        const created = response.body.terrariums.find(t => t.id === 'primary');
        expect(created.has_camera).toBe(false);
        expect(created.has_sensors).toBe(false);
      });

      it('should reject reserved operational terrarium ids', async () => {
        const response = await request(app)
          .post('/api/terrariums')
          .send({ name: 'Scripts', id: 'scripts', species: 'Test Gecko' });
        expect(response.status).toBe(400);
        expect(response.body.error).toContain('reserved');
        const authResponse = await request(app)
          .post('/api/terrariums')
          .send({ name: 'Auth', id: 'auth', species: 'Test Gecko' });
        expect(authResponse.status).toBe(400);
        expect(authResponse.body.error).toContain('reserved');
      });

      it('should update capability flags via PATCH', async () => {
        const offResponse = await request(app)
          .patch('/api/terrariums/primary')
          .send({ name: "Primary's Primary Habitat", theme: 'tropical', hasCamera: false, hasSensors: false });
        expect(offResponse.status).toBe(200);
        let primary = offResponse.body.terrariums.find(t => t.id === 'primary');
        expect(primary.has_camera).toBe(false);
        expect(primary.has_sensors).toBe(false);

        const onResponse = await request(app)
          .patch('/api/terrariums/primary')
          .send({ name: "Primary's Primary Habitat", theme: 'tropical', hasCamera: true, hasSensors: true });
        expect(onResponse.status).toBe(200);
        primary = onResponse.body.terrariums.find(t => t.id === 'primary');
        expect(primary.has_camera).toBe(true);
        expect(primary.has_sensors).toBe(true);

        // Persisted to disk
        const savedRegistry = JSON.parse(fs.readFileSync(path.join(process.env.NOTES_DIR, 'terrariums.json'), 'utf8'));
        expect(savedRegistry.terrariums.find(t => t.id === 'primary').has_camera).toBe(true);
      });

      it('should accept the tree bark and wetlands themes on create', async () => {
        const barkResponse = await request(app)
          .post('/api/terrariums')
          .send({ name: 'Bark Bin', theme: 'treebark', species: 'Test Gecko' });
        expect(barkResponse.status).toBe(201);
        expect(barkResponse.body.terrariums.find(t => t.id === 'bark-bin').theme).toBe('treebark');

        const wetResponse = await request(app)
          .post('/api/terrariums')
          .send({ name: 'Bog Pool', theme: 'wetlands', species: 'Test Gecko' });
        expect(wetResponse.status).toBe(201);
        expect(wetResponse.body.terrariums.find(t => t.id === 'bog-pool').theme).toBe('wetlands');
      });

      it('should reject creating a fresh terrarium without a resident species', async () => {
        const response = await request(app)
          .post('/api/terrariums')
          .send({ name: 'No Species Tank' });

        expect(response.status).toBe(400);
        expect(response.body.error).toMatch(/species is required/i);
        // Nothing should have been registered or written to disk.
        const savedRegistry = JSON.parse(fs.readFileSync(path.join(process.env.NOTES_DIR, 'terrariums.json'), 'utf8'));
        expect(savedRegistry.terrariums.map(t => t.id)).not.toContain('no-species-tank');
      });

      it('should reject creating a terrarium whose id already exists', async () => {
        const response = await request(app)
          .post('/api/terrariums')
          .send({ name: 'primary' });

        expect(response.status).toBe(409);
        expect(response.body.error).toContain('already exists');
      });

      it('should reject creating a terrarium with a blank name', async () => {
        const response = await request(app)
          .post('/api/terrariums')
          .send({ name: '   ' });

        expect(response.status).toBe(400);
        expect(response.body.error).toBe('Terrarium name is required');
      });

      it('should reject a name that cannot produce a valid identifier', async () => {
        const response = await request(app)
          .post('/api/terrariums')
          .send({ name: '!!!' });

        expect(response.status).toBe(400);
        expect(response.body.error).toContain('letters or numbers');
      });

      it('should reject an unsupported theme on create', async () => {
        const response = await request(app)
          .post('/api/terrariums')
          .send({ name: 'Neon Tank', theme: 'neon' });

        expect(response.status).toBe(400);
        expect(response.body.error).toMatch(/theme must be one of/);
      });

      it('should reject a multi-character icon on create', async () => {
        const response = await request(app)
          .post('/api/terrariums')
          .send({ name: 'Iconic Tank', icon: 'ab' });

        expect(response.status).toBe(400);
        expect(response.body.error).toBe('Terrarium icon must be a single emoji');
      });

      it('should restore preserved data when re-creating a terrarium with the same name', async () => {
        // Seed preserved data for a terrarium that is not in the registry (as if removed with preserveData).
        const restoredId = 'desert-vivarium';
        const restoredDir = path.join(process.env.NOTES_DIR, restoredId);
        const restoredObsDir = path.join(restoredDir, 'observations');
        fs.mkdirSync(restoredObsDir, { recursive: true });
        fs.writeFileSync(path.join(restoredDir, 'config.json'), JSON.stringify({ uploadInstructions: 'preserved instructions' }), 'utf8');
        fs.writeFileSync(path.join(restoredObsDir, '2026-06-19-observations.jsonl'), JSON.stringify({ image: '/tmp/x.jpg', observation: { summary: 'preserved' } }) + '\n', 'utf8');

        const response = await request(app)
          .post('/api/terrariums')
          .send({ name: 'Desert Vivarium', species: 'Test Gecko' });

        expect(response.status).toBe(201);
        expect(response.body.created).toBe(restoredId);
        expect(response.body.restoredData).toBe(true);

        // Preserved files are untouched, not wiped.
        expect(fs.existsSync(path.join(restoredDir, 'config.json'))).toBe(true);
        const configResponse = await request(app).get(`/api/config?terrarium=${restoredId}`);
        expect(configResponse.body.uploadInstructions).toBeUndefined();
        expect(JSON.parse(fs.readFileSync(path.join(restoredDir, 'config.json'))).uploadInstructions).toBe('preserved instructions');
        const obsResponse = await request(app).get(`/api/observations?date=2026-06-19&terrarium=${restoredId}`);
        expect(obsResponse.body).toEqual([]);
        expect(fs.readFileSync(path.join(restoredObsDir, '2026-06-19-observations.jsonl'), 'utf8')).toContain('"summary":"preserved"');
      });

      it('should round-trip remove (preserve) then re-create restoring the same data', async () => {
        // Create, populate config, remove preserving data, then re-create by the same name.
        await request(app).post('/api/terrariums').send({ name: 'Round Trip Tank', species: 'Test Gecko' });
        await request(app)
          .post('/api/config?terrarium=round-trip-tank')
          .send({ temperatureUnit: 'f' });

        const removeResponse = await request(app)
          .delete('/api/terrariums/round-trip-tank')
          .send({ preserveData: true });
        expect(removeResponse.status).toBe(200);
        expect(removeResponse.body.terrariums.map(t => t.id)).not.toContain('round-trip-tank');
        expect(fs.existsSync(path.join(process.env.NOTES_DIR, 'round-trip-tank', 'config.json'))).toBe(true);

        const recreateResponse = await request(app)
          .post('/api/terrariums')
          .send({ name: 'Round Trip Tank' });
        expect(recreateResponse.status).toBe(201);
        expect(recreateResponse.body.restoredData).toBe(true);

        const configResponse = await request(app).get('/api/config?terrarium=round-trip-tank');
        expect(configResponse.body.temperatureUnit).toBe('f');
      });

      it('should write a manifest on create for future restores', async () => {
        const response = await request(app).post('/api/terrariums').send({ name: 'Manifest Tank', species: 'Test Gecko' });
        expect(response.status).toBe(201);
        const manifestPath = path.join(process.env.NOTES_DIR, 'manifest-tank', 'terrarium.json');
        expect(fs.existsSync(manifestPath)).toBe(true);
        const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
        expect(manifest.id).toBe('manifest-tank');
        expect(manifest.name).toBe('Manifest Tank');
      });

      it('should write terrariums.json and terrarium.json atomically, leaving no temp files behind on success', async () => {
        const response = await request(app).post('/api/terrariums').send({ name: 'Atomic Tank', species: 'Test Newt' });
        expect(response.status).toBe(201);

        const registryEntries = fs.readdirSync(process.env.NOTES_DIR);
        // No stray temp artifacts (e.g. terrariums.json.<pid>.<ts>.<rand>.tmp) beside the real file.
        expect(registryEntries.filter(f => f.startsWith('terrariums.json') && f !== 'terrariums.json')).toEqual([]);
        const savedRegistry = JSON.parse(fs.readFileSync(path.join(process.env.NOTES_DIR, 'terrariums.json'), 'utf8'));
        expect(savedRegistry.terrariums.some(t => t.id === 'atomic-tank')).toBe(true);

        const terrariumDirEntries = fs.readdirSync(path.join(process.env.NOTES_DIR, 'atomic-tank'));
        expect(terrariumDirEntries.filter(f => f.startsWith('terrarium.json') && f !== 'terrarium.json')).toEqual([]);
        const manifest = JSON.parse(fs.readFileSync(path.join(process.env.NOTES_DIR, 'atomic-tank', 'terrarium.json'), 'utf8'));
        expect(manifest.id).toBe('atomic-tank');
      });

      it('should leave the prior terrariums.json untouched if the atomic rename fails mid-write', async () => {
        writeRegistry();
        const registryPath = path.join(process.env.NOTES_DIR, 'terrariums.json');
        const before = fs.readFileSync(registryPath, 'utf8');

        const realRename = fs.renameSync;
        const spy = jest.spyOn(fs, 'renameSync').mockImplementation((src, dest) => {
          if (String(dest).endsWith('terrariums.json')) throw new Error('simulated rename failure');
          return realRename(src, dest);
        });
        try {
          const response = await request(app)
            .patch('/api/terrariums/primary')
            .send({ name: "Primary's Primary Habitat", theme: 'tropical', hasCamera: false, hasSensors: false });
          expect(response.status).toBe(500);
        } finally {
          spy.mockRestore();
        }

        // The original registry file must be byte-for-byte intact — never half-written or truncated.
        expect(fs.readFileSync(registryPath, 'utf8')).toBe(before);
        expect(JSON.parse(fs.readFileSync(registryPath, 'utf8'))).toEqual(defaultRegistry);
      });

      it('should leave the prior terrarium.json manifest untouched if the atomic rename fails mid-write', async () => {
        const createResponse = await request(app).post('/api/terrariums').send({ name: 'Fragile Tank', species: 'Test Frog' });
        expect(createResponse.status).toBe(201);
        const prefixResponse = await request(app)
          .patch('/api/terrariums/primary')
          .send({ name: defaultRegistry.terrariums[0].name, cameraPrefix: 'Primary Habitat' });
        expect(prefixResponse.status).toBe(200);
        const manifestPath = path.join(process.env.NOTES_DIR, 'fragile-tank', 'terrarium.json');
        const before = fs.readFileSync(manifestPath, 'utf8');

        const realRename = fs.renameSync;
        const spy = jest.spyOn(fs, 'renameSync').mockImplementation((src, dest) => {
          if (String(dest).endsWith('terrarium.json')) throw new Error('simulated rename failure');
          return realRename(src, dest);
        });
        try {
          // Registry and manifest publication share one lock-backed commit; failed publication
          // rolls the registry back, so this mutation is not committed.
          const response = await request(app)
            .patch('/api/terrariums/fragile-tank')
            .send({ name: 'Fragile Tank', theme: 'savannah', hasCamera: true, hasSensors: false, cameraPrefix: 'Fragile Tank' });
          expect(response.status).toBe(500);
        } finally {
          spy.mockRestore();
        }

        // The manifest on disk is unchanged (not partially written) because the failed rename
        // never replaced it; the stale content is safer than a truncated/corrupt file.
        expect(fs.readFileSync(manifestPath, 'utf8')).toBe(before);
        expect(JSON.parse(fs.readFileSync(manifestPath, 'utf8')).theme).toBe('tropical');
        expect(JSON.parse(fs.readFileSync(path.join(process.env.NOTES_DIR, 'terrariums.json'), 'utf8'))
          .terrariums.find(t => t.id === 'fragile-tank').theme).toBe('tropical');
      });

      it('should restore a legacy/renamed terrarium by name even when its id differs from the name slug', async () => {
        writeRegistry({
          ...defaultRegistry,
          terrariums: [
            { ...defaultRegistry.terrariums[0], camera_prefix: 'Primary Habitat' },
            defaultRegistry.terrariums[1]
          ]
        });
        // Simulate a terrarium whose id ('secondary') does not match slug("Secondary's Woodland"),
        // with a persisted manifest, config, and observation data, that was removed with preserve.
        const legacyDir = path.join(process.env.NOTES_DIR, 'secondary');
        const legacyObsDir = path.join(legacyDir, 'observations');
        fs.mkdirSync(legacyObsDir, { recursive: true });
        fs.writeFileSync(path.join(legacyDir, 'terrarium.json'), JSON.stringify({
          id: 'secondary',
          name: "Secondary's Woodland",
          theme: 'savannah',
          has_camera: false,
          has_sensors: false,
          resident: 'Secondary',
          species: 'Example skink',
          camera_prefix: 'Secondary Secondary Habitat',
          icon: '🦎'
        }), 'utf8');
        fs.writeFileSync(path.join(legacyDir, 'config.json'), JSON.stringify({ uploadInstructions: 'legacy secondary note' }), 'utf8');
        fs.writeFileSync(path.join(legacyObsDir, '2026-06-20-observations.jsonl'), JSON.stringify({ image: '/tmp/b.jpg', observation: { summary: 'legacy obs' } }) + '\n', 'utf8');

        // Remove secondary from the registry while preserving its data (as the UI does).
        const removeResponse = await request(app).delete('/api/terrariums/secondary').send({ preserveData: true });
        expect(removeResponse.status).toBe(200);
        expect(removeResponse.body.terrariums.map(t => t.id)).not.toContain('secondary');

        // Re-create by the same display name; this should restore at id 'secondary', NOT 'secondary-s-woodland'.
        const recreate = await request(app)
          .post('/api/terrariums')
          .send({ name: "Secondary's Woodland", theme: 'tropical' });
        expect(recreate.status).toBe(201);
        expect(recreate.body.created).toBe('secondary');
        expect(recreate.body.restoredData).toBe(true);
        expect(recreate.body.terrariums.map(t => t.id)).not.toContain('secondary-s-woodland');

        // Full metadata is restored from the manifest (not the tropical theme that was sent).
        const restored = recreate.body.terrariums.find(t => t.id === 'secondary');
        expect(restored.theme).toBe('savannah');
        expect(restored.resident).toBe('Secondary');
        expect(restored.camera_prefix).toBe('Secondary Secondary Habitat');

        // Preserved config and observations are reattached.
        const configResponse = await request(app).get('/api/config?terrarium=secondary');
        expect(configResponse.body.uploadInstructions).toBeUndefined();
        expect(JSON.parse(fs.readFileSync(path.join(legacyDir, 'config.json'))).uploadInstructions).toBe('legacy secondary note');
        const obsResponse = await request(app).get('/api/observations?date=2026-06-20&terrarium=secondary');
        expect(obsResponse.body).toEqual([]);
        expect(fs.readFileSync(path.join(legacyDir, 'observations', '2026-06-20-observations.jsonl'), 'utf8')).toContain('"summary":"legacy obs"');
      });

      it('should reject a preserved camera-prefix conflict before changing any restored state', async () => {
        writeRegistry({
          ...defaultRegistry,
          terrariums: [
            { ...defaultRegistry.terrariums[0], camera_prefix: 'North Door' },
            defaultRegistry.terrariums[1]
          ]
        });
        const restoredId = 'arbitrary-restored-407';
        const restoredDir = path.join(process.env.NOTES_DIR, restoredId);
        fs.mkdirSync(restoredDir, { recursive: true });
        const manifestPath = path.join(restoredDir, 'terrarium.json');
        const configPath = path.join(restoredDir, 'config.json');
        fs.writeFileSync(manifestPath, JSON.stringify({
          id: restoredId,
          name: 'Preserved Camera Habitat',
          species: 'Test Frog',
          theme: 'tropical',
          has_camera: true,
          camera_prefix: 'north door'
        }), 'utf8');
        fs.writeFileSync(configPath, JSON.stringify({ uploadInstructions: 'must remain untouched' }), 'utf8');

        const registryPath = path.join(process.env.NOTES_DIR, 'terrariums.json');
        const registryBefore = fs.readFileSync(registryPath, 'utf8');
        const manifestBefore = fs.readFileSync(manifestPath, 'utf8');
        const configBefore = fs.readFileSync(configPath, 'utf8');
        const entriesBefore = fs.readdirSync(restoredDir).sort();

        const response = await request(app)
          .post('/api/terrariums')
          .send({ id: 'ignored-id', name: 'Preserved Camera Habitat' });

        expect(response.status).toBe(409);
        expect(response.body).toMatchObject({
          code: 'CAMERA_PREFIX_REQUIRED',
          camera_status: {
            ambiguousOwnerIds: ['primary', restoredId],
            duplicatePrefixes: [{
              cameraPrefix: 'north door',
              ownerIds: ['primary', restoredId]
            }]
          }
        });
        expect(response.body.error).toMatch(/case-insensitively unique camera_prefix/);
        expect(fs.readFileSync(registryPath, 'utf8')).toBe(registryBefore);
        expect(fs.readFileSync(manifestPath, 'utf8')).toBe(manifestBefore);
        expect(fs.readFileSync(configPath, 'utf8')).toBe(configBefore);
        expect(fs.readdirSync(restoredDir).sort()).toEqual(entriesBefore);
        expect(fs.existsSync(path.join(restoredDir, 'enclosure_baseline.json'))).toBe(false);
      });

      it('should purge data on remove with preserveData false so re-create starts clean', async () => {
        await request(app).post('/api/terrariums').send({ name: 'Purge Tank', species: 'Test Gecko' });
        await request(app)
          .post('/api/config?terrarium=purge-tank')
          .send({ uploadInstructions: 'temporary note' });

        const removeResponse = await request(app)
          .delete('/api/terrariums/purge-tank')
          .send({ preserveData: false });
        expect(removeResponse.status).toBe(200);
        expect(fs.existsSync(path.join(process.env.NOTES_DIR, 'purge-tank'))).toBe(false);

        const recreateResponse = await request(app)
          .post('/api/terrariums')
          .send({ name: 'Purge Tank', species: 'Test Gecko' });
        expect(recreateResponse.status).toBe(201);
        expect(recreateResponse.body.restoredData).toBe(false);
      });
    });

  });
});
