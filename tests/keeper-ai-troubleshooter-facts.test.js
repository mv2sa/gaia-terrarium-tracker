'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  TROUBLESHOOTER_CONTRACT_VERSION,
  DISCLOSURES,
  sanitizeLabel,
  normalizeTroubleshooterRequest,
  computeDiagnosticSnapshotHash,
  buildDiagnosticSnapshot
} = require('../lib/keeper-ai/troubleshooter-facts');
const { buildDemoDiagnosticSnapshot } = require('../lib/keeper-ai/troubleshooter-demo');
const { createTroubleshooterContextReader } = require('../lib/route-wiring/keeper-ai-troubleshooter-context');
const { SYMPTOM_CODES } = require('../lib/keeper-ai/troubleshooter-runbooks');
const { trackTempDir, cleanupTempDirs } = require('./temp-dir-cleanup')(fs);

afterAll(cleanupTempDirs);

describe('KA-05 deterministic facts, demo fixture, and 5 subsystem collectors', () => {
  test('normalizeTroubleshooterRequest enforces strict schema and closed enums', () => {
    expect(normalizeTroubleshooterRequest()).toEqual({ subsystem: 'all', terrarium_id: null, trigger_code: null });
    expect(normalizeTroubleshooterRequest({ subsystem: 'camera', terrarium_id: 'gaia', trigger_code: 'CAMERA_STALE' }))
      .toEqual({ subsystem: 'camera', terrarium_id: 'gaia', trigger_code: 'CAMERA_STALE' });
    expect(() => normalizeTroubleshooterRequest([])).toThrow('INVALID_BODY');
    expect(() => normalizeTroubleshooterRequest({ extra: true })).toThrow('INVALID_BODY');
    expect(() => normalizeTroubleshooterRequest({ subsystem: 'unknown' })).toThrow('INVALID_BODY');
    expect(() => normalizeTroubleshooterRequest({ terrarium_id: 'x'.repeat(129) })).toThrow('TROUBLESHOOTER_SCOPE_INVALID');
    expect(() => normalizeTroubleshooterRequest({ terrarium_id: 42 })).toThrow('TROUBLESHOOTER_SCOPE_INVALID');
    expect(() => normalizeTroubleshooterRequest({ trigger_code: 'bad-code!' })).toThrow('INVALID_BODY');
  });

  test('sanitizeLabel and buildDiagnosticSnapshot strip paths, credentials, URLs, and sensitive keys', () => {
    expect(sanitizeLabel(123)).toBeNull();
    expect(sanitizeLabel('/home/alice/secret/file.txt https://example.local {{q:D-01:1}} @2')).not.toMatch(/alice|https:\/\/|\{\{|@2/);

    const snapshot = buildDiagnosticSnapshot({
      role: 'owner',
      requested: { subsystem: 'all', terrarium_id: 'canopy', trigger_code: 'UNKNOWN_FUTURE_CODE' },
      timezone: 'America/Chicago',
      nowMs: Date.parse('2026-12-14T12:00:00Z'),
      rawSubsystems: {
        sensors_pi: {
          status: 'ok',
          checked_count: 1,
          facts: [{
            local_key: 'f1',
            terrarium_id: 'canopy',
            scope_name: 'Canopy',
            label: 'Sensor fact',
            value: {
              pi_api_configured: true,
              stale_probe_count: 2.345,
              nested: { deep: { a: { b: { c: { tooDeep: true } } } } },
              arr: [1, 'ok'],
              secret_token: 'sk-123456789012345678901234567890',
              file_path: '/var/lib/private',
              raw_log: 'sensitive line',
              host_url: 'http://192.168.1.99:8080',
              note: 'private note'
            }
          }],
          symptoms: [
            { symptom_code: SYMPTOM_CODES.SYM_SEN_PI_UNREACHABLE, severity: 'error', terrarium_id: 'canopy', enclosure_name: 'Canopy', fact_ids: ['f1'], source: 'server' },
            { symptom_code: SYMPTOM_CODES.SYM_SEN_PI_UNREACHABLE, severity: 'error', terrarium_id: 'canopy', enclosure_name: 'Canopy', fact_ids: ['f1'], source: 'server' }
          ]
        },
        camera: { status: 'ok', checked_count: 1, facts: [], symptoms: [] },
        reports: { status: 'ok', checked_count: 1, facts: [], symptoms: [] },
        timelapse: { status: 'ok', checked_count: 0, facts: [], symptoms: [] },
        backup_diagnostics: { status: 'owner_only', checked_count: 0, facts: [], symptoms: [] }
      }
    });

    expect(snapshot.contract_version).toBe(TROUBLESHOOTER_CONTRACT_VERSION);
    expect(snapshot.disclosures).toEqual(DISCLOSURES);
    expect(snapshot.diagnostic_snapshot_hash).toBe(computeDiagnosticSnapshotHash(snapshot));
    expect(snapshot.symptoms).toHaveLength(2); // deduplicated server + client unmatched trigger
    expect(snapshot.unmatched_count).toBe(1);
    // Strict refusal contract: any unmatched symptom makes the snapshot ineligible for AI dispatch.
    expect(snapshot.ai_eligible).toBe(false);
    const serialized = JSON.stringify(snapshot);
    expect(serialized).not.toMatch(/sk-12345|\/var\/lib|sensitive line|192\.168\.1\.99|private note/);
  });

  test('unmatched-only snapshot sets ai_eligible false and demo snapshot requires zero real I/O', () => {
    const unmatched = buildDiagnosticSnapshot({
      role: 'keeper',
      requested: { subsystem: 'reports', terrarium_id: null, trigger_code: 'UNMAPPED_CUSTOM_ERR' },
      rawSubsystems: { reports: { status: 'ok', checked_count: 1, facts: [], symptoms: [] } }
    });
    expect(unmatched.ai_eligible).toBe(false);
    expect(unmatched.unmatched_count).toBe(1);
    expect(unmatched.matched_runbooks).toEqual([]);

    const demo = buildDemoDiagnosticSnapshot({ subsystem: 'all', now: () => Date.parse('2026-12-14T12:00:00Z') });
    expect(demo.scope).toBe('demo');
    expect(demo.ai_eligible).toBe(true);
    expect(demo.matched_runbooks.map(r => r.runbook_id)).toEqual(['RB-SEN-02', 'RB-RPT-03']);
  });

  test('context reader collects all 5 subsystems accurately, enforces Owner-only backup, and fails closed on unknown terrarium', async () => {
    const root = trackTempDir(path.join(os.tmpdir(), 'ka05-ctx-'));
    const notesDir = path.join(root, 'notes');
    const timelapseDir = path.join(root, 'timelapse');
    const publicDir = path.join(root, 'public');
    const sensorsDir = path.join(notesDir, 'canopy', 'sensors');
    fs.mkdirSync(sensorsDir, { recursive: true });
    fs.mkdirSync(path.join(timelapseDir, '2026', '12', '10'), { recursive: true });
    fs.mkdirSync(path.join(publicDir, 'timelapse'), { recursive: true });
    const registryFile = path.join(notesDir, 'terrariums.json');
    fs.writeFileSync(registryFile, '{}');
    const staleFrame = path.join(timelapseDir, '2026', '12', '10', 'canopy_20261210120000.jpg');
    fs.writeFileSync(staleFrame, 'jpg');
    const oldTime = new Date('2026-12-10T12:00:00Z');
    fs.utimesSync(staleFrame, oldTime, oldTime);
    fs.writeFileSync(path.join(sensorsDir, '2026-12-14-sensors.jsonl'), JSON.stringify({ timestamp: '2099-01-01T00:00:00Z' }) + '\n');

    const backupInspect = jest.fn(() => ({
      schedule_enabled: true, state: 'reconciliation-required', code: 'BACKUP_DELIVERY_RECONCILIATION_REQUIRED',
      restore_fenced: true, missed_run_pending: true, reconciliation_latched: { code: 'INCOMPLETE_PUBLICATION' },
      rpo_age_seconds: 7200
    }));
    const renderStates = new Map([['canopy', {
      status: 'error',
      errorCode: 'TIMELAPSE_STAGING_SPACE',
      storage: { target: 'scratch', stage: 'selection', reason: 'reserve', availableBytes: 100, reserveBytes: 200 },
      stabilization: { status: 'bypassed', reason: 'timed_out' }
    }]]);

    const reader = createTroubleshooterContextReader({
      fs, path, notesDir, publicDir, timelapseDir, timelapseHostDirConfigured: true, registryFile,
      piApiConfigured: () => true,
      registry: {
        loadRegistry: () => ({ terrariums: [{ id: 'canopy', name: 'Canopy', has_sensors: true, has_camera: true, camera_prefix: 'canopy' }] }),
        getRegistryTerrariums: r => r.terrariums,
        isReferenceZone: () => false,
        getTerrariumPaths: id => ({ sensorsDir: path.join(notesDir, id, 'sensors') })
      },
      getFleetReviewService: () => ({
        getSnapshot: async () => ({
          items: [
            { terrarium_id: 'canopy', issue_type: 'sensor_source_unavailable' },
            { terrarium_id: 'canopy', issue_type: 'sensor_stale' },
            { terrarium_id: 'canopy', issue_type: 'basking_probe_unavailable' }
          ]
        })
      }),
      readBuzzSnapshot: () => ({
        monitoring: true, coverage: 'partial', coverageReason: 'pi_unreachable',
        episodes: [{ kind: 'hub', recoveredAt: null, retiredAt: null }, { kind: 'probe', recoveredAt: null, retiredAt: null }]
      }),
      timelapse: { findLatestImage: () => staleFrame, renderStates },
      diagnosticService: {
        inspectReportDiagnostics: () => ({
          active_generation: false, recent_terminal_status: 'failed',
          recent_terminal_code: 'REPORT_SAVE_FAILED', weekly_failed_week: '2026-12-12'
        })
      },
      backupScheduler: { inspectStatus: backupInspect },
      backupExportState: { activeJobId: 'job-secret-123' },
      cameraLiveConfigExists: () => true,
      restoreBlocked: () => false,
      restoredMode: () => false,
      now: () => Date.parse('2026-12-14T12:00:00Z')
    });

    await expect(reader({ requested: { subsystem: 'all', terrarium_id: 'nonexistent', trigger_code: null }, role: 'owner' }))
      .rejects.toMatchObject({ code: 'TROUBLESHOOTER_SCOPE_INVALID', status: 400 });

    const keeperCollected = await reader({ requested: { subsystem: 'all', terrarium_id: 'canopy', trigger_code: null }, role: 'keeper' });
    expect(keeperCollected.rawSubsystems.backup_diagnostics.status).toBe('owner_only');
    expect(backupInspect).not.toHaveBeenCalled();

    const ownerCollected = await reader({ requested: { subsystem: 'all', terrarium_id: 'canopy', trigger_code: null }, role: 'owner' });
    expect(backupInspect).toHaveBeenCalledTimes(1);
    const snap = buildDiagnosticSnapshot({
      rawSubsystems: ownerCollected.rawSubsystems, role: 'owner',
      requested: { subsystem: 'all', terrarium_id: 'canopy', trigger_code: null },
      nowMs: Date.parse('2026-12-14T12:00:00Z')
    });
    const codes = snap.symptoms.map(s => s.symptom_code);
    expect(codes).toEqual(expect.arrayContaining([
      SYMPTOM_CODES.SYM_SEN_PI_UNREACHABLE,
      SYMPTOM_CODES.SYM_SEN_PROBE_STALE_OR_MISSING,
      SYMPTOM_CODES.SYM_SEN_TIMESTAMP_INVALID,
      SYMPTOM_CODES.SYM_SEN_PROBE_INVENTORY_OR_BASKING_CONFLICT,
      SYMPTOM_CODES.SYM_CAM_FRAMES_STALE,
      SYMPTOM_CODES.SYM_RPT_STORAGE_OR_SIZE_LIMIT,
      SYMPTOM_CODES.SYM_RPT_WEEKLY_SWEEP_FAILED,
      SYMPTOM_CODES.SYM_TLP_STORAGE_PRESSURE,
      SYMPTOM_CODES.SYM_BKP_RESTORE_FENCED,
      SYMPTOM_CODES.SYM_BKP_RECONCILIATION_REQUIRED,
      SYMPTOM_CODES.SYM_BKP_SCHEDULE_FAILED_OR_MISSED
    ]));
    const rawJson = JSON.stringify(snap);
    expect(rawJson).not.toContain(root);
    expect(rawJson).not.toContain('job-secret-123');
    expect(rawJson).not.toContain('canopy_20261210120000.jpg');
  });

  test('context reader handles restored mode, timeouts, collector errors, multi-camera prefix conflict, and fallback variants', async () => {
    const root = trackTempDir(path.join(os.tmpdir(), 'ka05-edge-'));
    const reader = createTroubleshooterContextReader({
      fs, path, notesDir: path.join(root, 'missing-notes'), publicDir: path.join(root, 'missing-pub'),
      timelapseDir: '', registryFile: path.join(root, 'missing-reg.json'),
      piApiConfigured: () => false,
      registry: {
        loadRegistry: () => ({
          terrariums: [
            { id: 'a', name: 'A', has_sensors: true, has_camera: true, camera_prefix: '' },
            { id: 'b', name: 'B', has_sensors: true, has_camera: true, camera_prefix: '' }
          ]
        }),
        getRegistryTerrariums: r => r.terrariums,
        isReferenceZone: () => false,
        getTerrariumPaths: () => ({ sensorsDir: path.join(root, 'no-sensors') })
      },
      sensorsService: { fetchLatest: async () => { throw new Error('offline'); } },
      readBuzzSnapshot: () => ({ monitoring: true, coverage: 'unknown', coverageReason: 'pi_http_error', episodes: [] }),
      timelapse: {
        findLatestImage: () => null,
        renderStates: new Map([
          ['a', { status: 'error', errorCode: 'TIMELAPSE_NO_MATCHING_FRAMES' }],
          ['b', { status: 'idle', stabilization: { status: 'bypassed', reason: 'crop_budget_exceeded' }, stabilize: true }]
        ])
      },
      diagnosticService: {
        inspectReportDiagnostics: id => (id === 'a'
          ? { active_generation: true, recent_terminal_status: 'uncertain', recent_terminal_code: null }
          : { active_generation: false, recent_terminal_status: 'failed', recent_terminal_code: 'REPORT_GENERATION_BUSY' })
      },
      backupScheduler: { inspectStatus: () => ({ schedule_enabled: true, state: 'journal-unavailable' }) },
      restoredMode: () => false,
      restoreBlocked: () => true,
      perCollectorTimeoutMs: 500
    });

    const out = await reader({ requested: { subsystem: 'all', terrarium_id: null, trigger_code: null }, role: 'owner' });
    expect(out.rawSubsystems.sensors_pi.symptoms.map(s => s.symptom_code))
      .toEqual(expect.arrayContaining([SYMPTOM_CODES.SYM_SEN_PI_NOT_CONFIGURED, SYMPTOM_CODES.SYM_SEN_PI_API_ERROR]));
    expect(out.rawSubsystems.camera.symptoms.map(s => s.symptom_code))
      .toEqual(expect.arrayContaining([SYMPTOM_CODES.SYM_CAM_STORAGE_UNREADABLE, SYMPTOM_CODES.SYM_CAM_PREFIX_CONFLICT]));
    expect(out.rawSubsystems.reports.symptoms.map(s => s.symptom_code))
      .toEqual(expect.arrayContaining([SYMPTOM_CODES.SYM_RPT_RESTORE_BLOCKED, SYMPTOM_CODES.SYM_RPT_STORAGE_OR_SIZE_LIMIT, SYMPTOM_CODES.SYM_RPT_SAVE_UNCERTAIN_OR_TIMEOUT, SYMPTOM_CODES.SYM_RPT_BUSY_OR_IN_PROGRESS]));
    expect(out.rawSubsystems.timelapse.symptoms.map(s => s.symptom_code))
      .toEqual(expect.arrayContaining([SYMPTOM_CODES.SYM_TLP_STORAGE_QUOTA_OR_ACCESS, SYMPTOM_CODES.SYM_TLP_FRAMES_MISSING_OR_FILTERED, SYMPTOM_CODES.SYM_TLP_STABILIZATION_BYPASSED]));
    expect(out.rawSubsystems.backup_diagnostics.symptoms.map(s => s.symptom_code))
      .toEqual(expect.arrayContaining([SYMPTOM_CODES.SYM_BKP_RESTORE_FENCED, SYMPTOM_CODES.SYM_BKP_SCHEDULE_CONFIG_OR_JOURNAL_FAULT, SYMPTOM_CODES.SYM_BKP_CAPACITY_OR_WRITE_FAULT]));

    // Restored mode + timeout check
    const slowReader = createTroubleshooterContextReader({
      fs, path, notesDir: root, publicDir: root, timelapseDir: root,
      registry: {
        loadRegistry: () => ({ terrariums: [{ id: 'a', name: 'A', has_sensors: true, has_camera: true }] }),
        getRegistryTerrariums: r => r.terrariums,
        isReferenceZone: () => false,
        getTerrariumPaths: () => ({ sensorsDir: root })
      },
      restoredMode: () => true,
      perCollectorTimeoutMs: 25,
      totalDeadlineMs: 100
    });
    const restoredOut = await slowReader({ requested: { subsystem: 'all', terrarium_id: null, trigger_code: null }, role: 'owner' });
    expect(restoredOut.rawSubsystems.sensors_pi.status).toBe('historical_restored');
    expect(restoredOut.rawSubsystems.camera.status).toBe('historical_restored');

    // Cover remaining Buzz reasons, sensor cache errors/empty, camera future mtime & missing, timelapse cleanup/edquot/quality/isolation/prefix, report context/compilation, and collector timeout/throw
    const futureFrame = path.join(root, 'future_20261214120000.jpg');
    fs.writeFileSync(futureFrame, 'jpg');
    const futureDate = new Date('2099-01-01T00:00:00Z');
    fs.utimesSync(futureFrame, futureDate, futureDate);
    const badSensorsDir = path.join(root, 'bad-sensors');
    fs.mkdirSync(badSensorsDir, { recursive: true });
    fs.writeFileSync(path.join(badSensorsDir, '2026-12-14-sensors.jsonl'), 'not-json\n{"no_ts":1}\n');

    const variantReader = createTroubleshooterContextReader({
      fs, path, notesDir: root, publicDir: root, timelapseDir: root, registryFile: path.join(root, 'reg.json'),
      piApiConfigured: true,
      registry: {
        loadRegistry: () => ({
          terrariums: [
            { id: 'c1', name: 'C1', has_sensors: true, has_camera: true, camera_prefix: 'c1' },
            { id: 'c2', name: 'C2', has_sensors: true, has_camera: true, camera_prefix: 'c2' },
            { id: 'c3', name: 'C3', has_sensors: false, has_camera: true, camera_prefix: 'c3' },
            { id: 'c4', name: 'C4', has_sensors: false, has_camera: true, camera_prefix: 'c4' },
            { id: 'c5', name: 'C5', has_sensors: false, has_camera: true, camera_prefix: 'c5' }
          ]
        }),
        getRegistryTerrariums: r => r.terrariums,
        isReferenceZone: () => false,
        getTerrariumPaths: () => ({ sensorsDir: badSensorsDir })
      },
      sensorsService: {
        fetchLatest: async t => (t.id === 'c1'
          ? {
            timestamp: '2026-12-14T11:55:00Z',
            probe_series: [{ series_id: 'p1', label: 'Warm', role: 'enclosure' }],
            readings: { p1: { temp_c: 26, timestamp: '2026-12-14T11:55:00Z' } }
          }
          : { status: 'unavailable' })
      },
      readBuzzSnapshot: () => ({ monitoring: true, coverage: 'partial', coverageReason: 'pi_upgrade_required', episodes: [] }),
      timelapse: {
        findLatestImage: prefix => (prefix === 'c1' ? futureFrame : prefix === 'c2' ? null : (() => { throw new Error('io'); })()),
        peekRenderState: id => ({
          c1: { status: 'error', storage: { target: 'scratch', stage: 'cleanup', reason: 'cleanup_pending' } },
          c2: { status: 'error', storage: { target: 'output', stage: 'encoding', reason: 'edquot' } },
          c3: { status: 'error', errorCode: 'TIMELAPSE_QUALITY_BUSY' },
          c4: { status: 'error', errorCode: 'TIMELAPSE_STAGING_ISOLATION' },
          c5: { status: 'error', errorCode: 'CAMERA_PREFIX_REQUIRED' }
        })[id] || null
      },
      diagnosticService: {
        inspectReportDiagnostics: id => ({
          c1: { active_generation: false, recent_terminal_status: 'failed', recent_terminal_code: 'RESIDENT_CONTEXT_UNAVAILABLE' },
          c2: { active_generation: false, recent_terminal_status: 'failed', recent_terminal_code: 'REPORT_GENERATION_FAILED' }
        })[id] || null
      },
      backupScheduler: { inspectStatus: () => ({ schedule_enabled: false, state: 'disabled' }) },
      restoredMode: false,
      restoreBlocked: false,
      now: () => Date.parse('2026-12-14T12:00:00Z')
    });
    const varOut = await variantReader({ requested: { subsystem: 'all', terrarium_id: null, trigger_code: null }, role: 'owner' });
    expect(varOut.rawSubsystems.sensors_pi.symptoms.map(s => s.symptom_code))
      .toEqual(expect.arrayContaining([SYMPTOM_CODES.SYM_SEN_PI_UPGRADE_OR_TRANSITION, SYMPTOM_CODES.SYM_SEN_PI_UNREACHABLE]));
    expect(varOut.rawSubsystems.camera.symptoms.map(s => s.symptom_code))
      .toEqual(expect.arrayContaining([SYMPTOM_CODES.SYM_CAM_TIMESTAMP_INVALID, SYMPTOM_CODES.SYM_CAM_FRAMES_MISSING, SYMPTOM_CODES.SYM_CAM_STORAGE_UNREADABLE]));
    expect(varOut.rawSubsystems.reports.symptoms.map(s => s.symptom_code))
      .toEqual(expect.arrayContaining([SYMPTOM_CODES.SYM_RPT_CONTEXT_OR_SCOPE_INVALID, SYMPTOM_CODES.SYM_RPT_COMPILATION_OR_VALIDATION_FAILED]));
    expect(varOut.rawSubsystems.timelapse.symptoms.map(s => s.symptom_code))
      .toEqual(expect.arrayContaining([
        SYMPTOM_CODES.SYM_TLP_CLEANUP_PENDING, SYMPTOM_CODES.SYM_TLP_STORAGE_QUOTA_OR_ACCESS,
        SYMPTOM_CODES.SYM_TLP_QUALITY_CACHE_OR_BUSY, SYMPTOM_CODES.SYM_CAM_PREFIX_CONFLICT
      ]));

    // Buzz pi_inventory_invalid + no-sensors/no-camera scopes + collector timeout
    const invReader = createTroubleshooterContextReader({
      fs, path, notesDir: root, publicDir: root, timelapseDir: root,
      registry: {
        loadRegistry: () => ({ terrariums: [{ id: 'plain', name: 'Plain', has_sensors: false, has_camera: false }] }),
        getRegistryTerrariums: r => r.terrariums,
        isReferenceZone: () => false,
        getTerrariumPaths: () => ({ sensorsDir: root })
      },
      readBuzzSnapshot: () => ({ monitoring: true, coverage: 'partial', coverageReason: 'pi_inventory_invalid', episodes: [] }),
      getFleetReviewService: () => ({ getSnapshot: () => new Promise(() => {}) }),
      perCollectorTimeoutMs: 15,
      totalDeadlineMs: 80
    });
    const invOut = await invReader({ requested: { subsystem: 'all', terrarium_id: null, trigger_code: null }, role: 'owner' });
    expect(invOut.rawSubsystems.sensors_pi.status).toBe('not_configured');
    expect(invOut.rawSubsystems.camera.status).toBe('not_configured');

    // Collector timeout on slow sensors fetch
    const timeoutReader = createTroubleshooterContextReader({
      fs, path, notesDir: root, publicDir: root, timelapseDir: root,
      piApiConfigured: () => true,
      registry: {
        loadRegistry: () => ({ terrariums: [{ id: 'slow', name: 'Slow', has_sensors: true, has_camera: false }] }),
        getRegistryTerrariums: r => r.terrariums,
        isReferenceZone: () => false,
        getTerrariumPaths: () => ({ sensorsDir: root })
      },
      sensorsService: { fetchLatest: () => new Promise(() => {}) },
      readBuzzSnapshot: () => ({ monitoring: true, coverage: 'partial', coverageReason: 'pi_inventory_invalid', episodes: [] }),
      perCollectorTimeoutMs: 20,
      totalDeadlineMs: 100
    });
    const timedOut = await timeoutReader({ requested: { subsystem: 'sensors_pi', terrarium_id: 'slow', trigger_code: null }, role: 'owner' });
    expect(timedOut.rawSubsystems.sensors_pi.status).toBe('timed_out');
  });

  test('covers malformed/default facts, empty label, aborted signal, and concurrent explain refusal', async () => {
    expect(sanitizeLabel('   ')).toBeNull();
    // Non-finite number and invalid key skipped cleanly
    const s = buildDiagnosticSnapshot({
      role: 'keeper',
      requested: { subsystem: 'reports', terrarium_id: null, trigger_code: 'BACKUP_EXPORT_DISK_FULL' },
      rawSubsystems: {
        reports: {
          status: 'unknown_status',
          checked_count: -1,
          facts: [{ label: '', category: '', value: { 'bad-key!': 1, nanVal: Number.NaN } }],
          symptoms: [{ symptom_code: 'UNKNOWN_X', severity: 'bogus', fact_ids: ['D-01'], source: 'server' }]
        }
      }
    });
    expect(s.subsystems[0].status).toBe('unavailable');
    expect(s.facts[0].value.nanVal).toBeNull();
    expect(s.symptoms[0].symptom_code).toBe(SYMPTOM_CODES.SYM_UNMATCHED);

    // Duplicate trigger already covered by server symptom is not added twice
    const s2 = buildDiagnosticSnapshot({
      role: 'owner',
      requested: { subsystem: 'all', terrarium_id: null, trigger_code: 'PI_OFFLINE' },
      rawSubsystems: {
        sensors_pi: { status: 'fault_detected', checked_count: 1, facts: [], symptoms: [{ symptom_code: SYMPTOM_CODES.SYM_SEN_PI_UNREACHABLE, severity: 'error', fact_ids: [], source: 'server' }] },
        camera: { status: 'ok', checked_count: 0, facts: [], symptoms: [] },
        reports: { status: 'ok', checked_count: 0, facts: [], symptoms: [] },
        timelapse: { status: 'ok', checked_count: 0, facts: [], symptoms: [] },
        backup_diagnostics: { status: 'ok', checked_count: 0, facts: [], symptoms: [] }
      }
    });
    expect(s2.symptoms).toHaveLength(1);

    const targetedDemo = buildDemoDiagnosticSnapshot({ subsystem: 'camera', terrariumId: 'demo-desert', triggerCode: 'CAMERA_STALE' });
    expect(targetedDemo.requested.subsystem).toBe('camera');
    expect(targetedDemo.requested.terrarium_id).toBe('demo-desert');
    expect(targetedDemo.symptoms[0].symptom_code).toBe(SYMPTOM_CODES.SYM_CAM_FRAMES_STALE);

    // Cover fresh camera, reference zone, throwing buzz/collector, unknown timelapse error code, and failed backup schedule
    const root2 = trackTempDir(path.join(os.tmpdir(), 'ka05-extra-'));
    fs.mkdirSync(path.join(root2, 'timelapse'), { recursive: true });
    const freshFrame = path.join(root2, 'fresh_20261214115500.jpg');
    fs.writeFileSync(freshFrame, 'jpg');
    const freshTime = new Date('2026-12-14T11:55:00Z');
    fs.utimesSync(freshFrame, freshTime, freshTime);

    const extraReader = createTroubleshooterContextReader({
      fs, path, notesDir: root2, publicDir: root2, timelapseDir: root2, registryFile: path.join(root2, 'reg.json'),
      registry: {
        loadRegistry: () => ({
          terrariums: [
            { id: 'ref-room', name: '', has_sensors: true, has_camera: false },
            { id: 'enc1', name: 'Enc 1', has_sensors: true, has_camera: true, camera_prefix: 'enc1' }
          ]
        }),
        getRegistryTerrariums: r => r.terrariums,
        isReferenceZone: r => r.id === 'ref-room',
        getTerrariumPaths: () => ({ sensorsDir: path.join(root2, 'none') })
      },
      piApiConfigured: () => true,
      sensorsService: {
        historySource: 'server',
        fetchLatest: async t => ({
          timestamp: '2026-12-14T11:55:00Z',
          probe_series: [{ series_id: 'p1', label: 'Main', role: t.role === 'reference' ? 'reference' : 'enclosure' }],
          readings: { p1: { temp_c: 23, timestamp: '2026-12-14T11:55:00Z' } }
        })
      },
      readBuzzSnapshot: () => { throw new Error('buzz off'); },
      timelapse: {
        findLatestImage: () => freshFrame,
        renderStates: new Map([['enc1', { status: 'error', errorCode: 'TIMELAPSE_RENDER_FAILED' }]])
      },
      diagnosticService: { inspectReportDiagnostics: () => ({ active_generation: false, recent_terminal_status: 'saved', recent_terminal_code: null, weekly_failed_week: null }) },
      backupScheduler: { inspectStatus: () => ({ schedule_enabled: true, state: 'failed', code: null, last_attempt: { error_code: 'EIO' }, rpo_age_seconds: 3600 }) },
      now: () => Date.parse('2026-12-14T12:00:00Z')
    });
    const extraOut = await extraReader({ requested: { subsystem: 'all', terrarium_id: null, trigger_code: null }, role: 'owner' });
    expect(extraOut.rawSubsystems.camera.status).toBe('ok');
    expect(extraOut.rawSubsystems.timelapse.symptoms[0].symptom_code).toBe(SYMPTOM_CODES.SYM_TLP_ENCODE_FAILED);
    expect(extraOut.rawSubsystems.backup_diagnostics.symptoms[0].symptom_code).toBe(SYMPTOM_CODES.SYM_BKP_SCHEDULE_FAILED_OR_MISSED);
    expect(extraOut.rawSubsystems.backup_diagnostics.facts[0].value.schedule_error_code).toBe('EIO');
    expect(extraReader.getRegistryVersion()).toContain('ref-room');

    // Collector exception -> unavailable
    const throwingReader = createTroubleshooterContextReader({
      fs, path, notesDir: root2, publicDir: root2, timelapseDir: root2,
      registry: {
        loadRegistry: () => ({ terrariums: [{ id: 'enc1', name: 'Enc 1', has_sensors: true, has_camera: false }] }),
        getRegistryTerrariums: r => r.terrariums,
        isReferenceZone: () => false,
        getTerrariumPaths: () => { throw new Error('boom'); }
      }
    });
    const throwOut = await throwingReader({ requested: { subsystem: 'sensors_pi', terrarium_id: null, trigger_code: null }, role: 'owner' });
    expect(throwOut.rawSubsystems.sensors_pi.status).toBe('unavailable');

    // Cancellation stops iterating remaining enclosures after collector timeout
    const queried = [];
    let markAborted;
    const aborted = new Promise(resolve => { markAborted = resolve; });
    const cancelReader = createTroubleshooterContextReader({
      fs, path, notesDir: root2, publicDir: root2, timelapseDir: root2,
      piApiConfigured: () => true,
      registry: {
        loadRegistry: () => ({
          terrariums: [
            { id: 'e1', name: 'E1', has_sensors: true, has_camera: false },
            { id: 'e2', name: 'E2', has_sensors: true, has_camera: false },
            { id: 'e3', name: 'E3', has_sensors: true, has_camera: false }
          ]
        }),
        getRegistryTerrariums: r => r.terrariums,
        isReferenceZone: () => false,
        getTerrariumPaths: () => ({ sensorsDir: path.join(root2, 'none') })
      },
      sensorsService: {
        fetchLatest: (t, opts) => new Promise((resolve, reject) => {
          queried.push(t.id);
          opts?.signal?.addEventListener?.('abort', () => {
            markAborted();
            reject(new Error('aborted'));
          }, { once: true });
        })
      },
      perCollectorTimeoutMs: 25,
      totalDeadlineMs: 120
    });
    const cancelOut = await cancelReader({ requested: { subsystem: 'sensors_pi', terrarium_id: null, trigger_code: null }, role: 'owner' });
    expect(cancelOut.rawSubsystems.sensors_pi.status).toBe('timed_out');
    await aborted;
    await Promise.resolve();
    await Promise.resolve();
    expect(queried).toEqual(['e1']);

    // Mid-inspection registry mutation fails closed with 409 SNAPSHOT_MISMATCH
    let callCount = 0;
    const mutatingReader = createTroubleshooterContextReader({
      fs, path, notesDir: root2, publicDir: root2, timelapseDir: root2,
      registry: {
        loadRegistry: () => {
          callCount += 1;
          return {
            terrariums: callCount === 1
              ? [{ id: 'enc1', name: 'Enc 1', has_sensors: false, has_camera: false }]
              : [{ id: 'enc2', name: 'Enc 2', has_sensors: false, has_camera: false }]
          };
        },
        getRegistryTerrariums: r => r.terrariums,
        isReferenceZone: () => false,
        getTerrariumPaths: () => ({ sensorsDir: path.join(root2, 'none') })
      }
    });
    await expect(mutatingReader({ requested: { subsystem: 'reports', terrarium_id: null, trigger_code: null }, role: 'owner' }))
      .rejects.toMatchObject({ code: 'SNAPSHOT_MISMATCH', status: 409 });

    // Non-aborted fetchLatest error records unavailable, pre-aborted signal times out, and corrupt/invalid sensor cache reports invalid
    const cacheDir = path.join(root2, 'bad-cache-sensors');
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(path.join(cacheDir, '2026-12-14-sensors.jsonl'), '{"timestamp":"not-a-date"}\n{not-valid-json\n');
    const errReader = createTroubleshooterContextReader({
      piApiConfigured: () => true,
      registry: {
        loadRegistry: () => ({ terrariums: [{ id: 'enc-err', name: 'Enc Err', has_sensors: true, has_camera: false }] }),
        getRegistryTerrariums: r => r.terrariums,
        isReferenceZone: () => false,
        getTerrariumPaths: () => ({ sensorsDir: cacheDir })
      },
      sensorsService: { fetchLatest: () => Promise.reject(new Error('network refused')) }
    });
    const errOut = await errReader({ requested: { subsystem: 'sensors_pi', terrarium_id: null, trigger_code: null }, role: 'owner' });
    expect(errOut.rawSubsystems.sensors_pi.status).toBe('fault_detected');
    expect(errOut.rawSubsystems.sensors_pi.symptoms.some(s => s.symptom_code === 'SYM_SEN_TIMESTAMP_INVALID')).toBe(true);

    const preAborted = new AbortController();
    preAborted.abort();
    const abortedOut = await errReader({ requested: { subsystem: 'sensors_pi', terrarium_id: null, trigger_code: null }, role: 'owner', signal: preAborted.signal });
    expect(abortedOut.rawSubsystems.sensors_pi.status).toBe('timed_out');

    // Direct unit coverage for inspectScopeReportDiagnostics and DiagnosticService.inspectReportDiagnostics
    const { inspectScopeReportDiagnostics } = require('../lib/report-progress');
    expect(inspectScopeReportDiagnostics({ scopeId: '' })).toBeNull();
    const active = new Map([['k1', { scopeId: 'canopy' }]]);
    const receipts = new Map([['canopy', new Map([['r1', { status: 'failed', code: 'REPORT_GENERATION_FAILED' }]])]]);
    const diag = inspectScopeReportDiagnostics({
      activeReportProgress: active,
      terminalReportReceipts: receipts,
      weeklyReports: { getFailureForScope: () => '2026-W50' },
      getTerrariumPaths: () => ({ id: 'canopy' }),
      latestReportScope: () => ({ scopeId: 'canopy' }),
      scopeId: 'canopy'
    });
    expect(diag).toEqual({
      active_generation: true,
      recent_terminal_status: 'failed',
      recent_terminal_code: 'REPORT_GENERATION_FAILED',
      weekly_failed_week: '2026-W50'
    });
    const emptyDiag = inspectScopeReportDiagnostics({
      activeReportProgress: new Map([['k2', { scopeId: 'other' }]]),
      terminalReportReceipts: new Map(),
      weeklyReports: { getFailureForScope: () => null },
      getTerrariumPaths: () => { throw new Error('missing'); },
      latestReportScope: () => null,
      scopeId: 'canopy'
    });
    expect(emptyDiag).toEqual({
      active_generation: false,
      recent_terminal_status: 'none',
      recent_terminal_code: null,
      weekly_failed_week: null
    });

    const { createDiagnosticService } = require('../lib/services/diagnostic');
    const diagSvc = createDiagnosticService({
      fs, path, notesDir: root2, publicDir: root2, timelapseDir: root2,
      registry: { loadRegistry: () => ({ terrariums: [] }), getRegistryTerrariums: () => [], getTerrariumPaths: () => ({ notesDir: root2 }) }
    });
    expect(diagSvc.inspectReportDiagnostics('canopy')).toMatchObject({ active_generation: false, recent_terminal_status: 'none' });
  });

  test('retains reviewed_items faults, consults per-enclosure checks with fallback, reads snake_case backup retry error, and bounds async sensor tail reads', async () => {
    const root = trackTempDir(path.join(os.tmpdir(), 'ka05-hardening-'));
    const tailDir = path.join(root, 'tail-sensors');
    fs.mkdirSync(tailDir, { recursive: true });
    // Build a >70 KiB sensor log with stale prefix and fresh tail inside the last 64 KiB
    const staleLine = `${JSON.stringify({ timestamp: '2026-12-10T00:00:00Z', payload: 'x'.repeat(240) })}\n`;
    const freshLine = `${JSON.stringify({ timestamp: '2026-12-14T11:55:00Z' })}\n`;
    fs.writeFileSync(path.join(tailDir, '2026-12-14-sensors.jsonl'), staleLine.repeat(320) + freshLine);
    // Also include a newer empty file and an oversized single-line file without newline in the 64 KiB tail
    fs.writeFileSync(path.join(tailDir, '2026-12-16-sensors.jsonl'), '');
    fs.writeFileSync(path.join(tailDir, '2026-12-15-sensors.jsonl'), 'z'.repeat(70000));

    const fetchedIds = [];
    const reader = createTroubleshooterContextReader({
      fs, path, notesDir: root, publicDir: root, timelapseDir: root,
      piApiConfigured: () => true,
      registry: {
        loadRegistry: () => ({
          terrariums: [
            { id: 'ack-enc', name: 'Ack Enc', has_sensors: true, has_camera: false },
            { id: 'healthy-enc', name: 'Healthy Enc', has_sensors: true, has_camera: false },
            { id: 'unavail-check', name: 'Unavail Check', has_sensors: true, has_camera: false },
            { id: 'timedout-empty', name: 'Timedout Empty', has_sensors: true, has_camera: false },
            { id: 'timedout-stale', name: 'Timedout Stale', has_sensors: true, has_camera: false },
            { id: 'timedout-unusable', name: 'Timedout Unusable', has_sensors: true, has_camera: false },
            { id: 'ref-fresh', name: 'Ref Fresh', has_sensors: true, has_camera: false },
            { id: 'ref-stale', name: 'Ref Stale', has_sensors: true, has_camera: false }
          ]
        }),
        getRegistryTerrariums: r => r.terrariums,
        isReferenceZone: r => r.id.startsWith('ref-'),
        getTerrariumPaths: id => ({ sensorsDir: id === 'healthy-enc' ? tailDir : path.join(root, 'missing') })
      },
      getFleetReviewService: () => ({
        getSnapshot: async () => ({
          items: [],
          reviewed_items: [
            { terrarium_id: 'ack-enc', issue_type: 'sensor_source_unavailable' },
            { terrarium_id: 'ack-enc', issue_type: 'sensor_stale' },
            { terrarium_id: 'ack-enc', issue_type: 'basking_probe_unavailable' }
          ],
          enclosures: [
            { id: 'ack-enc', sensor_status: 'unavailable', checks: { sensor_source: { status: 'unavailable' } } },
            { id: 'healthy-enc', sensor_status: 'available', checks: { sensor_source: { status: 'available' } } },
            { id: 'unavail-check', sensor_status: 'unavailable', checks: { sensor_source: { status: 'unavailable' } } },
            { id: 'timedout-empty', sensor_status: 'timeout', checks: { sensor_source: { status: 'timeout' } } },
            { id: 'timedout-stale', sensor_status: 'timeout', checks: { sensor_source: { status: 'timeout' } } },
            { id: 'timedout-unusable', sensor_status: 'timeout', checks: { sensor_source: { status: 'timeout' } } }
          ]
        })
      }),
      sensorsService: {
        fetchLatest: async terrarium => {
          fetchedIds.push(terrarium.id);
          if (terrarium.id === 'timedout-empty') {
            return { contract_version: 'sensor-telemetry-v2', probe_series: [], timestamp: null, readings: {} };
          }
          if (terrarium.id === 'timedout-stale') {
            return {
              contract_version: 'sensor-telemetry-v2',
              mode: 'cycling',
              heater_active: true,
              timestamp: '2026-12-14T10:00:00Z',
              probe_series: [{ series_id: 'p1', label: 'Warm', role: 'enclosure', observed_at: '2026-12-14T10:00:00Z' }],
              readings: { p1: { temp_c: 26 } }
            };
          }
          if (terrarium.id === 'timedout-unusable') {
            return {
              contract_version: 'sensor-telemetry-v2',
              timestamp: '2026-12-14T11:55:00Z',
              probe_series: [{ series_id: 'p1', label: 'Warm', role: 'enclosure' }],
              readings: { p1: { temp_c: null, humidity_pct: null, fault: true } }
            };
          }
          if (terrarium.id === 'ref-fresh') {
            return {
              contract_version: 'sensor-telemetry-v2',
              timestamp: '2026-12-14T11:55:00Z',
              probe_series: [{ series_id: 'r1', label: 'Room', role: 'reference', timestamp: '2026-12-14T11:55:00Z' }],
              readings: { r1: { humidity_pct: 52 } }
            };
          }
          return {
            contract_version: 'sensor-telemetry-v2',
            timestamp: '2099-01-01T00:00:00Z',
            probe_series: [{ series_id: 'r2', label: 'Hall', role: 'reference' }],
            readings: { r2: { temp_c: 21, timestamp: '2099-01-01T00:00:00Z' } }
          };
        }
      },
      backupScheduler: {
        inspectStatus: () => ({
          schedule_enabled: true,
          state: 'failed',
          code: null,
          retry_state: { last_error_code: 'BACKUP_DELIVERY_DISK_FULL' },
          last_attempt: { error_code: 'SECONDARY_CODE' }
        })
      },
      now: () => Date.parse('2026-12-14T12:00:00Z')
    });

    const out = await reader({ requested: { subsystem: 'all', terrarium_id: null, trigger_code: null }, role: 'owner' });
    const senFacts = new Map(out.rawSubsystems.sensors_pi.facts.map(f => [f.local_key, f.value]));
    expect(senFacts.get('sen_ack-enc')).toMatchObject({ live_status: 'unavailable', stale_probe_count: 1, basking_probe_fault_count: 1 });
    expect(senFacts.get('sen_healthy-enc')).toMatchObject({ live_status: 'available', cache_status: 'fresh', stale_probe_count: 0 });
    expect(senFacts.get('sen_unavail-check')).toMatchObject({ live_status: 'unavailable' });
    expect(senFacts.get('sen_timedout-empty')).toMatchObject({ live_status: 'unavailable', stale_probe_count: 0 });
    expect(senFacts.get('sen_timedout-stale')).toMatchObject({ live_status: 'stale', stale_probe_count: 1 });
    expect(senFacts.get('sen_timedout-unusable')).toMatchObject({ live_status: 'unavailable', stale_probe_count: 1 });
    expect(senFacts.get('sen_ref-fresh')).toMatchObject({ live_status: 'available', stale_probe_count: 0 });
    expect(senFacts.get('sen_ref-stale')).toMatchObject({ live_status: 'stale', stale_probe_count: 1 });
    // Fallback ran ONLY for scopes Fleet Review did not evaluate (timed-out enclosures and reference zones)
    expect(fetchedIds).toEqual(['timedout-empty', 'timedout-stale', 'timedout-unusable', 'ref-fresh', 'ref-stale']);
    expect(out.rawSubsystems.sensors_pi.symptoms.some(s => s.terrarium_id === 'ack-enc' && s.symptom_code === SYMPTOM_CODES.SYM_SEN_PROBE_STALE_OR_MISSING)).toBe(true);
    expect(out.rawSubsystems.sensors_pi.symptoms.some(s => s.terrarium_id === 'ack-enc' && s.symptom_code === SYMPTOM_CODES.SYM_SEN_PROBE_INVENTORY_OR_BASKING_CONFLICT)).toBe(true);
    expect(out.rawSubsystems.sensors_pi.symptoms.some(s => s.terrarium_id === 'timedout-empty' && s.symptom_code === SYMPTOM_CODES.SYM_SEN_PI_UNREACHABLE)).toBe(true);
    expect(out.rawSubsystems.sensors_pi.symptoms.some(s => s.terrarium_id === 'timedout-stale' && s.symptom_code === SYMPTOM_CODES.SYM_SEN_PROBE_STALE_OR_MISSING)).toBe(true);
    expect(out.rawSubsystems.sensors_pi.symptoms.some(s => s.terrarium_id === 'timedout-unusable' && s.symptom_code === SYMPTOM_CODES.SYM_SEN_PI_UNREACHABLE)).toBe(true);
    expect(out.rawSubsystems.sensors_pi.symptoms.some(s => s.terrarium_id === 'ref-stale' && s.symptom_code === SYMPTOM_CODES.SYM_SEN_TIMESTAMP_INVALID)).toBe(true);
    expect(out.rawSubsystems.backup_diagnostics.facts[0].value.schedule_error_code).toBe('BACKUP_DELIVERY_DISK_FULL');

    // Async tail read handles short-read / unreadable files and interrupts cleanly on abort
    let releaseSlowRead;
    let markClosed;
    const closedAfterAbort = new Promise(resolve => { markClosed = resolve; });
    const fakeFs = {
      constants: fs.constants,
      accessSync: () => { throw new Error('no'); },
      existsSync: () => false,
      promises: {
        readdir: async () => ['2026-12-14-sensors.jsonl', '2026-12-13-sensors.jsonl', '2026-12-12-sensors.jsonl'],
        open: async filePath => {
          if (filePath.includes('2026-12-14')) throw new Error('EACCES');
          if (filePath.includes('2026-12-13')) {
            return {
              stat: async () => ({ size: 10 }),
              read: async () => ({ bytesRead: 0 }),
              close: async () => { throw new Error('close-err'); }
            };
          }
          return {
            stat: async () => ({ size: 100 }),
            read: () => new Promise(resolve => { releaseSlowRead = () => resolve({ bytesRead: 0 }); }),
            close: async () => { markClosed(true); }
          };
        }
      }
    };
    const abortTailReader = createTroubleshooterContextReader({
      fs: fakeFs, path, notesDir: root, publicDir: root, timelapseDir: root,
      piApiConfigured: () => false,
      registry: {
        loadRegistry: () => ({ terrariums: [{ id: 'slow-tail', name: 'Slow Tail', has_sensors: true, has_camera: false }] }),
        getRegistryTerrariums: r => r.terrariums,
        isReferenceZone: () => false,
        getTerrariumPaths: () => ({ sensorsDir: '/virtual-sensors' })
      },
      perCollectorTimeoutMs: 25,
      totalDeadlineMs: 120
    });
    const tailTimedOut = await abortTailReader({ requested: { subsystem: 'sensors_pi', terrarium_id: null, trigger_code: null }, role: 'owner' });
    expect(tailTimedOut.rawSubsystems.sensors_pi.status).toBe('timed_out');
    releaseSlowRead();
    expect(await closedAfterAbort).toBe(true);

    // Real Fleet Review cancellation stops scan on timeout and avoids extra fallback after total abort
    const { createFleetReviewService } = require('../lib/services/fleet-review');
    const fleetSignals = [];
    const fleetService = createFleetReviewService({
      fs, path, crypto: require('crypto'), notesDir: root,
      listTerrariums: () => [{ id: 'c1', name: 'C1', has_sensors: true, has_camera: false }],
      readBaseline: () => ({}),
      readConfig: () => ({}),
      readSensors: (_t, opts) => {
        fleetSignals.push(opts?.signal);
        return new Promise(resolve => { opts?.signal?.addEventListener('abort', () => resolve(null), { once: true }); });
      },
      readSensorHistory: (_t, _w, { signal }) => new Promise(resolve => { signal.addEventListener('abort', () => resolve(null), { once: true }); }),
      readCameras: async () => ({})
    });
    const fallbackSpy = jest.fn(async () => ({ status: 'available' }));
    const cancelFleetReader = createTroubleshooterContextReader({
      fs, path, notesDir: root, publicDir: root, timelapseDir: root,
      piApiConfigured: () => true,
      registry: {
        loadRegistry: () => ({ terrariums: [{ id: 'c1', name: 'C1', has_sensors: true, has_camera: false }] }),
        getRegistryTerrariums: r => r.terrariums,
        isReferenceZone: () => false,
        getTerrariumPaths: () => ({ sensorsDir: path.join(root, 'missing') })
      },
      getFleetReviewService: () => fleetService,
      sensorsService: { fetchLatest: fallbackSpy },
      perCollectorTimeoutMs: 30,
      totalDeadlineMs: 30
    });
    const cancelledFleetOut = await cancelFleetReader({ requested: { subsystem: 'sensors_pi', terrarium_id: null, trigger_code: null }, role: 'owner' });
    expect(cancelledFleetOut.rawSubsystems.sensors_pi.status).toBe('timed_out');
    expect(fleetSignals).toHaveLength(1);
    expect(fleetSignals[0].aborted).toBe(true);
    expect(fallbackSpy).not.toHaveBeenCalled();
  });
});
