'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createService, makePaths } = require('./helpers/report-service-fixture');
const { createReportLatestStore, LATEST_LIMIT, DEFAULT_DECODED_LIMIT } = require('../lib/report-latest-store');
const { validReport } = require('./report-latest-fixture');

describe('report-range-storage: dense schedule and 4-probe 90d/365d/366d storage regression', () => {
  jest.setTimeout(90000);
  const roots = new Set();
  const AS_OF_INSTANT = '2026-10-18T12:00:00.000Z';
  const asOfMs = Date.parse(AS_OF_INSTANT);

  const probeSeries = [
    { series_id: 'probe-warm', name: 'Warm Side', recorded_label: 'Warm', metadata_status: 'resolved' },
    { series_id: 'probe-cool', name: 'Cool Side', recorded_label: 'Cool', metadata_status: 'resolved' },
    { series_id: 'probe-basking', name: 'Basking Zone', recorded_label: 'Basking', metadata_status: 'resolved' },
    { series_id: 'probe-ambient', name: 'Ambient Reference', recorded_label: 'Ambient', metadata_status: 'resolved' }
  ];

  function makeEnclosureWithDenseRecognizedSchedules(root, terrariumId = 'encl-range', fanCyclesPerDay = 12) {
    const paths = makePaths(root, { id: terrariumId, name: 'Dense Schedule Habitat', has_sensors: true });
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

    const baseline = {
      resident: { id: 'test-gecko', name: 'Test Gecko' },
      residents: [{ id: 'test-gecko', name: 'Test Gecko' }],
      schedules: {
        main_lights: [
          { id: 'daylight', label: 'Daylight', start_time: '08:00', end_time: '20:00', action: 'ON' }
        ],
        uvb_lights: {
          bulb: 'Arcadia 6% T5',
          last_changed_date: '2026-06-01',
          timer: [
            { id: 'uvb-tube', label: 'UVB Tube', start_time: '09:00', end_time: '17:00', action: 'ON' }
          ]
        },
        fogger: [
          { id: 'fog-dawn', label: 'Dawn Fog', start_time: '07:00', duration_minutes: 30, action: 'ON' },
          { id: 'fog-dusk', label: 'Dusk Fog', start_time: '19:30', duration_minutes: 30, action: 'ON' }
        ],
        mist_king: [
          { id: 'mist-morning', label: 'Morning Mist', start_time: '08:30', duration_minutes: 2, action: 'ON' },
          { id: 'mist-afternoon', label: 'Afternoon Mist', start_time: '15:00', duration_minutes: 2, action: 'ON' }
        ],
        ventilation: {
          timer: fan
        }
      }
    };
    fs.writeFileSync(paths.baselineJsonFile, JSON.stringify(baseline, null, 2));
    return paths;
  }

  function generate4ProbeRows(days, intervalMinutes = 60) {
    const rows = [];
    const startMs = asOfMs - days * 24 * 3600 * 1000;
    const stepMs = intervalMinutes * 60 * 1000;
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

  function writePrivate(file, content) {
    fs.writeFileSync(file, content, { mode: 0o600 });
    fs.chmodSync(file, 0o600);
  }

  afterAll(() => {
    for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
  });

  test('90-day dense schedule 4-probe report exceeds original 32MiB plain JSON cap, saves and reads back without truncation', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rep-range-90d-'));
    roots.add(root);
    const scope = { id: 'encl-90d', kind: 'enclosure' };
    const paths = makeEnclosureWithDenseRecognizedSchedules(root, scope.id, 8);
    const baselineBytes = fs.readFileSync(paths.baselineJsonFile);

    const store = createReportLatestStore({ fs, path, notesDir: root });
    const { service, sensorsService } = createService(root, {
      reportLatestStore: store,
      dateFactory: () => new Date(asOfMs),
      resolveRegisteredReportScope: id => ({ id, kind: 'enclosure' })
    });

    // 60min cadence is <= 2h (supported cadence)
    const rows90 = generate4ProbeRows(90, 60);
    sensorsService.loadSensorHistoryWindow = jest.fn(async () => ({
      source: 'test-authority',
      diagnostics: [],
      terrariumHistory: {
        contract_version: 'sensor-telemetry-v2',
        probe_series: probeSeries,
        source_exclusion_provenance: [
          { reason: 'test_coverage', scope: { type: 'report' }, count: 4, source_stage: 'history_loader' }
        ],
        rows: rows90
      }
    }));

    // Real generation factory publishes through service
    const result = await service.generateLatestReport(paths, { timeframe: '90', reportId: 'rep-90d-run' }, scope.id);
    expect(result.body.status).toBe('saved');
    expect(result.body.report_id).toBe('rep-90d-run');

    const logicalJson = JSON.stringify(result.body);
    const logicalBytes = Buffer.byteLength(logicalJson, 'utf8');

    const latestFile = path.join(root, scope.id, '.keeper-reports', 'latest.json');
    const onDiskBytes = fs.readFileSync(latestFile);

    // Assert that the logical uncompressed report JSON exceeds the original 32MiB cap (> 33,554,432 bytes)
    expect(logicalBytes).toBeGreaterThan(LATEST_LIMIT);
    // Assert that the encoded compressed artifact fits well within the 32MiB encoded cap
    expect(onDiskBytes.length).toBeLessThan(LATEST_LIMIT);
    expect(onDiskBytes.length).toBeLessThan(logicalBytes / 20); // Significant compression (> 20x)
    console.info('Synthetic report artifact:', JSON.stringify({ days: 90, logicalBytes, encodedBytes: onDiskBytes.length }));
    expect(sensorsService.loadSensorHistoryWindow).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(paths.baselineJsonFile).equals(baselineBytes)).toBe(true);

    // Assert event_response contains real supported/confounded schedules and complete per-observation calculations
    const er = result.body.report.telemetry.details.event_response;
    expect(er).toBeDefined();
    expect(er.scheduleStatus).toBe('ok');
    expect(er.evidence.contract_version).toBe('sensor-report-event-response-v1');
    expect(er.evidence.windows.length).toBeGreaterThan(0);
    const firstWindowObservations = er.evidence.windows[0].observations;
    expect(firstWindowObservations.length).toBeGreaterThan(0);
    expect(Object.keys(firstWindowObservations[0].metrics)).toEqual(
      expect.arrayContaining(['temp_c', 'humidity_pct', 'dew_point_c'])
    );
    expect(typeof firstWindowObservations[0].confounded).toBe('boolean');

    // Full readback and whole snapshot deep equality
    const restored = store.read(scope);
    expect(JSON.stringify(restored)).toBe(logicalJson);
    expect(restored.report_id).toBe('rep-90d-run');
    expect(restored.report.markdown).toBe(result.body.report.markdown);
    expect(restored.report.telemetry.details.source_exclusion_provenance[0].count).toBe(4);

    // Cross-instance restart check: fresh store reads exact snapshot
    const freshStore = createReportLatestStore({ fs, path, notesDir: root });
    const rehydrated = freshStore.read(scope);
    expect(JSON.stringify(rehydrated)).toBe(logicalJson);
  });

  test('365/366-day dense schedule 4-probe report with custom inclusive 366-day range exceeds 32MiB cap and saves cleanly', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rep-range-366d-'));
    roots.add(root);
    const scope = { id: 'encl-366d', kind: 'enclosure' };
    const paths = makeEnclosureWithDenseRecognizedSchedules(root, scope.id, 8);
    const baselineBytes = fs.readFileSync(paths.baselineJsonFile);

    const store = createReportLatestStore({ fs, path, notesDir: root });
    const { service, sensorsService } = createService(root, {
      reportLatestStore: store,
      dateFactory: () => new Date(asOfMs),
      resolveRegisteredReportScope: id => ({ id, kind: 'enclosure' })
    });

    // Match the 90-day fixture's schedule density and hourly cadence at the maximum range.
    const rows366 = generate4ProbeRows(366, 60);
    sensorsService.loadSensorHistoryWindow = jest.fn(async () => ({
      source: 'test-authority',
      diagnostics: [],
      terrariumHistory: {
        contract_version: 'sensor-telemetry-v2',
        probe_series: probeSeries,
        source_exclusion_provenance: [
          { reason: 'annual_cal', scope: { type: 'report' }, count: 12, source_stage: 'annual_loader' }
        ],
        rows: rows366
      }
    }));

    // Real generation factory publishes custom inclusive 366-day range through service
    const result = await service.generateLatestReport(paths, {
      startDate: '2025-10-18',
      endDate: '2026-10-18',
      reportId: 'rep-366d-custom'
    }, scope.id);

    expect(result.body.status).toBe('saved');
    expect(result.body.report_id).toBe('rep-366d-custom');
    expect(result.body.report.period.timeframe).toBe(366);

    const logicalJson = JSON.stringify(result.body);
    const logicalBytes = Buffer.byteLength(logicalJson, 'utf8');

    const latestFile = path.join(root, scope.id, '.keeper-reports', 'latest.json');
    const onDiskBytes = fs.readFileSync(latestFile);

    // Assert that the logical uncompressed report JSON exceeds original 32MiB cap (> 33,554,432 bytes)
    expect(logicalBytes).toBeGreaterThan(LATEST_LIMIT);
    // Encoded artifact easily fits under 32MiB cap
    expect(onDiskBytes.length).toBeLessThan(LATEST_LIMIT);
    expect(logicalBytes).toBeLessThan(DEFAULT_DECODED_LIMIT);
    console.info('Synthetic report artifact:', JSON.stringify({ days: 366, logicalBytes, encodedBytes: onDiskBytes.length }));
    expect(sensorsService.loadSensorHistoryWindow).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(paths.baselineJsonFile).equals(baselineBytes)).toBe(true);

    const restored = store.read(scope);
    expect(JSON.stringify(restored)).toBe(logicalJson);
    expect(restored.report.markdown).toBe(result.body.report.markdown);
    expect(restored.report.period.timeframe).toBe(366);
  });

  test('legacy plain latest.json is readable without migration and disk bytes are never rewritten on read', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rep-range-legacy-'));
    roots.add(root);
    const scope = { id: 'encl-legacy-never-migrate', kind: 'enclosure' };
    const reportsDir = path.join(root, scope.id, '.keeper-reports');
    fs.mkdirSync(reportsDir, { recursive: true, mode: 0o700 });
    const latestFile = path.join(reportsDir, 'latest.json');

    const legacyReport = validReport(scope.id, scope.kind);
    const legacyPayload = {
      contract_version: 'keeper-report-latest-v1',
      scope,
      status: 'saved',
      saved_at: '2026-10-18T10:00:00.000Z',
      report: legacyReport
    };
    const plainJsonBytes = Buffer.from(JSON.stringify(legacyPayload), 'utf8');
    writePrivate(latestFile, plainJsonBytes);

    const store = createReportLatestStore({ fs, path, notesDir: root });
    const readResult = store.read(scope);

    expect(readResult).toEqual(legacyPayload);
    expect(readResult.report.markdown).toBe(legacyPayload.report.markdown);

    // Verify disk content was NOT rewritten into compressed format on read
    const afterReadBytes = fs.readFileSync(latestFile);
    expect(afterReadBytes.equals(plainJsonBytes)).toBe(true);
  });

  test('bounded encoded and decoded ceilings fail closed as REPORT_SAVE_TOO_LARGE without unlinking prior snapshot', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rep-range-bounds-'));
    roots.add(root);
    const scope = { id: 'encl-bounds', kind: 'enclosure' };
    fs.mkdirSync(path.join(root, scope.id), { recursive: true });

    const initialStore = createReportLatestStore({ fs, path, notesDir: root });
    const baselineReport = validReport(scope.id, scope.kind);
    const prior = initialStore.publish(scope, baselineReport);

    // Exceed encoded limit
    const smallEncodedStore = createReportLatestStore({ fs, path, notesDir: root, maxReportBytes: 500 });
    const hugeReport = validReport(scope.id, scope.kind);
    hugeReport.markdown = 'Incompressible large text: ' + 'x'.repeat(4000);
    expect(() => smallEncodedStore.publish(scope, hugeReport))
      .toThrow(expect.objectContaining({ code: 'REPORT_SAVE_TOO_LARGE' }));

    // Prior snapshot remains intact
    expect(initialStore.read(scope)).toEqual(prior);

    // Exceed decoded limit
    const smallDecodedStore = createReportLatestStore({ fs, path, notesDir: root, maxDecodedBytes: 300 });
    expect(() => smallDecodedStore.publish(scope, baselineReport))
      .toThrow(expect.objectContaining({ code: 'REPORT_SAVE_TOO_LARGE' }));

    expect(initialStore.read(scope)).toEqual(prior);
  });

  test('corrupt compressed artifact and unsafe links fail closed as unavailable', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rep-range-corrupt-'));
    roots.add(root);
    const scope = { id: 'encl-corrupt', kind: 'enclosure' };
    const store = createReportLatestStore({ fs, path, notesDir: root });
    store.publish(scope, validReport(scope.id, scope.kind));

    const latestFile = path.join(root, scope.id, '.keeper-reports', 'latest.json');
    const diskBytes = fs.readFileSync(latestFile);

    // Corrupt payload byte (gzip magic byte)
    const corrupted = Buffer.from(diskBytes);
    corrupted[26] ^= 0xFF;
    fs.writeFileSync(latestFile, corrupted);

    expect(() => store.read(scope)).toThrow(expect.objectContaining({ code: 'REPORT_LATEST_UNAVAILABLE' }));

    // Unsafe symlinked destination fails closed
    const symlinkedRoot = path.join(root, 'symlink-outside.json');
    fs.writeFileSync(symlinkedRoot, 'outside');
    fs.unlinkSync(latestFile);
    fs.symlinkSync(symlinkedRoot, latestFile);
    expect(() => store.read(scope)).toThrow(expect.objectContaining({ code: 'REPORT_LATEST_UNAVAILABLE' }));
  });

  test('pre-rename failure preserves previous snapshot and post-rename sync failure is uncertain', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rep-range-faults-'));
    roots.add(root);
    const scope = { id: 'encl-faults', kind: 'enclosure' };
    const notesDir = root;
    fs.mkdirSync(path.join(notesDir, scope.id), { recursive: true });

    const baseStore = createReportLatestStore({ fs, path, notesDir });
    const originalReport = validReport(scope.id, scope.kind);
    originalReport.markdown = '# Original Snapshot\n';
    const firstSaved = baseStore.publish(scope, originalReport);

    const replacement = validReport(scope.id, scope.kind);
    replacement.markdown = '# Replaced Snapshot\n';

    // Pre-rename failure: simulated rename failure
    const renameFaultStore = createReportLatestStore({
      fs: new Proxy(fs, {
        get(target, key) {
          if (key === 'renameSync') {
            return () => { throw Object.assign(new Error('EIO on rename'), { code: 'EIO' }); };
          }
          return Reflect.get(target, key);
        }
      }),
      path,
      notesDir
    });

    expect(() => renameFaultStore.publish(scope, replacement))
      .toThrow(expect.objectContaining({ code: 'REPORT_SAVE_FAILED' }));
    expect(baseStore.read(scope)).toEqual(firstSaved);

    // Post-rename failure: directory fsync failure
    let fsyncCalls = 0;
    const postRenameFaultStore = createReportLatestStore({
      fs: new Proxy(fs, {
        get(target, key) {
          if (key === 'fsyncSync') {
            return fd => {
              fsyncCalls += 1;
              if (fsyncCalls === 2) {
                throw Object.assign(new Error('Directory sync failed'), { code: 'EIO' });
              }
              return fs.fsyncSync(fd);
            };
          }
          return Reflect.get(target, key);
        }
      }),
      path,
      notesDir
    });

    expect(() => postRenameFaultStore.publish(scope, replacement))
      .toThrow(expect.objectContaining({ code: 'REPORT_SAVE_UNCERTAIN' }));
    // Post-rename replacement committed to disk
    expect(baseStore.read(scope).report.markdown).toBe('# Replaced Snapshot\n');
  });

  test('constants and ceilings are properly exported and bounded', () => {
    expect(LATEST_LIMIT).toBe(32 * 1024 * 1024);
    expect(DEFAULT_DECODED_LIMIT).toBe(512 * 1024 * 1024);
  });
});
