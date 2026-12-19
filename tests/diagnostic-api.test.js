'use strict';

const path = require('path');
const fs = require('fs');
const os = require('os');

// Isolated temp env (separate from server.test.js).
const testTempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'diagnostic-api-'));
const originalEnv = {
  NOTES_DIR: process.env.NOTES_DIR,
  TIMELAPSE_DIR: process.env.TIMELAPSE_DIR,
  PUBLIC_DIR: process.env.PUBLIC_DIR,
  PI_API_URL: process.env.PI_API_URL
};
process.env.NOTES_DIR = path.join(testTempDir, 'notes');
process.env.TIMELAPSE_DIR = path.join(testTempDir, 'timelapse');
process.env.PUBLIC_DIR = path.join(testTempDir, 'public');
process.env.PI_API_URL = 'http://pi.test:8080';

fs.mkdirSync(path.join(process.env.NOTES_DIR, 'primary'), { recursive: true });
fs.mkdirSync(process.env.TIMELAPSE_DIR, { recursive: true });
fs.mkdirSync(process.env.PUBLIC_DIR, { recursive: true });

function writeRegistry(extra = []) {
  const reg = {
    default_terrarium: 'primary',
    terrariums: [
      { id: 'primary', name: "Primary's Primary Habitat", resident: 'Primary', species: 'Example species', theme: 'tropical', has_sensors: true, has_camera: true },
      { id: 'secondary', name: "Secondary's Woodland", species: 'Tree frog', theme: 'wetlands', has_sensors: true, has_camera: false },
      ...extra
    ]
  };
  fs.writeFileSync(path.join(process.env.NOTES_DIR, 'terrariums.json'), JSON.stringify(reg, null, 2), 'utf8');
}
writeRegistry();
fs.writeFileSync(path.join(process.env.NOTES_DIR, 'primary', 'config.json'), JSON.stringify({ temperatureUnit: 'c' }), 'utf8');
fs.writeFileSync(path.join(process.env.NOTES_DIR, 'primary', 'enclosure_baseline.json'),
  JSON.stringify({ resident: { species: 'Example species', name: 'Primary' }, care_sheet: 'Target temp 18-25C.' }), 'utf8');

const { createDiagnosticApiPiServer, piHistory, piLatest } = require('./helpers/diagnostic-api-pi-server');
const request = require('supertest');

let app;
let piServerFixture;

beforeAll(async () => {
  piServerFixture = createDiagnosticApiPiServer({
    getFetchMode: () => fetchMode
  });
  const piUrl = await piServerFixture.start();
  process.env.PI_API_URL = piUrl;
  app = require('../server');
});

// ─── Pi fetch mock ──────────────────────────────────────────────────────────────────
let fetchMode = 'ok';
let originalFetch;
beforeEach(() => {
  originalFetch = global.fetch;
  writeRegistry();
  fetchMode = 'ok';
  piServerFixture?.clearObservedRequests();
  global.fetch = jest.fn(async (url, opts) => {
    if (fetchMode === 'offline') throw new Error('ECONNREFUSED');
    const u = String(url);
    if (u.includes('/api/sensors/history')) {
      const terr = /terrarium=([^&]+)/.exec(u)[1];
      const data = terr === 'ambient' ? piHistory(10, { Room: { t: 18, h: 40 } }) : piHistory(10, { Upper: { t: 24, h: 60 }, Lower: { t: 20, h: 80 } });
      return { ok: true, json: async () => data };
    }
    if (u.includes('/api/sensors/latest')) {
      const terr = /terrarium=([^&]+)/.exec(u)[1];
      return { ok: true, json: async () => piLatest(terr) };
    }
    if (u.includes('/api/sensors/map')) {
      return { ok: true, json: async () => ({ probes: (opts && JSON.parse(opts.body).probes) || [] }) };
    }
    return { ok: true, json: async () => ({}) };
  });
});

afterEach(() => {
  global.fetch = originalFetch;
});

describe('Room Reference zone', () => {
  test('PUT /api/sensors/map is unavailable without provisioning the ambient zone', async () => {
    const originalFetch = global.fetch;
    global.fetch = jest.fn();
    const registryBefore = fs.readFileSync(path.join(process.env.NOTES_DIR, 'terrariums.json'), 'utf8');
    const res = await request(app).put('/api/sensors/map').query({ terrarium: 'primary' })
      .send({ probes: [{ channel: 0, terrarium: 'ambient', label: 'Office' }] });
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ code: 'SENSOR_ASSIGNMENT_V8_UNAVAILABLE', retryable: true });
    expect(res.headers['cache-control']).toBe('no-store');
    expect(global.fetch).not.toHaveBeenCalled();
    expect(fs.readFileSync(path.join(process.env.NOTES_DIR, 'terrariums.json'), 'utf8')).toBe(registryBefore);
    global.fetch = originalFetch;
  });

  test('POST /api/terrariums rejects the reserved ambient id', async () => {
    const res = await request(app).post('/api/terrariums').send({ name: 'ambient', species: 'X' });
    expect(res.status).toBe(400);
  });

  test('reference zone does not become default when an animal terrarium is deleted', async () => {
    writeRegistry([{ id: 'ambient', name: 'Room Reference', role: 'reference', theme: 'tropical', has_sensors: true, has_camera: false }]);
    // Delete the non-default animal terrarium "secondary"; default should stay/También be an animal zone.
    const del = await request(app).delete('/api/terrariums/secondary').send({ preserveData: false });
    expect(del.status).toBe(200);
    expect(del.body.default_terrarium).toBe('primary');
    expect(del.body.default_terrarium).not.toBe('ambient');
  });

  test('cannot delete the last ANIMAL terrarium even if a reference zone remains', async () => {
    // Write the registry directly (the writeRegistry helper always includes primary+secondary).
    fs.writeFileSync(path.join(process.env.NOTES_DIR, 'terrariums.json'), JSON.stringify({
      default_terrarium: 'primary',
      terrariums: [
        { id: 'primary', name: 'Primary', species: 'Example species', theme: 'tropical', has_sensors: true, has_camera: true },
        { id: 'ambient', name: 'Room Reference', role: 'reference', theme: 'tropical', has_sensors: true, has_camera: false }
      ]
    }), 'utf8');
    const del = await request(app).delete('/api/terrariums/primary').send({ preserveData: true });
    expect(del.status).toBe(400);
  });

  test('needs_setup is true when the registry holds ONLY reference zones', async () => {
    fs.writeFileSync(path.join(process.env.NOTES_DIR, 'terrariums.json'), JSON.stringify({
      default_terrarium: null,
      terrariums: [{ id: 'ambient', name: 'Room Reference', role: 'reference', theme: 'tropical', has_sensors: true, has_camera: false }]
    }), 'utf8');
    const res = await request(app).get('/api/terrariums');
    expect(res.body.needs_setup).toBe(true); // an ambient-only registry still needs onboarding
  });

});

describe('Context dump live telemetry', () => {
  test('renders live probes and excludes the reference zone from the enclosure section', async () => {
    writeRegistry([{ id: 'ambient', name: 'Room Reference', role: 'reference', theme: 'tropical', has_sensors: true, has_camera: false }]);
    const res = await request(app).get('/api/context-dump').query({ terrarium: 'primary' });
    expect(res.status).toBe(200);
    expect(res.body.markdown).toContain('Upper');
    expect(res.body.markdown).toContain('Room reference (ambient)');
    expect(res.body.markdown).toContain('Historical evidence');
    expect(res.body.markdown).toContain('No historical sensor series in the selected period');
    expect(res.body.markdown).not.toContain('No hardware sensors are connected');
    const observed = piServerFixture.getObservedRequests();
    expect(observed.some(r => r.url.includes('terrarium=primary'))).toBe(true);
    expect(observed.some(r => r.url.includes('terrarium=ambient'))).toBe(true);
  });

  test('degrades gracefully when the Pi is offline', async () => {
    fetchMode = 'offline';
    const res = await request(app).get('/api/context-dump').query({ terrarium: 'primary' });
    expect(res.body.markdown).toContain('History unavailable — SENSOR_HISTORY_UNAVAILABLE');
    expect(res.body.markdown).toContain('Latest readings unavailable — no live telemetry');
  });

  test('telemetry toggle off omits the live sensor section', async () => {
    const res = await request(app).get('/api/context-dump').query({ terrarium: 'primary', telemetry: 'false' });
    expect(res.status).toBe(200);
    expect(res.body.markdown).not.toContain('Sensor Data Telemetry');
    expect(res.body.markdown).not.toContain('Room reference (ambient)');
  });

  test('renders structured baseline sections without republishing historical CV metrics', async () => {
    fs.writeFileSync(path.join(process.env.NOTES_DIR, 'primary', 'enclosure_baseline.json'), JSON.stringify({
      resident: { species: 'Example species', name: 'Primary' },
      care_sheet: 'Species care guidance.',
      enclosure: { dimensions: '30x30x38', door: 'Sliding glass', camera: 'Reolink' },
      soil: { leaf_litter: '1 inch leaf litter', deep_soil: '5 inch soil', drainage: '1 inch drainage' },
      schedules: {
        main_lights: [{ time: '7:00am', action: 'ON' }],
        uvb_lights: { bulb: 'Forest 6%', timer: [{ time: '9:00am', action: 'ON' }] },
        ventilation: { fans: '2x Noctua', timer: [{ time: '12:30pm', desc: 'Dry down' }] }
      }
    }), 'utf8');
    const obsDir = path.join(process.env.NOTES_DIR, 'primary', 'observations');
    fs.mkdirSync(obsDir, { recursive: true });
    const todayDateStr = new Date().toISOString().slice(0, 10);
    const todayTimeStr = new Date(Date.now() - 3600000).toISOString();
    fs.writeFileSync(path.join(obsDir, `${todayDateStr}-observations.jsonl`), JSON.stringify({
      image: '/tmp/frame.jpg',
      image_time: todayTimeStr,
      color: { green_pct: 40 },
      condensation: { fog_pct: 4.6, top_condensation_pct: 7.7 },
      observation: { concerns: [] }
    }) + '\n', 'utf8');

    const res = await request(app).get('/api/context-dump').query({ terrarium: 'primary' });

    expect(res.status).toBe(200);
    expect(res.body.markdown).toContain('## 🧱 Hardware & Structural Baselines');
    expect(res.body.markdown).toContain('## 🦎 Resident & Husbandry Context');
    expect(res.body.markdown).not.toContain('Avg Fog (CV frame %)');
    expect(res.body.markdown).not.toContain('Avg Top Glass Condensation (CV frame %)');
    expect(res.body.markdown).not.toContain('##Enclosure##');
    expect(res.body.markdown).not.toContain('##Soil##');
  });

  test('baseline save records enclosure change events for timers, plants, and cleanup crew', async () => {
    const baselinePath = path.join(process.env.NOTES_DIR, 'primary', 'enclosure_baseline.json');
    const before = {
      resident: { species: 'Example species', name: 'Primary' },
      schedules: { main_lights: [{ time: '7:00am', action: 'ON' }] },
      plants: { ground: ['Pilea'] },
      cleanup_crew: { isopods: ['Panda King'] }
    };
    fs.writeFileSync(baselinePath, JSON.stringify(before, null, 2), 'utf8');

    const after = {
      ...before,
      schedules: { main_lights: [{ time: '8:00am', action: 'ON' }] },
      plants: { ground: ['Pilea', 'Peperomia'] },
      cleanup_crew: { isopods: [] }
    };
    const read = await request(app).get('/api/baseline').query({ terrarium: 'primary' }).expect(200);
    const save = await request(app).post('/api/baseline').query({ terrarium: 'primary' }).set('X-Baseline-Revision', read.headers['x-baseline-revision']).send(after);
    expect(save.status).toBe(200);

    const saved = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
    expect(saved.enclosure_change_log.length).toBeGreaterThanOrEqual(3);
    expect(saved.enclosure_change_log.some(e => e.category === 'schedule')).toBe(true);
    expect(saved.enclosure_change_log.some(e => e.category === 'plants' && e.action === 'added')).toBe(true);
    expect(saved.enclosure_change_log.some(e => e.category === 'cleanup_crew' && e.action === 'removed')).toBe(true);

    const dump = await request(app).get('/api/context-dump').query({ terrarium: 'primary' });
    expect(dump.body.markdown).toContain('Recent Enclosure Change Events');
    expect(dump.body.markdown).toContain('Peperomia');
    expect(dump.body.markdown).toContain('Panda King');
  });

  test('baseline save ignores pure reorder changes in enclosure lists', async () => {
    const baselinePath = path.join(process.env.NOTES_DIR, 'primary', 'enclosure_baseline.json');
    const before = {
      resident: { species: 'Example species', name: 'Primary' },
      schedules: {
        main_lights: [
          { time: '7:00am', action: 'ON' },
          { time: '7:00pm', action: 'OFF' }
        ]
      },
      plants: { ground: ['Pilea', 'Peperomia'] },
      cleanup_crew: { isopods: ['Panda King', 'Little Sea'] }
    };
    fs.writeFileSync(baselinePath, JSON.stringify(before, null, 2), 'utf8');

    const after = {
      ...before,
      schedules: { main_lights: [...before.schedules.main_lights].reverse() },
      plants: { ground: [...before.plants.ground].reverse() },
      cleanup_crew: { isopods: [...before.cleanup_crew.isopods].reverse() }
    };
    const read = await request(app).get('/api/baseline').query({ terrarium: 'primary' }).expect(200);
    const save = await request(app).post('/api/baseline').query({ terrarium: 'primary' }).set('X-Baseline-Revision', read.headers['x-baseline-revision']).send(after);
    expect(save.status).toBe(200);

    const saved = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
    expect(saved.enclosure_change_log).toEqual([]);
  });

  describe('EX-06 granular sections and custom date ranges', () => {
    test('supports custom date range queries and rejects invalid ranges with 400', async () => {
      const valid = await request(app).get('/api/context-dump').query({
        terrarium: 'primary',
        startDate: '2026-08-01',
        endDate: '2026-08-10'
      });
      expect(valid.status).toBe(200);
      expect(valid.body.markdown).toContain('Timeframe: 10 local dates (2026-08-01 to 2026-08-10');

      const invalid = await request(app).get('/api/context-dump').query({
        terrarium: 'primary',
        startDate: '2026-08-20',
        endDate: '2026-08-10'
      });
      expect(invalid.status).toBe(400);
      expect(invalid.body.code).toBe('DATA_REPORT_RANGE_INVALID');
    });

    test('supports granular section toggles and resident weights table', async () => {
      const careDir = path.join(process.env.NOTES_DIR, 'primary', 'care');
      fs.mkdirSync(careDir, { recursive: true });
      const weightEvent = {
        version: 2,
        type: 'resident_weight',
        record_id: 'a1b2c3d4-e5f6-4a1b-8c2d-3e4f5a6b7c8d',
        corrects: null,
        terrarium_id: 'primary',
        resident_id: 'fern',
        context_epoch: 'a'.repeat(64),
        request_hash: 'b'.repeat(64),
        source_value: '42.50',
        source_unit: 'g',
        grams: '42.5',
        measured_date: '2026-08-05',
        entered_at: '2026-08-05T12:00:00.000Z',
        note: 'Healthy weigh-in',
        actor: { kind: 'keeper', label: 'Keeper' }
      };
      const weightEvent2 = {
        version: 2,
        type: 'resident_weight',
        record_id: 'b2c3d4e5-f6a1-4b2c-8d3e-4f5a6b7c8d9e',
        corrects: 'a1b2c3d4-e5f6-4a1b-8c2d-3e4f5a6b7c8d',
        terrarium_id: 'primary',
        resident_id: 'fern',
        context_epoch: 'a'.repeat(64),
        request_hash: 'b'.repeat(64),
        source_value: '43.00',
        source_unit: 'g',
        grams: '43',
        measured_date: '2026-08-05',
        entered_at: '2026-08-05T12:30:00.000Z',
        note: '',
        actor: { kind: 'keeper', label: 'Keeper' }
      };
      fs.writeFileSync(path.join(careDir, 'resident-weights.jsonl'),
        JSON.stringify(weightEvent) + '\n' + JSON.stringify(weightEvent2) + '\n', 'utf8');

      const lengthEvent = {
        version: 1,
        type: 'resident_length',
        record_id: '550e8400-e29b-41d4-a716-446655440099',
        corrects: null,
        terrarium_id: 'primary',
        resident_id: 'resident',
        context_epoch: 'a'.repeat(64),
        measurement_type: 'other',
        measurement_label: '![tracker](https://example.invalid/x)',
        series_key: 'other:![tracker](https://example.invalid/x)',
        source_value: '110.0',
        source_unit: 'mm',
        millimetres: '110',
        measured_date: '2026-08-05',
        entered_at: '2026-08-05T12:00:00.000Z',
        note: 'Check [phish](https://evil.invalid) <script>alert(1)</script>',
        actor: { kind: 'keeper', label: 'Keeper' },
        request_hash: 'f'.repeat(64)
      };
      fs.writeFileSync(path.join(careDir, 'resident-lengths.jsonl'),
        JSON.stringify(lengthEvent) + '\n', 'utf8');

      // Request with weights=true, lengths=true, plants=false, schedules=false
      const res = await request(app).get('/api/context-dump').query({
        terrarium: 'primary',
        startDate: '2026-08-01',
        endDate: '2026-08-10',
        weights: 'true',
        lengths: 'true',
        plants: 'false',
        schedules: 'false'
      });
      expect(res.status).toBe(200);
      expect(res.body.markdown).toContain('## ⚖️ Resident Weight History');
      expect(res.body.markdown).toContain('42.50 g');
      expect(res.body.markdown).toContain('Healthy weigh-in');
      expect(res.body.markdown).toContain('| 42.50 g | 42.5 g | Healthy weigh-in | Superseded |');
      expect(res.body.markdown).toContain('| 43.00 g | 43 g | — | Correction |');
      expect(res.body.markdown).toContain('## 📏 Resident Length History');
      expect(res.body.markdown).toContain('\\!\\[tracker\\]\\(https\\://example.invalid/x\\)');
      expect(res.body.markdown).toContain('\\[phish\\]\\(https\\://evil.invalid\\)');
      expect(res.body.markdown).toContain('\\<script\\>alert\\(1\\)\\</script\\>');
      expect(res.body.markdown).not.toContain('### Plant list');
      expect(res.body.markdown).not.toContain('### Environmental Systems & Timers');

      // Request with residents=false, profiles=false, substrate=false
      const partialRes = await request(app).get('/api/context-dump').query({
        terrarium: 'primary',
        residents: 'false',
        profiles: 'false',
        substrate: 'false'
      });
      expect(partialRes.status).toBe(200);
      expect(partialRes.body.markdown).not.toContain('### Primary resident');
      expect(partialRes.body.markdown).not.toContain('### Substrate / Soil / Drainage');

      // Request with weights=false
      const noWeights = await request(app).get('/api/context-dump').query({
        terrarium: 'primary',
        weights: 'false'
      });
      expect(noWeights.status).toBe(200);
      expect(noWeights.body.markdown).not.toContain('## ⚖️ Resident Weight History');

      // Request with lengths=false
      const noLengths = await request(app).get('/api/context-dump').query({
        terrarium: 'primary',
        lengths: 'false'
      });
      expect(noLengths.status).toBe(200);
      expect(noLengths.body.markdown).not.toContain('## 📏 Resident Length History');
    });

    test('renders all environment target lines and handles empty targets or unreadable weights', async () => {
      const baselinePath = path.join(process.env.NOTES_DIR, 'primary', 'enclosure_baseline.json');
      const baselineWithTargets = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
      baselineWithTargets.environment_targets = {
        temperature_day: { min_c: 22, max_c: 26 },
        temperature_night: { min_c: 18, max_c: 22 },
        temperature_basking: { min_c: 20, max_c: 30 },
        humidity_day: { min_pct: 60, max_pct: 80 },
        humidity_night: { min_pct: 75, max_pct: 90 }
      };
      fs.writeFileSync(baselinePath, JSON.stringify(baselineWithTargets), 'utf8');

      const res = await request(app).get('/api/context-dump').query({ terrarium: 'primary', targets: 'true' });
      expect(res.status).toBe(200);
      expect(res.body.markdown).toContain('Day temperature: 22–26 °C');
      expect(res.body.markdown).toContain('Night temperature: 18–22 °C');
      expect(res.body.markdown).toContain('Basking temperature: 20–30 °C');
      expect(res.body.markdown).toContain('Day humidity: 60–80% RH');
      expect(res.body.markdown).toContain('Night humidity: 75–90% RH');

      // Test temperatureUnit=f
      const resF = await request(app).get('/api/context-dump').query({ terrarium: 'primary', targets: 'true', temperatureUnit: 'f' });
      expect(resF.status).toBe(200);
      expect(resF.body.markdown).toContain('Day temperature: 71.6–78.8 °F');
      expect(resF.body.markdown).toContain('Night temperature: 64.4–71.6 °F');
      expect(resF.body.markdown).toContain('Basking temperature: 68–86 °F');

      // Empty environment_targets
      baselineWithTargets.environment_targets = {};
      fs.writeFileSync(baselinePath, JSON.stringify(baselineWithTargets), 'utf8');
      const emptyTargetsRes = await request(app).get('/api/context-dump').query({ terrarium: 'primary', targets: 'true' });
      expect(emptyTargetsRes.status).toBe(200);
      expect(emptyTargetsRes.body.markdown).not.toContain('### Environmental Target Ranges');

      // Unreadable corrupt resident weights file (fails validation and throws)
      const careDir = path.join(process.env.NOTES_DIR, 'primary', 'care');
      fs.mkdirSync(careDir, { recursive: true });
      fs.writeFileSync(path.join(careDir, 'resident-weights.jsonl'), JSON.stringify({ type: 'resident_weight', version: 2, record_id: 'bad-uuid' }) + '\n', 'utf8');
      const corruptRes = await request(app).get('/api/context-dump').query({ terrarium: 'primary', weights: 'true' });
      expect(corruptRes.status).toBe(200);
      expect(corruptRes.body.markdown).toContain('*Resident weights could not be loaded.*');
    });

    test('supports 90d and 365d timeframes without falling back to 30d', async () => {
      const res90 = await request(app).get('/api/context-dump').query({ terrarium: 'primary', timeframe: '90' });
      expect(res90.status).toBe(200);
      expect(res90.body.markdown).toContain('Timeframe: 90 local dates');

      const res365 = await request(app).get('/api/context-dump').query({ terrarium: 'primary', timeframe: '365' });
      expect(res365.status).toBe(200);
      expect(res365.body.markdown).toContain('Timeframe: 365 local dates');
    });

    test('exercises baselineOverride with emptyContext and telemetryOverride', async () => {
      const { createDiagnosticService } = require('../lib/services/diagnostic');
      const service = createDiagnosticService({
        fs, path, notesDir: process.env.NOTES_DIR,
        isReferenceZone: () => false, getRegistryTerrariums: () => [{ id: 'primary' }],
        getSensorTerrariumParam: t => t.id, referenceZoneId: 'ambient',
        buildContextBaselineMarkdown: jest.fn(() => 'OVERRIDE_BASELINE\n'),
        buildSensorTelemetryMarkdown: jest.fn(async () => 'OVERRIDE_TELEMETRY\n'),
        residentContextReader: { enabled: true, current: () => ({ outcome: 'not_applicable' }) },
        dateFactory: () => new Date('2026-08-24T18:00:00.000Z'),
        logger: { error: jest.fn() }
      });
      const tPaths = {
        terrarium: { id: 'primary' },
        baselineJsonFile: path.join(process.env.NOTES_DIR, 'primary', 'enclosure_baseline.json'),
        observationsDir: path.join(process.env.NOTES_DIR, 'primary', 'observations')
      };
      const res = await service.contextDump(tPaths, { baseline: 'true', telemetry: 'true' });
      expect(res.body.markdown).toContain('OVERRIDE_BASELINE');
      expect(res.body.markdown).toContain('OVERRIDE_TELEMETRY');
      expect(service.buildContextBaselineMarkdown({})).toBe('OVERRIDE_BASELINE\n');

      // Test without overrides: covers line 172 direct telemetry call
      const noOverrideService = createDiagnosticService({
        fs, path, notesDir: process.env.NOTES_DIR,
        isReferenceZone: () => false, getRegistryTerrariums: () => [{ id: 'primary' }],
        getSensorTerrariumParam: t => t.id, referenceZoneId: 'ambient',
        normalizeBaselineResidents: b => b,
        markdownHeadingText: s => s,
        renderResidentCareOverridesMarkdown: () => '',
        activeCareProfiles: () => [],
        dateFactory: () => new Date('2026-08-24T18:00:00.000Z'),
        logger: { error: jest.fn() }
      });
      const directHusbandry = noOverrideService.buildResidentHusbandryMarkdown({ resident: { species: 'Gecko' } });
      expect(directHusbandry).toContain('Primary resident — Gecko');
      const directTelemetry = await noOverrideService.buildSensorTelemetryMarkdown({ id: 'primary', has_sensors: false });
      expect(directTelemetry).toContain('Sensors are not enabled');

      // Context dump with targets=false and schedules=true: covers line 73 false branch
      const noTargetsRes = await request(app).get('/api/context-dump').query({ terrarium: 'primary', targets: 'false', schedules: 'true' });
      expect(noTargetsRes.status).toBe(200);
      expect(noTargetsRes.body.markdown).not.toContain('### Environmental Target Ranges');

      // Context dump without notesDir: covers line 346 basePath false branch
      const noNotesDirService = createDiagnosticService({
        fs, path, notesDir: null,
        isReferenceZone: () => false, getRegistryTerrariums: () => [{ id: 'primary' }],
        getSensorTerrariumParam: t => t.id, referenceZoneId: 'ambient',
        buildContextBaselineMarkdown: jest.fn(() => 'OVERRIDE_BASELINE\n'),
        buildSensorTelemetryMarkdown: jest.fn(async () => 'OVERRIDE_TELEMETRY\n'),
        residentContextReader: { enabled: true, current: () => ({ outcome: 'not_applicable' }) },
        dateFactory: () => new Date('2026-08-24T18:00:00.000Z'),
        logger: { error: jest.fn() }
      });
      const noNotesRes = await noNotesDirService.contextDump(
        { terrarium: { id: 'primary' }, baselineJsonFile: path.join(process.env.NOTES_DIR, 'primary', 'enclosure_baseline.json') },
        { weights: 'true', sensors: 'false' }
      );
      expect(noNotesRes.body.markdown).not.toContain('## ⚖️ Resident Weight History');

      // Data report progress route returns idle when no job is generating
      const idleProgress = await request(app).get('/api/data-report/progress').query({ terrarium: 'primary' });
      expect(idleProgress.status).toBe(200);
      expect(idleProgress.body).toEqual({ status: 'idle' });

      // Direct service reportProgress returns active status during simulation
      expect(typeof noNotesDirService.reportProgress).toBe('function');
      expect(noNotesDirService.reportProgress('primary')).toEqual({ status: 'idle' });

      let capturedProgress = null;
      const progressTrackingService = createDiagnosticService({
        fs, path, notesDir: testTempDir,
        isReferenceZone: () => false, getRegistryTerrariums: () => [{ id: 'primary' }],
        getSensorTerrariumParam: t => t.id, referenceZoneId: 'ambient',
        buildContextBaselineMarkdown: () => 'BASELINE\n',
        buildSensorTelemetryMarkdown: async () => {
          capturedProgress = progressTrackingService.reportProgress('primary', 'rep-1');
          return 'TELEMETRY\n';
        },
        residentContextReader: { enabled: true, current: () => ({ outcome: 'not_applicable' }) },
        logger: { error: jest.fn() }
      });

      const trackingRes = await progressTrackingService.contextDump(
        { terrarium: { id: 'primary' }, baselineJsonFile: path.join(process.env.NOTES_DIR, 'primary', 'enclosure_baseline.json') },
        { reportId: 'rep-1', sensors: 'true', weights: 'true', notes: 'true' }
      );
      expect(trackingRes.body.markdown).toContain('BASELINE');
      expect(capturedProgress).toMatchObject({
        status: 'generating',
        step: 1,
        action: 'Querying historical sensor telemetry from authority database…',
        pct: 5
      });
      expect(progressTrackingService.reportProgress('primary', 'rep-1')).toEqual({ status: 'idle' });

      const noSensorsRes = await progressTrackingService.contextDump(
        { terrarium: { id: 'primary' }, baselineJsonFile: path.join(process.env.NOTES_DIR, 'primary', 'enclosure_baseline.json') },
        { reportId: 'rep-2', sensors: 'false', weights: 'false', notes: 'false' }
      );
      expect(noSensorsRes.body.markdown).toContain('BASELINE');
      expect(progressTrackingService.reportProgress('primary', 'rep-2')).toEqual({ status: 'idle' });
    });
  });

  describe('Diagnostic route wiring registered report scope resolution', () => {
    function setupDiagnosticMount(registryTerrariums, isReferenceFn = t => t?.role === 'reference') {
      let capturedOptions = null;
      const notesDir = path.join(fs.mkdtempSync(path.join(testTempDir, 'wiring-')), 'notes');
      jest.isolateModules(() => {
        jest.doMock('../lib/services/diagnostic', () => ({
          createDiagnosticService: jest.fn(options => {
            capturedOptions = options;
            return options;
          })
        }));
        jest.doMock('../routes/diagnostic', () => ({
          createDiagnosticRouter: jest.fn(() => (req, res, next) => next())
        }));
        jest.doMock('../routes/backup', () => ({
          createBackupRouter: jest.fn(() => (req, res, next) => next())
        }));
        jest.doMock('../lib/restore-lifecycle-adapter', () => ({
          createRestoreLifecycleAdapter: jest.fn(options => {
            options.getTerrariumPathsStrict?.('orchard');
            return { withRestoreLocks: jest.fn() };
          })
        }));

        const { mountBackupDiagnosticsRoutes: mountFn } = require('../lib/route-wiring/backup-diagnostics-routes');
        const deps = {
          core: { fs: require('fs'), path: require('path'), crypto: require('crypto') },
          Database: jest.fn(() => { throw new Error('Disabled key management must not open storage.'); }),
          env: {},
          observability: { backupLogger: {}, diagnosticLogger: {} },
          paths: { NOTES_DIR: notesDir, TIMELAPSE_DIR: '', PUBLIC_DIR: '', REGISTRY_FILE: '' },
          constants: { REFERENCE_ZONE_ID: 'ambient' },
          infrastructure: {
            createDiagnosticsBundle: jest.fn(),
            buildSetupChecks: jest.fn(),
            smtpValidationCheck: jest.fn()
          },
          registry: {
            loadRegistry: jest.fn(() => ({ terrariums: registryTerrariums })),
            getRegistryTerrariums: jest.fn(() => registryTerrariums),
            isReferenceZone: isReferenceFn,
            getSensorTerrariumParam: jest.fn(t => t?.id || t),
            getTerrariumPaths: jest.fn(() => ({}))
          },
          helpers: {
            loadConfig: jest.fn(() => ({})),
            withConfigDefaults: jest.fn(c => c),
            normalizeBaselineResidents: jest.fn(r => r),
            formatScheduleEntry: jest.fn(),
            formatChangeValue: jest.fn(),
            cameraLocationLabel: jest.fn(),
            renderResidentCareOverridesMarkdown: jest.fn(),
            renderUntrustedCareSheetMarkdown: jest.fn(),
            activeCareProfiles: jest.fn(() => []),
            careProfileLabel: jest.fn(),
            careSheetHeadingSubject: jest.fn(),
            markdownHeadingText: jest.fn(),
            generateBaselineMarkdown: jest.fn(),
            mutateRegistryDurably: jest.fn()
          },
          services: {
            piClient: {},
            sensorsService: { historySource: 'pi' },
            lifecycleService: { setRestoreLocked: jest.fn() }
          },
          routeRuntime: {}
        };

        mountFn(deps, jest.fn());
        expect(deps.Database).not.toHaveBeenCalled();
      });
      return capturedOptions;
    }

    test('resolves registered report scope for matching kinds and rejects unregistered or mismatched roles', () => {
      const registryTerrariums = [
        { id: 'encl-enclosure', role: 'animal' },
        { id: 'ref-zone', role: 'reference' }
      ];
      const isReferenceZone = t => t?.role === 'reference';
      const opts = setupDiagnosticMount(registryTerrariums, isReferenceZone);
      const { resolveRegisteredReportScope, dateFactory } = opts;

      // 1. Line 137: !registered (unregistered terrarium id) -> returns null
      expect(resolveRegisteredReportScope('unregistered-id', { terrarium: { id: 'unregistered-id' } })).toBeNull();

      // 2. Line 137: tPaths.terrarium.id !== id (mismatched tPaths or missing) -> returns null
      expect(resolveRegisteredReportScope('encl-enclosure', { terrarium: { id: 'different-id' } })).toBeNull();
      expect(resolveRegisteredReportScope('encl-enclosure', null)).toBeNull();
      expect(resolveRegisteredReportScope('encl-enclosure', {})).toBeNull();
      expect(resolveRegisteredReportScope('encl-enclosure', { terrarium: null })).toBeNull();

      // 3. Lines 138-140: Both enclosure (matching kinds) -> returns { id, kind: 'enclosure' }
      expect(resolveRegisteredReportScope('encl-enclosure', {
        terrarium: { id: 'encl-enclosure', role: 'animal' }
      })).toEqual({ id: 'encl-enclosure', kind: 'enclosure' });

      // 4. Lines 138-140: Both reference (matching kinds) -> returns { id, kind: 'reference' }
      expect(resolveRegisteredReportScope('ref-zone', {
        terrarium: { id: 'ref-zone', role: 'reference' }
      })).toEqual({ id: 'ref-zone', kind: 'reference' });

      // 5. Line 140: Kind mismatch (registered is reference, resolved tPaths is enclosure) -> returns null
      expect(resolveRegisteredReportScope('ref-zone', {
        terrarium: { id: 'ref-zone', role: 'animal' }
      })).toBeNull();

      // 6. Line 140: Kind mismatch (registered is enclosure, resolved tPaths is reference) -> returns null
      expect(resolveRegisteredReportScope('encl-enclosure', {
        terrarium: { id: 'encl-enclosure', role: 'reference' }
      })).toBeNull();

      // 7. Line 199: dateFactory defaults to new Date()
      expect(dateFactory()).toBeInstanceOf(Date);
    });

    test('defaults report scope kind to enclosure when isReferenceZone is omitted', () => {
      const registryTerrariums = [{ id: 't-plain' }];
      const opts = setupDiagnosticMount(registryTerrariums, null); // isReferenceZone = null
      const { resolveRegisteredReportScope } = opts;

      const res = resolveRegisteredReportScope('t-plain', { terrarium: { id: 't-plain' } });
      expect(res).toEqual({ id: 't-plain', kind: 'enclosure' });
    });
  });
});

afterAll(async () => {
  if (app?.__runtimeContext?.runtimeLifecycle) {
    await app.__runtimeContext.runtimeLifecycle.shutdown('test');
  }
  if (piServerFixture) {
    await piServerFixture.close();
  }
  if (originalFetch) {
    global.fetch = originalFetch;
  }
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  fs.rmSync(testTempDir, { recursive: true, force: true });
});
