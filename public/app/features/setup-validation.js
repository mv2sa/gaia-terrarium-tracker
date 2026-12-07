'use strict';

function setupStatusClass(status) {
  if (status === 'ok') return 'ok';
  if (status === 'warning') return 'warning';
  if (status === 'error') return 'error';
  return 'info';
}

function setupStatusLabel(status) {
  if (status === 'unavailable') return 'Check unavailable';
  if (status === 'ok') return 'OK';
  if (status === 'warning') return 'Needs review';
  if (status === 'error') return 'Action needed';
  return 'Info';
}

function reviewStatusForCheck(check) {
  if (check.check_state === 'unavailable' || check.review_state === 'unavailable') return 'unavailable';
  if (check.status !== 'ok') return check.status;
  if (check.check_state && !['fresh', 'available'].includes(check.check_state)) return 'info';
  if (check.review_state && !['ok', 'available'].includes(check.review_state)) return 'info';
  return 'ok';
}

function resolveBackupCutoff(data) {
  for (const value of [data.backupCutoff, data.backup_cutoff, data.readiness?.backupCutoff]) {
    const text = typeof value === 'string' ? value.trim() : '';
    if (text) return text;
  }
  return '';
}

function renderSummaryHtml(data, { status, overall, unavailable, restoredReadOnly }, escapeHtml) {
  if (restoredReadOnly) {
    const backupCutoff = resolveBackupCutoff(data);
    return `
      <span class="setup-check-badge info">Historical read-only</span>
      <span>Restored backup-point installation: historical data is ready to read${backupCutoff ? ` up to backup cutoff <time>${escapeHtml(backupCutoff)}</time>` : ''}. Live sensor ingest and hardware are offline; live ingest remains disabled pending separate sensor re-enrolment.</span>
      ${data.checked_at ? `<span>Checked: <time>${escapeHtml(data.checked_at)}</time></span>` : ''}`;
  }
  return `
      <span class="setup-check-badge ${overall}">${escapeHtml(status === 'error' || !unavailable ? setupStatusLabel(status) : `${unavailable} ${unavailable === 1 ? 'check' : 'checks'} unavailable`)}</span>
      <span>${data.live_checks_performed ? 'Live sensor readings and timestamps were checked. Retest uses the same evidence checks as Refresh.' : 'Passive setup summary; Retest checks current evidence when available.'}</span>
      ${data.checked_at ? `<span>Checked: <time>${escapeHtml(data.checked_at)}</time></span>` : ''}`;
}

function renderSetupCheckList(checks, escapeHtml, options = {}) {
  const passed = checks.filter(check => reviewStatusForCheck(check) === 'ok');
  const persistent = checks.filter(check => reviewStatusForCheck(check) !== 'ok');
  return `${persistent.map(check => renderSetupCheck(check, escapeHtml, options)).join('')}
    ${passed.length ? `<details class="setup-passed-checks"><summary>Passed checks (${passed.length})</summary>
      <div class="setup-check-list">${passed.map(check => renderSetupCheck(check, escapeHtml, options)).join('')}</div>
    </details>` : ''}`;
}

function groupStatus(checks, declared) {
  const statuses = checks.map(reviewStatusForCheck);
  for (const status of ['error', 'unavailable', 'warning']) {
    if (statuses.includes(status) || declared === status) return status;
  }
  return statuses.some(status => status !== 'ok') ? 'info' : declared;
}

function renderSetupCheck(check = {}, escapeHtml = String, options = {}) {
  const reviewStatus = reviewStatusForCheck(check);
  const status = setupStatusClass(reviewStatus);
  const id = check.id || '';
  const terrariumId = check.terrarium_id || '';
  const retestable = options?.readOnly !== true
    && ['storage-notes', 'storage-timelapse', 'storage-public', 'camera', 'sensors', 'smtp-email-recovery'].includes(id);
  return `
    <div class="setup-check-row ${status}" data-setup-check-id="${escapeHtml(id)}" data-setup-terrarium-id="${escapeHtml(terrariumId)}">
      <div>
        <strong>${escapeHtml(check.label || id || 'Setup check')}</strong>
        <p>${escapeHtml(check.summary || '')}</p>
        ${check.checked_at ? `<p>Checked: <time>${escapeHtml(check.checked_at)}</time></p>` : ''}
      </div>
      <div class="setup-check-actions">
        <span class="setup-check-badge ${status}">${escapeHtml(setupStatusLabel(reviewStatus))}</span>
        ${retestable ? `<button type="button" class="btn secondary small" data-action="setup-retest" data-check-id="${escapeHtml(id)}"${terrariumId ? ` data-terrarium-id="${escapeHtml(terrariumId)}"` : ''}>Retest</button>` : ''}
      </div>
    </div>
  `;
}

function renderTerrariumSetupGroup(terrarium = {}, escapeHtml = String, options = {}) {
  const checks = Array.isArray(terrarium.capability_checks) ? terrarium.capability_checks : [];
  const status = groupStatus(checks, terrarium.status);
  return `
    <section class="setup-terrarium-group">
      <h4 class="setup-terrarium-heading">
        <span>${escapeHtml(terrarium.name || terrarium.terrarium_id || 'Terrarium')}</span>
        <span class="setup-check-badge ${setupStatusClass(status)}">${escapeHtml(setupStatusLabel(status))}</span>
      </h4>
      <div class="setup-check-list">
        ${checks.length ? renderSetupCheckList(checks.map(check => ({ ...check, terrarium_id: terrarium.terrarium_id })), escapeHtml, options) : '<p class="section-desc">No capability checks yet.</p>'}
      </div>
    </section>
  `;
}

function buildSetupValidationHtml(data = {}, escapeHtml = String) {
  const globals = Array.isArray(data.global_checks) ? data.global_checks : [];
  const terrariums = Array.isArray(data.terrariums) ? data.terrariums : [];
  const checks = [...globals, ...terrariums.flatMap(item => Array.isArray(item.capability_checks) ? item.capability_checks : [])];
  const unavailable = checks.filter(check => reviewStatusForCheck(check) === 'unavailable').length;
  const status = groupStatus(checks, data.overall_status);
  const overall = setupStatusClass(status);
  const restoredReadOnly = data?.readiness?.historicalReadReady === true;
  const renderOptions = restoredReadOnly ? { readOnly: true } : {};
  return `
    <div class="setup-validation-summary">${renderSummaryHtml(data, { status, overall, unavailable, restoredReadOnly }, escapeHtml)}
    </div>
    <div class="setup-check-list">
      ${renderSetupCheckList(globals, escapeHtml, renderOptions)}
    </div>
    <div class="setup-terrarium-list">
      ${terrariums.map(terrarium => renderTerrariumSetupGroup(terrarium, escapeHtml, renderOptions)).join('') || '<p class="section-desc">No animal terrariums configured yet.</p>'}
    </div>
  `;
}

export {
  setupStatusClass,
  setupStatusLabel,
  renderSetupCheck,
  renderTerrariumSetupGroup,
  buildSetupValidationHtml
};
