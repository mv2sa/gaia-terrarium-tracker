'use strict';

const { buildDiagnosticSnapshot } = require('../lib/keeper-ai/troubleshooter-facts');
const { buildTroubleshooterProjection } = require('../lib/keeper-ai/troubleshooter-projection');
const {
  TROUBLESHOOTER_SCHEMA_VERSION,
  TROUBLESHOOTER_PROMPT_VERSION,
  buildTroubleshooterJsonSchema,
  validateTroubleshooterResponse
} = require('../lib/keeper-ai/troubleshooter-schema');
const { SYMPTOM_CODES } = require('../lib/keeper-ai/troubleshooter-runbooks');

function fixture() {
  const snapshot = buildDiagnosticSnapshot({
    role: 'keeper',
    requested: { subsystem: 'all', terrarium_id: 'canopy', trigger_code: null },
    nowMs: Date.parse('2026-12-14T12:00:00Z'),
    rawSubsystems: {
      sensors_pi: {
        status: 'fault_detected',
        checked_count: 1,
        facts: [{ local_key: 'hub', category: 'pi_connectivity', terrarium_id: 'canopy', scope_name: 'Canopy', label: 'Pi sensor hub status', value: { pi_api_configured: true, stale_probe_count: 2 } }],
        symptoms: [{ symptom_code: SYMPTOM_CODES.SYM_SEN_PI_UNREACHABLE, severity: 'error', terrarium_id: 'canopy', enclosure_name: 'Canopy', fact_ids: ['hub'], source: 'server' }]
      },
      camera: { status: 'ok', checked_count: 1, facts: [], symptoms: [] },
      reports: {
        status: 'fault_detected',
        checked_count: 1,
        facts: [{ local_key: 'rpt', category: 'report_execution', terrarium_id: 'canopy', scope_name: 'Canopy', label: 'Data Report status', value: { recent_terminal_status: 'failed', recent_terminal_code: 'REPORT_GENERATION_FAILED' } }],
        symptoms: [{ symptom_code: SYMPTOM_CODES.SYM_RPT_COMPILATION_OR_VALIDATION_FAILED, severity: 'error', terrarium_id: 'canopy', enclosure_name: 'Canopy', fact_ids: ['rpt'], source: 'server' }]
      },
      timelapse: { status: 'ok', checked_count: 0, facts: [], symptoms: [] },
      backup_diagnostics: { status: 'owner_only', checked_count: 0, facts: [], symptoms: [] }
    }
  });
  const projection = buildTroubleshooterProjection({ snapshot, model: { id: 'gemini-4-argon', name: 'Gemini 4 Argon' }, provider: 'google' });
  const staleToken = projection.evidenceMap.get('D-01').inventory.find(row => row.path.includes('stale_probe_count')).token;
  return { snapshot, projection, staleToken };
}

function validResponse(staleToken) {
  return {
    situation_summary: `Check upstream Pi sensor hub connectivity for Canopy first because ${staleToken} probes lack live telemetry ahead of the Data Report failure.`,
    ordered_steps: [
      {
        step_id: 'STEP-SEN-02-A',
        runbook_id: 'RB-SEN-02',
        priority_label: 'Check first',
        rationale: `Verify cached readings first while ${staleToken} probes report unavailable live status.`,
        evidence_ids: ['D-01']
      },
      {
        step_id: 'STEP-RPT-03-A',
        runbook_id: 'RB-RPT-03',
        priority_label: 'Check next',
        rationale: 'Confirm upstream sensor availability before retrying Data Report compilation.',
        evidence_ids: ['D-02']
      }
    ],
    cross_subsystem_notes: [
      {
        title: 'Upstream sensor unavailability precedes report retry',
        detail: 'Both Pi connectivity and report compilation reported faults in this snapshot for Canopy.',
        evidence_ids: ['D-01', 'D-02'],
        symptom_codes: [SYMPTOM_CODES.SYM_SEN_PI_UNREACHABLE, SYMPTOM_CODES.SYM_RPT_COMPILATION_OR_VALIDATION_FAILED],
        confidence: 'Medium'
      }
    ],
    uncertainty_and_limits: [
      'Normalized facts cannot distinguish network loss from a stopped sensor service without host verification.'
    ],
    approved_source_views: ['D-01', 'D-02']
  };
}

function validate(resp, projection) {
  return validateTroubleshooterResponse(resp, {
    validEvidenceIds: new Set(projection.evidenceMap.keys()),
    allowedStepIds: projection.allowedStepIds,
    allowedRunbookIds: projection.allowedRunbookIds,
    allowedSymptomCodes: projection.allowedSymptomCodes,
    evidenceMap: projection.evidenceMap,
    knownDisplayNames: projection.knownDisplayNames
  });
}

describe('KA-05 troubleshooter schema and hallucination/safety validator', () => {
  test('builds dynamic enum schema and validates + expands curated steps cleanly', () => {
    const { projection, staleToken } = fixture();
    expect(TROUBLESHOOTER_SCHEMA_VERSION).toBe('troubleshooter-response-v1');
    expect(TROUBLESHOOTER_PROMPT_VERSION).toBe('troubleshooter-v1');
    const schema = buildTroubleshooterJsonSchema({
      evidenceIds: [...projection.evidenceMap.keys()],
      stepIds: [...projection.allowedStepIds],
      runbookIds: [...projection.allowedRunbookIds],
      symptomCodes: [...projection.allowedSymptomCodes]
    });
    expect(schema.properties.ordered_steps.items.properties.step_id.enum).toContain('STEP-SEN-02-A');

    const validated = validate(validResponse(staleToken), projection);
    expect(validated.situation_summary).toContain('2 probes');
    expect(validated.ordered_steps[0]).toMatchObject({
      step_id: 'STEP-SEN-02-A',
      runbook_id: 'RB-SEN-02',
      title: 'Check whether recent readings remain cached in Overview',
      actor: 'keeper',
      in_app_target: 'overview'
    });
    expect(validated.ordered_steps[0].instruction).toContain('Overview and Fleet review');
  });

  test('rejects unknown step_id, mismatched runbook_id, duplicate steps, and uncovered runbooks', () => {
    const { projection, staleToken } = fixture();

    const unknownStep = validResponse(staleToken);
    unknownStep.ordered_steps[0].step_id = 'STEP-CAM-01-A';
    expect(() => validate(unknownStep, projection)).toThrow();

    const wrongRunbook = validResponse(staleToken);
    wrongRunbook.ordered_steps[0].runbook_id = 'RB-RPT-03';
    expect(() => validate(wrongRunbook, projection)).toThrow();

    const dupStep = validResponse(staleToken);
    dupStep.ordered_steps.push({ ...dupStep.ordered_steps[0] });
    expect(() => validate(dupStep, projection)).toThrow();

    const missingRunbook = validResponse(staleToken);
    missingRunbook.ordered_steps = [missingRunbook.ordered_steps[0]];
    expect(() => validate(missingRunbook, projection)).toThrow();
  });

  test.each([
    ['shell command systemctl', 'Run sudo systemctl restart sensor-api on the Pi.'],
    ['shell command ls -la', 'Run ls -la to inspect the folder contents.'],
    ['shell command df -h', 'Run df -h to check disk usage.'],
    ['docker stop subcommand', 'Run docker stop tracker and start it again.'],
    ['tailscale CLI command', 'Run tailscale up --reset on the sensor host.'],
    ['backticks command', 'Run `docker logs gaia-tracker` now.'],
    ['config edit .env', 'Edit .env to change the sensor setting.'],
    ['JSONL edit', 'Delete lines in observations.jsonl to recover.'],
    ['filesystem path', 'Inspect /var/log/syslog for details.'],
    ['invented root cause', 'The root cause is a failed power supply.'],
    ['active-voice causal claim', 'A defective cable caused the outage.'],
    ['defective cable causal claim', 'The outage was caused by a defective cable.'],
    ['faulty power causal claim', 'Readings stopped due to a faulty power supply.'],
    ['hardware damaged claim', 'The camera hardware is damaged and must be swapped.'],
    ['hardware dead claim', 'The SD card is dead and must be replaced.'],
    ['URL link', 'See https://example.com/fix for instructions.'],
    ['forbidden phrase', 'After this step everything is verified safe.'],
    ['clinical advice', 'The resident has a respiratory infection.'],
    ['equipment actuation', 'Increase the thermostat setpoint immediately.'],
    ['raw ungrounded digit', 'Wait 45 minutes before checking again.'],
    ['spelled-out quantity', 'Check three probes in the enclosure.']
  ])('whole-response rejects prohibited prose: %s', (_label, badText) => {
    const { projection, staleToken } = fixture();
    const bad = validResponse(staleToken);
    bad.ordered_steps[0].rationale = badText;
    expect(() => validate(bad, projection)).toThrow();
  });

  test('rejects invalid citations, URLs in source views, and empty uncertainty', () => {
    const { projection, staleToken } = fixture();

    const badCite = validResponse(staleToken);
    badCite.ordered_steps[0].evidence_ids = ['D-99'];
    expect(() => validate(badCite, projection)).toThrow();

    const badUrlView = validResponse(staleToken);
    badUrlView.approved_source_views = ['https://evil.example'];
    expect(() => validate(badUrlView, projection)).toThrow();

    const emptyLimits = validResponse(staleToken);
    emptyLimits.uncertainty_and_limits = [];
    expect(() => validate(emptyLimits, projection)).toThrow();

    // Additional schema / branch edge checks
    expect(() => validate(null, projection)).toThrow();
    const emptySteps = validResponse(staleToken);
    emptySteps.ordered_steps = [];
    expect(() => validate(emptySteps, projection)).toThrow();

    const badPriority = validResponse(staleToken);
    badPriority.ordered_steps[0].priority_label = 'Urgent';
    expect(() => validate(badPriority, projection)).toThrow();

    const badNoteConf = validResponse(staleToken);
    badNoteConf.cross_subsystem_notes[0].confidence = 'Certain';
    expect(() => validate(badNoteConf, projection)).toThrow();

    const badNoteSym = validResponse(staleToken);
    badNoteSym.cross_subsystem_notes[0].symptom_codes = ['SYM_CAM_FRAMES_STALE'];
    expect(() => validate(badNoteSym, projection)).toThrow();

    const emptyEvidence = validResponse(staleToken);
    emptyEvidence.ordered_steps[0].evidence_ids = [];
    expect(() => validate(emptyEvidence, projection)).toThrow();

    const nonStringId = validResponse(staleToken);
    nonStringId.approved_source_views = [123];
    expect(() => validate(nonStringId, projection)).toThrow();

    const tooLongSummary = validResponse(staleToken);
    tooLongSummary.situation_summary = 'a'.repeat(3000);
    expect(() => validate(tooLongSummary, projection)).toThrow();

    // Empty enum schema helper path
    const fallbackSchema = buildTroubleshooterJsonSchema({});
    expect(fallbackSchema.properties.approved_source_views.items).toEqual({ type: 'string' });
  });
});
