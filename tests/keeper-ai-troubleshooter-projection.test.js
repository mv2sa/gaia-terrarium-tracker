'use strict';

const { buildDiagnosticSnapshot } = require('../lib/keeper-ai/troubleshooter-facts');
const { buildDemoDiagnosticSnapshot } = require('../lib/keeper-ai/troubleshooter-demo');
const {
  TROUBLESHOOTER_PROJECTION_VERSION,
  TROUBLESHOOTER_PROMPT_LIMIT_BYTES,
  EXCLUDED_CATEGORIES,
  buildTroubleshooterProjection
} = require('../lib/keeper-ai/troubleshooter-projection');
const { SYMPTOM_CODES } = require('../lib/keeper-ai/troubleshooter-runbooks');
const { createTroubleshooterContextReader } = require('../lib/route-wiring/keeper-ai-troubleshooter-context');

function sampleSnapshot(extraFacts = []) {
  return buildDiagnosticSnapshot({
    role: 'owner',
    requested: { subsystem: 'all', terrarium_id: 'canopy', trigger_code: null },
    nowMs: Date.parse('2026-12-14T12:00:00Z'),
    rawSubsystems: {
      sensors_pi: {
        status: 'fault_detected',
        checked_count: 1,
        facts: [
          { local_key: 'hub', category: 'pi_connectivity', label: 'Pi sensor hub status', value: { pi_api_configured: true, stale_probe_count: 2 } },
          ...extraFacts
        ],
        symptoms: [{ symptom_code: SYMPTOM_CODES.SYM_SEN_PI_UNREACHABLE, severity: 'error', terrarium_id: 'canopy', enclosure_name: 'Canopy', fact_ids: ['hub'], source: 'server' }]
      },
      camera: {
        status: 'ok',
        checked_count: 1,
        facts: [{ local_key: 'cam', category: 'camera_freshness', terrarium_id: 'canopy', scope_name: 'Canopy', label: 'Camera', value: { frame_age_hours: 1.5, coverage_pct: 95, gap_minutes: 10 } }],
        symptoms: []
      },
      reports: { status: 'ok', checked_count: 1, facts: [], symptoms: [] },
      timelapse: { status: 'ok', checked_count: 1, facts: [], symptoms: [] },
      backup_diagnostics: { status: 'ok', checked_count: 1, facts: [], symptoms: [] }
    }
  });
}

describe('KA-05 troubleshooter projection', () => {
  test('registered navigation survives matching redactions without sending the raw IDs to AI', async () => {
    const ids = ['1234567890', '1234567891'];
    const reader = createTroubleshooterContextReader({
      registry: { loadRegistry: () => ids.map(id => ({ id })), getRegistryTerrariums: rows => rows, isReferenceZone: () => false },
      fs: { constants: { W_OK: 2 }, accessSync: jest.fn() }, notesDir: 'synthetic',
      diagnosticService: { inspectReportDiagnostics: () => ({ recent_terminal_status: 'uncertain' }) }
    });
    const inspect = async id => {
      const requested = { subsystem: 'reports', terrarium_id: id };
      return { ...await reader({ requested, role: 'keeper' }), role: 'keeper', requested };
    };
    const options = await inspect(null), snapshot = buildDiagnosticSnapshot(options);
    expect(snapshot.symptoms.map(s => s.navigation_id)).toEqual(ids);
    expect(snapshot.symptoms.map(s => s.terrarium_id)).toEqual(['[redacted-phone]', '[redacted-phone]']);
    const targeted = await inspect(ids[0]);
    expect([...targeted.navigationIds]).toEqual([ids[0]]);
    const scoped = buildDiagnosticSnapshot(targeted);
    expect(scoped.requested).toMatchObject({ terrarium_id: '[redacted-phone]', navigation_id: ids[0] });
    const projected = buildTroubleshooterProjection({ snapshot: scoped, provider: 'google', model: { id: 'gemini-example' } });
    expect(projected.projectionText).not.toMatch(/123456789[01]|navigation_id/);
    expect(buildDiagnosticSnapshot({ ...options, navigationIds: new Set() }).symptoms[0]).not.toHaveProperty('navigation_id');
  });

  test('projects normalized D-* facts with scalar annotations and deterministic hashes', () => {
    const snapshot = sampleSnapshot();
    const first = buildTroubleshooterProjection({ snapshot, model: { id: 'gemini-4-argon', name: 'Gemini 4 Argon' }, provider: 'google' });
    const second = buildTroubleshooterProjection({ snapshot, model: { id: 'gemini-4-argon', name: 'Gemini 4 Argon' }, provider: 'google' });

    expect(first.projectionVersion).toBe(TROUBLESHOOTER_PROJECTION_VERSION);
    expect(first.preparedProjectionHash).toBe(second.preparedProjectionHash);
    expect(first.manifest.projection_bytes).toBeLessThanOrEqual(TROUBLESHOOTER_PROMPT_LIMIT_BYTES);
    expect(first.manifest.excluded_categories).toEqual([...EXCLUDED_CATEGORIES]);
    expect(first.allowedRunbookIds.has('RB-SEN-02')).toBe(true);
    expect(first.allowedStepIds.has('STEP-SEN-02-A')).toBe(true);
    expect(first.allowedSymptomCodes.has(SYMPTOM_CODES.SYM_SEN_PI_UNREACHABLE)).toBe(true);
    expect(first.projectionText).toContain('1.5h@');
    expect(first.projectionText).toContain('95%@');
    expect(first.projectionText).toContain('10 min@');
    expect(first.projectionText).toContain('SYMPTOMS ');
    expect(first.projectionText).toContain('MATCHED_RUNBOOKS ');
  });

  test('refuses demo, invalid, or unmatched snapshots with closed codes', () => {
    expect(() => buildTroubleshooterProjection({ snapshot: null })).toThrow('Invalid diagnostic snapshot.');
    expect(() => buildTroubleshooterProjection({ snapshot: buildDemoDiagnosticSnapshot() })).toThrow('Invalid diagnostic snapshot.');
    const noMatch = buildDiagnosticSnapshot({
      role: 'keeper',
      requested: { subsystem: 'reports', terrarium_id: null, trigger_code: 'UNMAPPED_ERR' },
      rawSubsystems: { reports: { status: 'ok', checked_count: 1, facts: [], symptoms: [] } }
    });
    expect(() => buildTroubleshooterProjection({ snapshot: noMatch })).toThrow(/No curated runbook/);
  });

  test('enforces exact 32 KiB projection limit with explicit omissions and sanitizes model names', () => {
    const manyFacts = Array.from({ length: 180 }, (_, idx) => ({
      local_key: `extra_${idx}`,
      category: 'enclosure_sensors',
      terrarium_id: 'canopy',
      scope_name: 'Canopy',
      label: `Extra diagnostic fact entry number ${idx} with descriptive text`,
      value: { stale_probe_count: idx, status: 'unavailable', detail: 'normalized telemetry state summary value' }
    }));
    const projected = buildTroubleshooterProjection({
      snapshot: sampleSnapshot(manyFacts),
      model: { id: 'openai/gpt-5.4-mini', name: '/private/path/bad-model' },
      provider: 'openrouter'
    });
    expect(Buffer.byteLength(projected.projectionText, 'utf8')).toBeLessThanOrEqual(TROUBLESHOOTER_PROMPT_LIMIT_BYTES);
    expect(projected.manifest.compacted).toBe(true);
    expect(projected.manifest.omissions.length).toBeGreaterThan(0);
    expect(projected.projectionText).toContain('Additional diagnostic facts omitted due to projection byte budget.');
    expect(projected.manifest.model.id).toBe('openai/gpt-5.4-mini');
    expect(projected.manifest.model.name).not.toContain('/private/path');

    // Unallowlisted model id and omitted model name sanitize cleanly without leaking paths
    const fallbackProjected = buildTroubleshooterProjection({
      snapshot: sampleSnapshot(),
      model: { id: 'bad/../model', name: '' },
      provider: 'google'
    });
    expect(fallbackProjected.manifest.model.id).not.toContain('..');
    expect(fallbackProjected.manifest.model.name).toBe(fallbackProjected.manifest.model.id);

    const allowlistedName = buildTroubleshooterProjection({
      snapshot: sampleSnapshot(),
      model: { id: 'models/gemini-2.5-flash', name: 'models/gemini-2.5-flash' },
      provider: 'google'
    });
    expect(allowlistedName.manifest.model.name).toBe('models/gemini-2.5-flash');
  });

  test('rejects with 413 PROJECTION_TOO_LARGE when mandatory symptom/runbook block exceeds 32 KiB budget', () => {
    const manySymptoms = Array.from({ length: 240 }, (_, idx) => ({
      symptom_code: SYMPTOM_CODES.SYM_SEN_PI_UNREACHABLE,
      severity: 'error',
      terrarium_id: `enclosure-long-identifier-${String(idx).padStart(3, '0')}`,
      enclosure_name: `Enclosure Long Diagnostic Scope Name Number ${String(idx).padStart(3, '0')}`,
      fact_ids: ['hub'],
      source: 'server'
    }));
    const oversizedSnapshot = buildDiagnosticSnapshot({
      role: 'owner',
      requested: { subsystem: 'all', terrarium_id: null, trigger_code: null },
      nowMs: Date.parse('2026-12-14T12:00:00Z'),
      rawSubsystems: {
        sensors_pi: {
          status: 'fault_detected',
          checked_count: manySymptoms.length,
          facts: [
            { local_key: 'hub', category: 'pi_connectivity', label: 'Pi sensor hub status', value: { pi_api_configured: true } }
          ],
          symptoms: manySymptoms
        },
        camera: { status: 'ok', checked_count: 0, facts: [], symptoms: [] },
        reports: { status: 'ok', checked_count: 0, facts: [], symptoms: [] },
        timelapse: { status: 'ok', checked_count: 0, facts: [], symptoms: [] },
        backup_diagnostics: { status: 'ok', checked_count: 0, facts: [], symptoms: [] }
      }
    });

    expect(() => buildTroubleshooterProjection({
      snapshot: oversizedSnapshot,
      model: { id: 'gemini-4-argon', name: 'Gemini 4 Argon' },
      provider: 'google'
    })).toThrow(expect.objectContaining({ code: 'PROJECTION_TOO_LARGE', status: 413 }));
  });
});
