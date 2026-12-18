import { addCareProfile } from './roster.js';
import { downloadCareProfileMarkdown } from './care-profiles.js';
import { captureSettingsContext, settingsContextIsCurrent } from '../settings/state.js';

let ctx;
export function init(context) { ctx = context; }

export function readCareSheetFile(input, textarea) {
  const file = input?.files?.[0];
  if (!file || !textarea) return;
  if (file.size > 1024 * 1024) {
    ctx.actions.showToast('Care sheet file is too large (max 1 MB).', 'error');
    input.value = '';
    return;
  }
  const request = captureSettingsContext(['terrarium']);
  const onboarding = textarea.id === 'ob-care-sheet';
  const reader = new FileReader();
  reader.onload = () => {
    if ((!onboarding && !settingsContextIsCurrent(request)) || !textarea.isConnected) return;
    textarea.value = String(reader.result || '');
    const source = textarea.closest('.care-profile-card')?.querySelector('[data-care-profile-field="source"]');
    if (source) source.value = 'imported';
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    ctx.actions.showToast(`Loaded care sheet from ${file.name}.`, 'success');
  };
  reader.onerror = () => ctx.actions.showToast('Failed to read the care sheet file.', 'error');
  reader.readAsText(file);
  input.value = '';
  return reader;
}

export function setupCareSheetControls() {
  document.getElementById('btn-add-care-profile')?.addEventListener('click', addCareProfile);
  const profiles = document.getElementById('care-profiles');
  if (!profiles || profiles.dataset.ready) return;
  profiles.dataset.ready = 'true';
  profiles.addEventListener('click', event => {
    const button = event.target.closest('.care-profile-download');
    if (button) downloadCareProfileMarkdown(button.closest('.care-profile-card'));
  });
  profiles.addEventListener('change', event => {
    if (event.target.matches('.care-profile-file')) readCareSheetFile(event.target, event.target.closest('.care-profile-card').querySelector('[data-care-profile-field="care_sheet"]'));
  });
}

export function setupEnvironmentTargetControls() {
  document.querySelectorAll('#settings-environment-targets input').forEach(input => {
    input.addEventListener('input', () => ctx.actions.setEnvironmentTargetSource('manual'));
  });
}
