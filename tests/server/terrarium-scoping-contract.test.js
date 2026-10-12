'use strict';

const {
  path,
  fs,
  os,
  app,
  request,
  defaultRegistry,
  writeRegistry,
  installServerTestHooks
} = require('./helpers');
const { contextEpoch } = require('../../lib/occupancy-authority');

describe('Terrarium scoping middleware contract', () => {
  const primaryDir = path.join(process.env.NOTES_DIR, 'primary');
  const secondaryDir = path.join(process.env.NOTES_DIR, 'secondary');
  const rainforestDir = path.join(process.env.NOTES_DIR, 'Rainforest1');
  const photosDir = path.join(primaryDir, 'photos');
  const secondaryPhotosDir = path.join(secondaryDir, 'photos');
  const rainforestPhotosDir = path.join(rainforestDir, 'photos');
  const obsDir = path.join(primaryDir, 'observations');
  const secondaryObsDir = path.join(secondaryDir, 'observations');
  const rainforestObsDir = path.join(rainforestDir, 'observations');
  const stagingDir = path.join(process.env.NOTES_DIR, 'staging_photos');

  installServerTestHooks({ primaryDir, photosDir, secondaryPhotosDir, obsDir, secondaryObsDir, stagingDir });

  beforeEach(() => {
    writeRegistry({
      default_terrarium: 'primary',
      terrariums: [
        ...defaultRegistry.terrariums,
        {
          id: 'Rainforest1',
          name: 'Rainforest Habitat',
          resident: 'Rainforest Resident',
          species: 'Example frog',
          theme: 'tropical',
          has_sensors: false,
          has_camera: false
        }
      ]
    });

    for (const dir of [rainforestDir, rainforestPhotosDir, rainforestObsDir]) {
      fs.mkdirSync(dir, { recursive: true });
    }

    const primaryResident = { id: 'primary-resident', name: 'Primary', species: 'Example', active: true };
    const primaryAuthority = {
      schema_version: 1,
      installation_timezone: 'UTC',
      primary_resident_id: 'primary-resident',
      resident: primaryResident,
      residents: [primaryResident],
      periods: [{ resident_id: 'primary-resident', start_at: '2026-01-01T00:00:00.000Z', end_at: null, primary: true }],
      provenance: { source: 'test' },
      schedules: { ventilation: { timer: [] }, fogger: [], mist_king: [] }
    };
    primaryAuthority.context_epoch = contextEpoch(primaryAuthority);
    fs.writeFileSync(path.join(primaryDir, 'enclosure_baseline.json'), JSON.stringify(primaryAuthority));

    const rainforestResident = { id: 'rainforest-resident', name: 'Rainforest Resident', species: 'Example frog', active: true };
    const rainforestAuthority = {
      schema_version: 1,
      installation_timezone: 'UTC',
      primary_resident_id: 'rainforest-resident',
      resident: rainforestResident,
      residents: [rainforestResident],
      periods: [{ resident_id: 'rainforest-resident', start_at: '2026-01-01T00:00:00.000Z', end_at: null, primary: true }],
      provenance: { source: 'test' },
      schedules: { ventilation: { timer: [] }, fogger: [], mist_king: [] }
    };
    rainforestAuthority.context_epoch = contextEpoch(rainforestAuthority);
    fs.writeFileSync(path.join(rainforestDir, 'enclosure_baseline.json'), JSON.stringify(rainforestAuthority));
    fs.writeFileSync(path.join(rainforestDir, 'config.json'), JSON.stringify({ temperatureUnit: 'c' }));
  });

  const representativeRoutes = [
    { name: '/api/resident-notes', path: '/api/resident-notes', validExtra: '&date=2026-06-19' },
    { name: '/api/resident-weights', path: '/api/resident-weights', validExtra: '&resident_id=primary-resident' },
    { name: '/api/caretaker-note', path: '/api/caretaker-note', validExtra: '&date=2026-06-19' },
    { name: '/api/timeline', path: '/api/timeline', validExtra: '' }
  ];

  describe.each(representativeRoutes)('Scoped route: $name', ({ path: routePath, validExtra }) => {
    it('returns 400 with consistent shape for repeated query terrarium param (array)', async () => {
      const response = await request(app).get(`${routePath}?terrarium=primary&terrarium=secondary${validExtra}`);
      expect(response.status).toBe(400);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.body).toEqual({
        code: 'TERRARIUM_INVALID',
        error: 'A valid terrarium identifier is required.',
        retryable: false
      });
    });

    it('returns 400 with consistent shape for path traversal ../x', async () => {
      const response = await request(app).get(`${routePath}?terrarium=../x${validExtra}`);
      expect(response.status).toBe(400);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.body).toEqual({
        code: 'TERRARIUM_INVALID',
        error: 'A valid terrarium identifier is required.',
        retryable: false
      });
      expect(JSON.stringify(response.body)).not.toContain('../x');
    });

    it('returns 400 with consistent shape for an identifier containing embedded dot', async () => {
      const response = await request(app).get(`${routePath}?terrarium=primary.sub${validExtra}`);
      expect(response.status).toBe(400);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.body).toEqual({
        code: 'TERRARIUM_INVALID',
        error: 'A valid terrarium identifier is required.',
        retryable: false
      });
      expect(JSON.stringify(response.body)).not.toContain('primary.sub');
    });

    it('returns 400 with consistent shape for an identifier containing an embedded space', async () => {
      const response = await request(app).get(`${routePath}?terrarium=bad%20id${validExtra}`);
      expect(response.status).toBe(400);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.body).toEqual({
        code: 'TERRARIUM_INVALID',
        error: 'A valid terrarium identifier is required.',
        retryable: false
      });
      expect(JSON.stringify(response.body)).not.toContain('bad id');
    });

    it('returns 400 with consistent shape for an identifier containing control characters', async () => {
      const controlCharId = 'bad\0id';
      const response = await request(app).get(`${routePath}?terrarium=${encodeURIComponent(controlCharId)}${validExtra}`);
      expect(response.status).toBe(400);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.body).toEqual({
        code: 'TERRARIUM_INVALID',
        error: 'A valid terrarium identifier is required.',
        retryable: false
      });
      expect(JSON.stringify(response.body)).not.toContain(controlCharId);
    });

    it('returns 404 with code TERRARIUM_NOT_FOUND for unregistered uppercase identifier', async () => {
      const response = await request(app).get(`${routePath}?terrarium=UNREGISTERED_UPPER${validExtra}`);
      expect(response.status).toBe(404);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.body).toEqual({
        code: 'TERRARIUM_NOT_FOUND',
        error: 'Terrarium not found: UNREGISTERED_UPPER',
        retryable: false
      });
    });

    it('returns 404 with code TERRARIUM_NOT_FOUND for unregistered identifier over 64 characters', async () => {
      const longId = 'a'.repeat(70);
      const response = await request(app).get(`${routePath}?terrarium=${longId}${validExtra}`);
      expect(response.status).toBe(404);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.body).toEqual({
        code: 'TERRARIUM_NOT_FOUND',
        error: `Terrarium not found: ${longId}`,
        retryable: false
      });
    });

    it('returns 404 with code TERRARIUM_NOT_FOUND for a standard valid-but-unregistered terrarium id', async () => {
      const unknownId = 'valid-but-unknown';
      const response = await request(app).get(`${routePath}?terrarium=${unknownId}${validExtra}`);
      expect(response.status).toBe(404);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.body).toEqual({
        code: 'TERRARIUM_NOT_FOUND',
        error: `Terrarium not found: ${unknownId}`,
        retryable: false
      });
    });

    it('passes scoping middleware and succeeds for registered terrarium id (primary)', async () => {
      const response = await request(app).get(`${routePath}?terrarium=primary${validExtra}`);
      expect([200, 202]).toContain(response.status);
    });

    it('passes scoping middleware and succeeds for registered uppercase terrarium id (Rainforest1)', async () => {
      const extra = routePath === '/api/resident-weights' ? '&resident_id=rainforest-resident' : validExtra;
      const response = await request(app).get(`${routePath}?terrarium=Rainforest1${extra}`);
      expect([200, 202]).toContain(response.status);
    });
  });

  describe('Demo id path and scope-exempt routes', () => {
    it('routes demo-* terrarium identifier through demo-scope path', async () => {
      // Unauthenticated demo-scoped request fails closed via demo handler, not 400 TERRARIUM_INVALID or 404 TERRARIUM_NOT_FOUND
      const response = await request(app).get('/api/resident-notes?terrarium=demo-synthetic&date=2026-06-19');
      expect(response.status).toBe(403);
      expect(['DEMO_AUTH_REQUIRED', 'DEMO_REQUIRES_LOCAL_AUTH']).toContain(response.body.code);
    });

    it('keeps default-resolution behavior when terrarium param is absent', async () => {
      const response = await request(app).get('/api/config');
      expect(response.status).toBe(200);
      expect(response.body.temperatureUnit).toBe('c');
    });

    it('keeps default-resolution behavior when terrarium param is blank', async () => {
      const response = await request(app).get('/api/config?terrarium=');
      expect(response.status).toBe(200);
      expect(response.body.temperatureUnit).toBe('c');
    });

    it('keeps default-resolution behavior when terrarium param is whitespace', async () => {
      const response = await request(app).get('/api/config?terrarium=%20%20');
      expect(response.status).toBe(200);
      expect(response.body.temperatureUnit).toBe('c');
    });

    it('does not reject scope-exempt API paths with 400 even if terrarium param is invalid', async () => {
      const terrariumsRes = await request(app).get('/api/terrariums?terrarium=../x');
      expect(terrariumsRes.status).toBe(200);
      expect(terrariumsRes.body.terrariums).toBeDefined();

      const versionRes = await request(app).get('/api/version?terrarium=../x');
      expect(versionRes.status).toBe(200);
      expect(versionRes.body.version).toBeDefined();
    });
  });

  describe('JSON body terrarium scoping', () => {
    it('rejects POST with malformed body terrarium (array)', async () => {
      const response = await request(app)
        .post('/api/config')
        .send({ terrarium: ['primary', 'secondary'], uploadInstructions: 'noop' });
      expect(response.status).toBe(400);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.body).toEqual({
        code: 'TERRARIUM_INVALID',
        error: 'A valid terrarium identifier is required.',
        retryable: false
      });
    });

    it('rejects POST with malformed body terrarium (object)', async () => {
      const response = await request(app)
        .post('/api/config')
        .send({ terrarium: { id: 'primary' }, uploadInstructions: 'noop' });
      expect(response.status).toBe(400);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.body).toEqual({
        code: 'TERRARIUM_INVALID',
        error: 'A valid terrarium identifier is required.',
        retryable: false
      });
    });

    it('rejects POST with malformed body terrarium (traversal ../x)', async () => {
      const response = await request(app)
        .post('/api/config')
        .send({ terrarium: '../x', uploadInstructions: 'noop' });
      expect(response.status).toBe(400);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.body).toEqual({
        code: 'TERRARIUM_INVALID',
        error: 'A valid terrarium identifier is required.',
        retryable: false
      });
      expect(JSON.stringify(response.body)).not.toContain('../x');
    });

    it('rejects POST with unknown uppercase body terrarium with 404 TERRARIUM_NOT_FOUND', async () => {
      const response = await request(app)
        .post('/api/config')
        .send({ terrarium: 'UNKNOWN_UPPER', uploadInstructions: 'noop' });
      expect(response.status).toBe(404);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.body).toEqual({
        code: 'TERRARIUM_NOT_FOUND',
        error: 'Terrarium not found: UNKNOWN_UPPER',
        retryable: false
      });
    });

    it('rejects POST with unknown body terrarium over 64 characters with 404 TERRARIUM_NOT_FOUND', async () => {
      const longId = 'a'.repeat(70);
      const response = await request(app)
        .post('/api/config')
        .send({ terrarium: longId, uploadInstructions: 'noop' });
      expect(response.status).toBe(404);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.body).toEqual({
        code: 'TERRARIUM_NOT_FOUND',
        error: `Terrarium not found: ${longId}`,
        retryable: false
      });
    });

    it('rejects POST with standard unknown body terrarium with 404 TERRARIUM_NOT_FOUND', async () => {
      const response = await request(app)
        .post('/api/config')
        .send({ terrarium: 'valid-unknown-enclosure', uploadInstructions: 'noop' });
      expect(response.status).toBe(404);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.body).toEqual({
        code: 'TERRARIUM_NOT_FOUND',
        error: 'Terrarium not found: valid-unknown-enclosure',
        retryable: false
      });
    });
  });
});
