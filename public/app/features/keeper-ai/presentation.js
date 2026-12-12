import { clientContractError, sanitizeServerPreparation, sanitizeServerRejection, validLimits, validRemainingFollowups } from './api.js';
import { canonicalProviderName, hostedByName, knownProvider, providerIdOf, retentionCopy } from './providers.js';

export const escapeText = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
export const manifestProviderName = manifest => {
  const name = canonicalProviderName(providerIdOf(manifest && Object.hasOwn(manifest, 'provider') ? manifest : manifest?.model));
  return manifest && Object.hasOwn(manifest, 'provider') && manifest.model && Object.hasOwn(manifest.model, 'provider')
    && name !== canonicalProviderName(manifest.model.provider) ? 'Unknown provider' : name;
};
const text = value => typeof value === 'string' && value.length <= 16000;
const strings = value => Array.isArray(value) && value.length <= 100 && value.every(text);
const list = values => `<ul>${values.map(value => `<li>${escapeText(value)}</li>`).join('')}</ul>`;
const facts = pairs => `<dl class="keeper-facts">${pairs.map(([label, value]) => `<div><dt>${escapeText(label)}</dt><dd>${escapeText(value)}</dd></div>`).join('')}</dl>`;
const evidenceViews = ids => `<div class="keeper-evidence-list">${ids.map(id => `<div><button type="button" class="btn tertiary" data-keeper-evidence="${escapeText(id)}">Inspect fact ${escapeText(id)}</button><div data-keeper-fact="${escapeText(id)}" class="keeper-fact" role="status" hidden></div></div>`).join('')}</div>`;
const REJECTION_COPY = Object.freeze({
  OUTPUT_TRUNCATED: 'The model reached the response limit before finishing. Nothing was shown.',
  INVALID_OUTPUT_JSON: 'The model response could not be read as the required report format and was not shown.',
  INVALID_OUTPUT_PARTS: 'The model response did not contain a readable report and was not shown.',
  INVALID_OUTPUT_USAGE: 'The response usage information could not be validated. Nothing was shown.',
  INVALID_SCHEMA: 'The response did not match the required report format and was not shown.',
  UNKNOWN_CITATION: 'The response cited evidence that is not in this report and was not shown.',
  UNSUPPORTED_QUANTITY: 'The response included a value that could not be matched to its cited evidence and was not shown.',
  POLICY_BOUNDARY: 'The response crossed the monitoring-only boundary and was not shown.',
  CLIENT_CONTRACT: 'The response could not be read by this version of the app. Nothing was shown.'
});

const PREPARATION_COPY = Object.freeze({
  saved_report_changed: 'The saved report changed while the review was being prepared. Reload the saved report, check its dates and evidence, then choose Prepare review again.',
  saved_report_missing: 'The saved report is no longer available for this enclosure. Reload the saved report to check what is available. If none is saved, generate a report separately before preparing a review.',
  saved_report_unavailable: 'The saved report could not be read for this review. Reload the saved report to check it before preparing again.',
  settings_changed: 'AI settings changed while the review was being prepared. Check Keeper AI Settings, then reopen Reports to check availability before preparing again.',
  restore_changed: 'The workspace was restored while the review was being prepared. Reopen Reports to load the current saved report and check AI availability before preparing again.',
  workspace_changed: 'The workspace changed while the review was being prepared. Reopen Reports in the intended workspace and check the saved report before preparing again.'
});

export function keeperPreparationError(error) {
  const code = error?.code;
  const preparation = code === 'SNAPSHOT_MISMATCH' && error?.status === 409 ? sanitizeServerPreparation(error?.preparation) : undefined;
  const stale = code === 'SNAPSHOT_MISMATCH';
  let message = preparation ? PREPARATION_COPY[preparation.reason] : stale
    ? 'The displayed saved report could not be matched to the current review context. Reload the saved report, check it, then choose Prepare review again.'
    : /EXPIRED|CONTEXT|STALE|NOT_FOUND/.test(String(code || '')) || error?.status === 410
      ? 'The report context is no longer available for preparation. Reopen Reports and check the saved report before preparing again.'
      : code === 'MODEL_NOT_VALIDATED' ? 'The saved model needs a successful test. Ask the Owner to test it in Keeper AI Settings, then reopen Reports.'
        : code === 'RESPONSE_INVALID' ? 'The prepared review could not be read by this version of the app. Reopen Reports before preparing again. Reference: client_contract/CLIENT_CONTRACT.'
          : /TIMEOUT/.test(String(code || '')) || error?.name === 'AbortError' ? 'Preparation did not finish in time. Check the saved report, then choose Prepare review again when ready.'
            : 'Preparation could not complete. Check the saved report and AI availability before choosing Prepare review again.';
  message += ' Your question and notes choice are unchanged. Nothing was sent to a provider.';
  return { message, reload: stale && (!preparation || preparation.reason.startsWith('saved_report_')) };
}

export function keeperError(error, provider) {
  const code = String(error?.code || '');
  if (code === 'STATE_OFFLINE_LOCKED') return 'Keeper AI is paused for offline maintenance. Do not reset keys or usage to bypass it. Manual care remains available.';
  if (code === 'STATE_MIGRATION_PENDING') return 'Keeper AI needs an Owner-reviewed state migration before this action can continue. Do not remove saved keys or reset usage to bypass it. Manual care remains available.';
  if (code === 'SAVED_REVIEW_LIMIT_REACHED') {
    const earliest = typeof error?.earliest_expiry_at === 'string' && error.earliest_expiry_at ? error.earliest_expiry_at : '';
    return `This scope already has 12 saved Keeper AI reviews.${earliest ? ` Earliest automatic expiry: ${earliest}.` : ''} Earlier saves cannot be deleted early.`;
  }
  if (code === 'ARTIFACT_DISK_FULL') return 'This installation does not have enough free storage to save this Keeper AI review right now. Manual reports and care records are unchanged.';
  if (code === 'ARTIFACT_SAVE_UNCERTAIN') return 'Gaia could not confirm whether this Keeper AI review finished saving. Refresh Saved Keeper AI reviews before trying again.';
  if (code === 'DEMO_SAVE_UNAVAILABLE') return 'Synthetic demo reviews are not saved.';
  if (code === 'WEEKLY_RECONFIRM_REQUIRED' || code === 'NEEDS_RECONFIRM') return 'The active AI provider changed. An Owner must reconfirm Keeper AI weekly synthesis for this scope before sends resume.';
  if (code === 'CONSENT_STALE') return 'Keeper AI weekly synthesis provider or consent settings changed while confirming. Refresh and review the updated details before trying again.';
  if (code === 'RETRY_NOT_ALLOWED') return 'This Keeper AI weekly synthesis revision is no longer waiting for a manual retry. Refresh weekly reports to inspect the latest state.';
  if (code === 'WEEKLY_AUTHORITY_CHANGED_IN_FLIGHT') return 'Keeper AI weekly synthesis settings changed while a synthesis request was in flight. Review the status before retrying.';
  if (code === 'WEEKLY_NOT_ENABLED' || code === 'WEEKLY_AI_OPT_IN_REQUIRED') return 'Keeper AI weekly synthesis is off for this scope.';
  if (code === 'NOTES_CONSENT_REQUIRED') return 'Confirm the keeper notes consent prompt before including notes in Keeper AI weekly synthesis.';
  if (code === 'INTERRUPTED_IN_FLIGHT') return 'The previous Keeper AI weekly synthesis was interrupted before finishing. Retry when ready.';
  if (code === 'WEEKLY_ENRICHMENT_FAILED') return 'The latest Keeper AI weekly synthesis could not be completed. Review the status and retry when ready.';
  if (code === 'MODEL_NOT_VALIDATED') return 'Keeper AI could not be enabled. Test the saved model first.';
  if (/^(AUTH_REQUIRED|AUTHORIZATION_REQUIRED)$/.test(code) || /SCOPE|TERRARIUM|FORBIDDEN|UNAUTHORIZED/.test(code) || [401, 403].includes(error?.status)) return 'This account or enclosure cannot use this review. Check the selected enclosure and your access, then start again.';
  if (code === 'EVIDENCE_NOT_FOUND') return 'This pinned fact could not be retrieved. Check the saved report or start a new review.';
  if (/EXPIRED|NOT_FOUND|CONTEXT|SNAPSHOT|STALE/.test(code) || error?.status === 410) return 'This review has ended or its report has changed. Start a new review from the displayed saved report.';
  const rejection = sanitizeServerRejection(error?.rejection)
    || (code === 'RESPONSE_INVALID' && error?.rejection?.stage === 'client_contract' && error.rejection.reason === 'CLIENT_CONTRACT'
      ? { stage: 'client_contract', reason: 'CLIENT_CONTRACT' } : undefined);
  if (rejection) return `${REJECTION_COPY[rejection.reason]} Reference: ${rejection.stage}/${rejection.reason}.`;
  if (/DAILY|BUDGET|REQUEST_LIMIT/.test(code)) return 'The daily provider request limit has been reached. Try again on the next usage day, or ask the Owner to review the limit.';
  if (/COOLDOWN/.test(code)) {
    const seconds = Number(error?.retryAfter);
    return `${Number.isFinite(seconds) && seconds > 0 ? `Wait ${seconds} ${seconds === 1 ? 'second' : 'seconds'}` : 'Wait a little'} between AI requests before trying again. This pause applies to this account.`;
  }
  if (/RATE_LIMIT|QUOTA/.test(code) || error?.status === 429) return 'The provider is limiting requests. Wait before trying again.';
  if (/BUSY|IN_PROGRESS|CONCURRENT|CAPACITY/.test(code)) return 'Another AI request is running or the review service is at capacity. Wait before trying again.';
  if (/REJECT|SCHEMA|RESPONSE_INVALID|INVALID_RESPONSE|INVALID_EVIDENCE|SAFETY_POLICY|UNSUPPORTED_OUTPUT/.test(code)) return 'The AI response could not be validated and has not been shown. Change the question before sending another review; no raw response is displayed.';
  if (code === 'INPUT_TOKEN_LIMIT_EXCEEDED' && hostedByName(provider)) return `This review exceeded the request limits for ${provider}. Start a new review and try a shorter question or leave optional notes off.`;
  if (/INPUT_TOKEN|INPUT_TOO|TOKEN_LIMIT/.test(code)) return 'This review is too large for this model. Choose a model with a larger input limit.';
  if (/FOLLOWUP|TURN_LIMIT/.test(code)) return 'This review has reached its question limit. Start a new review.';
  if (/MODEL|INCOMPATIBLE/.test(code)) return 'The selected model is unavailable, incompatible, or needs a new test. Ask the Owner to refresh candidates and test the selected model. No other model was used.';
  if (/KEY|TEST|VALIDAT/.test(code)) return 'The saved key and selected model have not passed the required test. The Owner must check setup and test again.';
  if (/DISABLED|NOT_ENABLED|UNCONFIGURED|NOT_CONFIGURED/.test(code)) return 'Keeper AI is not enabled. The Owner can connect and test a model in Keeper AI Settings.';
  if (/CONSENT/.test(code)) return 'Review the send information and confirm your consent before continuing.';
  if (code === 'INVALID_SETTINGS') return 'These settings were not accepted. Refresh candidates, check the selected model and daily limit, then try again.';
  if (/TIMEOUT/.test(code) || error?.name === 'AbortError') return 'The request did not finish in time. You can try again.';
  return 'Keeper AI could not complete this request. Your records are unchanged. Try again when ready.';
}

export function usageText(usage = {}, limit) {
  return `${Number.isInteger(usage.calls) ? `${usage.calls}${limit ? ` / ${limit}` : ''} provider requests` : 'Provider request count unavailable'}${usage.day ? ` · ${usage.day}` : ''} · ${usage.prompt_tokens ?? 0} prompt tokens · ${usage.output_tokens ?? 0} output tokens · ${usage.thinking_tokens ?? 0} thinking tokens`;
}

// The input budget is the selected model's advertised capacity, supplied by the server.
// Never present a fixed fallback as that model's limit when the value is missing or invalid.
export function limitsText(limits = {}) {
  const positive = value => Number.isSafeInteger(value) && value > 0;
  if (positive(limits.request_bytes)) return `Gaia request size limit: ${byteSize(limits.request_bytes)} (not a token count) · ${limits.output_tokens || 2000} output-token limit · ${limits.idle_minutes || 30} minutes idle / ${limits.lifetime_minutes || 120} minutes total.`;
  const input = positive(limits.input_tokens) ? `${limits.input_tokens} input-token` : 'Input limit unavailable';
  return `${input} / ${limits.output_tokens || 2000} output-token limit · ${limits.idle_minutes || 30} minutes idle / ${limits.lifetime_minutes || 120} minutes total.`;
}

const byteSize = bytes => bytes % 1024 === 0 ? `${bytes / 1024} KiB` : `${bytes} bytes`;

export function reportSendDisclosure(hosted, limits) {
  if (!hosted) return '';
  const size = Number.isSafeInteger(limits?.request_bytes) && limits.request_bytes > 0
    ? ` Gaia limits the request to ${byteSize(limits.request_bytes)} in size, not an exact token count.` : '';
  return ` ${retentionCopy} A provider-backed send uses one provider request, without web search or automatic fallback.${size}`;
}

export function reviewAvailability(c, s, permitted) {
  if (c.blocked) return 'Resolve the report scope above before preparing a review.';
  if (!permitted) return 'Keeper AI requires sign-in as an Owner or Keeper. Reports and downloads remain available.';
  if (c.snapshot && c.snapshot.scope?.id !== c.scopeId) return 'The selected enclosure has changed. Load its saved report above before preparing a review.';
  if (!c.snapshot?.report || (!c.demo && c.snapshot.status !== 'saved')) return 'Generate or load a saved report above before preparing a review.';
  if (c.demo) return 'Synthetic demo · this review runs locally. No key, provider request, or real record is used.';
  if (!s) return 'AI availability has not loaded. Reopen Reports to check again.';
  if (!knownProvider(providerIdOf(s))) return 'The active provider is not recognized. Ask the Owner to check Keeper AI Settings.';
  if (s.provider_selection_required === true) return 'No AI provider is active. The Owner can choose one in Keeper AI Settings.';
  if (!s.configured) return 'Keeper AI is not available, set it up in Keeper AI Settings.';
  if (!s.validated) return s.validation_state === 'contract_changed'
    ? 'Keeper AI was updated. The Owner needs to test the saved model again, then enable AI in Keeper AI Settings.'
    : 'The saved key and model need a successful test in Keeper AI Settings before a review can run.';
  if (!s.enabled) return 'Keeper AI is off. The Owner can enable it in Keeper AI Settings. Your report and download are still available.';
  if (s.usage?.calls >= s.daily_limit) return 'The daily provider request limit has been reached. Reviews can resume on the next usage day.';
  return 'Ready to prepare a review of the saved snapshot shown above.';
}

function describe(value) {
  if (value == null) return 'None';
  if (Array.isArray(value)) return value.length ? value.map(describe).join('; ') : 'None';
  if (typeof value === 'object') return Object.entries(value).map(([key, item]) => `${key.replace(/_/g, ' ')}: ${describe(item)}`).join('; ') || 'None';
  return String(value);
}

export function manifestHtml(manifest, question) {
  const period = manifest.period || {};
  return `<p class="keeper-question-copy">${escapeText(question)}</p>${facts([
    ['Enclosure', manifest.scope_name], ['Dates', typeof period === 'string' ? period : `${period.startDate || period.start_date || 'Not provided'} – ${period.endDate || period.end_date || 'Not provided'}${period.timezone ? ` · ${period.timezone}` : ''}`],
    ['Provider / model', `${manifest.model.id === 'local-synthetic' ? 'Local demo — no provider request' : manifestProviderName(manifest)} · ${manifest.model.name || manifest.model.id} (${manifest.model.id})`],
    ['Notes, care sheets, and instructions', manifest.notes_included ? 'Allowed if present and within review limits' : 'Not opted in']
  ])}<details class="keeper-disclosure"><summary>Report evidence and limits</summary>${facts([
    ['Selected sections', describe(manifest.sections)], ['Evidence facts', manifest.evidence_count], ['Records', manifest.record_count],
    ['Compaction', typeof manifest.compaction === 'boolean' ? (manifest.compaction ? 'Some records summarized or bounded to fit this review' : 'No compaction') : describe(manifest.compaction)], ['Omissions', describe(manifest.omissions)]
  ])}</details>`;
}

export function validatePrepared(data) {
  const m = data?.manifest;
  if (!text(data?.review_id) || !data.review_id || !text(m?.snapshot_id) || !m.snapshot_id || !text(m.scope_name)
    || manifestProviderName(m) === 'Unknown provider'
    || !text(m.model?.id) || !m.model.id || !Array.isArray(m.sections)
    || !Number.isInteger(m.evidence_count) || !Number.isInteger(m.record_count)
    || typeof m.notes_included !== 'boolean' || !Number.isFinite(Date.parse(data.expires_at))
    || !validLimits(data.limits)) {
    throw clientContractError('Invalid prepared review');
  }
  return data;
}

function validSynthesisResponse(response) {
  return Boolean(text(response?.answer) && response.answer.trim()
    && Array.isArray(response.evidence_backed_findings) && response.evidence_backed_findings.length <= 30
    && response.evidence_backed_findings.every(finding => text(finding.title) && text(finding.detail) && strings(finding.evidence_ids)
      && ['Review first', 'Review next', 'Context'].includes(finding.review_order) && ['High', 'Medium', 'Low'].includes(finding.confidence))
    && ['missing_limited_evidence', 'manual_questions_checks', 'approved_source_views'].every(key => strings(response[key])));
}

export function validateTurn(data, prepared) {
  const response = data?.response;
  if (data?.review_id !== prepared.review_id || data.snapshot_id !== prepared.manifest.snapshot_id
    || !validSynthesisResponse(response)
    || data.provenance?.provider !== manifestProviderName(prepared.manifest) || data.provenance?.model !== prepared.manifest.model.id
    || ![undefined, 'provider', 'local_boundary'].includes(data.provenance.execution)
    || data.provenance.snapshot_id !== data.snapshot_id || !Number.isFinite(Date.parse(data.provenance.generated_at))
    || (Object.hasOwn(data, 'turn_index') && (!Number.isSafeInteger(data.turn_index) || data.turn_index < 0))
    || !Object.hasOwn(data, 'remaining_followups') || !validRemainingFollowups(data.remaining_followups)) {
    throw clientContractError('Invalid review response');
  }
  return data;
}

export function validateSavedAnalysis(record) {
  const response = record?.response;
  const p = record?.provenance;
  if (!validSynthesisResponse(response)
    || !text(p?.provider) || !p.provider || !text(p?.model) || !p.model
    || ![undefined, 'provider', 'local_boundary'].includes(p.execution)
    || !Number.isFinite(Date.parse(p.generated_at))
    || (record.question !== undefined && record.question !== null && !text(record.question))) {
    throw clientContractError('Invalid saved analysis');
  }
  return record;
}

function findingsHtml(findings, local) {
  if (!findings.length) return `<section class="keeper-response-section"><h4>Report findings</h4><p>${local ? 'No report findings were generated for this locally handled question.' : 'No evidence-backed findings were returned for this question.'}</p></section>`;
  return `<div class="keeper-findings">${findings.map(f => `<section class="keeper-finding"><span class="keeper-label">${escapeText(f.review_order)}</span><h4>${escapeText(f.title)}</h4><p>${escapeText(f.detail)}</p><details class="keeper-disclosure"><summary>Supporting evidence · ${f.evidence_ids.length} ${f.evidence_ids.length === 1 ? 'fact' : 'facts'}</summary>${local ? '' : `<p class="evidence-meta">Model confidence: ${escapeText(f.confidence)} · uncalibrated, not a measured probability.</p>`}${evidenceViews(f.evidence_ids)}</details></section>`).join('')}</div>`;
}

function provenanceHtml(p, local) {
  const summary = local ? 'Handled locally · No provider request' : `${p.model === 'local-synthetic' ? 'Local synthetic demo' : escapeText(p.provider)} · ${escapeText(p.model)}`;
  const metadata = local ? [['Configured model (not used for this response)', p.model]] : [['Model version', p.model_version || 'Not supplied']];
  return `<details class="keeper-disclosure keeper-provenance"><summary>${summary} · ${escapeText(p.generated_at)}</summary>${facts([...metadata, ['Prompt version', p.prompt_version || 'Not supplied'], ['Response format', p.schema_version || 'Not supplied']])}</details>`;
}

function analysisBodyHtml(r, p, local) {
  return `<p class="keeper-answer">${escapeText(r.answer)}</p>
    ${findingsHtml(r.evidence_backed_findings, local)}
    <section class="keeper-response-section"><h4>Missing or limited evidence</h4>${r.missing_limited_evidence.length ? list(r.missing_limited_evidence) : `<p>${local ? 'No additional evidence limits were listed for this local response.' : 'No additional limitations were listed by the model.'} Check the report’s coverage and omissions.</p>`}</section>
    <section class="keeper-response-section"><h4>Questions and manual checks</h4>${r.manual_questions_checks.length ? list(r.manual_questions_checks) : '<p>No additional checks were proposed.</p>'}</section>
    <details class="keeper-disclosure" data-keeper-approved-sources><summary>Approved source views</summary>${r.approved_source_views.length ? evidenceViews(r.approved_source_views) : `<p>${local ? 'No report facts were cited for this local response.' : 'No additional source view was listed.'}</p>`}</details>
    ${provenanceHtml(p, local)}`;
}

function turnSaveFooterHtml({ canSave = false, saveTurnIndex = null, savedId = null, isDemo = false } = {}) {
  if (isDemo) return '<div class="keeper-turn-actions"><p class="evidence-meta">Synthetic demo responses are not saved.</p></div>';
  if (!Number.isSafeInteger(saveTurnIndex) || saveTurnIndex < 0) return '';
  if (savedId) return `<div class="keeper-turn-actions"><button type="button" class="btn secondary" data-keeper-save-turn="${saveTurnIndex}" disabled>Saved</button><span class="evidence-meta" data-keeper-save-status="${saveTurnIndex}" role="status" aria-live="polite">Saved for 12 weeks from generation. Excluded from backups.</span></div>`;
  if (canSave) return `<div class="keeper-turn-actions"><button type="button" class="btn secondary" data-keeper-save-turn="${saveTurnIndex}">Save answer</button><span class="evidence-meta" data-keeper-save-status="${saveTurnIndex}" role="status" aria-live="polite"></span></div>`;
  return '';
}

export function turnHtml(data, question, index, options = {}) {
  const r = data.response;
  const p = data.provenance;
  const local = p.execution === 'local_boundary';
  return `<article class="keeper-turn" aria-labelledby="keeper-answer-${index}"><p class="evidence-eyebrow">${index ? 'Follow-up' : 'Initial review'}${local ? ' · Handled locally · No provider request' : ''}</p><p class="keeper-question-copy">${escapeText(question)}</p>
    <h3 id="keeper-answer-${index}" tabindex="-1">${local ? 'About this question' : index ? 'A closer look' : 'What stands out'}</h3>${analysisBodyHtml(r, p, local)}${turnSaveFooterHtml(options)}</article>`;
}

function formatSavedPeriod(record) {
  const period = record.period || record.manifest?.period;
  if (typeof period === 'string' && period) return period;
  const start = period?.startDate || period?.start_date || record.week_start || record.startDate;
  const end = period?.endDate || period?.end_date || record.week_end || record.endDate;
  if (start && end) return `${start} to ${end}${period?.timezone ? ` · ${period.timezone}` : ''}`;
  return '';
}

export function savedAnalysisHtml(record, { kind = 'saved-review', headingId = 'keeper-saved-analysis-heading' } = {}) {
  const r = record.response;
  const p = record.provenance;
  const local = p.execution === 'local_boundary';
  const eyebrow = `${kind === 'weekly' ? 'Keeper AI weekly synthesis' : 'Saved Keeper AI review'}${local ? ' · Handled locally · No provider request' : ''}`;
  const metaPairs = [];
  const periodText = formatSavedPeriod(record);
  if (periodText) metaPairs.push(['Report period', periodText]);
  if (record.saved_at) metaPairs.push(['Saved', record.saved_at]);
  if (record.expires_at) metaPairs.push(['Eligible for automatic expiry', record.expires_at]);
  if (typeof record.notes_included === 'boolean') {
    metaPairs.push(['Notes, care sheets, and instructions', record.notes_included ? 'Included if present and within review limits' : 'Not included']);
  }
  const retentionLine = record.expires_at
    ? `Saved for 12 weeks from generation (eligible for expiry ${escapeText(record.expires_at)}). Excluded from backups.`
    : 'Saved for 12 weeks from generation. Excluded from backups.';
  return `<article class="keeper-turn keeper-saved-analysis" aria-labelledby="${escapeText(headingId)}"><p class="evidence-eyebrow">${eyebrow}</p>${record.question ? `<p class="keeper-question-copy">${escapeText(record.question)}</p>` : ''}${metaPairs.length ? facts(metaPairs) : ''}<h3 id="${escapeText(headingId)}" tabindex="-1">${kind === 'weekly' ? 'Keeper AI weekly synthesis' : 'Saved answer'}</h3>${analysisBodyHtml(r, p, local)}<footer class="keeper-safety keeper-saved-footer"><p>AI can make mistakes. Check important findings against the evidence.</p><p>Monitoring support, not veterinary advice.</p><p class="evidence-meta">${retentionLine}</p></footer></article>`;
}
