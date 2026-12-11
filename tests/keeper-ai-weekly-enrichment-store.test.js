'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const {
  createWeeklyEnrichmentStore,
  WEEKLY_ENRICHMENT_CONTRACT,
  WEEKLY_JOB_CONTRACT,
  JOB_STATUSES
} = require('../lib/keeper-ai/weekly-enrichment-store');
const { RETENTION_MS } = require('../lib/keeper-ai/artifact-io');

describe('weekly enrichment sidecar and durable job store', () => {
  let dir, store, now, revisionId, record, job;
  const scope = { id: 'canopy', kind: 'enclosure', name: 'Canopy' };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'weekly-ai-'));
    now = Date.parse('2026-01-03T05:00:00.000Z');
    revisionId = `weekly-enclosure-2026-01-03-${now}`;
    const isoNow = new Date(now).toISOString();
    record = {
      contract_version: WEEKLY_ENRICHMENT_CONTRACT,
      scope: { id: scope.id, kind: scope.kind, name: scope.name },
      revision_id: revisionId,
      saturday: '2026-01-03',
      report_saved_at: isoNow,
      generated_at: isoNow,
      expires_at: new Date(now + RETENTION_MS).toISOString(),
      snapshot_id: 'snap-weekly-1',
      question: 'Synthesize longitudinal patterns.',
      notes_included: false,
      manifest: { scope_name: 'Canopy', sections: ['Weekly Comparisons'], evidence_count: 1, record_count: 4, notes_included: false, snapshot_id: 'snap-weekly-1' },
      response: {
        answer: 'Temperatures remained steady compared with prior windows.',
        evidence_backed_findings: [{
          title: 'Stable weekly temperature',
          detail: 'Current week matches the one-month baseline.',
          evidence_ids: ['ev_weekly_current_1_temp_c'],
          review_order: 'Review first',
          confidence: 'Medium'
        }],
        missing_limited_evidence: ['Three-month window was unavailable.'],
        manual_questions_checks: ['Inspect probe calibration dates.'],
        approved_source_views: ['ev_weekly_current_1_temp_c']
      },
      provenance: {
        provider: 'Google',
        model: 'gemini-4-argon',
        model_version: 'gemini-4-argon',
        execution: 'provider',
        generated_at: isoNow,
        prompt_version: 'keeper-ai-turn-v6',
        schema_version: 'keeper-ai-response-v2',
        snapshot_id: 'snap-weekly-1'
      },
      usage: { prompt_tokens: 200, output_tokens: 80, thinking_tokens: 20, total_tokens: 300 },
      cited_evidence: [{
        id: 'ev_weekly_current_1_temp_c',
        label: 'Current temp',
        value: {
          type: 'weekly_comparison_metric',
          period_key: 'current',
          start_date: '2025-12-27',
          end_date: '2026-01-02',
          recorded_label: 'Canopy',
          name: 'Canopy',
          series_id: 's1',
          metric: 'temp_c',
          unit: 'C',
          sample_count: 100,
          mean: 24.5,
          coverage_pct: 95,
          basis: 'sample_mean_over_full_7_day_period',
          continuity: 'unverified_across_periods'
        },
        section: 'Weekly Comparisons'
      }]
    };
    job = {
      version: 1,
      contract_version: WEEKLY_JOB_CONTRACT,
      scope: { id: scope.id, kind: scope.kind },
      revision_id: revisionId,
      saturday: '2026-01-03',
      status: 'pending',
      notes_included: false,
      provider: 'google',
      model: 'gemini-4-argon',
      count_checkpoint: null,
      error_code: null,
      rejection: null,
      updated_at: isoNow,
      restore_epoch: 0,
      consent_revision: 1,
      provider_config_epoch: 1
    };
    store = createWeeklyEnrichmentStore({ notesDir: dir, fs, path, crypto, nowMs: () => now });
  });

  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  test('publishes immutable sidecars, resolves evidence, and prunes at 12 weeks from parent revision', () => {
    const published = store.publishEnrichment({ scope, revisionId, record });
    expect(published).not.toHaveProperty('cited_evidence');
    expect(published.revision_id).toBe(revisionId);
    expect(() => store.publishEnrichment({ scope, revisionId, record })).toThrow(expect.objectContaining({ code: 'ARTIFACT_EXISTS', status: 409 }));

    expect(store.listEnrichments({ scope })).toHaveLength(1);
    expect(store.readEnrichment({ scope, revisionId }).response.answer).toContain('steady');
    expect(store.readEnrichmentEvidence({ scope, revisionId, evidenceId: 'ev_weekly_current_1_temp_c' }).value).toMatchObject({ type: 'weekly_comparison_metric', mean: 24.5 });
    expect(() => store.readEnrichmentEvidence({ scope, revisionId, evidenceId: 'missing' })).toThrow(expect.objectContaining({ code: 'EVIDENCE_NOT_FOUND', status: 404 }));
    expect(() => store.readEnrichment({ scope: { id: scope.id, kind: 'reference' }, revisionId })).toThrow(expect.objectContaining({ code: 'REPORT_WEEKLY_INVALID', status: 400 }));

    now += RETENTION_MS;
    expect(store.readEnrichment({ scope, revisionId })).toBeNull();
    expect(store.listEnrichments({ scope })).toEqual([]);
    expect(store.listEnrichments({ scope, prune: true })).toEqual([]);
    expect(store.pruneExpired({ scope })).toEqual({ pruned: 0 });
  });

  test('validates durable job mutations, count checkpoints, nullable provider/model, and corruption refusal', () => {
    expect(store.readJob({ scope })).toBeNull();
    job.count_checkpoint = {
      payload_digest: 'abc123', total_tokens: 450, input_token_limit: 32000, provider: 'google',
      model: 'gemini-4-argon', key_revision: 'kr-1', config_epoch: 1, prompt_version: 'keeper-ai-turn-v6',
      schema_version: 'keeper-ai-response-v2', snapshot_id: 'snap-weekly-1', counted_at: job.updated_at
    };
    store.writeJob({ scope, job });
    for (const status of JOB_STATUSES) {
      store.mutateJob({ scope, mutator: current => ({ ...current, status }) });
      expect(store.readJob({ scope }).status).toBe(status);
    }
    store.mutateJob({ scope, mutator: current => ({ ...current, provider: null, model: null, status: 'paused_reconfirm' }) });
    expect(store.readJob({ scope })).toMatchObject({ provider: null, model: null, status: 'paused_reconfirm' });

    const jobFile = path.join(dir, scope.id, '.keeper-reports', 'ai-weekly-job.json');
    fs.writeFileSync(jobFile, JSON.stringify({ ...job, status: 'unknown_status' }), { mode: 0o600 });
    expect(() => store.readJob({ scope })).toThrow(expect.objectContaining({ code: 'WEEKLY_JOB_CORRUPT' }));
    // Arbitrary error_code or rejection text in job file fails closed as WEEKLY_JOB_CORRUPT!
    fs.writeFileSync(jobFile, JSON.stringify({ ...job, status: 'failed_manual_retry', error_code: 'LEAKED_INTERNAL_ERROR' }), { mode: 0o600 });
    expect(() => store.readJob({ scope })).toThrow(expect.objectContaining({ code: 'WEEKLY_JOB_CORRUPT' }));
    fs.writeFileSync(jobFile, JSON.stringify({ ...job, status: 'failed_manual_retry', rejection: { stage: 'schema', reason: 'UNALLOWED_TEXT' } }), { mode: 0o600 });
    expect(() => store.readJob({ scope })).toThrow(expect.objectContaining({ code: 'WEEKLY_JOB_CORRUPT' }));
    // Persisted JSON `null` in job file must throw ARTIFACT_CORRUPT rather than looking absent!
    fs.writeFileSync(jobFile, 'null', { mode: 0o600 });
    expect(() => store.readJob({ scope })).toThrow(expect.objectContaining({ code: 'ARTIFACT_CORRUPT' }));
  });

  test('ENOSPC and post-rename failures leave deterministic weekly report and latest.json untouched', () => {
    const reportsDir = path.join(dir, scope.id, '.keeper-reports');
    fs.mkdirSync(reportsDir, { recursive: true, mode: 0o700 });
    const weeklyFile = path.join(reportsDir, `${revisionId}.json`);
    const latestFile = path.join(reportsDir, 'latest.json');
    fs.writeFileSync(weeklyFile, 'deterministic-weekly-bytes', { mode: 0o600 });
    fs.writeFileSync(latestFile, 'manual-latest-bytes', { mode: 0o600 });

    const enospcStore = createWeeklyEnrichmentStore({
      notesDir: dir,
      fs: { ...fs, writeSync: () => { throw Object.assign(new Error('no space'), { code: 'ENOSPC' }); } },
      path, crypto, nowMs: () => now
    });
    expect(() => enospcStore.publishEnrichment({ scope, revisionId, record }))
      .toThrow(expect.objectContaining({ code: 'ARTIFACT_DISK_FULL', status: 503 }));
    expect(fs.readFileSync(weeklyFile, 'utf8')).toBe('deterministic-weekly-bytes');
    expect(fs.readFileSync(latestFile, 'utf8')).toBe('manual-latest-bytes');

    // Tampered sidecar with extra key, invalid manifest, or forbidden nested evidence key fails closed.
    store.publishEnrichment({ scope, revisionId, record });
    const sidecarFile = path.join(reportsDir, `ai-weekly-${revisionId}.json`);
    const origSidecar = JSON.parse(fs.readFileSync(sidecarFile, 'utf8'));
    fs.writeFileSync(sidecarFile, JSON.stringify({ ...origSidecar, secret: 'leaked' }), { mode: 0o600 });
    expect(() => store.readEnrichment({ scope, revisionId })).toThrow(expect.objectContaining({ code: 'WEEKLY_ENRICHMENT_CORRUPT' }));
    fs.writeFileSync(sidecarFile, JSON.stringify({ ...origSidecar, manifest: { ...origSidecar.manifest, unknown: 1 } }), { mode: 0o600 });
    expect(() => store.readEnrichment({ scope, revisionId })).toThrow(expect.objectContaining({ code: 'WEEKLY_ENRICHMENT_CORRUPT' }));
    fs.writeFileSync(sidecarFile, JSON.stringify({ ...origSidecar, manifest: { ...origSidecar.manifest, model: { id: 'm', bad: 1 } } }), { mode: 0o600 });
    expect(() => store.readEnrichment({ scope, revisionId })).toThrow(expect.objectContaining({ code: 'WEEKLY_ENRICHMENT_CORRUPT' }));
    fs.writeFileSync(sidecarFile, JSON.stringify({ ...origSidecar, scope: { ...origSidecar.scope, bad: 1 } }), { mode: 0o600 });
    expect(() => store.readEnrichment({ scope, revisionId })).toThrow(expect.objectContaining({ code: 'WEEKLY_ENRICHMENT_CORRUPT' }));
    fs.writeFileSync(sidecarFile, JSON.stringify({ ...origSidecar, cited_evidence: [{ id: 'ev_weekly_current_1_temp_c', label: 'T', value: { password: 'x' }, section: 'S' }] }), { mode: 0o600 });
    expect(() => store.readEnrichment({ scope, revisionId })).toThrow(expect.objectContaining({ code: 'WEEKLY_ENRICHMENT_CORRUPT' }));
    // Weekly citation IDs must match their canonical typed schema (missing or mismatched type fails closed).
    fs.writeFileSync(sidecarFile, JSON.stringify({ ...origSidecar, cited_evidence: [{ id: 'ev_weekly_current_1_temp_c', label: 'T', value: { mean: 24.5 }, section: 'S' }] }), { mode: 0o600 });
    expect(() => store.readEnrichment({ scope, revisionId })).toThrow(expect.objectContaining({ code: 'WEEKLY_ENRICHMENT_CORRUPT' }));
    fs.writeFileSync(sidecarFile, JSON.stringify({ ...origSidecar, cited_evidence: [{ id: 'ev_weekly_current_1_temp_c', label: 'T', value: { type: 'weekly_period_status', period_key: 'current', start_date: '2025-12-27', end_date: '2026-01-02', status: 'ok', probe_count: 1, coverage_gap_provenance: [] }, section: 'S' }] }), { mode: 0o600 });
    expect(() => store.readEnrichment({ scope, revisionId })).toThrow(expect.objectContaining({ code: 'WEEKLY_ENRICHMENT_CORRUPT' }));
    fs.unlinkSync(sidecarFile);

    // Invalid sidecar scope, uncited evidence, invalid job checkpoint, invalid sidecar filename, and pruneExpired with expired file.
    const badScopeRec = { ...record, scope: { id: scope.id, kind: scope.kind, extra: 1 } };
    expect(() => store.publishEnrichment({ scope, revisionId, record: badScopeRec })).toThrow(expect.objectContaining({ code: 'WEEKLY_ENRICHMENT_CORRUPT' }));

    const badCitedRec = { ...record, cited_evidence: [...record.cited_evidence, { id: 'unused', label: 'X', value: 1, section: 'S' }] };
    expect(() => store.publishEnrichment({ scope, revisionId, record: badCitedRec })).toThrow(expect.objectContaining({ code: 'WEEKLY_ENRICHMENT_CORRUPT' }));

    const badCheckpointJob = { ...job, count_checkpoint: { payload_digest: 'a' } };
    expect(() => store.writeJob({ scope, job: badCheckpointJob })).toThrow(expect.objectContaining({ code: 'WEEKLY_JOB_CORRUPT' }));
    expect(() => store.writeJob({ scope, job: { ...job, saturday: '2026-01-10' } })).toThrow(expect.objectContaining({ code: 'WEEKLY_JOB_CORRUPT' }));

    const bogusName = path.join(reportsDir, 'ai-weekly-not-a-rev.json');
    fs.writeFileSync(bogusName, '{}', { mode: 0o600 });
    expect(() => store.listEnrichments({ scope })).toThrow(expect.objectContaining({ code: 'WEEKLY_ENRICHMENT_CORRUPT' }));
    fs.unlinkSync(bogusName);

    // Publish valid sidecar, advance 12 weeks, verify pruneExpired removes it.
    store.publishEnrichment({ scope, revisionId, record });
    now += RETENTION_MS;
    expect(store.pruneExpired({ scope })).toEqual({ pruned: 1 });
  });
});
