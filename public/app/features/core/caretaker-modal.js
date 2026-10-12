import { appState as defaultAppState } from '../../app-state.js';
import { unlockBodyScroll } from '../../core/ui-primitives.js';

let boundCtx = null;

export function init(ctx) {
  boundCtx = ctx;
  return ctx;
}

export async function closeCaretakerModal(restoreFocus = false, context = boundCtx) {
  const modal = document.getElementById('caretaker-modal');
  if (!modal) return;
  const wasOpen = !modal.hidden;
  const state = context?.state || defaultAppState;
  if (wasOpen) {
    // Every target keeps its draft silently. Only an in-flight write holds the log open.
    if (state?.caretakerResidentEditor?.view?.busy || state?.caretakerResidentEditor?.view?.confirming || state?.caretakerNoteSaving) return false;
    state?.caretakerResidentEditor?.stash?.();
  }
  modal.hidden = true;
  unlockBodyScroll('caretaker-log');
  if (restoreFocus && wasOpen) document.getElementById('btn-caretaker-toggle')?.focus();
  return true;
}
