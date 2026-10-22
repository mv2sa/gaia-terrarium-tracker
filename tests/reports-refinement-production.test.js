'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createDiagnosticService } = require('../lib/services/diagnostic');
const { createSensorsService } = require('../lib/services/sensors');
const { createTrendWindowResolver } = require('../lib/trend-window');
const { validateReport } = require('../lib/report-response-validation');
const { createReportLatestStore } = require('../lib/report-latest-store');
const {
  formatValueDisplay,
  resolveEventValue,
  attachDisplayMetadata,
  reportNumber,
  formatTemperature,
  formatHumidity,
  reportDuration
} = require('../lib/report-presentation');

const AS_OF = '2026-10-12T12:00:00.000Z';

function makeFixturePaths(root, terrarium = { id: 'enclosure-main', name: 'Main Habitat', has_sensors: true }) {
  const dir = path.join(root, terrarium.id);
  fs.mkdirSync(dir, { recursive: true });
  return {
    notesDir: dir,
    observationsDir: path.join(dir, 'observations'),
    baselineJsonFile: path.join(dir, 'enclosure_baseline.json'),
    terrarium
  };
}

function buildCanonicalPages(startIso, endIso, options = {}) {
  const startMs = Date.parse(startIso);
  const endMs = Date.parse(endIso);
  const stepMs = options.stepMs || 3600000;
  const calibId = options.calibrationRevisionId || 'cal-rev-1';
  const producerId = options.producerId || 'prod-1';
  const rows = [];
  let rowid = 1;

  for (let t = startMs; t < endMs; t += stepMs) {
    const ts = new Date(t).toISOString();
    // Temperature event
    rows.push({
      rowid: rowid++,
      event_type: 'reading',
      observed_at_utc: ts,
      label: options.label || 'Upper',
      raw_unit: 'C',
      calibrated_value: options.tempValue !== undefined ? options.tempValue : 24.0,
      calibrated_unit: 'C',
      producer_id: producerId,
      calibration_revision_id: calibId
    });
    // Humidity event
    rows.push({
      rowid: rowid++,
      event_type: 'reading',
      observed_at_utc: ts,
      label: options.label || 'Upper',
      raw_unit: '%',
      calibrated_value: options.humidityValue !== undefined ? options.humidityValue : 65.0,
      calibrated_unit: '%',
      producer_id: producerId,
      calibration_revision_id: calibId
    });
  }
  return rows;
}

function makeSensorsService({ canonicalPageReader, rootDir }) {
  const trendWindowResolver = createTrendWindowResolver({ timezone: 'Etc/UTC' });
  return createSensorsService({
    selectedSource: 'server',
    canonicalPageReader,
    logicalSeriesResolver: {
      resolveDescriptor: (labelOrObj, opts = {}) => {
        const isObj = labelOrObj && typeof labelOrObj === 'object';
        const label = isObj ? (labelOrObj.recordedLabel || labelOrObj.label || 'Upper') : labelOrObj;
        const tid = isObj ? labelOrObj.terrariumId : opts.terrariumId;
        return {
          series_id: `${tid || 't'}-${String(label).toLowerCase()}`,
          name: `${label} Sensor`,
          purpose: label === 'Upper' ? 'Basking' : 'Ambient',
          recorded_label: String(label),
          metadata_status: 'resolved'
        };
      }
    },
    trendWindowResolver,
    path,
    fs,
    notesDir: rootDir || '/tmp',
    terrariumIdPattern: /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/
  });
}

function makeDiagnosticService(options) {
  return createDiagnosticService({
    formatScheduleEntry: entry => entry?.time || JSON.stringify(entry),
    formatChangeValue: entry => entry?.action || String(entry || ''),
    cameraLocationLabel: () => 'Unavailable',
    renderResidentCareOverridesMarkdown: () => '',
    renderUntrustedCareSheetMarkdown: () => '',
    activeCareProfiles: () => [],
    careProfileLabel: profile => profile?.name || 'Care profile',
    careSheetHeadingSubject: () => 'Resident',
    markdownHeadingText: value => String(value || ''),
    normalizeBaselineResidents: value => value,
    ...options
  });
}

describe('reports-refinement-production integration', () => {
  let root;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'reports-prod-test-'));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  describe('Real public factory -> real SensorsService -> synthetic canonical page reader -> DTO -> MD', () => {
    test('end-to-end pipeline produces valid DTO with continuous lineage, single acquisition, and MD parity', async () => {
      const tPaths = makeFixturePaths(root);

      const baseline = {
        environment_targets: {
          temperature_day: { min_c: 22.22, max_c: 26.67 },
          humidity_day: { min_pct: 60, max_pct: 80 }
        },
        schedules: {
          main_lights: [{ start_time: '08:00', end_time: '20:00' }]
        },
        enclosure_change_log: [
          {
            timestamp: '2026-10-06T10:00:00.000Z',
            category: 'schedule',
            field: 'schedules.main_lights',
            action: 'changed',
            summary: 'Updated lighting hours',
            old_value: [{ start_time: '07:00', end_time: '19:00' }],
            old_value_state: 'recorded',
            new_value: [{ start_time: '08:00', end_time: '20:00' }],
            new_value_state: 'recorded'
          },
          {
            timestamp: '2026-10-07T14:30:00.000Z',
            category: 'schedule',
            field: 'schedules.fogger[0].duration_minutes',
            action: 'changed',
            summary: 'Adjusted fogger duration',
            old_value: 60,
            old_value_state: 'recorded',
            new_value: 120,
            new_value_state: 'recorded'
          },
          {
            timestamp: '2026-10-08T10:00:00.000Z',
            category: 'plants',
            field: 'plants.ground',
            action: 'added',
            summary: 'Added ground plant',
            old_value: null,
            old_value_state: 'unset',
            new_value: 'Moss',
            new_value_state: 'recorded'
          },
          // Event OUTSIDE period (should not leak into structured MD)
          {
            timestamp: '2026-09-01T12:00:00.000Z',
            category: 'hardware',
            field: 'enclosure.dimensions',
            action: 'changed',
            summary: 'OUTSIDE_SELECTED_PERIOD_EVENT',
            old_value: 'old-dim',
            new_value: 'new-dim'
          }
        ],
        resident: { id: 'resident-main', name: 'Draco', species: 'Bearded Dragon' },
        residents: [{ id: 'resident-main', name: 'Draco', species: 'Bearded Dragon', active: true }]
      };
      fs.writeFileSync(tPaths.baselineJsonFile, JSON.stringify(baseline));

      const enclosureRows = buildCanonicalPages('2026-10-05T00:00:00.000Z', AS_OF, { label: 'Upper', tempValue: 25.0, humidityValue: 65.0 });
      const ambientRows = buildCanonicalPages('2026-10-05T00:00:00.000Z', AS_OF, { label: 'Room', tempValue: 20.0, humidityValue: 45.0 });

      let enclosureReadCount = 0;
      let ambientReadCount = 0;

      const pageReader = jest.fn(async ({ terrariumId }) => {
        if (terrariumId === 'enclosure-main') {
          enclosureReadCount++;
          return { rows: enclosureRows, nextCursor: null };
        }
        if (terrariumId === 'ambient') {
          ambientReadCount++;
          return { rows: ambientRows, nextCursor: null };
        }
        return { rows: [], nextCursor: null };
      });

      const sensorsService = makeSensorsService({ canonicalPageReader: pageReader, rootDir: root });

      const registryTerrariums = [
        { id: 'enclosure-main', name: 'Main Habitat', has_sensors: true },
        { id: 'ambient', name: 'Room Reference', role: 'reference', has_sensors: true }
      ];

      const logger = { error: jest.fn((msg, err) => console.error('LOGGER ERROR 1:', msg, err)) };
      const service = makeDiagnosticService({
        fs,
        path,
        notesDir: root,
        sensorsService,
        dateFactory: () => new Date(AS_OF),
        isReferenceZone: t => t?.role === 'reference' || t?.id === 'ambient',
        getRegistryTerrariums: () => registryTerrariums,
        loadRegistry: () => ({ terrariums: registryTerrariums }),
        referenceZoneId: 'ambient',
        getSensorTerrariumParam: t => t.id,
        logger
      });

      const query = { timeframe: '7', reportId: 'real-pipeline-test', temperatureUnit: 'f' };
      const report = await service.buildReport(tPaths, query);
      if (report.status === 500) {
        console.error('REPORT 500 ERROR:', report);
      }

      // Verify contract version and scope
      expect(report.body.contract_version).toBe('keeper-report-v1');
      expect(report.body.scope).toEqual({ id: 'enclosure-main', name: 'Main Habitat', kind: 'enclosure' });
      expect(report.body.temperature_unit).toBe('f');
      expect(report.body.sections).toHaveLength(11);

      // Verify ONE acquisition per source
      expect(enclosureReadCount).toBe(1);
      expect(ambientReadCount).toBe(1);

      // Verify climate comparisons DTO
      expect(report.body.changes).toBeDefined();
      const climate = report.body.changes.climate;
      expect(['available', 'partial']).toContain(climate.status);
      expect(climate.comparisons.length).toBeGreaterThan(0);
      const tempComp = climate.comparisons.find(c => c.metric === 'temp_c');
      expect(tempComp).toBeDefined();
      expect(tempComp.status).toBe('available');
      expect(tempComp.continuity).toBe('continuous');
      expect(tempComp.from).toBeDefined();
      expect(tempComp.to).toBeDefined();
      expect(tempComp.from.value).toBe(25);
      expect(tempComp.to.value).toBe(25);
      expect(tempComp.delta).toBe(0);

      // Verify reference comparisons DTO
      const ref = report.body.changes.reference;
      if (ref.status !== 'available') {
        console.error('REF STATUS REASON:', ref.reason, ref.comparisons);
      }
      expect(ref.status).toBe('available');
      expect(ref.source_id).toBe('ambient');
      expect(ref.source_name).toBe('Room Reference');
      expect(ref.comparisons.length).toBeGreaterThan(0);

      // Verify configuration changes DTO and display metadata
      const config = report.body.changes.configuration;
      expect(config.status).toBe('available');
      const targetMinEvent = config.events.find(e => e.field === 'schedules.fogger[0].duration_minutes');
      expect(targetMinEvent).toBeDefined();
      expect(targetMinEvent.old_display).toBe('1 h');
      expect(targetMinEvent.new_display).toBe('2 h');

      // The save boundary must accept the real producer, not just a hand-written DTO.
      expect(validateReport(report.body, report.body.scope)).toBe(report.body);
      const latestStore = createReportLatestStore({ fs, path, notesDir: root,
        dateFactory: () => new Date(AS_OF) });
      latestStore.publish(report.body.scope, report.body);
      const restored = latestStore.read(report.body.scope);
      expect(restored.report).toEqual(report.body);
      expect(restored.report.markdown).toBe(report.body.markdown);

      // Verify Markdown parity
      expect(report.body.markdown).toContain('## 🔄 Environmental & Configuration Changes');
      expect(report.body.markdown).toContain('### Sensor Climate Comparisons');
      expect(report.body.markdown).toContain('### Room Reference (Ambient) Comparisons');
      expect(report.body.markdown).toContain('### Configuration & Baseline Changes');
      expect(report.body.markdown).toContain('1 h → 2 h');
      expect(report.body.markdown).toContain('Changed schedules.fogger');

      // Verify structured MD does NOT leak outside-period events
      expect(report.body.markdown).not.toContain('OUTSIDE_SELECTED_PERIOD_EVENT');

      // Verify no secrets or raw lineage serialized in response
      const serialized = JSON.stringify(report.body);
      expect(serialized).not.toContain('prod-1');
      expect(serialized).not.toContain('cal-rev-1');
      expect(serialized).not.toContain('_lineage');
      expect(serialized).not.toContain('"rows"');
      expect(serialized).not.toContain(root);
    });

    test('detects series_changed when calibration revision id changes across dates', async () => {
      const tPaths = makeFixturePaths(root);
      fs.writeFileSync(tPaths.baselineJsonFile, JSON.stringify({}));

      // Start with cal-rev-1, end with cal-rev-2
      const firstPartRows = buildCanonicalPages('2026-10-05T00:00:00.000Z', '2026-10-08T00:00:00.000Z', { calibrationRevisionId: 'cal-rev-1' });
      const secondPartRows = buildCanonicalPages('2026-10-08T00:00:00.000Z', AS_OF, { calibrationRevisionId: 'cal-rev-2' });
      const combinedRows = [...firstPartRows, ...secondPartRows];

      const pageReader = jest.fn(async ({ terrariumId }) => {
        if (terrariumId === 'ambient') return { rows: [], nextCursor: null };
        return { rows: combinedRows, nextCursor: null };
      });
      const sensorsService = makeSensorsService({ canonicalPageReader: pageReader, rootDir: root });

      const service = makeDiagnosticService({
        fs, path, notesDir: root, sensorsService, dateFactory: () => new Date(AS_OF),
        isReferenceZone: () => false, getRegistryTerrariums: () => [{ id: 'enclosure-main' }],
        referenceZoneId: 'ambient', getSensorTerrariumParam: t => t.id, logger: { error: jest.fn() }
      });

      const report = await service.buildReport(tPaths, { timeframe: '7' });
      const climate = report.body.changes.climate;
      expect(climate.status).toBe('unavailable');
      const tempComp = climate.comparisons.find(c => c.metric === 'temp_c');
      expect(tempComp.continuity).toBe('series_changed');
      expect(tempComp.status).toBe('unavailable');
      expect(tempComp.delta).toBeNull();
      // from and to endpoints are still retained and rendered in MD
      expect(tempComp.from).toBeDefined();
      expect(tempComp.to).toBeDefined();
      expect(report.body.markdown).toContain('Unavailable (series_changed');
    });
  });

  describe('Ambient reference source outcomes and registration', () => {
    test('returns unavailable when loadRegistry fails with EACCES', async () => {
      const tPaths = makeFixturePaths(root);
      fs.writeFileSync(tPaths.baselineJsonFile, JSON.stringify({}));

      const failingLoadRegistry = jest.fn(() => {
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      });

      const service = makeDiagnosticService({
        fs, path, notesDir: root, dateFactory: () => new Date(AS_OF),
        isReferenceZone: t => t?.role === 'reference',
        getRegistryTerrariums: () => [],
        loadRegistry: failingLoadRegistry,
        referenceZoneId: 'ambient',
        getSensorTerrariumParam: t => t.id,
        logger: { error: jest.fn() }
      });

      const report = await service.buildReport(tPaths, { timeframe: '7' });
      expect(report.body.changes.reference.status).toBe('unavailable');
    });

    test('returns unavailable with no_rows when ambient source yields zero rows', async () => {
      const tPaths = makeFixturePaths(root);
      fs.writeFileSync(tPaths.baselineJsonFile, JSON.stringify({}));

      const registryTerrariums = [
        { id: 'enclosure-main', name: 'Main Habitat' },
        { id: 'ambient', name: 'Room Reference', role: 'reference' }
      ];

      const pageReader = jest.fn(async ({ terrariumId }) => {
        if (terrariumId === 'ambient') return { rows: [], nextCursor: null };
        return { rows: buildCanonicalPages('2026-10-05T00:00:00.000Z', AS_OF), nextCursor: null };
      });

      const sensorsService = makeSensorsService({ canonicalPageReader: pageReader, rootDir: root });

      const service = makeDiagnosticService({
        fs, path, notesDir: root, sensorsService, dateFactory: () => new Date(AS_OF),
        isReferenceZone: t => t?.role === 'reference',
        getRegistryTerrariums: () => registryTerrariums,
        loadRegistry: () => ({ terrariums: registryTerrariums }),
        referenceZoneId: 'ambient',
        getSensorTerrariumParam: t => t.id,
        logger: { error: jest.fn() }
      });

      const report = await service.buildReport(tPaths, { timeframe: '7' });
      expect(report.body.changes.reference.status).toBe('unavailable');
      expect(report.body.changes.reference.reason).toBe('no_rows');
    });

    test('trusted demo scope never accesses real registry or Pi and reports not_measured', async () => {
      const tPaths = makeFixturePaths(root);
      tPaths.demo = true;
      fs.writeFileSync(tPaths.baselineJsonFile, JSON.stringify({}));

      const loadRegistry = jest.fn(() => ({ terrariums: [{ id: 'ambient', name: 'REAL SECRET ROOM', role: 'reference' }] }));
      const piClient = { getJson: jest.fn() };

      const service = makeDiagnosticService({
        fs, path, notesDir: root, dateFactory: () => new Date(AS_OF),
        isReferenceZone: t => t?.role === 'reference',
        getRegistryTerrariums: loadRegistry,
        loadRegistry,
        referenceZoneId: 'ambient',
        piClient,
        getSensorTerrariumParam: t => t.id,
        logger: { error: jest.fn() }
      });

      const report = await service.buildReport(tPaths, { timeframe: '7' });
      expect(loadRegistry).not.toHaveBeenCalled();
      expect(piClient.getJson).not.toHaveBeenCalled();
      expect(report.body.changes.reference.status).toBe('not_measured');
      expect(report.body.changes.reference.reason).toBe('not_configured');
      expect(JSON.stringify(report.body)).not.toContain('REAL SECRET ROOM');
    });
  });

  describe('State + Availability before hints', () => {
    test('suppresses raw secrets and contradictory hints for withheld/unavailable/contradictory events', () => {
      const events = [
        {
          field: 'secrets.api_key',
          old_value: 'RAW_SECRET_LEAK',
          old_value_state: 'withheld',
          old_value_available: false,
          old_display: 'DO_NOT_DISPLAY'
        },
        {
          field: 'schedules.light',
          old_value: 'SECRET_OLD',
          old_value_state: 'recorded',
          old_value_available: false, // contradictory: recorded with available=false
          old_display: 'DO_NOT_DISPLAY'
        },
        {
          field: 'schedules.mist_king',
          old_value: null,
          old_value_state: 'unset',
          old_value_available: true,
          old_display: 'DO_NOT_DISPLAY'
        }
      ];

      attachDisplayMetadata(events);
      expect(events[0].old_value).toBeNull();
      expect(events[0].old_value_available).toBe(false);
      expect(events[0].old_display).toBe('[withheld]');

      expect(events[1].old_value).toBeNull();
      expect(events[1].old_value_available).toBe(false);
      expect(events[1].old_display).toBe('[unavailable]');

      expect(events[2].old_value).toBeNull();
      expect(events[2].old_value_available).toBe(true);
      expect(events[2].old_display).toBe('(unset)');
    });
  });

  describe('Units by validated logical schema', () => {
    test('formats counts first, duration units by schema, and explicit physical temps only for *_c', () => {
      expect(formatValueDisplay({ value: 60, field: 'schedules.fogger[0].duration_minutes' })).toBe('1 h');
      expect(formatValueDisplay({ value: 120, field: 'schedules.fogger[0].duration_minutes' })).toBe('2 h');
      expect(formatValueDisplay({ value: 2, field: 'enclosure.temperature_sensor_count', temperatureUnit: 'f' })).toBe('2');
      expect(formatValueDisplay({ value: 'Hot Spot', field: 'enclosure.temp_name' })).toBe('Hot Spot');
      expect(formatValueDisplay({ value: 22.22, field: 'environment_targets.temperature_day.min_c', temperatureUnit: 'f' })).toBe('72 °F');
      expect(formatValueDisplay({ value: 22.22, field: 'environment_targets.temperature_day.min_c', temperatureUnit: 'c' })).toBe('22.2 °C');
      expect(formatValueDisplay({ value: 80, field: 'environment_targets.humidity_day.max_pct' })).toBe('80% RH');
    });
  });

  describe('Numeric + Escaping in structured paths', () => {
    test('protects inequalities in table cells without stripping them as HTML tags', () => {
      const { safeTableCell } = require('../lib/report-changes-markdown');
      expect(safeTableCell('<80% RH')).toBe('&lt;80% RH');
      expect(safeTableCell('>80% RH')).toBe('&gt;80% RH');
      expect(safeTableCell('+<0.1')).toBe('+&lt;0.1');
      expect(safeTableCell('<100%')).toBe('&lt;100%');
    });

    test('converts temperatures and durations cleanly for coverage and targets', () => {
      expect(formatTemperature(22.22, 'f')).toBe('72 °F');
      expect(formatTemperature(24.04, 'c')).toBe('24 °C');
      expect(reportNumber(99.98, { thresholds: [0, 100] })).toBe('<100');
      expect(reportNumber(79.96, { thresholds: [80] })).toBe('<80');
      expect(reportDuration(1)).toBe('<1 min');
    });
  });

  describe('Progress genuine boundaries', () => {
    test('progress during caretaker notes read reports records stage with initial units not 11/11', async () => {
      const tPaths = makeFixturePaths(root);
      fs.writeFileSync(tPaths.baselineJsonFile, JSON.stringify({}));
      fs.mkdirSync(tPaths.observationsDir, { recursive: true });

      let progressAtFirstNoteRead = null;

      // Add a note file
      fs.writeFileSync(
        path.join(tPaths.observationsDir, '2026-10-10-observations.jsonl'),
        JSON.stringify({ type: 'caretaker_note', timestamp: '2026-10-10T10:00:00Z', note: 'test note' }) + '\n'
      );

      const service = makeDiagnosticService({
        fs, path, notesDir: root, dateFactory: () => new Date(AS_OF),
        isReferenceZone: () => false, getRegistryTerrariums: () => [{ id: 'enclosure-main' }],
        referenceZoneId: 'ambient', getSensorTerrariumParam: t => t.id, logger: { error: jest.fn() }
      });

      // Spy on readdirSync to capture progress during note reading
      const origReaddir = fs.readdirSync;
      jest.spyOn(fs, 'readdirSync').mockImplementation((dir, opts) => {
        if (typeof dir === 'string' && dir.includes('observations')) {
          progressAtFirstNoteRead = service.reportProgressExact('enclosure-main', 'prog-test-id');
        }
        return origReaddir(dir, opts);
      });

      await service.buildReport(tPaths, { timeframe: '7', reportId: 'prog-test-id', sensors: 'false' });

      expect(progressAtFirstNoteRead).toBeDefined();
      expect(progressAtFirstNoteRead.status).toBe('generating');
      expect(progressAtFirstNoteRead.stage).toBe('assembly');
      expect(progressAtFirstNoteRead.pct).toBe(49);
      // Crucial: completed_units at first note read reflects assembly tasks completed before notes (changes, weights, lengths = 3/6)
      expect(progressAtFirstNoteRead.completed_units).toBe(3);
      expect(progressAtFirstNoteRead.total_units).toBe(6);

      // Cleaned up to idle at finish
      expect(service.reportProgressExact('enclosure-main', 'prog-test-id')).toEqual({ status: 'idle' });
      fs.readdirSync.mockRestore();
    });
  });
});
