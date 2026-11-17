const TITLE = 'Confirm Google data use before saving a key';
const LINKS = Object.freeze([
  ['Gemini API terms', 'https://ai.google.dev/gemini-api/terms'],
  ['Usage policies', 'https://ai.google.dev/gemini-api/docs/usage-policies'],
  ['Billing information', 'https://ai.google.dev/gemini-api/docs/billing']
]);

// Only static disclosure text enters the shared dialog. Never pass the key to this helper.
export function confirmKeeperKeyStorage({ document, showConfirmDialog, provider = 'google' }) {
  const openai = provider === 'openai';
  const title = openai ? 'Confirm OpenAI data use before saving a key' : TITLE;
  const sections = [
      { heading: 'What will be shared', body: 'When a keeper explicitly sends a review, selected report data and questions go to Google. Explicit care research sends the selected saved species; comparison also sends its saved care sheet. Report notes are excluded unless explicitly included. No photos or private file paths are sent. The key stays on this installation and is never returned to the browser.' },
      { heading: 'Unpaid Gemini services', body: 'Google may use submitted content and responses to improve products, and human reviewers may read them. Do not send sensitive, confidential, or personal information through unpaid services.' },
      { heading: 'Paid services and retention', body: 'Google states that paid-service prompts and responses are not used to improve its products. Google may still retain data for abuse monitoring or other operational purposes described in its current terms. Billing status and regional terms affect the applicable treatment. A working key or model test does not prove paid status or zero retention.' },
      { heading: 'Saving is not enabling', body: 'Saving this key does not enable Keeper AI. Choose the active provider explicitly, save a compatible model, pass its required tests, then explicitly enable AI. A changed active key disables AI and requires new tests; changing an inactive key leaves the active provider and shared allowance unchanged.' }
    ];
  if (openai) sections.splice(0, 3,
    { heading: 'What will be shared', body: 'Explicit report sends share selected evidence and questions with OpenAI. Explicit care actions share the selected species and, for comparison, its saved care sheet. Notes require a separate report opt-in. No photos or private paths are sent. The write-only key remains on this installation.' },
    { heading: 'API data use and retention', body: 'OpenAI states API data is not used for training by default unless you opt in. Requests use store:false and no remote conversations, but this does not promise zero retention: abuse monitoring, operational records and your account’s settings and terms may still apply.' },
    { heading: 'Costs and native search', body: 'Provider HTTP requests and native web search can have separate charges. The shared daily HTTP allowance is not a monetary ceiling. Review current OpenAI API terms, data controls and pricing before connecting.' });
  const result = showConfirmDialog({ title, icon: 'ℹ️', confirmLabel: 'Save key', cancelLabel: 'Cancel',
    scrollable: true, reviewLabel: `${openai ? 'OpenAI' : 'Google'} data use and key storage`, sections });
  // The shared dialog owns its focus trap and bounded review region. Add native links to that
  // region so its live focusable-element query includes the official terms, not a text-only URL.
  const review = document.getElementById('system-dialog-message');
  let card;
  if (review && document.getElementById('system-dialog-title')?.textContent === title) {
    card = review.closest('.system-dialog-card');
    card?.classList.add('keeper-key-consent');
    const links = document.createElement('div');
    links.className = 'keeper-actions';
    for (const [label, href] of openai ? [['API terms', 'https://openai.com/policies/business-terms/'], ['API data controls', 'https://platform.openai.com/docs/guides/your-data'], ['API pricing', 'https://openai.com/api/pricing/']] : LINKS) {
      const link = document.createElement('a');
      Object.assign(link, { href, textContent: label, target: '_blank', rel: 'noopener noreferrer', className: 'btn tertiary' });
      links.append(link);
    }
    review.append(links);
  }
  return Promise.resolve(result).finally(() => card?.classList.remove('keeper-key-consent'));
}
