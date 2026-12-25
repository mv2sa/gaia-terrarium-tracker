import { renderEmptyState, renderErrorState, setupEnclosureSave, setEnclosureSaveLabel } from './components.js';
import { init as initTooltipHelp } from './app/core/tooltip.js';

const reportSections = document.getElementById('sg-reports-sections-disclosure');
const updateReportSectionCount = () => {
  const switches = [...reportSections.querySelectorAll('input[type="checkbox"]')];
  document.getElementById('sg-reports-sections-count').textContent = `${switches.filter(input => input.checked).length}/${switches.length} selected`;
};
reportSections.addEventListener('change', updateReportSectionCount);
updateReportSectionCount();

const actions = document.getElementById('sg-enclosure-save');
const save = document.createElement('button');
save.type = 'button';
save.className = 'btn primary';
setEnclosureSaveLabel(save, 'Save changes to Fern Garden');
actions.append(save);
setupEnclosureSave(actions, save, 'sg-baseline-save-summary', 'Changes: Environmental Setup, Bioactive Inventory');

document.getElementById('sg-bioactive').addEventListener('change', event => {
  const fields = document.getElementById('sg-bioactive-fields');
  fields.hidden = !event.target.checked;
  fields.querySelectorAll('input, textarea, button').forEach(control => { control.disabled = !event.target.checked; });
});
document.querySelectorAll(':is([data-neutral-settings], [data-style-guide-bioactive]) .settings-section-toggle').forEach(button => {
  button.addEventListener('click', () => {
    const expanded = button.getAttribute('aria-expanded') !== 'true';
    button.setAttribute('aria-expanded', String(expanded));
    if (button.closest('[data-style-guide-bioactive]')) button.closest('.settings-section').classList.toggle('collapsed', !expanded);
    document.getElementById(button.getAttribute('aria-controls')).hidden = !expanded;
  });
});

document.getElementById('style-guide-empty').innerHTML = renderEmptyState({
  icon: '📷', title: 'No camera frames yet', message: 'Original frames appear when the camera captures data.'
});
document.getElementById('style-guide-error').innerHTML = renderErrorState({
  title: 'History unavailable', message: 'Retry keeps the user oriented instead of leaving a blank panel.',
  retry: { label: '↻ Retry', className: 'btn secondary small' }
});

// The guide renders fixed examples only. No backup, monitoring or sensor controllers are bound.
function renderBackupStates() {
  const card = document.querySelector('[data-style-guide-backup="normal"]');
  const [enclosures, categories] = card.querySelectorAll('.backup-choice-list');
  // Keep the public examples independent of authenticated application modules.
  for (const [index, label] of card.querySelectorAll('.backup-choice').entries()) {
    const id = `sg-choice-${index}`;
    label.htmlFor = id;
    label.querySelector('strong').id = `${id}-name`;
    const help = label.querySelector('small');
    if (help) help.id = `${id}-help`;
    label.querySelector('strong').insertAdjacentHTML('afterend', `<span class="switch-control">
      <input id="${id}" type="checkbox" class="switch-input" role="switch" aria-labelledby="${id}-name"
        ${help ? `aria-describedby="${id}-help"` : ''} ${label.classList.contains('backup-choice-unavailable') ? '' : 'checked'}
        ${label.hasAttribute('data-locked') ? 'disabled' : ''}>
      <span class="switch-state" aria-hidden="true"></span></span>`);
  }
  const row = card.querySelector('[data-guide-action]');
  const select = card.querySelector('select');
  const examples = [
    ['idle', 'Ready'], ['preparing', 'ZIP prep', 'Preparing backup…'],
    ['downloading', 'Downloading', 'Downloading…'], ['source', 'Source prep', 'Preparing source…'],
    ['restored', 'After failure']
  ];
  for (const [value, label] of examples) select.add(new Option(label, value));
  const progress = document.getElementById('sg-backup-export-progress');
  const [download, prepare] = row.querySelectorAll('[data-backup-action-label]');
  function render() {
    const [state, , action] = examples[select.selectedIndex];
    const busy = Boolean(action);
    row.dataset.guideAction = state;
    row.setAttribute('aria-busy', String(busy));
    download.textContent = busy && state !== 'source' ? action : 'Create & download';
    prepare.textContent = state === 'source' ? action : 'Prepare to copy';
    const count = enclosures.querySelectorAll(':checked').length;
    const omitted = [...categories.querySelectorAll('label:has(input:not(:checked)):not([data-locked]) strong')];
    for (const button of row.querySelectorAll('button')) button.disabled = busy || !count;
    for (const group of card.querySelectorAll('.backup-choice-group')) group.disabled = busy;
    card.querySelector('.backup-selection-summary').textContent = count
      ? `${count} of 2 zones selected.${omitted.length ? ` Not selected: ${omitted.map(el => el.textContent).join(', ')}.` : ''}`
      : 'Select at least one enclosure or reference zone.';
    card.querySelector('.backup-destination-preparation-help').textContent = state === 'source'
      ? 'Preparing the archive. No destination copy has started.' : 'Prepare without downloading, then choose one destination.';
    progress.hidden = state !== 'restored';
  }
  card.addEventListener('change', render);
  render();
}

function renderStateList(selector, examples) {
  const list = document.querySelector(selector);
  for (const [tone, title, description, badge = title] of examples) {
    const row = document.createElement('div');
    row.className = 'setup-check-row';
    row.setAttribute('role', 'listitem');
    row.innerHTML = '<div><strong></strong><p></p></div><span class="setup-check-badge"></span>';
    row.querySelector('strong').textContent = title;
    row.querySelector('p').textContent = description;
    const status = row.querySelector('span');
    status.classList.add(tone);
    status.textContent = badge;
    list.append(row);
  }
}

function renderBackupDisclosures() {
  const destination = document.getElementById('sg-backup-destination-select');
  const consent = document.getElementById('sg-backup-destination-risk-ack');
  const copy = document.getElementById('sg-backup-destination-copy');
  const risk = document.getElementById('sg-backup-destination-risk');
  const message = risk.textContent;
  destination.addEventListener('change', () => {
    consent.checked = false;
    consent.disabled = destination.selectedIndex !== 1;
    risk.dataset.condition = consent.disabled ? 'unavailable' : 'different-filesystem-unverified';
    risk.textContent = consent.disabled ? 'Choose a destination to check its filesystem.' : message;
    copy.disabled = true;
  });
  consent.addEventListener('change', () => { copy.disabled = consent.disabled || !consent.checked; });
  renderStateList('.backup-destination-state-grid', [
    ['warning', 'Disabled', 'Manual copying is disabled on this installation.'],
    ['warning', 'Unavailable', 'No registered target can be used; there is no fallback.'],
    ['info', 'Preparing source', 'One archive is being prepared; it will not download automatically.', 'Preparing'],
    ['info', 'Source ready', 'Exact SHA-256 and byte count are available before copying.', 'Ready'],
    ['info', 'Copying', 'The server is copying the selected archive.'],
    ['info', 'Verifying', 'Destination bytes are checked against the prepared source.'],
    ['ok', 'Verified', 'Readback and the completion receipt were recorded; independence remains unverified.'],
    ['warning', 'Cancellation requested', 'Wait for the server to confirm closure; a browser stop is not cancellation.', 'Waiting'],
    ['info', 'Cancelled', 'The server confirms cancellation before publication.'],
    ['error', 'Failed', 'The attempt stays visible; no alternate target is chosen.'],
    ['warning', 'Completion uncertain', 'The archive may be published; reconcile this same attempt.', 'Uncertain'],
    ['warning', 'Reconciliation required', 'Do not start another copy; refresh the same attempt.', 'Reconcile']
  ]);
  renderStateList('.backup-health-state-grid', [
    ['info', 'History not inspected', 'Scheduling is off. Manual backups and restores are still available.', 'Disabled'],
    ['error', 'Missed or failed run retaining prior point', 'The latest scheduled attempt failed; the earlier verified cycle stays recorded while catch-up or retry is pending.', 'Failed'],
    ['warning', 'Partial storage & unavailable headroom', 'Directory scanning omitted entries or a pool returned unavailable headroom; pools are never summed.', 'Partial'],
    ['error', 'Managed key recovery required', 'A durable managed key operation needs review below; this dashboard cannot clear holds.', 'Action needed'],
    ['warning', 'Camera attention & older evidence', 'Corrupt or incomplete points surface clearly, and a failed recheck preserves the previous check labeled as older evidence.', 'Older evidence']
  ]);
}

function climateExample(severity, tone, enclosure, title) {
  return `<li class="fleet-review-item" data-severity="${severity.toLowerCase()}" data-source="ka04">
    <div class="fleet-review-item-main">
      <div class="fleet-review-item-meta"><span class="fleet-review-enclosure">${enclosure}</span><span class="fleet-review-pill fleet-review-pill-${tone}">${severity}</span></div>
      <p class="fleet-review-item-title">${title}</p>
    </div>
    <div class="fleet-review-item-actions"><button type="button" class="btn secondary small" aria-label="Mark reviewed: ${title}" disabled>Mark reviewed</button><button type="button" class="btn tertiary small" aria-label="Open report for ${enclosure}">Open report</button></div>
  </li>`;
}

function renderFleetReview(shell) {
  shell.insertAdjacentHTML('beforeend', `
    <section class="style-guide-section" aria-labelledby="sg-fleet-title">
      <h2 id="sg-fleet-title">Fleet review across enclosures</h2>
      <div class="evidence-view-actions">
        <button type="button" id="fleet-review-overview-cue" class="btn tertiary small fleet-review-overview-cue" aria-label="Open fleet review queue: 3 review items"><span class="fleet-review-cue-dot" aria-hidden="true"></span><span>3 review items</span><span class="fleet-review-cue-arrow" aria-hidden="true">→</span></button>
      </div>
      <div class="glass-card fleet-review-queue">
        <header class="fleet-review-header">
          <div class="fleet-review-title-block">
            <p class="evidence-eyebrow">All enclosures · Rolling 24h</p>
            <div class="fleet-review-heading-row">
              <h3>Fleet review queue</h3>
              <div class="fleet-review-badges">
                <span class="fleet-review-pill fleet-review-pill-info">Read-only</span>
                <span class="fleet-review-pill fleet-review-pill-warning">Restored cache</span>
                <span class="fleet-review-pill fleet-review-pill-warning">Partial</span>
                <span class="fleet-review-pill fleet-review-pill-danger">1 source</span>
                <span class="fleet-review-pill fleet-review-pill-warning">2 climate</span>
              </div>
            </div>
          </div>
          <div class="fleet-review-header-actions"><button type="button" class="btn secondary small">Refresh</button></div>
        </header>
        <p class="evidence-meta fleet-review-status" role="status" aria-live="polite" aria-atomic="true">Checked Jul 10, 12:00 PM · Etc/UTC · Rolling 24h</p>
        <p class="section-desc">This synthetic queue uses restored readings with gaps. Review actions are unavailable. Missing evidence cannot establish that conditions are in range.</p>
        <div class="fleet-review-active">
          <section class="fleet-review-tier" aria-label="Source &amp; probe checks">
            <h4 class="fleet-review-tier-heading"><span>Source &amp; probe checks</span><span class="fleet-review-tier-count">1 item</span></h4>
            <ul class="fleet-review-list">
              <li class="fleet-review-item" data-severity="source-fault" data-source="ka04">
                <div class="fleet-review-item-main">
                  <div class="fleet-review-item-meta"><span class="fleet-review-enclosure">Fern House</span><span class="fleet-review-pill fleet-review-pill-danger">Source fault</span><span class="fleet-review-probe">Probe: Upper ledge</span></div>
                  <p class="fleet-review-item-title">Basking probe unavailable</p>
                </div>
                <div class="fleet-review-item-actions">
                  <button type="button" class="btn secondary small" aria-label="Mark reviewed: Basking probe unavailable" disabled>Mark reviewed</button>
                  <button type="button" class="btn tertiary small" aria-label="Open Settings for Fern House">Open Settings</button>
                  <button type="button" class="btn tertiary small" aria-label="Troubleshoot: Basking probe unavailable">Troubleshoot</button>
                </div>
              </li>
            </ul>
          </section>
          <section class="fleet-review-tier" aria-label="Climate &amp; basking deviations">
            <h4 class="fleet-review-tier-heading"><span>Climate &amp; basking deviations</span><span class="fleet-review-tier-count">2 items</span></h4>
            <ul class="fleet-review-list">
              ${climateExample('Acute', 'warning', 'Canopy', 'Air temperature above target')}
              ${climateExample('Sustained', 'info', 'Moss Garden', 'Relative humidity below target')}
            </ul>
          </section>
        </div>
        <div class="fleet-review-disclosures">
          <details class="fleet-review-disclosure">
            <summary><span class="fleet-review-disclosure-summary">Reviewed items <span class="fleet-review-disclosure-count">(1)</span></span></summary>
            <div class="fleet-review-disclosure-body"><div class="fleet-review-reviewed-row"><strong>Canopy · Camera frames missing</strong><p class="evidence-meta">Reviewed by Example keeper · Jul 10, 10:00 AM</p></div></div>
          </details>
        </div>
      </div>
    </section>
  `);
}

function renderProbeSelections(shell) {
  shell.insertAdjacentHTML('beforeend', `
    <section class="style-guide-section glass-card" aria-labelledby="sg-basking-title">
      <h2 id="sg-basking-title">Saved probe selections</h2>
      <fieldset class="basking-probes-fieldset full-width" aria-describedby="sg-basking-help sg-basking-safety">
        <legend class="basking-probes-legend">Basking zone probes</legend>
        <p id="sg-basking-help" class="section-desc basking-probes-help">Choose probes manually. During lighting hours they use the basking target. They’re excluded from ambient temperature and humidity averages.</p>
        <p id="sg-basking-safety" class="evidence-meta basking-probes-safety">SHT31 probes measure air temperature and humidity, not surface temperature.</p>
        <div class="basking-probes-toolbar"><span class="basking-probes-count" aria-live="polite">1 selected</span></div>
        <div class="basking-probes-list">
          <label class="form-check basking-probe-choice">
            <input type="checkbox"><span class="basking-probe-choice-copy"><span class="basking-probe-label-row"><span class="basking-probe-label">Lower ledge</span></span></span>
          </label>
          <label class="form-check basking-probe-choice basking-probe-choice-unavailable">
            <input type="checkbox" checked><span class="basking-probe-choice-copy"><span class="basking-probe-label-row"><span class="basking-probe-label">Upper ledge · Unavailable (saved selection)</span><span class="basking-probe-pill basking-probe-pill-warning" aria-hidden="true">Saved</span></span></span>
          </label>
        </div>
      </fieldset>
      <div class="basking-probes-toolbar">
        <h3>When the probe list fails to load</h3>
        <button type="button" class="btn secondary small">Retry probe list</button>
      </div>
      <p class="evidence-meta basking-probes-status" role="status" aria-live="polite">Probe list could not be loaded. Saved selections are retained. Retry to check again.</p>
    </section>
  `);
}

renderBackupStates();
renderBackupDisclosures();
const monitoring = document.querySelector('[data-guide-monitoring]');
renderFleetReview(monitoring);
renderProbeSelections(monitoring);
initTooltipHelp({});
