import { SETTINGS_DIRTY_CONTAINER_IDS } from '../settings/constants.js';
import { holdEditor } from '../settings/editor-hold.js';
import { updateSettingsDirtyIndicator } from '../settings/state.js';

export function releaseHold({ heldEditors, holdNotice }) {
  holdNotice.remove();
  for (const [editor, release] of heldEditors) {
    release();
    editor.removeAttribute('data-restore-held');
  }
  if (heldEditors.size) updateSettingsDirtyIndicator();
  heldEditors.clear();
}

export function queryElements(d) {
  const ids = {
    file: 'restore-archive-file', mode: 'restore-mode', preview: 'btn-restore-dry-run', apply: 'btn-restore-apply',
    output: 'restore-preview-output', accountingWarning: 'restore-key-accounting-warning',
    cancel: 'btn-staged-restore-cancel', refresh: 'btn-staged-restore-refresh', recovery: 'staged-restore-recovery',
    materialFields: 'restore-material-fields', materialHelp: 'restore-material-help', passphrase: 'restore-passphrase',
    recoveryFile: 'restore-recovery-file', managedKey: 'restore-managed-key', managedKeyPanel: 'restore-managed-key-panel',
    managedKeySummary: 'restore-managed-key-summary', passphrasePanel: 'restore-passphrase-panel',
    recoveryPanel: 'restore-recovery-file-panel', progress: 'staged-restore-progress',
    progressLabel: 'staged-restore-progress-label', progressDetail: 'staged-restore-progress-detail',
    progressBar: 'staged-restore-progress-bar', errorBanner: 'staged-restore-error-banner',
    errorHeading: 'staged-restore-error-heading', errorMessage: 'staged-restore-error-message',
    errorNext: 'staged-restore-error-next', conflicts: 'staged-restore-conflicts'
  };
  return Object.fromEntries(Object.entries(ids).map(([key, id]) => [key, d.getElementById(id)]));
}

export function createEditorHold(d) {
  // Keep recovery controls usable while the affected editors are fenced. Never remove a
  // pre-existing inert state owned by another feature.
  const heldEditors = new Map();
  const holdNotice = d.createElement('p');
  holdNotice.dataset.restoreEditorHold = '';
  holdNotice.className = 'section-desc';
  holdNotice.setAttribute('role', 'status');
  holdNotice.textContent = 'Settings editing is paused for restore. Go to Data & Support → Refresh restore status before editing.';
  function holdEditors(cold) {
    if (!holdNotice.isConnected) {
      if (cold) holdNotice.textContent = 'Settings editing is paused for restore. See Data & Support.';
      (d.querySelector('#tab-settings .settings-container') || d.body).prepend(holdNotice);
    }
    const previousSize = heldEditors.size;
    for (const id of Object.values(SETTINGS_DIRTY_CONTAINER_IDS)) {
      const editor = d.getElementById(id);
      if (!editor || heldEditors.has(editor)) continue;
      heldEditors.set(editor, holdEditor(editor));
      editor.dataset.restoreHeld = '';
    }
    if (heldEditors.size !== previousSize) updateSettingsDirtyIndicator();
  }
  return { heldEditors, holdNotice, holdEditors };
}

export function retireReplacedReview(d, el, busy, requestController) {
  const owned = node => [el.file, el.mode, el.preview, el.apply, el.refresh, el.cancel].includes(node) ||
    node?.closest('#restore-preview-output, #restore-material-fields, #staged-restore-conflicts') || (busy && node?.closest('#backup-key-confirmation'));
  const focused = owned(d.activeElement) || (busy && d.activeElement === d.body);
  requestController?.abort();
  const focus = focused || owned(d.activeElement); // A dialog may have returned focus.
  return () => {
    el.output.textContent = '';
    el.output.hidden = true;
    el.accountingWarning.hidden = true;
    if (focus) {
      el.recovery.tabIndex = -1;
      el.recovery.focus();
      if (d.activeElement === el.recovery) el.recovery.scrollIntoView?.({ block: 'center', behavior: 'instant' });
    }
  };
}
