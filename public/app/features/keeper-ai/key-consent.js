const TITLE = 'Confirm Google data use before saving a key';
const LINKS = Object.freeze([
  ['Gemini API terms', 'https://ai.google.dev/gemini-api/terms'],
  ['Usage policies', 'https://ai.google.dev/gemini-api/docs/usage-policies'],
  ['Billing information', 'https://ai.google.dev/gemini-api/docs/billing']
]);

// Only static disclosure text enters the shared dialog. Never pass the key to this helper.
export function confirmKeeperKeyStorage({ document, showConfirmDialog }) {
  const result = showConfirmDialog({ title: TITLE, icon: 'ℹ️', confirmLabel: 'Save key', cancelLabel: 'Cancel',
    scrollable: true, reviewLabel: 'Google data use and key storage', sections: [
      { heading: 'What will be shared', body: 'When a keeper explicitly sends a review, selected report data and questions go to Google. Notes are excluded unless explicitly included. No photos or private file paths are sent. The key stays on this installation and is never returned to the browser.' },
      { heading: 'Unpaid Gemini services', body: 'Google may use submitted content and responses to improve products, and human reviewers may read them. Do not send sensitive, confidential, or personal information through unpaid services.' },
      { heading: 'Paid services and retention', body: 'Google states that paid-service prompts and responses are not used to improve its products. Google may still retain data for abuse monitoring or other operational purposes described in its current terms. Billing status and regional terms affect the applicable treatment. A working key or model test does not prove paid status or zero retention.' },
      { heading: 'Saving is not enabling', body: 'Saving this key does not enable Keeper AI. The Owner must refresh compatible candidates, select a model, pass a synthetic test with that exact key and model, then explicitly enable AI. A replacement disables AI and requires a new test.' }
    ] });
  // The shared dialog owns its focus trap and bounded review region. Add native links to that
  // region so its live focusable-element query includes the official terms, not a text-only URL.
  const review = document.getElementById('system-dialog-message');
  let card;
  if (review && document.getElementById('system-dialog-title')?.textContent === TITLE) {
    card = review.closest('.system-dialog-card');
    card?.classList.add('keeper-key-consent');
    const links = document.createElement('div');
    links.className = 'keeper-actions';
    for (const [label, href] of LINKS) {
      const link = document.createElement('a');
      Object.assign(link, { href, textContent: label, target: '_blank', rel: 'noopener noreferrer', className: 'btn tertiary' });
      links.append(link);
    }
    review.append(links);
  }
  return Promise.resolve(result).finally(() => card?.classList.remove('keeper-key-consent'));
}
