import { escapeAttr, escapeHtml } from '../../domain/html-escape.js';
import { canonicalProviderName, hostedProvider, retentionCopy } from '../keeper-ai/providers.js';

const SUBSYSTEM_LABELS = Object.freeze({
  all: 'All subsystems',
  sensors_pi: 'Sensors & Pi',
  camera: 'Camera capture',
  reports: 'Data Reports',
  timelapse: 'Timelapse',
  backup_diagnostics: 'Backup & diagnostics'
});

const STATUS_META = Object.freeze({
  ok: { label: 'Checked', tone: 'ok' },
  fault_detected: { label: 'Fault detected', tone: 'danger' },
  unavailable: { label: 'Unavailable', tone: 'warning' },
  timed_out: { label: 'Timed out', tone: 'warning' },
  historical_restored: { label: 'Restored read-only', tone: 'info' },
  owner_only: { label: 'Owner only', tone: 'muted' },
  not_configured: { label: 'Not configured', tone: 'muted' }
});

const ACTOR_LABELS = Object.freeze({
  keeper: 'Keeper',
  owner: 'Owner',
  operator: 'Host operator'
});

const PRIORITY_TONES = Object.freeze({
  'Check first': 'warning',
  'Check next': 'info',
  'If still unresolved': 'muted'
});

const TARGET_LABELS = Object.freeze({
  overview: 'Open Overview',
  reports: 'Review Reports',
  buzz_inbox: 'Open Monitoring incidents',
  settings_setup: 'Open Setup & Hardware',
  settings_sensors: 'Open Sensor Assignment',
  settings_camera: 'Open Camera Settings',
  settings_timelapse: 'Open Timelapse Configuration',
  settings_backup: 'Open Backup & Restore',
  settings_diagnostics: 'Open Support & Diagnostics'
});

const NOT_SENT_COPY = 'Not sent: raw logs, stack traces, filesystem paths, URLs, hostnames, credentials, photos, keeper notes, and care sheets are excluded.';
const SAFETY_FOOTER = 'AI can make mistakes. Verify steps against the facts shown. Troubleshooter guidance covers system instrumentation and operations only, not veterinary advice or an animal welfare assessment.';

function clean(value) {
  return String(value ?? '').replace(/\u2014/g, ' · ');
}

function formatBytes(bytes) {
  const num = Number(bytes);
  if (!Number.isFinite(num) || num < 0) return 'Unknown size';
  if (num < 1024) return `${Math.round(num)} bytes`;
  const kib = num / 1024;
  return `${Number.isInteger(kib) ? kib : kib.toFixed(1)} KiB`;
}

function humanizeKey(key) {
  return String(key || '').replace(/_/g, ' ').replace(/^\w/, ch => ch.toUpperCase());
}

function formatFactValue(value) {
  if (value === null || value === undefined) return 'Unavailable';
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (typeof value === 'number') return String(value);
  if (typeof value === 'string') return clean(value).replace(/_/g, ' ');
  if (Array.isArray(value)) return value.length ? value.map(formatFactValue).join(', ') : 'None';
  if (typeof value === 'object') {
    const entries = Object.entries(value).filter(([, v]) => v !== null && v !== undefined);
    if (!entries.length) return 'None';
    return `<dl class="troubleshooter-fact-dl">${entries.map(([k, v]) =>
      `<div><dt>${escapeHtml(humanizeKey(k))}</dt><dd>${typeof v === 'object' ? formatFactValue(v) : escapeHtml(formatFactValue(v))}</dd></div>`
    ).join('')}</dl>`;
  }
  return escapeHtml(String(value));
}

function renderNavButton(target, snapshot, runbookId) {
  if (!target || !Object.hasOwn(TARGET_LABELS, target)) return '';
  const scopes = new Map();
  const id = snapshot.requested?.navigation_id ?? snapshot.requested?.terrarium_id;
  if (id) scopes.set(id, '');
  else for (const symptom of snapshot.symptoms || []) {
    const scopeId = symptom.navigation_id ?? symptom.terrarium_id;
    if (symptom.runbook_id === runbookId && scopeId) {
      scopes.set(scopeId, symptom.enclosure_name || scopeId);
    }
  }
  if (!scopes.size && ['settings_backup', 'settings_diagnostics', 'buzz_inbox'].includes(target)) scopes.set('', '');
  if (!scopes.size && ['settings_sensors', 'settings_setup', 'settings_camera', 'settings_timelapse'].includes(target)) {
    scopes.set('', 'selected enclosure');
  }
  return Array.from(scopes, ([scopeId, name]) => {
    const label = name ? `${TARGET_LABELS[target]} · ${name}` : TARGET_LABELS[target];
    return `<button type="button" class="btn tertiary small troubleshooter-nav-btn" data-troubleshooter-nav="${escapeAttr(target)}" data-terrarium="${escapeAttr(scopeId)}">${escapeHtml(label)}</button>`;
  }).join('');
}

function renderSubsystemSummaryRow(subsystems = []) {
  if (!subsystems.length) return '';
  return `<div class="troubleshooter-subsystem-strip" role="list" aria-label="Checked subsystem status">${subsystems.map(item => {
    const meta = STATUS_META[item.status] || STATUS_META.unavailable;
    const label = SUBSYSTEM_LABELS[item.subsystem] || item.subsystem;
    const detail = item.fault_count > 0 ? ` (${item.fault_count})` : '';
    return `<div class="troubleshooter-subsystem-chip" role="listitem" data-tone="${escapeAttr(meta.tone)}">
      <span class="troubleshooter-subsystem-name">${escapeHtml(label)}</span>
      <span class="troubleshooter-pill troubleshooter-pill-${escapeAttr(meta.tone)}">${escapeHtml(meta.label + detail)}</span>
    </div>`;
  }).join('')}</div>`;
}

function renderSymptoms(snapshot) {
  const symptoms = Array.isArray(snapshot.symptoms) ? snapshot.symptoms : [];
  if (!symptoms.length) {
    return `<div class="troubleshooter-calm-state" role="status">
      <strong>No active subsystem faults were observed in the checked facts.</strong>
      <p class="evidence-meta">This check reflects current normalized inputs only, not a system certification or animal welfare assessment.</p>
    </div>`;
  }
  return `<section class="troubleshooter-section" aria-label="Detected symptoms">
    <h4 class="troubleshooter-section-heading">Detected symptoms (${symptoms.length})</h4>
    <ul class="troubleshooter-symptom-list">${symptoms.map(item => {
      const subLabel = SUBSYSTEM_LABELS[item.subsystem] || item.subsystem;
      const tone = item.severity === 'error' ? 'danger' : item.severity === 'warning' ? 'warning' : 'info';
      const sourceNote = item.source === 'client_reported'
        ? '<span class="troubleshooter-pill troubleshooter-pill-muted">Reported by banner</span>' : '';
      const scopeChip = item.enclosure_name
        ? `<span class="troubleshooter-scope-chip">${escapeHtml(clean(item.enclosure_name))}</span>` : '';
      const matchedPill = item.matched
        ? `<span class="troubleshooter-pill troubleshooter-pill-ok">${escapeHtml(item.runbook_id)}</span>`
        : '<span class="troubleshooter-pill troubleshooter-pill-muted">No curated runbook</span>';
      return `<li class="troubleshooter-symptom-card" data-tone="${escapeAttr(tone)}">
        <div class="troubleshooter-meta-row">
          <span class="troubleshooter-pill troubleshooter-pill-${escapeAttr(tone)}">${escapeHtml(subLabel)}</span>
          <code class="troubleshooter-code">${escapeHtml(item.symptom_code)}</code>
          ${matchedPill}
          ${scopeChip}
          ${sourceNote}
        </div>
        <p class="troubleshooter-item-title">${escapeHtml(clean(item.title))}</p>
        <p class="troubleshooter-item-copy">${escapeHtml(clean(item.summary))}</p>
      </li>`;
    }).join('')}</ul>
  </section>`;
}

function renderRunbookList(runbooks, snapshot, { asDisclosure = false } = {}) {
  if (!runbooks.length) return '';
  const body = runbooks.map(rb => {
    const subLabel = SUBSYSTEM_LABELS[rb.subsystem] || rb.subsystem;
    const stepsHtml = (rb.steps || []).map(step => {
      const actor = ACTOR_LABELS[step.actor] || step.actor;
      const safety = step.safety_note
        ? `<p class="troubleshooter-safety-note"><strong>Safety note:</strong> ${escapeHtml(clean(step.safety_note))}</p>` : '';
      const nav = renderNavButton(step.in_app_target, snapshot, rb.runbook_id);
      return `<li class="troubleshooter-step-item">
        <div class="troubleshooter-meta-row">
          <code class="troubleshooter-code">${escapeHtml(step.step_id)}</code>
          <span class="troubleshooter-pill troubleshooter-pill-muted">${escapeHtml(actor)}</span>
        </div>
        <p class="troubleshooter-step-title">${escapeHtml(clean(step.title))}</p>
        <p class="troubleshooter-step-instruction">${escapeHtml(clean(step.instruction))}</p>
        ${safety}
        ${nav ? `<div class="troubleshooter-step-actions">${nav}</div>` : ''}
      </li>`;
    }).join('');
    return `<article class="troubleshooter-runbook-card">
      <div class="troubleshooter-meta-row">
        <code class="troubleshooter-code">${escapeHtml(rb.runbook_id)}</code>
        <span class="troubleshooter-pill troubleshooter-pill-info">${escapeHtml(subLabel)}</span>
        <span class="troubleshooter-pill troubleshooter-pill-muted">Role: ${escapeHtml(ACTOR_LABELS[rb.required_role] || rb.required_role)}</span>
      </div>
      <h5 class="troubleshooter-runbook-title">${escapeHtml(clean(rb.title))}</h5>
      <p class="troubleshooter-item-copy">${escapeHtml(clean(rb.summary))}</p>
      <ol class="troubleshooter-step-list">${stepsHtml}</ol>
      <p class="evidence-meta troubleshooter-doc-ref">Reference: <code>${escapeHtml(rb.doc_reference)}</code></p>
    </article>`;
  }).join('');

  if (asDisclosure) {
    return `<details class="troubleshooter-disclosure">
      <summary>Full curated runbook reference (${runbooks.length})</summary>
      <div class="troubleshooter-runbooks">${body}</div>
    </details>`;
  }
  return `<section class="troubleshooter-section" aria-label="Curated Gaia runbooks">
    <h4 class="troubleshooter-section-heading">Curated Gaia troubleshooting steps</h4>
    <div class="troubleshooter-runbooks">${body}</div>
  </section>`;
}

function renderFactsDisclosure(facts = []) {
  if (!facts.length) return '';
  const items = facts.map(fact => `<div class="troubleshooter-fact-card">
    <div class="troubleshooter-meta-row">
      <code class="troubleshooter-code">${escapeHtml(fact.id)}</code>
      <span class="troubleshooter-pill troubleshooter-pill-muted">${escapeHtml(SUBSYSTEM_LABELS[fact.subsystem] || fact.subsystem)}</span>
      <span class="troubleshooter-scope-chip">${escapeHtml(clean(fact.scope_name || 'Installation'))}</span>
    </div>
    <p class="troubleshooter-fact-label">${escapeHtml(clean(fact.label))}</p>
    <div class="troubleshooter-fact-body">${formatFactValue(fact.value)}</div>
  </div>`).join('');
  return `<details class="troubleshooter-disclosure" id="troubleshooter-facts-disclosure">
    <summary>Verified normalized facts (${facts.length})</summary>
    <div class="troubleshooter-facts-grid">${items}</div>
  </details>`;
}

export function renderDeterministicMarkup(snapshot, { launchContext = null, hasAiOutput = false, resultScope } = {}) {
  const parts = [];
  if (resultScope) parts.push(`<p class="evidence-meta">Results · ${escapeHtml(resultScope)}</p>`);
  if (launchContext?.sourceLabel || snapshot.requested?.trigger_code) {
    const codePart = snapshot.requested?.trigger_code ? ` (${snapshot.requested.trigger_code})` : '';
    const scopePart = snapshot.requested?.terrarium_id ? ` for ${snapshot.requested.terrarium_id}` : '';
    parts.push(`<p class="troubleshooter-launch-banner" role="status">Launched from ${escapeHtml(clean(launchContext?.sourceLabel || 'system alert'))}${escapeHtml(codePart)}${escapeHtml(scopePart)}.</p>`);
  }
  parts.push(renderSubsystemSummaryRow(snapshot.subsystems));
  parts.push(renderSymptoms(snapshot));
  if (snapshot.unmatched_count > 0) {
    parts.push(`<div class="troubleshooter-notice" data-tone="warning" role="status">
      <strong>No curated Gaia runbook matches ${snapshot.matched_runbooks?.length ? 'every detected symptom' : 'this symptom'}.</strong>
      <p>Keeper AI will not guess a cause or generate steps while an unmatched symptom is present. If this repeats, ask the Owner to download a local redacted Diagnostics Bundle in Settings -&gt; Support &amp; Diagnostics.</p>
    </div>`);
  }
  if (snapshot.matched_runbooks?.length) {
    parts.push(renderRunbookList(snapshot.matched_runbooks, snapshot, { asDisclosure: hasAiOutput }));
  }
  parts.push(renderFactsDisclosure(snapshot.facts));
  parts.push(`<p class="evidence-meta troubleshooter-disclosure-copy">${escapeHtml(snapshot.disclosures?.instrumentation_only || '')}</p>`);
  return parts.join('');
}

export function renderAiManifestMarkup(ai, { paused = false, isDemo = false } = {}) {
  const m = ai.prepared?.manifest;
  if (!m) return '';
  const providerId = m.provider || 'google';
  const hosted = hostedProvider(providerId);
  const providerName = isDemo ? 'Local synthetic demo (no provider request)' : canonicalProviderName(providerId);
  const requestCopy = isDemo
    ? '(runs locally; uses zero provider requests)'
    : hosted ? '(uses 1 shared daily provider request)' : '(uses up to 2 shared daily provider requests: token check and generation)';
  const recipientLine = isDemo
    ? 'Runs locally using scripted Arcadia data. Nothing leaves your browser.'
    : `${hosted ? `Recipient: ${hosted.recipient}. ` : ''}${retentionCopy}`;
  const hashShort = String(m.diagnostic_snapshot_hash || '').slice(0, 12);
  const busy = ai.phase === 'explaining';
  const canSend = ai.consentChecked && !busy && !paused;
  return `<section class="troubleshooter-ai-manifest" aria-labelledby="troubleshooter-ai-manifest-heading">
    <h5 id="troubleshooter-ai-manifest-heading" class="troubleshooter-section-heading" tabindex="-1">Review what will be sent</h5>
    <dl class="troubleshooter-manifest-grid">
      <div><dt>Provider and model</dt><dd>${escapeHtml(providerName)} · ${escapeHtml(clean(m.model?.name || m.model?.id || 'Unknown'))}</dd></div>
      <div><dt>Snapshot hash and catalog</dt><dd><code class="troubleshooter-code">${escapeHtml(hashShort)}</code> · <code class="troubleshooter-code">${escapeHtml(m.runbook_catalog_version || 'gaia-runbooks-v1')}</code></dd></div>
      <div><dt>Grounded scope</dt><dd>${escapeHtml(`${m.counts?.facts_included ?? 0} facts · ${m.counts?.matched_runbooks ?? 0} runbooks · ${m.counts?.curated_steps ?? 0} curated steps`)}</dd></div>
      <div><dt>Projection size</dt><dd>${escapeHtml(`${formatBytes(m.projection_bytes)} / ${formatBytes(m.projection_limit_bytes)}`)}</dd></div>
    </dl>
    <p class="troubleshooter-not-sent">${escapeHtml(NOT_SENT_COPY)}</p>
    <p class="evidence-meta">${escapeHtml(recipientLine)}</p>
    <label class="form-check troubleshooter-consent">
      <input type="checkbox" id="troubleshooter-ai-consent" data-dirty-ignore="true"${ai.consentChecked ? ' checked' : ''}${busy || paused ? ' disabled' : ''}>
      <span class="troubleshooter-consent-label">I understand that clicking "Send &amp; prioritize steps" sends only these normalized facts, symptom codes, and curated runbook IDs to ${escapeHtml(providerName)} ${escapeHtml(requestCopy)}.</span>
    </label>
    <div class="troubleshooter-ai-actions">
      <button type="button" id="btn-troubleshooter-ai-send" class="btn secondary small" data-troubleshooter-ai-action="explain"${canSend ? '' : ' disabled'}${busy ? ' aria-busy="true"' : ''}>${busy ? 'Prioritizing steps…' : 'Send & prioritize steps'}</button>
      <button type="button" class="btn tertiary small" data-troubleshooter-ai-action="cancel">Cancel</button>
    </div>
  </section>`;
}

function renderEvidenceChip(id, activeId, paused, cache) {
  const disabled = paused && !cache?.get(id)?.data;
  return `<button type="button" class="btn tertiary small troubleshooter-evidence-chip" data-troubleshooter-evidence="${escapeAttr(id)}" aria-pressed="${activeId === id ? 'true' : 'false'}"${disabled ? ' disabled title="Keeper AI is off; uncached facts cannot be fetched"' : ''}>${escapeHtml(id)}</button>`;
}

function renderInspector(ai) {
  const activeId = ai.activeEvidenceId;
  if (!activeId) return '';
  const entry = ai.evidenceCache?.get(activeId);
  let body = `<p class="evidence-meta">Loading fact ${escapeHtml(activeId)}…</p>`;
  if (ai.evidenceError) body = `<p class="troubleshooter-error-inline" role="alert">${escapeHtml(clean(ai.evidenceError))} Close and reopen this fact to try again.</p>`;
  else if (entry?.data) {
    body = `<p class="troubleshooter-fact-label"><strong>${escapeHtml(clean(entry.data.label))}</strong></p>
      <div class="troubleshooter-fact-body">${formatFactValue(entry.data.value)}</div>`;
  }
  return `<aside id="troubleshooter-ai-inspector" class="troubleshooter-inspector" role="region" aria-label="Fact detail for ${escapeAttr(activeId)}" aria-live="polite">
    <div class="troubleshooter-inspector-header">
      <h6 id="troubleshooter-ai-inspector-heading" class="troubleshooter-section-heading" tabindex="-1">Cited fact <code class="troubleshooter-code">${escapeHtml(activeId)}</code></h6>
      <button type="button" class="btn tertiary small" data-troubleshooter-ai-action="dismiss-evidence">Dismiss</button>
    </div>
    ${body}
  </aside>`;
}

export function renderAiOutputMarkup(ai, snapshot, { paused = false } = {}) {
  const data = ai.result;
  const r = data?.response;
  if (!r) return '';
  const notesHtml = r.cross_subsystem_notes?.length
    ? `<section class="troubleshooter-section" aria-label="Cross-subsystem synthesis">
        <h5 class="troubleshooter-section-heading">Cross-subsystem synthesis</h5>
        <div class="troubleshooter-notes-grid">${r.cross_subsystem_notes.map(note => `<article class="troubleshooter-note-card">
          <div class="troubleshooter-meta-row">
            <span class="troubleshooter-pill troubleshooter-pill-info">Uncalibrated model confidence: ${escapeHtml(note.confidence)}</span>
            ${(note.symptom_codes || []).map(code => `<code class="troubleshooter-code">${escapeHtml(code)}</code>`).join('')}
          </div>
          <h6 class="troubleshooter-step-title">${escapeHtml(clean(note.title))}</h6>
          <p class="troubleshooter-item-copy">${escapeHtml(clean(note.detail))}</p>
          <div class="troubleshooter-evidence-row">${(note.evidence_ids || []).map(id => renderEvidenceChip(id, ai.activeEvidenceId, paused, ai.evidenceCache)).join('')}</div>
        </article>`).join('')}</div>
      </section>` : '';

  const stepsHtml = `<ol class="troubleshooter-step-list">${r.ordered_steps.map(step => {
    const tone = PRIORITY_TONES[step.priority_label] || 'muted';
    const actor = ACTOR_LABELS[step.actor] || step.actor;
    const nav = renderNavButton(step.in_app_target, snapshot, step.runbook_id);
    const safety = step.safety_note
      ? `<p class="troubleshooter-safety-note"><strong>Safety note:</strong> ${escapeHtml(clean(step.safety_note))}</p>` : '';
    return `<li class="troubleshooter-step-item troubleshooter-step-prioritized" data-tone="${escapeAttr(tone)}">
      <div class="troubleshooter-meta-row">
        <span class="troubleshooter-pill troubleshooter-pill-${escapeAttr(tone)}">${escapeHtml(step.priority_label)}</span>
        <code class="troubleshooter-code">${escapeHtml(step.step_id)}</code>
        <span class="troubleshooter-pill troubleshooter-pill-muted">${escapeHtml(actor)}</span>
      </div>
      <p class="troubleshooter-step-title">${escapeHtml(clean(step.title))}</p>
      <p class="troubleshooter-step-instruction">${escapeHtml(clean(step.instruction))}</p>
      <p class="troubleshooter-step-rationale"><strong>Why this order:</strong> ${escapeHtml(clean(step.rationale))}</p>
      ${safety}
      <div class="troubleshooter-evidence-row">
        ${(step.evidence_ids || []).map(id => renderEvidenceChip(id, ai.activeEvidenceId, paused, ai.evidenceCache)).join('')}
        ${nav}
      </div>
    </li>`;
  }).join('')}</ol>`;

  const limitsHtml = `<ul class="troubleshooter-limits-list">${(r.uncertainty_and_limits || []).map(item => `<li>${escapeHtml(clean(item))}</li>`).join('')}</ul>`;
  const prov = data.provenance || {};
  const provLabel = [prov.provider, prov.model, prov.runbook_catalog_version].filter(Boolean).join(' · ');
  const hashShort = String(prov.diagnostic_snapshot_hash || '').slice(0, 12);

  return `<div class="troubleshooter-ai-output">
    <section class="troubleshooter-ai-summary" aria-labelledby="troubleshooter-ai-output-heading">
      <h5 id="troubleshooter-ai-output-heading" class="troubleshooter-section-heading" tabindex="-1">Prioritized guidance</h5>
      <p class="troubleshooter-summary-copy">${escapeHtml(clean(r.situation_summary))}</p>
    </section>
    ${notesHtml}
    <section class="troubleshooter-section" aria-label="Prioritized curated steps">
      <h5 class="troubleshooter-section-heading">Ordered curated runbook steps</h5>
      ${stepsHtml}
    </section>
    <section class="troubleshooter-section" aria-label="Uncertainty and limits">
      <h5 class="troubleshooter-section-heading">What these checks cannot prove</h5>
      ${limitsHtml}
    </section>
    ${renderInspector(ai)}
    <div class="troubleshooter-ai-provenance">
      <p class="evidence-meta">${escapeHtml(provLabel)}${hashShort ? ` · Snapshot <code class="troubleshooter-code">${escapeHtml(hashShort)}</code>` : ''}</p>
      <button type="button" class="btn secondary small" data-troubleshooter-ai-action="close">Close guidance</button>
    </div>
    <footer class="troubleshooter-safety-footer"><p>${escapeHtml(SAFETY_FOOTER)}</p></footer>
  </div>`;
}
