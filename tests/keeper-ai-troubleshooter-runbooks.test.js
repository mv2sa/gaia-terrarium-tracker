'use strict';

const {
  RUNBOOK_CATALOG_VERSION,
  SUBSYSTEM_IDS,
  IN_APP_TARGETS,
  SYMPTOM_CODES,
  TRIGGER_CODE_ALLOWLIST,
  RUNBOOKS,
  RUNBOOKS_BY_ID,
  RUNBOOK_BY_SYMPTOM,
  STEPS_BY_ID,
  matchRunbooksForSymptoms,
  findRunbookForSymptom,
  findRunbookStep
} = require('../lib/keeper-ai/troubleshooter-runbooks');
const { checkForbiddenPhrases, checkMedicalAndDirectives } = require('../lib/keeper-ai/safety-rules');

describe('KA-05 curated Gaia runbook catalog', () => {
  test('catalog version, subsystem list, and structures are deeply frozen', () => {
    expect(RUNBOOK_CATALOG_VERSION).toBe('gaia-runbooks-v1');
    expect(SUBSYSTEM_IDS).toEqual(['sensors_pi', 'camera', 'reports', 'timelapse', 'backup_diagnostics']);
    expect(Object.isFrozen(RUNBOOKS)).toBe(true);
    expect(Object.isFrozen(RUNBOOKS_BY_ID)).toBe(true);
    expect(Object.isFrozen(RUNBOOK_BY_SYMPTOM)).toBe(true);
    expect(Object.isFrozen(STEPS_BY_ID)).toBe(true);
    expect(Object.isFrozen(IN_APP_TARGETS)).toBe(true);
    expect(RUNBOOKS.length).toBeGreaterThanOrEqual(20);
  });

  test('every non-unmatched symptom code maps to a valid curated runbook and every trigger code is valid', () => {
    const subsystemSet = new Set(SUBSYSTEM_IDS);
    expect(findRunbookForSymptom(SYMPTOM_CODES.SYM_UNMATCHED)).toBeNull();
    const mappedCodes = Object.values(SYMPTOM_CODES).filter(code => code !== SYMPTOM_CODES.SYM_UNMATCHED);
    for (const code of mappedCodes) {
      const rb = findRunbookForSymptom(code);
      expect(rb).not.toBeNull();
      expect(RUNBOOKS_BY_ID[rb.runbook_id]).toBe(rb);
      expect(subsystemSet.has(rb.subsystem)).toBe(true);
    }
    for (const [, mapping] of Object.entries(TRIGGER_CODE_ALLOWLIST)) {
      expect(subsystemSet.has(mapping.subsystem)).toBe(true);
      expect(Object.hasOwn(SYMPTOM_CODES, mapping.symptom_code)).toBe(true);
      expect(findRunbookForSymptom(mapping.symptom_code)).not.toBeNull();
    }
  });

  test('every runbook and step has unique IDs, valid actors/targets, and safe copy', () => {
    const runbookIds = new Set();
    const stepIds = new Set();
    const shellOrPath = /`|sudo |systemctl |docker |rm -rf|https?:\/\/|\/etc\/|\/var\/|\u2014/i;
    for (const rb of RUNBOOKS) {
      expect(rb.runbook_id).toMatch(/^RB-[A-Z]{3}-\d{2}$/);
      expect(runbookIds.has(rb.runbook_id)).toBe(false);
      runbookIds.add(rb.runbook_id);
      expect(['keeper', 'owner']).toContain(rb.required_role);
      expect(rb.doc_reference).toMatch(/^docs\/[a-z0-9/_-]+\.md$/);
      expect(rb.steps.length).toBeGreaterThanOrEqual(2);
      for (const [index, step] of rb.steps.entries()) {
        expect(step.step_id).toMatch(/^STEP-[A-Z]{3}-\d{2}-[A-Z]$/);
        expect(stepIds.has(step.step_id)).toBe(false);
        stepIds.add(step.step_id);
        expect(step.default_order).toBe(index + 1);
        expect(['keeper', 'owner', 'operator']).toContain(step.actor);
        expect(step.in_app_target === null || Object.hasOwn(IN_APP_TARGETS, step.in_app_target)).toBe(true);
        expect(findRunbookStep(step.step_id)).toMatchObject({ step_id: step.step_id, runbook_id: rb.runbook_id });
        for (const copy of [rb.title, rb.summary, step.title, step.instruction, step.safety_note].filter(Boolean)) {
          expect(shellOrPath.test(copy)).toBe(false);
          expect(() => checkForbiddenPhrases(copy)).not.toThrow();
          expect(() => checkMedicalAndDirectives(copy)).not.toThrow();
        }
      }
    }
    expect(findRunbookStep('STEP-NON-99-Z')).toBeNull();
    expect(findRunbookStep(null)).toBeNull();
    expect(findRunbookForSymptom(null)).toBeNull();
  });

  test('matchRunbooksForSymptoms deduplicates and excludes unmatched or unknown codes', () => {
    const matched = matchRunbooksForSymptoms([
      SYMPTOM_CODES.SYM_SEN_PI_UNREACHABLE,
      SYMPTOM_CODES.SYM_SEN_PI_API_ERROR,
      SYMPTOM_CODES.SYM_UNMATCHED,
      'UNKNOWN_CODE',
      null,
      SYMPTOM_CODES.SYM_RPT_RESTORE_BLOCKED
    ]);
    expect(matched.map(r => r.runbook_id)).toEqual(['RB-SEN-02', 'RB-RPT-01']);
    expect(matchRunbooksForSymptoms(null)).toEqual([]);
  });
});
