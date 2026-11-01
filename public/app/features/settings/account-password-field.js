// Keep current-password controls out of dormant dialogs without changing their visible markup.
export function syncAccountPasswordField(modal, step, passwordId, active) {
  const field = document.getElementById(passwordId);
  if (!active || !modal || modal.hidden) {
    if (field) {
      field.value = '';
      field.closest('.form-group')?.remove();
    }
    return;
  }
  if (field) return;
  const template = step?.querySelector('template');
  if (template) template.before(template.content.cloneNode(true));
}

// Resolve the live field at focus time, never a reference from a previous step or modal session.
export function focusAccountPasswordField(passwordId, isCurrent) {
  setTimeout(() => {
    if (!isCurrent()) return;
    const field = document.getElementById(passwordId);
    if (field && !field.closest('[hidden]')) field.focus();
  }, 0);
}
