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
    it.each([['', 400], ['&terrarium=', 400], ['&terrarium=unknown-id', 404],
      ['&terrarium=primary&terrarium=secondary', 400], ['&terrarium=../other', 400]])(
      'sensor exports reject invalid scope before default telemetry and stay private: %s', async (scope, status) => {
        const response = await request(app).get(`/api/sensor-trends/export?format=json&range=7d&date=2026-06-22&as_of=2026-06-22T12:00:00Z${scope}`);
        expect(response.status).toBe(status);
        expect(response.headers['cache-control']).toBe('private, no-store');
        expect(response.headers['content-disposition']).toBeUndefined();
        expect(response.body.telemetry).toBeUndefined();
      });

    it('should proxy and cache /api/sensors/history when missing on disk', async () => {
      const mockHistory = [{ temp: 24.1, humidity: 60.5 }];
      const originalFetch = global.fetch;
      global.fetch = jest.fn().mockImplementation(() =>
        Promise.resolve({
          ok: true,
          json: () => Promise.resolve(mockHistory)
        })
      );

      const testDate = '2026-06-22';
      const response = await request(app).get(`/api/sensors/history?date=${testDate}&terrarium=primary`);

      expect(response.status).toBe(200);
      expect(response.body).toEqual(mockHistory);
      expect(global.fetch).toHaveBeenCalledWith(
        `${app.__runtimeContext.services.piClient.baseUrl}/api/sensors/history?start=${testDate}T00:00:00&end=2026-06-23T00:00:00&terrarium=primary`,
        { signal: expect.any(AbortSignal) });
      expect(global.fetch.mock.calls[0][1].signal.aborted).toBe(false);

      const logFile = path.join(process.env.NOTES_DIR, 'primary', 'sensors', `${testDate}-sensors.jsonl`);
      expect(fs.existsSync(logFile)).toBe(true);
      // The cache must be fully written (atomic) — every line parses and no temp file lingers.
      const lines = fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean);
      expect(lines.map(l => JSON.parse(l))).toEqual(mockHistory);
      expect(fs.existsSync(`${logFile}.tmp`)).toBe(false);

      global.fetch = originalFetch;
    });

    it('should aggregate sensor trends server-side without returning raw rows', async () => {
      const terrariumHistory = [
        { timestamp: '2026-06-22T08:00:00Z', heater_active: false, probes: { Top: { temp_c: 26, humidity_pct: 55 }, Floor: { temp_c: 22, humidity_pct: 80 } } },
        { timestamp: '2026-06-22T08:15:00Z', heater_active: false, probes: { Top: { temp_c: 28, humidity_pct: 50 }, Floor: { temp_c: 24, humidity_pct: 75 } } }
      ];
      const ambientHistory = [
        { timestamp: '2026-06-22T08:00:00Z', heater_active: false, probes: { Room: { temp_c: 20, humidity_pct: 40 } } }
      ];
      const originalFetch = global.fetch;
      global.fetch = jest.fn(url => Promise.resolve({
        ok: true,
        json: () => Promise.resolve(String(url).includes('terrarium=ambient') ? ambientHistory : terrariumHistory)
      }));

      const response = await request(app).get('/api/sensor-trends?terrarium=primary&range=1d&start=2026-06-22&end=2026-06-22');

      expect(response.status).toBe(200);
      expect(global.fetch).toHaveBeenCalledWith(
        `${app.__runtimeContext.services.piClient.baseUrl}/api/sensors/history?start=2026-06-22T00%3A00%3A00&end=2026-06-22T23%3A59%3A59&terrarium=primary`,
        { signal: expect.any(AbortSignal) });
      expect(response.body.source).toBe('sensor_telemetry');
      expect(response.body.aggregation).toBe('hourly averages');
      expect(response.body.buckets).toHaveLength(1);
      expect(response.body.buckets[0].temp_c).toBe(25);
      expect(response.body.buckets[0].ambient_temp_delta_c).toBe(4);
      expect(response.body.buckets[0]).not.toHaveProperty('raw_rows');
      expect(response.body.metadata.heater_rows_excluded).toBe(0);
      expect(global.fetch).toHaveBeenCalledTimes(2);
      expect(global.fetch).toHaveBeenCalledWith(
        `${app.__runtimeContext.services.piClient.baseUrl}/api/sensors/history?start=2026-06-22T00%3A00%3A00&end=2026-06-22T23%3A59%3A59&terrarium=ambient`,
        { signal: expect.any(AbortSignal) });
      for (const [calledUrl, options] of global.fetch.mock.calls) {
        expect(options.signal).toBeInstanceOf(AbortSignal);
        expect(options.signal.aborted).toBe(false);
        const url = new URL(calledUrl, 'http://pi.local');
        expect(url.searchParams.get('start')).toBe('2026-06-22T00:00:00');
        expect(url.searchParams.get('end')).toBe('2026-06-22T23:59:59');
      }

      global.fetch = originalFetch;
    });

    it('should return an empty sensor-trends state for terrariums without sensors', async () => {
      const response = await request(app).get('/api/sensor-trends?terrarium=secondary&range=7d');

      expect(response.status).toBe(200);
      expect(response.body.buckets).toEqual([]);
      expect(response.body.metadata).toMatchObject({ available: false, reason: 'no_sensors' });
    });

    it('should still return sensor trends when optional ambient history fetch fails', async () => {
      const terrariumHistory = [
        { timestamp: '2026-06-22T08:00:00Z', heater_active: false, probes: { Top: { temp_c: 26, humidity_pct: 55 } } }
      ];
      const originalFetch = global.fetch;
      global.fetch = jest.fn(url => {
        if (String(url).includes('terrarium=ambient')) {
          return Promise.reject(new Error('ambient offline'));
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve(terrariumHistory) });
      });

      const response = await request(app).get('/api/sensor-trends?terrarium=primary&range=1d&end=2026-06-22');

      expect(response.status).toBe(200);
      expect(response.body.metadata.ambient_available).toBe(false);
      expect(response.body.buckets[0].ambient_temp_delta_c).toBeNull();
      expect(global.fetch).toHaveBeenCalledTimes(2);

      global.fetch = originalFetch;
    });

    it('should render restored cached sensor trends without live Pi or enabled live sensors', async () => {
      writeRegistry({
        default_terrarium: 'primary',
        terrariums: [
          { ...defaultRegistry.terrariums[0], has_sensors: false },
          defaultRegistry.terrariums[1]
        ]
      });
      const sensorsDir = path.join(process.env.NOTES_DIR, 'primary', 'sensors');
      fs.mkdirSync(sensorsDir, { recursive: true });
      fs.writeFileSync(path.join(sensorsDir, '2026-06-20-sensors.jsonl'), JSON.stringify({
        timestamp: '2026-06-20T08:00:00.000Z',
        heater_active: false,
        probes: { Top: { temp_c: 25, humidity_pct: 60 } }
      }) + '\n', 'utf8');
      const originalFetch = global.fetch;
      global.fetch = jest.fn().mockRejectedValue(new Error('Pi offline'));

      const response = await request(app).get('/api/sensor-trends?terrarium=primary&range=7d&start=2026-06-20&end=2026-06-26');

      expect(response.status).toBe(200);
      expect(response.body.buckets).toHaveLength(1);
      expect(response.body.buckets[0].temp_c).toBe(25);
      expect(response.body.metadata).toMatchObject({
        source_policy: 'restored_sensor_cache',
        cache_available: true,
        cache_days: 1,
        cache_expected_days: 7,
        cache_partial: true,
        live_pi_unavailable: true,
        ambient_available: false
      });
      expect(global.fetch).not.toHaveBeenCalled();

      global.fetch = originalFetch;
    });

    it('should proxy GET /api/sensors/map to the Pi API', async () => {
      const mockMap = { probes: [{ channel: 0, terrarium: 'primary', label: 'Upper Perch' }] };
      const originalFetch = global.fetch;
      global.fetch = jest.fn().mockResolvedValue({ ok: true, json: () => Promise.resolve(mockMap) });

      const response = await request(app).get('/api/sensors/map');

      expect(response.status).toBe(200);
      expect(response.body).toEqual(mockMap);
      expect(global.fetch).toHaveBeenCalledWith(
        `${app.__runtimeContext.services.piClient.baseUrl}/api/sensors/map`,
        { signal: expect.any(AbortSignal) });
      expect(global.fetch.mock.calls[0][1].signal.aborted).toBe(false);

      global.fetch = originalFetch;
    });

    it('should proxy GET /api/sensors/scan to the Pi API', async () => {
      const mockScan = { detected_channels: [0, 1], unassigned_detected: [1], channels: [] };
      const originalFetch = global.fetch;
      global.fetch = jest.fn().mockResolvedValue({ ok: true, json: () => Promise.resolve(mockScan) });

      const response = await request(app).get('/api/sensors/scan');

      expect(response.status).toBe(200);
      expect(response.body).toEqual(mockScan);
      expect(global.fetch).toHaveBeenCalledWith(
        `${app.__runtimeContext.services.piClient.baseUrl}/api/sensors/scan`,
        { signal: expect.any(AbortSignal) });
      expect(global.fetch.mock.calls[0][1].signal.aborted).toBe(false);

      global.fetch = originalFetch;
    });

    it('should return 503 when the Pi is offline for the sensor map', async () => {
      const originalFetch = global.fetch;
      global.fetch = jest.fn().mockRejectedValue(new Error('ECONNREFUSED'));

      const response = await request(app).get('/api/sensors/map');

      expect(response.status).toBe(503);
      expect(response.body.code).toBe('PI_OFFLINE');

      global.fetch = originalFetch;
    });

    it('should proxy POST /api/sensors/history/exists to the Pi API', async () => {
      const mockResult = { probes: [{ channel: 0, terrarium: 'primary', label: 'Warm Side', count: 2, last: '2026-06-26T12:15:00' }] };
      const originalFetch = global.fetch;
      global.fetch = jest.fn().mockResolvedValue({ ok: true, json: () => Promise.resolve(mockResult) });

      const body = { probes: [{ channel: 0, terrarium: 'primary', label: 'Warm Side' }] };
      const response = await request(app).post('/api/sensors/history/exists').send(body);

      expect(response.status).toBe(200);
      expect(response.body).toEqual({ probes: [{ channel: 0, terrarium: 'primary', label: 'Warm Side', has_history: true, last: '2026-06-26T12:15:00' }] });
      const [calledUrl, calledOpts] = global.fetch.mock.calls[0];
      expect(calledUrl).toContain('/api/sensors/history/exists');
      expect(calledOpts.method).toBe('POST');
      expect(JSON.parse(calledOpts.body)).toEqual(body);

      global.fetch = originalFetch;
    });

    it('should reject PUT /api/sensors/map with purge while V8 assignment is unavailable', async () => {
      const originalFetch = global.fetch;
      const body = {
        probes: [{ channel: 0, terrarium: 'primary', label: 'Warm Side' }],
        purge: [{ terrarium: 'primary', label: 'Warm Side' }]
      };
      global.fetch = jest.fn();

      const response = await request(app).put('/api/sensors/map').send(body);

      expect(response.status).toBe(503);
      expect(response.body).toEqual({ code: 'SENSOR_ASSIGNMENT_V8_UNAVAILABLE', retryable: true });
      expect(response.headers['cache-control']).toBe('no-store');
      expect(global.fetch).not.toHaveBeenCalled();
      global.fetch = originalFetch;
    });
  });
});
