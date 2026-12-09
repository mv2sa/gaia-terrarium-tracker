import { stagedRestoreSummary } from './selective-view.js';
import { DORMANT_NOTICE } from './sensor-authority-view.js';

function el(d, tag, className, text) {
  const node = d.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function buildMaterialSection(d) {
  const fields = el(d, 'fieldset', 'restore-material-fields');
  fields.id = 'ob-restore-material';
  fields.dataset.draftPolicy = 'ignore';
  fields.appendChild(el(d, 'legend', '', 'Decryption source (encrypted backups only)'));
  fields.appendChild(el(d, 'p', 'section-desc', 'Leave “Unencrypted backup” selected for a plain ZIP. Encrypted backups require the exact matching passphrase, recovery file, or managed key.'));

  const options = el(d, 'div', 'restore-material-options');
  const sources = [
    ['none', 'Unencrypted backup · no key', true],
    ['passphrase', 'Passphrase', false],
    ['recovery-file', 'Recovery file', false],
    ['managed-key', 'Managed key on this installation', false]
  ];
  const radios = {};
  for (const [value, labelText, checked] of sources) {
    const label = el(d, 'label', 'form-check');
    const input = el(d, 'input');
    input.type = 'radio';
    input.name = 'ob-restore-material-source';
    input.value = value;
    input.checked = checked;
    input.dataset.dirtyIgnore = 'true';
    radios[value] = input;
    label.append(input, el(d, 'span', '', labelText));
    options.appendChild(label);
  }
  fields.appendChild(options);

  const passphrasePanel = el(d, 'div', 'restore-material-panel');
  passphrasePanel.hidden = true;
  const passLabel = el(d, 'label', 'form-label', 'Backup passphrase');
  passLabel.htmlFor = 'onboarding-restore-passphrase';
  const passphrase = el(d, 'input', 'form-control');
  passphrase.type = 'password';
  passphrase.id = 'onboarding-restore-passphrase';
  passphrase.autocomplete = 'off';
  passphrase.dataset.dirtyIgnore = 'true';
  passphrase.dataset.preserveWhitespace = 'true';
  passphrasePanel.append(passLabel, passphrase,
    el(d, 'p', 'section-desc', 'This is the passphrase that encrypted the archive, not your Owner password. Whitespace is preserved verbatim (max 1 KiB UTF-8). Re-enter it for each preview or apply.'));

  const recoveryPanel = el(d, 'div', 'restore-material-panel');
  recoveryPanel.hidden = true;
  const recLabel = el(d, 'label', 'form-label', 'Canonical recovery file · maximum 8 KiB');
  recLabel.htmlFor = 'ob-restore-recovery-file';
  const recoveryFile = el(d, 'input', 'custom-file-input');
  recoveryFile.type = 'file';
  recoveryFile.id = 'ob-restore-recovery-file';
  recoveryFile.accept = '.json,application/json';
  recoveryFile.dataset.dirtyIgnore = 'true';
  recoveryFile.dataset.preserveWhitespace = 'true';
  recoveryPanel.append(recLabel, recoveryFile,
    el(d, 'p', 'section-desc', 'Plaintext key material. Read only for this request and cleared immediately; never imported as a managed key. Fresh Owner password confirmation is required.'));

  const managedPanel = el(d, 'div', 'restore-material-panel');
  managedPanel.hidden = true;
  const mkLabel = el(d, 'label', 'form-label', 'Choose one key generation');
  mkLabel.htmlFor = 'ob-restore-managed-key';
  const managedKey = el(d, 'select', 'custom-select');
  managedKey.id = 'ob-restore-managed-key';
  managedKey.dataset.dirtyIgnore = 'true';
  managedKey.disabled = true;
  const managedSummary = el(d, 'p', 'section-desc', 'No decryptable managed key is available on this installation. Use Passphrase or Recovery file if your archive is encrypted.');
  managedPanel.append(mkLabel, managedKey, managedSummary);

  fields.append(passphrasePanel, recoveryPanel, managedPanel);
  return { fields, radios, passphrasePanel, passphrase, recoveryPanel, recoveryFile, managedPanel, managedKey, managedSummary };
}

function buildOwnerConfirmForm(d) {
  const form = el(d, 'form', 'backup-key-confirmation');
  form.id = 'ob-restore-owner-confirm';
  form.dataset.draftPolicy = 'ignore';
  form.hidden = true;
  const title = el(d, 'h5', '', 'Confirm Owner password');
  const copy = el(d, 'p', 'section-desc', '');
  const group = el(d, 'div', 'form-group');
  const label = el(d, 'label', 'form-label', 'Owner password');
  label.htmlFor = 'ob-restore-owner-password';
  const password = el(d, 'input', 'form-control');
  password.type = 'password';
  password.id = 'ob-restore-owner-password';
  password.autocomplete = 'current-password';
  password.dataset.dirtyIgnore = 'true';
  password.dataset.preserveWhitespace = 'true';
  group.append(label, password);
  const error = el(d, 'p', 'backup-key-confirmation-error');
  error.setAttribute('role', 'alert');
  error.setAttribute('aria-live', 'assertive');
  error.hidden = true;
  const actions = el(d, 'div', 'backup-key-confirmation-actions');
  const submit = el(d, 'button', 'btn primary', 'Confirm & continue');
  submit.type = 'submit';
  const cancel = el(d, 'button', 'btn secondary', 'Cancel');
  cancel.type = 'button';
  actions.append(submit, cancel);
  form.append(title, copy, group, error, actions);
  return { form, title, copy, password, error, submit, cancel };
}

function buildReviewAndCompleteSection(d) {
  const reviewPanel = el(d, 'section', 'onboarding-restore-review-card');
  reviewPanel.setAttribute('aria-label', 'Backup preview summary');
  reviewPanel.hidden = true;
  const reviewHeader = el(d, 'div', 'onboarding-restore-review-head');
  const reviewTitle = el(d, 'h4', '', 'Archive preview');
  const reviewBadge = el(d, 'span', 'setup-check-badge info', '');
  reviewHeader.append(reviewTitle, reviewBadge);
  const reviewZones = el(d, 'ul', 'onboarding-restore-zone-list');
  const reviewDormant = el(d, 'p', 'restore-key-accounting-warning');
  reviewDormant.hidden = true;
  const conflicts = el(d, 'section', 'restore-conflicts-panel');
  conflicts.setAttribute('aria-label', 'Restore conflicts');
  conflicts.hidden = true;
  const modeGroup = el(d, 'div', 'form-group');
  const modeLabel = el(d, 'label', 'form-label', 'Restore mode');
  modeLabel.htmlFor = 'ob-restore-mode';
  const modeSelect = el(d, 'select', 'custom-select');
  modeSelect.id = 'ob-restore-mode';
  const optAdd = el(d, 'option', '', 'Additive only (recommended — refuses conflicts)');
  optAdd.value = 'additive';
  const optOver = el(d, 'option', '', 'Explicit overwrite (replaces listed conflicting files)');
  optOver.value = 'overwrite';
  modeSelect.append(optAdd, optOver);
  modeGroup.append(modeLabel, modeSelect);
  const detailsDisclosure = el(d, 'details', 'backup-coverage-details');
  detailsDisclosure.appendChild(el(d, 'summary', '', 'Full preview details & archive SHA-256'));
  const reviewPre = el(d, 'pre', 'restore-preview-output');
  reviewPre.tabIndex = 0;
  detailsDisclosure.appendChild(reviewPre);
  reviewPanel.append(reviewHeader, reviewZones, reviewDormant, conflicts, modeGroup, detailsDisclosure);

  const recoveryNote = el(d, 'p', 'section-desc onboarding-restore-recovery-note');
  recoveryNote.setAttribute('role', 'status');
  recoveryNote.hidden = true;

  const actions = el(d, 'div', 'onboarding-restore-actions');
  const primaryBtn = el(d, 'button', 'btn primary', 'Preview backup');
  primaryBtn.type = 'button';
  primaryBtn.id = 'ob-restore-primary';
  const refreshBtn = el(d, 'button', 'btn secondary', 'Refresh status');
  refreshBtn.type = 'button';
  refreshBtn.id = 'ob-restore-refresh';
  refreshBtn.hidden = true;
  const cancelBtn = el(d, 'button', 'btn tertiary', 'Cancel staged restore');
  cancelBtn.type = 'button';
  cancelBtn.id = 'ob-restore-cancel';
  cancelBtn.hidden = true;
  actions.append(primaryBtn, refreshBtn, cancelBtn);

  const completePanel = el(d, 'section', 'onboarding-restore-complete');
  completePanel.setAttribute('aria-label', 'Restore completed');
  completePanel.hidden = true;
  const completeTitle = el(d, 'h4', '', 'Backup restored');
  const completeSummary = el(d, 'p', 'section-desc', '');
  const completeDormant = el(d, 'p', 'restore-key-accounting-warning', '');
  completeDormant.hidden = true;
  const completeActions = el(d, 'div', 'onboarding-restore-actions');
  const openDashBtn = el(d, 'button', 'btn primary', 'Open restored dashboard');
  openDashBtn.type = 'button';
  openDashBtn.id = 'ob-restore-open-dashboard';
  const jumpLatestBtn = el(d, 'button', 'btn secondary', 'View latest restored data');
  jumpLatestBtn.type = 'button';
  jumpLatestBtn.id = 'ob-restore-jump-latest';
  jumpLatestBtn.hidden = true;
  completeActions.append(openDashBtn, jumpLatestBtn);
  completePanel.append(completeTitle, completeSummary, completeDormant, completeActions);

  return {
    reviewPanel, reviewBadge, reviewZones, reviewDormant, conflicts, modeGroup, modeSelect, reviewPre,
    recoveryNote, actions, primaryBtn, refreshBtn, cancelBtn,
    completePanel, completeSummary, completeDormant, openDashBtn, jumpLatestBtn
  };
}

export function buildOnboardingRestoreDom(d, mount) {
  mount.replaceChildren();
  const header = el(d, 'div', 'onboarding-restore-header');
  const backBtn = el(d, 'button', 'btn secondary small', 'Back to new setup');
  backBtn.type = 'button';
  backBtn.id = 'ob-restore-back';
  const titleWrap = el(d, 'div', 'onboarding-restore-title-wrap');
  titleWrap.append(
    el(d, 'p', 'backup-key-eyebrow', 'First-run recovery'),
    el(d, 'h3', '', 'Restore from a Gaia backup')
  );
  header.append(titleWrap, backBtn);

  const steps = el(d, 'div', 'onboarding-restore-steps');
  const step1 = el(d, 'span', 'onboarding-step active', '1 · Select & preview');
  const step2 = el(d, 'span', 'onboarding-step', '2 · Review & confirm');
  const step3 = el(d, 'span', 'onboarding-step', '3 · Restored');
  steps.append(step1, step2, step3);

  const progress = el(d, 'div', 'restore-progress');
  progress.id = 'ob-restore-progress';
  progress.setAttribute('role', 'status');
  progress.setAttribute('aria-live', 'polite');
  progress.setAttribute('aria-atomic', 'true');
  progress.hidden = true;
  const progressHead = el(d, 'div', 'restore-progress-header');
  const progressLabel = el(d, 'span', 'restore-progress-label', '');
  progressLabel.id = 'ob-restore-progress-label';
  const progressDetail = el(d, 'span', 'restore-progress-detail', '');
  progressHead.append(progressLabel, progressDetail);
  const progressBar = el(d, 'progress', 'restore-progress-bar');
  progressBar.max = 100;
  progressBar.value = 0;
  progressBar.setAttribute('aria-labelledby', 'ob-restore-progress-label');
  progress.append(progressHead, progressBar);

  const errorBanner = el(d, 'div', 'restore-error-banner');
  errorBanner.id = 'ob-restore-error';
  errorBanner.setAttribute('role', 'alert');
  errorBanner.setAttribute('aria-live', 'assertive');
  errorBanner.hidden = true;
  const errorHeading = el(d, 'strong', 'restore-error-heading', '');
  const errorMessage = el(d, 'p', 'restore-error-message', '');
  const errorNext = el(d, 'p', 'restore-error-next', '');
  errorBanner.append(errorHeading, errorMessage, errorNext);

  const keyWarning = el(d, 'p', 'restore-key-accounting-warning');
  keyWarning.setAttribute('role', 'alert');
  keyWarning.setAttribute('aria-live', 'assertive');
  keyWarning.hidden = true;

  const selectPanel = el(d, 'div', 'onboarding-restore-section');
  const fileGroup = el(d, 'div', 'form-group');
  const fileLabel = el(d, 'label', 'form-label', 'Backup ZIP archive');
  fileLabel.htmlFor = 'ob-restore-file';
  const fileInput = el(d, 'input', 'custom-file-input');
  fileInput.type = 'file';
  fileInput.id = 'ob-restore-file';
  fileInput.accept = '.zip,application/zip';
  fileInput.dataset.dirtyIgnore = 'true';
  fileGroup.append(fileLabel, fileInput, el(d, 'p', 'section-desc', 'Supports Gaia v1 and selective v2 archives (plain or AES-256 encrypted, up to 512 MiB). Nothing is written until you review and confirm.'));
  const material = buildMaterialSection(d);
  selectPanel.append(fileGroup, material.fields);

  const ownerConfirm = buildOwnerConfirmForm(d);
  const rest = buildReviewAndCompleteSection(d);

  mount.append(header, steps, progress, errorBanner, keyWarning, selectPanel, ownerConfirm.form, rest.reviewPanel, rest.recoveryNote, rest.actions, rest.completePanel);
  return {
    backBtn, step1, step2, step3, progress, progressLabel, progressDetail, progressBar,
    errorBanner, errorHeading, errorMessage, errorNext, keyWarning,
    selectPanel, fileInput, material, ownerConfirm, ...rest
  };
}

export function renderOnboardingPreviewSummary(d, ui, job, preview) {
  ui.reviewZones.replaceChildren();
  ui.reviewDormant.hidden = true;
  ui.reviewDormant.textContent = '';
  if (!preview) {
    ui.reviewPanel.hidden = true;
    return;
  }
  const scopeLabel = preview.archive_scope === 'selective'
    ? 'Selective backup · format 2'
    : preview.archive_scope === 'keeper_continuity'
      ? 'Keeper continuity archive'
      : 'Standard backup · format 1';
  ui.reviewBadge.textContent = scopeLabel;
  for (const zone of (preview.terrariums || [])) {
    const li = el(d, 'li', 'onboarding-restore-zone-item');
    const name = el(d, 'strong', '', zone.name || zone.id);
    const tone = zone.action === 'conflict' ? 'warning' : 'ok';
    const actionLabel = zone.action === 'conflict' ? 'Conflict' : zone.action === 'create' ? 'Create' : 'Update';
    li.append(name, el(d, 'span', `setup-check-badge ${tone}`, actionLabel));
    ui.reviewZones.appendChild(li);
  }
  if (preview.sensor_authority) {
    ui.reviewDormant.textContent = `Canonical sensor history (dormant): ${DORMANT_NOTICE}`;
    ui.reviewDormant.hidden = false;
  }
  ui.reviewPre.textContent = `${stagedRestoreSummary(preview)}\n\nArchive SHA-256: ${job?.sha256 || ''}`;
  ui.reviewPanel.hidden = false;
}

export function formatOnboardingRestoreAuditSummary(result) {
  if (result?.archive_scope === 'keeper_continuity') {
    return `Keeper continuity restored (${result.additions || 0} additions). Accounts and access remain unchanged.`;
  }
  const count = Array.isArray(result?.files_written) ? result.files_written.length
    : Number.isSafeInteger(result?.files_written_count) ? result.files_written_count : null;
  const audit = result?.restore_audit || result?.result?.restore_audit;
  if (!audit || typeof audit !== 'object') {
    if (count === null) return 'Backup restore completed. Open the dashboard to review your restored enclosures.';
    return `${count} file${count === 1 ? '' : 's'} restored. Your enclosures are ready to open.`;
  }
  const plural = (n, s) => `${n} ${n === 1 ? s : `${s}s`}`;
  const parts = [
    plural(Number(audit.terrarium_count) || 0, 'enclosure'),
    plural(Number(audit.observation_count) || 0, 'observation'),
    plural(Number(audit.report_count) || 0, 'report'),
    plural(Number(audit.uploaded_image_count) || 0, 'uploaded photo'),
    plural(Number(audit.sensor_history_day_count) || 0, 'sensor-history day')
  ];
  const span = audit.earliest_restored_date && audit.latest_restored_date
    ? ` Date span: ${audit.earliest_restored_date} to ${audit.latest_restored_date}.`
    : '';
  return count === null ? `Restored ${parts.join(', ')}.${span}`
    : `Restored ${count} file${count === 1 ? '' : 's'} (${parts.join(', ')}).${span}`;
}
