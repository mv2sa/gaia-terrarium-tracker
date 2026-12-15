import { prepareFieldDraftCommit } from '../../core/field-drafts.js';

let ctx;

export function init(context) { ctx = context; }

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

async function downloadDiagnosticsBundle() {
  const button = document.getElementById('btn-download-diagnostics');
  const context = ctx;
  const field = document.getElementById('diagnostics-feedback-note');
  const commitDraft = prepareFieldDraftCommit(field, { owner: 'settings' });
  button.disabled = true;
  try {
    const feedbackNote = document.getElementById('diagnostics-feedback-note')?.value || '';
    const response = await fetch('/api/diagnostics/bundle', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ feedbackNote })
    });
    if (!response.ok) throw new Error('Failed to create diagnostics bundle.');
    downloadBlob(await response.blob(), 'terrarium-tracker-diagnostics.zip');
    if (ctx === context && field?.isConnected) commitDraft();
    ctx.actions.showToast('Diagnostics bundle downloaded. Nothing was uploaded automatically.', 'success');
    const tsBtn = document.getElementById('btn-open-system-troubleshooter');
    if (tsBtn) delete tsBtn.dataset.triggerCode;
  } catch (error) {
    const tsBtn = document.getElementById('btn-open-system-troubleshooter');
    if (tsBtn) tsBtn.dataset.triggerCode = 'DIAGNOSTICS_BUNDLE_FAILED';
    ctx.actions.showToast(error.message, 'error');
  } finally { button.disabled = false; }
}

export function setupSupportDiagnosticsControls() {
  document.getElementById('btn-download-diagnostics')?.addEventListener('click', downloadDiagnosticsBundle);
  document.getElementById('btn-open-system-troubleshooter')?.addEventListener('click', event => {
    void ctx?.actions?.openDiagnosticTroubleshooter?.({
      subsystem: 'backup_diagnostics',
      terrariumId: null,
      triggerCode: event.currentTarget?.dataset?.triggerCode || null,
      sourceLabel: 'Support & Diagnostics'
    });
  });
}
