'use strict';

const fs = require('fs');
const path = require('path');
const { makePaths } = require('./report-service-fixture');
const { createReportLatestStore } = require('../../lib/report-latest-store');
const { createDiagnosticService } = require('../../lib/services/diagnostic');
const { validReport } = require('../report-latest-fixture');
const { validateLatestRecord } = require('../../lib/report-response-validation');
const { encodeReportArtifact } = require('../../lib/report-artifact-codec');
const { DEFAULT_TERRARIUM_ID } = require('./report-liveness-v10');

function makeDenseBaseline(root, terrariumId = DEFAULT_TERRARIUM_ID, options = {}) {
  const paths = makePaths(root, { id: terrariumId, name: 'Synthetic Baseline Enclosure', has_sensors: true, has_camera: false });
  fs.mkdirSync(paths.observationsDir, { recursive: true });
  const dense = options.dense === true || typeof options === 'number';
  const fanCyclesPerDay = typeof options === 'number' ? options : (options.fanCycles || 8);
  const schedules = {
    main_lights: [{ id: 'day-cycle', label: 'Day cycle', start_time: '08:00', end_time: '20:00', action: 'ON' }]
  };
  if (dense) {
    const fan = Array.from({ length: fanCyclesPerDay }, (_, i) => {
      const h = Math.floor((i * 24) / fanCyclesPerDay);
      return {
        id: `fan-${i}`,
        label: `Ventilation Fan ${i}`,
        start_time: `${h < 10 ? '0' + h : h}:00`,
        duration_minutes: 10,
        action: 'ON'
      };
    });
    schedules.uvb_lights = { bulb: 'Arcadia 6% T5', last_changed_date: '2026-06-01', timer: [{ id: 'uvb-tube', label: 'UVB Tube', start_time: '09:00', end_time: '17:00', action: 'ON' }] };
    schedules.fogger = [{ id: 'fog-dawn', label: 'Dawn Fog', start_time: '07:00', duration_minutes: 30, action: 'ON' }];
    schedules.mist_king = [{ id: 'mist-morning', label: 'Morning Mist', start_time: '08:30', duration_minutes: 2, action: 'ON' }];
    schedules.ventilation = { timer: fan };
  }
  const baseline = {
    environment_targets: {
      temperature_day: { min_c: 22, max_c: 26 },
      temperature_night: { min_c: 19, max_c: 23 },
      humidity_day: { min_pct: 50, max_pct: 75 },
      humidity_night: { min_pct: 55, max_pct: 80 }
    },
    schedules,
    residents: []
  };
  fs.writeFileSync(paths.baselineJsonFile, JSON.stringify(baseline, null, 2));
  return paths;
}

function generate4ProbeHourlyRows(days, asOfMs) {
  const rows = [];
  const startMs = asOfMs - days * 24 * 3600 * 1000;
  const stepMs = 60 * 60 * 1000;
  for (let ms = startMs; ms < asOfMs; ms += stepMs) {
    const ts = new Date(ms).toISOString();
    const hour = new Date(ms).getUTCHours();
    const isDay = hour >= 8 && hour < 20;
    rows.push({
      timestamp: ts,
      readings: {
        'probe-warm': { temp_c: isDay ? 28.5 : 23.0, humidity_pct: isDay ? 52.0 : 65.0 },
        'probe-cool': { temp_c: isDay ? 24.0 : 21.0, humidity_pct: isDay ? 62.0 : 75.0 },
        'probe-basking': { temp_c: isDay ? 33.5 : 23.0, humidity_pct: isDay ? 42.0 : 60.0 },
        'probe-ambient': { temp_c: 21.5, humidity_pct: 50.0 }
      }
    });
  }
  return rows;
}

async function seedLargePriorCompressedSlot(notesDir, scope, options = {}) {
  const encDir = path.join(notesDir, scope.id);
  const reportsDir = path.join(encDir, '.keeper-reports');
  fs.mkdirSync(reportsDir, { recursive: true, mode: 0o700 });
  const latestFile = path.join(reportsDir, 'latest.json');

  if (options.large) {
    const asOfMs = options.asOfMs || Date.parse('2026-10-18T12:00:00.000Z');
    const fanCyclesPerDay = 12;
    const fan = Array.from({ length: fanCyclesPerDay }, (_, i) => {
      const h = Math.floor((i * 24) / fanCyclesPerDay);
      return {
        id: `fan-${i}`,
        label: `Ventilation Fan ${i}`,
        start_time: `${h < 10 ? '0' + h : h}:00`,
        duration_minutes: 10,
        action: 'ON'
      };
    });
    const paths = {
      notesDir: encDir,
      observationsDir: path.join(encDir, 'observations'),
      baselineJsonFile: path.join(encDir, 'enclosure_baseline.json'),
      terrarium: { id: scope.id, name: 'Dense Schedule Habitat', has_sensors: true }
    };
    fs.mkdirSync(paths.observationsDir, { recursive: true, mode: 0o700 });
    const baseline = {
      resident: { id: 'test-gecko', name: 'Test Gecko' },
      residents: [{ id: 'test-gecko', name: 'Test Gecko' }],
      schedules: {
        main_lights: [{ id: 'daylight', label: 'Daylight', start_time: '08:00', end_time: '20:00', action: 'ON' }],
        uvb_lights: { bulb: 'Arcadia 6% T5', last_changed_date: '2026-06-01', timer: [{ id: 'uvb-tube', label: 'UVB Tube', start_time: '09:00', end_time: '17:00', action: 'ON' }] },
        fogger: [{ id: 'fog-dawn', label: 'Dawn Fog', start_time: '07:00', duration_minutes: 30, action: 'ON' }],
        mist_king: [{ id: 'mist-morning', label: 'Morning Mist', start_time: '08:30', duration_minutes: 2, action: 'ON' }],
        ventilation: { timer: fan }
      }
    };
    fs.writeFileSync(paths.baselineJsonFile, JSON.stringify(baseline, null, 2));

    const probeSeries = [
      { series_id: 'probe-warm', name: 'Warm Side', recorded_label: 'Warm', metadata_status: 'resolved' },
      { series_id: 'probe-cool', name: 'Cool Side', recorded_label: 'Cool', metadata_status: 'resolved' },
      { series_id: 'probe-basking', name: 'Basking Zone', recorded_label: 'Basking', metadata_status: 'resolved' },
      { series_id: 'probe-ambient', name: 'Ambient Reference', recorded_label: 'Ambient', metadata_status: 'resolved' }
    ];
    const rows366 = generate4ProbeHourlyRows(366, asOfMs);

    const store = createReportLatestStore({ fs, path, notesDir });
    const sensorsService = {
      trendWindowResolver: { getTimezone: () => 'Etc/UTC' },
      fetchLatest: async () => ({
        contract_version: 'sensor-telemetry-v2',
        timestamp: new Date(asOfMs).toISOString(),
        probe_series: probeSeries,
        readings: { 'probe-warm': { temp_c: 24, humidity_pct: 63 } },
        computed: {}
      }),
      loadSensorHistoryWindow: async () => ({
        source: 'test-authority',
        diagnostics: [],
        terrariumHistory: {
          contract_version: 'sensor-telemetry-v2',
          probe_series: probeSeries,
          source_exclusion_provenance: [{ reason: 'annual_cal', scope: { type: 'report' }, count: 12, source_stage: 'annual_loader' }],
          rows: rows366
        }
      })
    };

    const service = createDiagnosticService({
      fs,
      path,
      notesDir,
      sensorsService,
      reportLatestStore: store,
      dateFactory: () => new Date(asOfMs),
      isReferenceZone: t => t?.role === 'reference',
      getRegistryTerrariums: () => [paths.terrarium],
      getSensorTerrariumParam: t => t.id,
      referenceZoneId: null,
      logger: { error: () => {}, info: () => {}, warn: () => {} },
      formatScheduleEntry: entry => entry.time || '',
      formatChangeValue: entry => entry.action || '',
      cameraLocationLabel: () => 'Unavailable',
      renderResidentCareOverridesMarkdown: () => '',
      renderUntrustedCareSheetMarkdown: () => '',
      activeCareProfiles: () => [],
      careProfileLabel: p => p.name || 'Care profile',
      careSheetHeadingSubject: () => 'Resident',
      markdownHeadingText: v => String(v || ''),
      normalizeBaselineResidents: v => v,
      resolveRegisteredReportScope: id => ({ id, kind: 'enclosure' })
    });

    const result = await service.generateLatestReport(paths, {
      startDate: '2025-10-18',
      endDate: '2026-10-18',
      reportId: options.reportId || 'prior-annual-dense-report'
    }, scope.id);

    const logicalJson = JSON.stringify(result.body);
    const logicalBytes = Buffer.byteLength(logicalJson, 'utf8');
    const onDiskBytes = fs.readFileSync(latestFile);

    if (logicalBytes <= 32 * 1024 * 1024) {
      throw new Error(`Expected logical annual payload to exceed 32MiB, got ${logicalBytes}`);
    }
    if (onDiskBytes.length > 32 * 1024 * 1024) {
      throw new Error(`Expected encoded annual payload to fit in 32MiB, got ${onDiskBytes.length}`);
    }

    return {
      path: latestFile,
      logicalBytes,
      encodedBytes: onDiskBytes.length,
      reportId: options.reportId || 'prior-annual-dense-report'
    };
  }

  const base = validReport(scope.id, scope.kind);
  base.report_id = options.reportId || 'prior-small-report';
  const envelope = {
    contract_version: 'keeper-report-latest-v1',
    scope: { id: scope.id, kind: scope.kind },
    status: 'saved',
    saved_at: '2026-10-15T12:00:00.000Z',
    report_id: options.reportId || 'prior-small-report',
    report: base
  };
  const record = validateLatestRecord(envelope, scope);
  const encoded = encodeReportArtifact(record);
  fs.writeFileSync(latestFile, encoded, { mode: 0o600 });
  fs.chmodSync(latestFile, 0o600);
  return { path: latestFile, logicalBytes: Buffer.byteLength(JSON.stringify(record)), encodedBytes: encoded.length, reportId: options.reportId || 'prior-small-report' };
}

module.exports = {
  seedLargePriorCompressedSlot
};
