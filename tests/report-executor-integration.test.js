'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { createReportExecutionGroup } = require('../lib/server-wiring/report-execution-group');
const { createAuthorityFixture } = require('./helpers/report-v10-liveness-fixture');
const { executeReportGeneration } = require('../lib/report-executor/compute');
const { createPureCompiler, buildReadonlyComputeDeps } = require('../lib/server-wiring/report-worker-entry');
const { createSensorsService } = require('../lib/services/sensors');
const { openSensorAuthorityStoreSnapshotReadOnlyV10 } = require('../lib/sensor-authority-store-v10');
const { decodeReportArtifact } = require('../lib/report-artifact-codec');

describe('report-executor-integration', () => {
  let tempDir;
  let notesDir;
  let registryFile;
  let spoolDir;
  let authorityFixture;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rep-integ-'));
    notesDir = path.join(tempDir, 'notes');
    spoolDir = path.join(tempDir, 'spool');
    fs.mkdirSync(notesDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(spoolDir, { recursive: true, mode: 0o700 });

    const encDir = path.join(notesDir, 'test-enclosure');
    fs.mkdirSync(encDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(encDir, 'enclosure_baseline.json'), JSON.stringify({
      schema_version: '1.0',
      enclosure: { name: 'Test Habitat' },
      residents: []
    }));

    const refDir = path.join(notesDir, 'ambient-room');
    fs.mkdirSync(refDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(refDir, 'enclosure_baseline.json'), JSON.stringify({
      schema_version: '1.0',
      enclosure: { name: 'Ambient Room' },
      residents: []
    }));

    registryFile = path.join(tempDir, 'terrariums.json');
    fs.writeFileSync(registryFile, JSON.stringify({
      terrariums: [
        { id: 'test-enclosure', name: 'Test Habitat', has_sensors: true },
        { id: 'ambient-room', name: 'Ambient Room', kind: 'reference', has_sensors: true }
      ]
    }));

    // Create real populated V10 canonical database with 7 days of history
    authorityFixture = createAuthorityFixture(7, {
      terrariumId: 'test-enclosure',
      includeReference: true,
      referenceId: 'ambient-room'
    });
  });

  afterEach(() => {
    if (authorityFixture && authorityFixture.tempDir) {
      try {
        fs.rmSync(authorityFixture.tempDir, { recursive: true, force: true });
      } catch (_) {}
    }
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch (_) {}
  });

  test('executes real child process fork with populated canonical V10 history and verifies completed page cursor', async () => {
    const asOf = new Date();
    const installationTimezone = 'America/Sao_Paulo';
    const group = createReportExecutionGroup({
      fs,
      path,
      notesDir,
      spoolRoot: spoolDir,
      registryFile,
      sensorHistorySource: 'server',
      dbPath: authorityFixture.dbPath,
      referenceZoneId: 'ambient-room',
      env: { TZ: 'UTC' }, installationTimezone,
      dateFactory: () => asOf
    });

    const progressList = [];
    const scope = { id: 'test-enclosure', kind: 'enclosure' };

    const result = await group.generateLatestReport({
      scope,
      reportId: 'rep-integ-v10-1',
      query: { includeSensors: true },
      onProgress: (entry) => {
        progressList.push(entry);
      }
    });

    expect(result).toBeTruthy();
    expect(result.manifest).toBeTruthy();
    expect(result.manifest.scopeId).toBe('test-enclosure');
    expect(result.manifest.reportId).toBe('rep-integ-v10-1');
    expect(result.manifest.status).toBe('saved');
    expect(result.manifest.artifact.size).toBeGreaterThan(0);
    expect(result.wireHandle).toBeTruthy();

    // Verify progress events were received from child
    expect(progressList.length).toBeGreaterThan(0);

    // Verify acquisition phase with real page cursor dates
    const acquisitionWithCursor = progressList.filter(e => e.stage === 'acquisition' && typeof e.cursor_date === 'string');
    expect(acquisitionWithCursor.length).toBeGreaterThan(0);

    const firstCursor = acquisitionWithCursor[0].cursor_date;
    expect(firstCursor).toMatch(/^\d{4}-\d{2}-\d{2}$/);

    // Verify that calculation stage comes after acquisition stage
    const calcIndex = progressList.findIndex(e => e.stage === 'calculation');
    const firstAcqIndex = progressList.findIndex(e => e.stage === 'acquisition');
    expect(firstAcqIndex).toBeLessThan(calcIndex);

    // Verify spool files were created exclusively (0600)
    const spoolArtifact = path.join(result.spoolDir, result.manifest.artifact.name);
    expect(fs.existsSync(spoolArtifact)).toBe(true);
    const spoolStat = fs.statSync(spoolArtifact);
    expect((spoolStat.mode & 0o077)).toBe(0);

    // Publish prepared artifact using group.publishPrepared
    const published = await group.publishPrepared({
      scope,
      manifest: result.manifest,
      spoolDir: result.spoolDir,
      reportId: 'rep-integ-v10-1'
    });

    expect(published).toMatchObject({
      scope: { id: 'test-enclosure' },
      report_id: 'rep-integ-v10-1',
      status: 'saved'
    });

    const latestOnDisk = path.join(notesDir, 'test-enclosure', '.keeper-reports', 'latest.json');
    expect(fs.existsSync(latestOnDisk)).toBe(true);

    // Test decodeLatestReport off-process with real child
    const decoded = await group.decodeLatestReport({ scope });
    expect(decoded.manifest.reportId).toBe('rep-integ-v10-1');
    expect(decoded.manifest.status).toBe('saved');
    expect(decoded.wireHandle).toBeTruthy();

    const savedWire = fs.readFileSync(path.join(result.spoolDir, 'wire.json'));
    const savedRecord = JSON.parse(savedWire);
    expect(savedRecord.report.period.timezone).toBe(installationTimezone);
    expect(Buffer.from(JSON.stringify(decodeReportArtifact(fs.readFileSync(latestOnDisk))))).toEqual(savedWire);
    expect(fs.readFileSync(path.join(decoded.spoolDir, 'wire.json'))).toEqual(savedWire);

    // Compare the actual child output with the same compiler called directly,
    // including the case where installation timezone intentionally differs from TZ.
    const paritySpool = path.join(tempDir, 'parity-spool');
    fs.mkdirSync(paritySpool, { mode: 0o700 });
    const parity = await executeReportGeneration({
      command: 'build', scope, reportId: 'rep-integ-v10-1', query: { includeSensors: true },
      asOfMs: asOf.getTime(), spoolDir: paritySpool,
      capabilities: { notesDir, registryFile, sensorHistorySource: 'server', dbPath: authorityFixture.dbPath,
        referenceZoneId: 'ambient-room', installationTimezone, env: { TZ: 'UTC' } }
    }, { createDiagnosticService: createPureCompiler, createSensorsService,
      buildReadonlyComputeDeps, openSensorAuthorityStoreSnapshotReadOnlyV10 });
    expect(fs.readFileSync(path.join(paritySpool, parity.wire.name), 'utf8'))
      .toBe(JSON.stringify(savedRecord.report));
    expect(JSON.parse(fs.readFileSync(path.join(paritySpool, parity.wire.name), 'utf8')).markdown)
      .toBe(savedRecord.report.markdown);

    if (result.wireHandle?.close) await result.wireHandle.close();
    if (decoded.wireHandle?.close) await decoded.wireHandle.close();
    await group.stop();
  }, 45000);

  test('decodeLatestReport returns absent record when latest.json is missing', async () => {
    const group = createReportExecutionGroup({
      fs,
      path,
      notesDir,
      spoolRoot: spoolDir,
      registryFile,
      sensorHistorySource: 'pi',
      piBaseUrl: ''
    });

    const scope = { id: 'test-enclosure', kind: 'enclosure' };
    const absent = await group.decodeLatestReport({ scope });
    expect(absent.status).toBe('absent');
    expect(absent.report).toBeNull();

    await group.stop();
  }, 15000);
});
