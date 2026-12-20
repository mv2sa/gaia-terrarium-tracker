import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  bindTroubleshooter,
  openDiagnosticTroubleshooter,
  syncTroubleshooterAdmission,
  closeTroubleshooterForTabExit,
  invalidateTroubleshooter
} from '../../public/app/features/troubleshooter/index.js';
import { bindFleetReview, refreshFleetReview } from '../../public/app/features/fleet-review/index.js';
import { showReportFailure } from '../../public/app/features/reports/errors.js';

const reportMarkup = readFileSync('public/html/06-tab-report.html', 'utf8');
const el = id => document.getElementById(id);
const jsonReply = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

function sampleSnapshot({ matched = true, demo = false, scopeId = 'canopy' } = {}) {
  return {
    contract_version: 'troubleshooter-v1',
    runbook_catalog_version: 'gaia-runbooks-v1',
    scope: demo ? 'demo' : 'real',
    caller_role: 'keeper',
    generated_at: '2026-12-14T12:00:00Z',
    timezone: 'America/Chicago',
    restored_mode: false,
    requested: { subsystem: 'all', terrarium_id: scopeId, trigger_code: matched ? 'PI_OFFLINE' : 'UNMAPPED_ERR' },
    subsystems: [
      { subsystem: 'sensors_pi', status: matched ? 'fault_detected' : 'ok', checked_count: 1, fault_count: matched ? 1 : 0 },
      { subsystem: 'backup_diagnostics', status: 'owner_only', checked_count: 0, fault_count: 0 }
    ],
    facts: [
      { id: 'D-01', subsystem: 'sensors_pi', category: 'pi_connectivity', terrarium_id: 'canopy', scope_name: 'Canopy', label: 'Pi sensor hub status', value: { pi_api_configured: true, stale_probe_count: 1 }, source_view: { fact_id: 'D-01', subsystem: 'sensors_pi', terrarium_id: 'canopy', scope_name: 'Canopy', target: 'overview', label: 'Pi sensor hub status' } }
    ],
    symptoms: matched ? [{
      symptom_code: 'SYM_SEN_PI_UNREACHABLE', subsystem: 'sensors_pi', severity: 'error',
      title: 'Raspberry Pi sensor hub unreachable or returning errors',
      summary: 'Gaia could not obtain valid current telemetry from the Pi.',
      terrarium_id: 'canopy', enclosure_name: 'Canopy', fact_ids: ['D-01'],
      runbook_id: 'RB-SEN-02', matched: true, source: 'server'
    }] : [{
      symptom_code: 'SYM_UNMATCHED', subsystem: 'reports', severity: 'info',
      title: 'Unmatched diagnostic symptom', summary: 'No matching runbook.',
      terrarium_id: 'canopy', enclosure_name: 'Canopy', fact_ids: ['D-01'],
      runbook_id: null, matched: false, source: 'client_reported'
    }],
    matched_runbooks: matched ? [{
      runbook_id: 'RB-SEN-02', subsystem: 'sensors_pi', symptom_codes: ['SYM_SEN_PI_UNREACHABLE'],
      title: 'Raspberry Pi sensor hub unreachable or returning errors',
      summary: 'Gaia could not obtain valid current telemetry.',
      required_role: 'keeper', doc_reference: 'docs/troubleshooting/pi-sensors.md',
      steps: [{
        step_id: 'STEP-SEN-02-A', title: 'Check cached readings in Overview',
        instruction: 'Check Overview for the latest cached timestamp.',
        actor: 'keeper', in_app_target: 'overview', safety_note: 'Inspect enclosures physically if needed.', default_order: 1
      }]
    }] : [],
    unmatched_count: matched ? 0 : 1,
    ai_eligible: matched,
    disclosures: { instrumentation_only: 'Instrumentation only.', safety_boundary: 'Monitoring support only.' },
    diagnostic_snapshot_hash: 'a'.repeat(64)
  };
}

let cleanups = [];
afterEach(() => {
  cleanups.forEach(fn => fn());
  cleanups = [];
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

function setup({ role = 'keeper', demo = false, keeperAiEnabled = true } = {}) {
  document.body.innerHTML = reportMarkup;
  const fetchMock = vi.fn();
  const openReportsTab = vi.fn(async () => true);
  const navigateToTarget = vi.fn(async () => true);
  const ctx = {
    state: {
      activeTerrarium: 'canopy',
      demoModeActive: demo,
      auth: { enabled: true, authenticated: true, role, userId: 'u-1' },
      experimentalFeatures: { features: { keeper_ai: keeperAiEnabled } },
      terrariumsRegistry: [{ id: 'canopy', name: 'Canopy' }]
    },
    deps: { document, window, fetch: fetchMock },
    actions: {}
  };
  const ac = new AbortController();
  cleanups.push(() => ac.abort());
  bindTroubleshooter(ctx, { openReportsTab, navigateToTarget }, { signal: ac.signal });
  return { ctx, fetchMock, openReportsTab, navigateToTarget, ac };
}

describe('KA-05 Grounded Diagnostic Troubleshooter UI', () => {
  it('stays collapsed at rest, hides Owner backup option for Keeper, and auto-expands on launch', async () => {
    const { ctx, fetchMock, openReportsTab, navigateToTarget } = setup({ role: 'keeper', keeperAiEnabled: false });
    expect(el('reports-troubleshooter-disclosure').open).toBe(false);
    expect(el('troubleshooter-subsystem').querySelector('option[value="backup_diagnostics"]').disabled).toBe(true);

    fetchMock.mockResolvedValueOnce(jsonReply(sampleSnapshot({ matched: true })));
    await openDiagnosticTroubleshooter(ctx, { subsystem: 'sensors_pi', terrariumId: 'canopy', triggerCode: 'PI_OFFLINE', sourceLabel: 'Fleet review alert' });

    expect(openReportsTab).toHaveBeenCalledTimes(1);
    expect(el('reports-troubleshooter-disclosure').open).toBe(true);
    expect(el('troubleshooter-output').textContent).toContain('SYM_SEN_PI_UNREACHABLE');
    expect(el('troubleshooter-output').textContent).toContain('STEP-SEN-02-A');
    expect(el('troubleshooter-output').textContent).not.toContain('\u2014');
    // Keeper AI experimental flag is Off -> AI panel remains hidden
    expect(el('troubleshooter-ai-panel').hidden).toBe(true);

    // Clicking safe in-app nav invokes port
    document.querySelector('[data-troubleshooter-nav="overview"]').click();
    expect(navigateToTarget).toHaveBeenCalledWith('overview', 'canopy');
  });

  it('suppresses AI panel completely when no curated runbook matches', async () => {
    const { ctx, fetchMock } = setup({ role: 'owner', keeperAiEnabled: true });
    expect(el('troubleshooter-subsystem').querySelector('option[value="backup_diagnostics"]').disabled).toBe(false);
    fetchMock.mockResolvedValueOnce(jsonReply(sampleSnapshot({ matched: false })));
    await openDiagnosticTroubleshooter(ctx, { subsystem: 'reports', terrariumId: 'canopy', triggerCode: 'UNMAPPED_ERR', sourceLabel: 'Data Report failure' });

    expect(el('troubleshooter-output').textContent).toContain('No curated Gaia runbook matches this symptom');
    expect(el('troubleshooter-ai-panel').hidden).toBe(true);
  });

  it('completes real AI prepare -> consent -> explain -> D-01 inspector -> mid-session pause -> tab-exit close', async () => {
    const { ctx, fetchMock } = setup({ role: 'owner', keeperAiEnabled: true });
    fetchMock.mockResolvedValueOnce(jsonReply(sampleSnapshot({ matched: true })));
    await openDiagnosticTroubleshooter(ctx, { subsystem: 'all', terrariumId: 'canopy', sourceLabel: 'Reports' });
    expect(el('troubleshooter-ai-panel').hidden).toBe(false);

    fetchMock.mockResolvedValueOnce(jsonReply({
      session_id: 'ts-1',
      diagnostic_snapshot_hash: 'a'.repeat(64),
      prepared_projection_hash: 'b'.repeat(64),
      idle_expires_at: new Date(Date.now() + 1800000).toISOString(),
      expires_at: new Date(Date.now() + 7200000).toISOString(),
      manifest: {
        provider: 'openai',
        model: { id: 'gpt-5.4-mini', name: 'GPT-5.4 Mini' },
        runbook_catalog_version: 'gaia-runbooks-v1',
        diagnostic_snapshot_hash: 'a'.repeat(64),
        counts: { facts_included: 2, symptoms_detected: 1, matched_runbooks: 1, curated_steps: 1 },
        projection_bytes: 512,
        projection_limit_bytes: 32768
      }
    }));
    el('btn-troubleshooter-ai-prepare').click();
    await vi.waitFor(() => expect(el('troubleshooter-ai-consent')).not.toBeNull());
    expect(el('btn-troubleshooter-ai-send').disabled).toBe(true);

    el('troubleshooter-ai-consent').checked = true;
    el('troubleshooter-ai-consent').dispatchEvent(new Event('change', { bubbles: true }));
    expect(el('btn-troubleshooter-ai-send').disabled).toBe(false);

    fetchMock.mockResolvedValueOnce(jsonReply({
      session_id: 'ts-1',
      diagnostic_snapshot_hash: 'a'.repeat(64),
      prepared_projection_hash: 'b'.repeat(64),
      idle_expires_at: new Date(Date.now() + 1800000).toISOString(),
      response: {
        situation_summary: 'Check Pi connectivity before downstream tasks.',
        ordered_steps: [{
          step_id: 'STEP-SEN-02-A', runbook_id: 'RB-SEN-02', subsystem: 'sensors_pi',
          priority_label: 'Check first', rationale: 'Live sensor source is down.',
          evidence_ids: ['D-01'], title: 'Check cached readings in Overview',
          instruction: 'Check Overview for the latest cached timestamp.',
          actor: 'keeper', in_app_target: 'overview', safety_note: null, doc_reference: 'docs/troubleshooting/pi-sensors.md'
        }],
        cross_subsystem_notes: [],
        uncertainty_and_limits: ['Cannot verify physical power remotely.'],
        approved_source_views: ['D-01']
      },
      provenance: { provider: 'OpenAI', model: 'gpt-5.4-mini', runbook_catalog_version: 'gaia-runbooks-v1', diagnostic_snapshot_hash: 'a'.repeat(64) }
    }));
    el('btn-troubleshooter-ai-send').click();
    await vi.waitFor(() => expect(el('troubleshooter-ai-output-heading')).not.toBeNull());
    expect(el('troubleshooter-ai-body').textContent).toContain('Check Pi connectivity');

    // Inspect cited fact D-01
    fetchMock.mockResolvedValueOnce(jsonReply({
      id: 'D-01', label: 'Pi sensor hub status', value: { pi_api_configured: true },
      idle_expires_at: new Date(Date.now() + 1800000).toISOString()
    }));
    document.querySelector('[data-troubleshooter-evidence="D-01"]').click();
    await vi.waitFor(() => expect(el('troubleshooter-ai-inspector').textContent).toContain('Pi sensor hub status'));
    document.querySelector('[data-troubleshooter-ai-action="dismiss-evidence"]').click();
    expect(el('troubleshooter-ai-inspector')).toBeNull();

    // Turning keeper_ai Off mid-session keeps displayed guidance readable with pause notice
    ctx.state.experimentalFeatures.features.keeper_ai = false;
    syncTroubleshooterAdmission(ctx);
    expect(el('troubleshooter-ai-panel').hidden).toBe(false);
    expect(el('troubleshooter-ai-notice').textContent).toContain('new requests are paused');

    // Tab exit sends best-effort close & clears AI output
    fetchMock.mockResolvedValueOnce(jsonReply({ success: true }));
    closeTroubleshooterForTabExit(ctx);
    expect(fetchMock).toHaveBeenLastCalledWith('/api/keeper-ai/troubleshooter/close', expect.objectContaining({ method: 'POST' }));
    invalidateTroubleshooter(ctx);
    expect(el('troubleshooter-output').textContent).toContain('Run a diagnostic check');
  });

  it('runs local scripted synthetic Demo AI guidance without outbound prepare/explain requests', async () => {
    const { ctx, fetchMock } = setup({ role: 'demo', demo: true, keeperAiEnabled: true });
    fetchMock.mockResolvedValueOnce(jsonReply(sampleSnapshot({ matched: true, demo: true, scopeId: null })));
    await openDiagnosticTroubleshooter(ctx, { subsystem: 'all', sourceLabel: 'Demo' });
    fetchMock.mockClear();

    el('btn-troubleshooter-ai-prepare').click();
    await vi.waitFor(() => expect(el('troubleshooter-ai-consent')).not.toBeNull());
    el('troubleshooter-ai-consent').checked = true;
    el('troubleshooter-ai-consent').dispatchEvent(new Event('change', { bubbles: true }));
    el('btn-troubleshooter-ai-send').click();
    await vi.waitFor(() => expect(el('troubleshooter-ai-output-heading')).not.toBeNull());
    expect(el('troubleshooter-ai-body').textContent).toContain('scripted local demonstration');
    expect(fetchMock).not.toHaveBeenCalled();

    document.querySelector('[data-troubleshooter-evidence="D-01"]').click();
    await vi.waitFor(() => expect(el('troubleshooter-ai-inspector').textContent).toContain('Pi sensor hub status'));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('exposes Troubleshoot launch button on Fleet Review Tier-1 faults only and on Report failure banners', async () => {
    const { ctx, fetchMock, ac } = setup({ role: 'owner', keeperAiEnabled: false });
    const openTroubleshooter = vi.fn(async () => true);
    ctx.actions.openDiagnosticTroubleshooter = openTroubleshooter;
    bindFleetReview(ctx, { openTroubleshooter }, { signal: ac.signal });

    fetchMock.mockResolvedValueOnce(jsonReply({
      contract_version: 'fleet-review-v1', scope: 'real', read_only: false, generated_at: '2026-12-14T12:00:00Z',
      counts: { total_active: 2, tier1_active: 1, tier2_active: 1 },
      items: [
        { issue_key: 'ka04:canopy:camera_stale', evidence_fingerprint: 'a'.repeat(64), source: 'ka04', tier: 1, domain: 'camera', issue_type: 'camera_stale', severity: 'source_fault', terrarium_id: 'canopy', enclosure_name: 'Canopy', title: 'Camera frame stale' },
        { issue_key: 'ka04:canopy:temp_high', evidence_fingerprint: 'b'.repeat(64), source: 'ka04', tier: 2, issue_type: 'ambient_temperature', severity: 'sustained', terrarium_id: 'canopy', enclosure_name: 'Canopy', title: 'Ambient temperature above target' }
      ],
      reviewed_items: [], enclosures: []
    }));
    await refreshFleetReview(ctx);
    const tsButtons = [...document.querySelectorAll('[data-fleet-review-action="troubleshoot"]')];
    expect(tsButtons).toHaveLength(1);
    tsButtons[0].click();
    expect(openTroubleshooter).toHaveBeenCalledWith(expect.objectContaining({ subsystem: 'camera', terrariumId: 'canopy', triggerCode: 'CAMERA_STALE' }));

    showReportFailure(el('reports-error'), { message: 'Failed.', supportCode: 'REPORT_GENERATION_FAILED' });
    expect(el('reports-error-troubleshoot').hidden).toBe(false);
    expect(el('btn-reports-error-troubleshoot').dataset.triggerCode).toBe('REPORT_GENERATION_FAILED');
  });

  it('clears prior snapshot immediately during reinspection and after failed reinspection', async () => {
    const { ctx, fetchMock } = setup({ role: 'owner', keeperAiEnabled: true });
    fetchMock.mockResolvedValueOnce(jsonReply(sampleSnapshot({ matched: true })));
    await openDiagnosticTroubleshooter(ctx, { subsystem: 'sensors_pi', terrariumId: 'canopy', sourceLabel: 'First' });
    expect(el('troubleshooter-ai-panel').hidden).toBe(false);

    // Start second inspection that rejects: previous snapshot & AI panel must be cleared while loading and after failure.
    let rejectNext;
    fetchMock.mockImplementationOnce(() => new Promise((_, reject) => { rejectNext = reject; }));
    const pending = openDiagnosticTroubleshooter(ctx, { subsystem: 'camera', terrariumId: 'desert', sourceLabel: 'Second' });
    await vi.waitFor(() => expect(el('troubleshooter-ai-panel').hidden).toBe(true));
    expect(el('troubleshooter-output').textContent).not.toContain('SYM_SEN_PI_UNREACHABLE');
    rejectNext(new Error('network down'));
    await pending;
    expect(el('troubleshooter-ai-panel').hidden).toBe(true);
    expect(el('troubleshooter-error').hidden).toBe(false);
  });

  it('handles prepare/explain errors, cross-subsystem notes, evidence cache/toggle/error, cancel, expiry, and Support Diagnostics launcher', async () => {
    const { ctx, fetchMock, ac } = setup({ role: 'owner', keeperAiEnabled: true });
    fetchMock.mockResolvedValueOnce(jsonReply(sampleSnapshot({ matched: true, scopeId: null })));
    await openDiagnosticTroubleshooter(ctx, { subsystem: 'all', terrariumId: null, sourceLabel: 'Full' });

    // Prepare failure: NO_MATCHING_RUNBOOK and SNAPSHOT_MISMATCH and unreadable non-JSON
    fetchMock.mockResolvedValueOnce(jsonReply({ code: 'NO_MATCHING_RUNBOOK', message: 'no runbook' }, 409));
    el('btn-troubleshooter-ai-prepare').click();
    await vi.waitFor(() => expect(el('troubleshooter-ai-error').textContent).toContain('No curated Gaia runbook matched'));

    fetchMock.mockResolvedValueOnce(jsonReply({ code: 'SNAPSHOT_MISMATCH', message: 'stale' }, 409));
    el('btn-troubleshooter-ai-prepare').click();
    await vi.waitFor(() => expect(el('troubleshooter-ai-error').textContent).toContain('Diagnostic facts changed'));

    fetchMock.mockResolvedValueOnce({ ok: false, status: 502, json: async () => { throw new SyntaxError('bad json'); } });
    el('btn-troubleshooter-ai-prepare').click();
    await vi.waitFor(() => expect(el('troubleshooter-ai-error').hidden).toBe(false));

    // Prepare -> cancel -> prepare again -> explain failure -> explain success with cross_subsystem_notes
    const futureIso = new Date(Date.now() + 600_000).toISOString();
    fetchMock.mockResolvedValueOnce(jsonReply({
      session_id: 'ts-s-1', diagnostic_snapshot_hash: 'a'.repeat(64),
      provider: 'Google', model: { id: 'models/gemini-2.5-flash', name: 'Gemini' },
      manifest: { scope_label: 'All enclosures', facts_count: 1, symptoms_count: 1, runbooks_count: 1, payload_bytes: 512, max_payload_bytes: 32768, omissions: [], never_sent: ['Raw logs'] },
      estimated_input_tokens: 150, input_token_limit: 100000, max_output_tokens: 1800,
      expires_at: futureIso, idle_expires_at: futureIso
    }));
    el('btn-troubleshooter-ai-prepare').click();
    await vi.waitFor(() => expect(document.querySelector('[data-troubleshooter-ai-action="cancel"]')).not.toBeNull());

    // Turning off keeper_ai while only manifest is open clears manifest cleanly
    ctx.state.experimentalFeatures.features.keeper_ai = false;
    syncTroubleshooterAdmission(ctx);
    expect(el('troubleshooter-ai-body').innerHTML).toBe('');
    ctx.state.experimentalFeatures.features.keeper_ai = true;
    syncTroubleshooterAdmission(ctx);

    fetchMock.mockResolvedValueOnce(jsonReply({
      session_id: 'ts-s-2', diagnostic_snapshot_hash: 'a'.repeat(64),
      provider: 'Google', model: { id: 'models/gemini-2.5-flash', name: 'Gemini' },
      manifest: { scope_label: 'All enclosures', facts_count: 1, symptoms_count: 1, runbooks_count: 1, payload_bytes: 512, max_payload_bytes: 32768, omissions: [], never_sent: ['Raw logs'] },
      estimated_input_tokens: 150, input_token_limit: 100000, max_output_tokens: 1800,
      expires_at: futureIso, idle_expires_at: futureIso
    }));
    el('btn-troubleshooter-ai-prepare').click();
    await vi.waitFor(() => expect(document.querySelector('[data-troubleshooter-ai-action="cancel"]')).not.toBeNull());
    fetchMock.mockResolvedValueOnce(jsonReply({ closed: true }));
    document.querySelector('[data-troubleshooter-ai-action="cancel"]').click();
    expect(el('troubleshooter-ai-body').innerHTML).toBe('');

    // Prepare with past expiry resets immediately with expiry notice
    const pastIso = new Date(Date.now() - 1000).toISOString();
    fetchMock.mockResolvedValueOnce(jsonReply({
      session_id: 'ts-s-expired', diagnostic_snapshot_hash: 'a'.repeat(64),
      provider: 'Google', model: { id: 'models/gemini-2.5-flash', name: 'Gemini' },
      manifest: { scope_label: 'All enclosures', facts_count: 1, symptoms_count: 1, runbooks_count: 1, payload_bytes: 512, max_payload_bytes: 32768, omissions: [], never_sent: ['Raw logs'] },
      estimated_input_tokens: 150, input_token_limit: 100000, max_output_tokens: 1800,
      expires_at: pastIso, idle_expires_at: pastIso
    }));
    fetchMock.mockResolvedValueOnce(jsonReply({ closed: true }));
    el('btn-troubleshooter-ai-prepare').click();
    await vi.waitFor(() => expect(el('troubleshooter-ai-notice').textContent).toContain('expired'));

    // Prepare -> explain failure (resets consent) -> explain success with cross-subsystem notes -> evidence error, cache hit, toggle, dismiss
    fetchMock.mockResolvedValueOnce(jsonReply({
      session_id: 'ts-s-3', diagnostic_snapshot_hash: 'a'.repeat(64),
      provider: 'Google', model: { id: 'models/gemini-2.5-flash', name: 'Gemini' },
      manifest: { scope_label: 'All enclosures', facts_count: 1, symptoms_count: 1, runbooks_count: 1, payload_bytes: 512, max_payload_bytes: 32768, omissions: [], never_sent: ['Raw logs'] },
      estimated_input_tokens: 150, input_token_limit: 100000, max_output_tokens: 1800,
      expires_at: futureIso, idle_expires_at: futureIso
    }));
    el('btn-troubleshooter-ai-prepare').click();
    await vi.waitFor(() => expect(el('troubleshooter-ai-consent')).not.toBeNull());
    el('troubleshooter-ai-consent').checked = true;
    el('troubleshooter-ai-consent').dispatchEvent(new Event('change', { bubbles: true }));

    fetchMock.mockResolvedValueOnce(jsonReply({ code: 'INVALID_RESPONSE', message: 'rejected' }, 502));
    el('btn-troubleshooter-ai-send').click();
    await vi.waitFor(() => expect(el('troubleshooter-ai-error').hidden).toBe(false));
    expect(el('troubleshooter-ai-consent').checked).toBe(false);

    el('troubleshooter-ai-consent').checked = true;
    el('troubleshooter-ai-consent').dispatchEvent(new Event('change', { bubbles: true }));
    fetchMock.mockResolvedValueOnce(jsonReply({
      session_id: 'ts-s-3', diagnostic_snapshot_hash: 'a'.repeat(64),
      idle_expires_at: futureIso,
      provenance: { provider: 'Google', model: 'models/gemini-2.5-flash', prompt_version: 'ka05-troubleshooter-v1' },
      response: {
        summary: 'Sensor outage overlaps with report errors.',
        ordered_steps: [{
          step_id: 'STEP-SEN-02-A', runbook_id: 'RB-SEN-02', symptom_code: 'SYM_SEN_PI_UNREACHABLE',
          priority_label: 'Check first', actor: 'owner', title: 'Check Pi', instruction: 'Open Setup.',
          rationale: 'Verify hub first.', safety_note: 'No actuation.', in_app_target: 'settings_setup', evidence_ids: ['D-01']
        }],
        cross_subsystem_notes: [{
          title: 'Shared telemetry dependency',
          detail: 'Reports depend on Pi telemetry.',
          symptom_codes: ['SYM_SEN_PI_UNREACHABLE'],
          evidence_ids: ['D-01'],
          confidence: 'Medium'
        }],
        missing_limited_evidence: ['Limited to local facts.'],
        approved_source_views: ['D-01']
      }
    }));
    el('btn-troubleshooter-ai-send').click();
    await vi.waitFor(() => expect(el('troubleshooter-ai-body').textContent).toContain('Cross-subsystem synthesis'));

    // Evidence fetch error, then toggle closed, then fetch success, then cached hit
    fetchMock.mockResolvedValueOnce(jsonReply({ code: 'EVIDENCE_NOT_FOUND', message: 'gone' }, 404));
    document.querySelector('[data-troubleshooter-evidence="D-01"]').click();
    await vi.waitFor(() => expect(el('troubleshooter-ai-inspector').textContent).toContain('This pinned fact could not be retrieved'));
    // Toggle same chip closes inspector; re-clicking hits cached entry without new fetch; dismiss button closes inspector
    document.querySelector('[data-troubleshooter-evidence="D-01"]').click();
    expect(el('troubleshooter-ai-inspector')).toBeNull();
    document.querySelector('[data-troubleshooter-evidence="D-01"]').click();
    expect(el('troubleshooter-ai-inspector')).not.toBeNull();
    document.querySelector('[data-troubleshooter-ai-action="dismiss-evidence"]').click();
    expect(el('troubleshooter-ai-inspector')).toBeNull();

    // Calm state (0 symptoms) renders calm diagnostic notice (re-inspect closes prior AI session first)
    const calmSnap = { ...sampleSnapshot({ matched: true, scopeId: null }), symptoms: [], matched_runbooks: [], ai_eligible: false };
    fetchMock.mockResolvedValueOnce(jsonReply({ closed: true }));
    fetchMock.mockResolvedValueOnce(jsonReply(calmSnap));
    el('btn-troubleshooter-inspect').click();
    await vi.waitFor(() => expect(el('troubleshooter-output').textContent).toContain('No active subsystem faults'));

    // Multi-runbook Demo scripted explanation emits cross-subsystem note
    const { createDemoTroubleshooterExplanation } = await import('../../public/app/features/troubleshooter/demo-explain.js');
    const multiDemo = sampleSnapshot({ matched: true, demo: true });
    multiDemo.matched_runbooks.push({
      runbook_id: 'RB-RPT-02', subsystem: 'reports', symptom_codes: ['SYM_RPT_COMPILATION_OR_VALIDATION_FAILED'],
      title: 'Report failed', summary: 'Check upstream.', required_role: 'keeper', doc_reference: 'docs/features/data-report.md',
      steps: [{ step_id: 'STEP-RPT-02-A', title: 'Retry report', instruction: 'Retry.', actor: 'keeper', in_app_target: 'reports', safety_note: null, default_order: 1 }]
    });
    const multiOut = createDemoTroubleshooterExplanation(multiDemo, 'demo-ts-2');
    expect(multiOut.response.cross_subsystem_notes).toHaveLength(1);

    // Support & Diagnostics button wiring (error path + success download path clearing triggerCode)
    const { init: initDiagnostics, setupSupportDiagnosticsControls } = await import('../../public/app/features/diagnostics/index.js');
    const holder = document.createElement('div');
    holder.innerHTML = '<textarea id="diagnostics-feedback-note">tried reboot</textarea><button id="btn-download-diagnostics"></button><button id="btn-open-system-troubleshooter"></button>';
    document.body.appendChild(holder);
    const openSpy = vi.fn(async () => true);
    const toastSpy = vi.fn();
    initDiagnostics({ actions: { openDiagnosticTroubleshooter: openSpy, showToast: toastSpy } });
    setupSupportDiagnosticsControls();
    globalThis.fetch = vi.fn(async () => ({ ok: false, status: 500 }));
    el('btn-download-diagnostics').click();
    await vi.waitFor(() => expect(toastSpy).toHaveBeenCalledWith('Failed to create diagnostics bundle.', 'error'));
    expect(el('btn-open-system-troubleshooter').dataset.triggerCode).toBe('DIAGNOSTICS_BUNDLE_FAILED');
    el('btn-open-system-troubleshooter').click();
    expect(openSpy).toHaveBeenCalledWith(expect.objectContaining({
      subsystem: 'backup_diagnostics',
      triggerCode: 'DIAGNOSTICS_BUNDLE_FAILED',
      sourceLabel: 'Support & Diagnostics'
    }));

    const origCreateUrl = URL.createObjectURL;
    const origRevokeUrl = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => 'blob:diag');
    URL.revokeObjectURL = vi.fn();
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    globalThis.fetch = vi.fn(async () => ({ ok: true, status: 200, blob: async () => new Blob(['zip']) }));
    el('btn-download-diagnostics').click();
    await vi.waitFor(() => expect(toastSpy).toHaveBeenCalledWith(expect.stringContaining('Diagnostics bundle downloaded'), 'success'));
    expect(el('btn-open-system-troubleshooter').dataset.triggerCode).toBeUndefined();
    URL.createObjectURL = origCreateUrl;
    URL.revokeObjectURL = origRevokeUrl;

    // Overview live-camera fatal fallback troubleshoot click delegates to openDiagnosticTroubleshooter
    const { bindLiveCamera } = await import('../../public/app/features/overview/live-camera.js');
    const grid = document.createElement('div');
    grid.id = 'overview-grid';
    grid.innerHTML = '<button type="button" data-overview-live-troubleshoot="true" data-terrarium="canopy" data-trigger-code="LIVE_CAMERA_UNAVAILABLE">Troubleshoot</button>';
    document.body.appendChild(grid);
    const liveOpenSpy = vi.fn(async () => true);
    bindLiveCamera({ state: { activeTerrarium: 'canopy', demoModeActive: false }, deps: { document, window }, actions: { openDiagnosticTroubleshooter: liveOpenSpy } }, grid);
    grid.querySelector('[data-overview-live-troubleshoot]').click();
    expect(liveOpenSpy).toHaveBeenCalledWith(expect.objectContaining({
      subsystem: 'camera', terrariumId: 'canopy', triggerCode: 'LIVE_CAMERA_UNAVAILABLE', sourceLabel: 'Overview live camera'
    }));

    // Disclosure toggle triggers automatic inspection when no snapshot exists; mismatched prepare hash closes orphan session
    invalidateTroubleshooter(ctx);
    const disc = el('reports-troubleshooter-disclosure');
    disc.open = false;
    fetchMock.mockResolvedValueOnce(jsonReply(sampleSnapshot({ matched: true })));
    disc.open = true;
    disc.dispatchEvent(new Event('toggle'));
    await vi.waitFor(() => expect(el('troubleshooter-output').textContent).toContain('SYM_SEN_PI_UNREACHABLE'));

    fetchMock.mockResolvedValueOnce(jsonReply({
      session_id: 'ts-orphan', diagnostic_snapshot_hash: 'b'.repeat(64),
      provider: 'Google', model: { id: 'models/gemini-2.5-flash', name: 'Gemini' },
      manifest: {}, expires_at: futureIso, idle_expires_at: futureIso
    }));
    fetchMock.mockResolvedValueOnce(jsonReply({ closed: true }));
    el('btn-troubleshooter-ai-prepare').click();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/keeper-ai/troubleshooter/close', expect.objectContaining({
      body: JSON.stringify({ session_id: 'ts-orphan' })
    })));
    ac.abort();
  });

  it('covers render edge values, expiry timer, request timeout/abort, unbound guards, and report failure click hooks', async () => {
    const render = await import('../../public/app/features/troubleshooter/render.js');
    expect(render.renderAiManifestMarkup({ prepared: null })).toBe('');
    expect(render.renderAiOutputMarkup({ result: null })).toBe('');

    // Exercise all formatFactValue and empty-collection branches in render.js
    const edgeSnap = {
      ...sampleSnapshot({ matched: true }),
      subsystems: [],
      facts: [
        { id: 'D-01', subsystem: 'sensors_pi', category: 'pi_connectivity', terrarium_id: null, scope_name: 'Installation', label: 'Edge fact', value: { nil_val: null, arr_empty: [], arr_items: ['a', 'b'], obj_empty: {}, flag: false } },
        { id: 'D-02', subsystem: 'sensors_pi', category: 'pi_connectivity', terrarium_id: null, scope_name: 'Installation', label: 'Scalar fact', value: 42 }
      ],
      matched_runbooks: [{
        runbook_id: 'RB-SEN-02', subsystem: 'sensors_pi', symptom_codes: ['SYM_SEN_PI_UNREACHABLE'],
        title: 'Edge runbook', summary: 'Summary.', required_role: 'keeper', doc_reference: 'docs/x.md',
        steps: [{ step_id: 'STEP-SEN-02-A', title: 'Check', instruction: 'Do check.', actor: 'keeper', in_app_target: 'unknown_target', safety_note: null, default_order: 1 }]
      }]
    };
    const edgeHtml = render.renderDeterministicMarkup(edgeSnap);
    expect(edgeHtml).toContain('None');
    expect(edgeHtml).toContain('a, b');
    expect(edgeHtml).toContain('42');
    expect(render.renderDeterministicMarkup({ ...edgeSnap, facts: [], matched_runbooks: [] })).not.toContain('troubleshooter-fact-card');

    // Unbound context and aborted-signal guards
    const unbound = {};
    expect(await openDiagnosticTroubleshooter(unbound)).toBe(false);
    syncTroubleshooterAdmission(unbound);
    closeTroubleshooterForTabExit(unbound);
    invalidateTroubleshooter(unbound);
    const deadAc = new AbortController();
    deadAc.abort();
    expect(bindTroubleshooter(unbound, {}, { signal: deadAc.signal })).toBe(unbound);

    // Cancelled openReportsTab returns false without inspecting
    document.body.innerHTML = reportMarkup;
    const cancelCtx = {
      state: { activeTerrarium: 'canopy', demoModeActive: false, auth: { enabled: true, authenticated: true, role: 'owner', userId: 'u-2' }, experimentalFeatures: { features: { keeper_ai: true } }, terrariumsRegistry: [{ id: 'canopy', name: 'Canopy' }] },
      deps: { document, window, fetch: vi.fn() },
      actions: {}
    };
    const cancelAc = new AbortController();
    cleanups.push(() => cancelAc.abort());
    bindTroubleshooter(cancelCtx, { openReportsTab: async () => false }, { signal: cancelAc.signal });
    expect(await openDiagnosticTroubleshooter(cancelCtx)).toBe(false);

    // Fake-timer coverage: scheduled expiry timer callback, close rejection swallowing, and request timeout/abort
    vi.useFakeTimers();
    try {
      const { ctx, fetchMock } = setup({ role: 'owner', keeperAiEnabled: true });
      fetchMock.mockResolvedValueOnce(jsonReply(sampleSnapshot({ matched: true, scopeId: null })));
      await openDiagnosticTroubleshooter(ctx, { subsystem: 'all' });

      const soonIso = new Date(Date.now() + 5000).toISOString();
      fetchMock.mockResolvedValueOnce(jsonReply({
        session_id: 'ts-timer-1', diagnostic_snapshot_hash: 'a'.repeat(64),
        provider: 'Google', model: { id: 'models/gemini-2.5-flash', name: 'Gemini' },
        manifest: {}, expires_at: soonIso, idle_expires_at: soonIso
      }));
      el('btn-troubleshooter-ai-prepare').click();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();

      // Rejecting close request is safely swallowed when timer expires
      fetchMock.mockRejectedValueOnce(new Error('offline'));
      await vi.advanceTimersByTimeAsync(5100);
      expect(el('troubleshooter-ai-notice').textContent).toContain('expired');

      // In-flight inspect aborted by closeTroubleshooterForTabExit
      fetchMock.mockImplementationOnce((_url, opts) => new Promise((_resolve, reject) => {
        opts.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
      }));
      const abortedInspect = openDiagnosticTroubleshooter(ctx, { subsystem: 'camera' });
      await Promise.resolve();
      closeTroubleshooterForTabExit(ctx);
      await abortedInspect;

      // Request timeout inside postJson aborts and surfaces error
      fetchMock.mockImplementationOnce(() => new Promise(() => {}));
      const timedOutInspect = openDiagnosticTroubleshooter(ctx, { subsystem: 'reports' });
      await vi.advanceTimersByTimeAsync(121_000);
      await timedOutInspect;
      expect(el('troubleshooter-error').hidden).toBe(false);
    } finally {
      vi.useRealTimers();
    }

    // Reports error & weekly failure Troubleshoot button hooks in public/app/features/reports/index.js
    const { bindReports } = await import('../../public/app/features/reports/index.js');
    document.body.innerHTML = reportMarkup;
    const reportOpenSpy = vi.fn(async () => true);
    const repAc = new AbortController();
    cleanups.push(() => repAc.abort());
    const repCtx = {
      state: {
        activeTerrarium: 'canopy', demoModeActive: false,
        auth: { enabled: true, authenticated: true, role: 'owner', userId: 'u-1' },
        experimentalFeatures: { features: { keeper_ai: true } },
        terrariumsRegistry: [{ id: 'canopy', name: 'Canopy', has_sensors: true, has_camera: true }]
      },
      deps: { document, window, fetch: vi.fn(), localStorage: window.localStorage },
      actions: { openDiagnosticTroubleshooter: reportOpenSpy }
    };
    bindReports(repCtx, {
      requestReport: async () => ({}),
      requestLatestReport: async () => ({}),
      requestReportProgress: async () => ({}),
      syncReportsScopeToUrl: () => {},
      getActiveTabId: () => 'tab-reports'
    }, { signal: repAc.signal });
    el('btn-reports-error-troubleshoot').dataset.triggerCode = 'REPORT_GENERATION_FAILED';
    el('btn-reports-error-troubleshoot').click();
    expect(reportOpenSpy).toHaveBeenCalledWith(expect.objectContaining({ subsystem: 'reports', triggerCode: 'REPORT_GENERATION_FAILED', sourceLabel: 'Data Report failure' }));
    el('btn-reports-weekly-troubleshoot').click();
    expect(reportOpenSpy).toHaveBeenCalledWith(expect.objectContaining({ subsystem: 'reports', triggerCode: 'REPORT_WEEKLY_FAILED', sourceLabel: 'Weekly report failure' }));
  });

  it('re-fetches an evidence fact after switching away while it was loading and clears stale Settings sections on navigation', async () => {
    const { ctx, fetchMock } = setup({ role: 'owner', keeperAiEnabled: true });
    fetchMock.mockResolvedValueOnce(jsonReply(sampleSnapshot({ matched: true, scopeId: null })));
    await openDiagnosticTroubleshooter(ctx, { subsystem: 'all' });

    fetchMock.mockResolvedValueOnce(jsonReply({
      session_id: 'ts-abort-ev', diagnostic_snapshot_hash: 'a'.repeat(64),
      provider: 'Google', model: { id: 'models/gemini-2.5-flash', name: 'Gemini' },
      manifest: {}, expires_at: '2099-01-01T00:00:00Z', idle_expires_at: '2099-01-01T00:00:00Z'
    }));
    el('btn-troubleshooter-ai-prepare').click();
    await vi.waitFor(() => expect(el('troubleshooter-ai-consent')).not.toBeNull());
    el('troubleshooter-ai-consent').checked = true;
    el('troubleshooter-ai-consent').dispatchEvent(new Event('change', { bubbles: true }));

    fetchMock.mockResolvedValueOnce(jsonReply({
      session_id: 'ts-abort-ev', diagnostic_snapshot_hash: 'a'.repeat(64),
      idle_expires_at: '2099-01-01T00:00:00Z',
      response: {
        situation_summary: 'Compare D-01 and D-02.',
        ordered_steps: [{
          step_id: 'STEP-SEN-02-A', runbook_id: 'RB-SEN-02', priority_label: 'Check first',
          title: 'Check cached timestamps', instruction: 'Open Overview.', actor: 'keeper',
          rationale: 'Verify hub and enclosure facts.', safety_note: 'No actuation.',
          in_app_target: 'settings_camera', evidence_ids: ['D-01', 'D-02']
        }],
        cross_subsystem_notes: [],
        uncertainty_and_limits: ['Cannot inspect cabling directly.'],
        approved_source_views: []
      }
    }));
    el('btn-troubleshooter-ai-send').click();
    await vi.waitFor(() => expect(document.querySelector('[data-troubleshooter-evidence="D-01"]')).not.toBeNull());

    // Start loading D-01, then switch to D-02 before D-01 resolves (aborts D-01)
    let d01Aborted = false;
    fetchMock.mockImplementationOnce((_url, opts) => new Promise((_resolve, reject) => {
      opts.signal.addEventListener('abort', () => {
        d01Aborted = true;
        reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      }, { once: true });
    }));
    fetchMock.mockResolvedValueOnce(jsonReply({
      id: 'D-02', label: 'Enclosure freshness', value: { live_status: 'unavailable' }
    }));

    const chipD01 = () => document.querySelector('[data-troubleshooter-evidence="D-01"]');
    const chipD02 = () => document.querySelector('[data-troubleshooter-evidence="D-02"]');
    chipD01().click();
    await vi.waitFor(() => expect(el('troubleshooter-ai-panel').textContent).toContain('Loading'));

    chipD02().click();
    await vi.waitFor(() => expect(el('troubleshooter-ai-panel').textContent).toContain('Enclosure freshness'));
    expect(d01Aborted).toBe(true);

    // Returning to D-01 must issue a fresh request rather than sticking on "Loading"
    fetchMock.mockResolvedValueOnce(jsonReply({
      id: 'D-01', label: 'Pi sensor hub status', value: { pi_api_configured: true }
    }));
    chipD01().click();
    await vi.waitFor(() => expect(el('troubleshooter-ai-panel').textContent).toContain('Pi sensor hub status'));
    const evidenceCalls = fetchMock.mock.calls.filter(([url]) => url === '/api/keeper-ai/troubleshooter/evidence');
    expect(evidenceCalls).toHaveLength(3);

    // Verify public/app.js passes explicit sectionId: dest.sectionId so null clears previous Settings section
    const appSource = readFileSync('public/app.js', 'utf8');
    expect(appSource).toContain('activateSettingsSubPage(dest.page, { sectionId: dest.sectionId, focusPanel: true, syncUrl: true })');

    // Behavioral check on real Settings state: explicit null clears support-diagnostics-section and switches to setup-hardware
    const { appState } = await import('../../public/app/app-state.js');
    const { resolveSettingsSubPageId } = await import('../../public/app/features/settings/state.js');
    appState.auth = { role: 'owner' };
    appState.activeSettingsSection = 'support-diagnostics-section';
    expect(resolveSettingsSubPageId('setup-hardware', appState.activeSettingsSection)).toBe('data-support');
    expect(resolveSettingsSubPageId('setup-hardware', null)).toBe('setup-hardware');
  });
});
