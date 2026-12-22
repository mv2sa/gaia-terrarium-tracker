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
initTooltipHelp({});
