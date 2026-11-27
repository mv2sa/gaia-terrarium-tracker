import { CARE_UNAVAILABLE, hostedProvider, knownProvider, providerDisplayName, retentionCopy } from './providers.js';

const LINKS = Object.freeze([
  ['Gemini API terms', 'https://ai.google.dev/gemini-api/terms'],
  ['Usage policies', 'https://ai.google.dev/gemini-api/docs/usage-policies'],
  ['Billing information', 'https://ai.google.dev/gemini-api/docs/billing']
]);

const OPENAI_LINKS = [['API terms', 'https://openai.com/policies/business-terms/'], ['API data controls', 'https://platform.openai.com/docs/guides/your-data'], ['API pricing', 'https://openai.com/api/pricing/']];

export function hostedKeySections(provider) {
  const { recipient, catalog } = hostedProvider(provider);
  return [
    { heading: 'What will be shared', body: `Gaia stores the key on this installation and never returns it to the browser. Gaia sends the key only to ${providerDisplayName(provider)} over HTTPS to authenticate requests. ${catalog} A report review can share your question and selected evidence with ${recipient}. A follow-up can also resend earlier questions and answers. Notes, saved care sheets, and general instructions need separate opt-in. Other selected text can still be sent. Redaction is limited. Gaia does not attach photos or add private file paths.` },
    { heading: 'Retention and charges', body: `${retentionCopy} The daily request limit is not a spending limit.` },
    { heading: 'Saving is not enabling', body: `Saving a key does not enable Keeper AI or switch providers. Save a model, pass the report test and explicitly enable Keeper AI. A changed active connection disables AI and requires a new test. Report reviews do not use web search. ${CARE_UNAVAILABLE}` }
  ];
}

function legacySections(provider, name) {
  const sections = [
      { heading: 'What will be shared', body: `Gaia stores the key on this installation and never returns it to the browser. Gaia sends it to ${name} over HTTPS to authenticate API requests. Saving a new key starts one model list refresh, which may use several requests. When you send a report review, ${name} may receive the selected evidence and your question. Notes, saved care sheets, and general instructions require opt-in and are only eligible if they’re in the saved report and fit the review limits. Other selected fields, such as resident origin, can contain text even without that opt-in. Redaction is limited. Gaia does not attach photos or add private file paths. Care research sends the selected saved species; comparison also sends the redacted saved care sheet. ${name} may run web searches for these care actions.` },
      { heading: 'Unpaid Gemini services', body: 'Google may use submitted content and responses to improve products, and human reviewers may read them. Do not send sensitive, confidential, or personal information through unpaid services.' },
      { heading: 'Paid services and retention', body: 'Google states that paid-service prompts and responses are not used to improve its products. Google may still retain data for abuse monitoring or other purposes under its current terms. Billing status and region affect which terms apply. Gaia sets store:false on generation requests, but this does not promise zero retention. A working key or test does not prove paid status.' },
      { heading: 'Saving is not enabling', body: 'Saving this key does not enable Keeper AI or switch providers. Choose the active provider explicitly and save a compatible model. Pass the report test, explicitly enable Keeper AI, then optionally test native-search care. A changed active key disables AI and requires new tests; changing an inactive key leaves the active provider and its tests unchanged.' }
    ];
  if (provider === 'openai') sections.splice(1, 2,
    { heading: 'API data use and retention', body: 'OpenAI states API data is not used for training by default unless you opt in. Gaia sets store:false on generation requests and does not use remote conversations. This does not promise zero retention: abuse monitoring, operational records, and your account’s settings and terms may still apply.' },
    { heading: 'Costs and native search', body: 'Provider HTTP requests and native web search can have separate charges. The shared daily HTTP allowance is not a monetary ceiling. Review current OpenAI API terms, data controls and pricing before connecting.' });
  return sections;
}

// Only static disclosure text enters the shared dialog. Never pass the key to this helper.
export function confirmKeeperKeyStorage({ document, showConfirmDialog, provider = 'google' }) {
  if (!knownProvider(provider)) return Promise.resolve(false);
  const name = providerDisplayName(provider), title = `Confirm ${name} data use before saving a key`;
  const hosted = hostedProvider(provider);
  const sections = hosted ? hostedKeySections(provider) : legacySections(provider, name);
  const result = showConfirmDialog({ title, icon: 'ℹ️', confirmLabel: 'Save key', cancelLabel: 'Cancel',
    scrollable: true, reviewLabel: `${name} data use and key storage`, sections });
  // The shared dialog owns its focus trap and bounded review region. Add native links to that
  // region so its live focusable-element query includes the official terms, not a text-only URL.
  const review = document.getElementById('system-dialog-message');
  let card;
  if (review && document.getElementById('system-dialog-title')?.textContent === title) {
    card = review.closest('.system-dialog-card');
    card?.classList.add('keeper-key-consent');
    review.append(disclosureLinks(document, hosted?.links ?? (provider === 'openai' ? OPENAI_LINKS : LINKS)));
  }
  return Promise.resolve(result).finally(() => card?.classList.remove('keeper-key-consent'));
}

export function disclosureLinks(document, entries) {
  const links = document.createElement('div');
  links.className = 'keeper-actions';
  for (const [label, href] of entries) {
    const link = document.createElement('a');
    Object.assign(link, { href, textContent: label, target: '_blank', rel: 'noopener noreferrer', className: 'btn tertiary' });
    links.append(link);
  }
  return links;
}
