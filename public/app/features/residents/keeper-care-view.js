import { validCareResult, validSearchSuggestions } from './keeper-care-model.js';

export function careNode(doc, tag, text, className) {
  const node = doc.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

export function careButton(doc, text, action, id) {
  const button = careNode(doc, 'button', text, 'btn secondary keeper-care-button');
  button.type = 'button';
  button.dataset.keeperCareAction = action;
  if (id) button.dataset.keeperCareId = id;
  return button;
}

export function careFeedback(doc, host, message = '') {
  let status = host.querySelector(':scope > [data-keeper-care-status]');
  if (!status) {
    status = careNode(doc, 'p', '', 'keeper-care-status');
    status.dataset.keeperCareStatus = '';
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');
    host.append(status);
  }
  status.textContent = message;
  return status;
}

export function renderCareResult(doc, host, result) {
  host.querySelector('[data-keeper-care-result]')?.remove();
  if (!validCareResult(result, { action: result?.action, species: result?.species, profile_id: result?.profile_id,
    targetProfileId: result?.profile_id, model: result?.provenance?.model })
    || (result.presentation?.provider === 'google' && !validSearchSuggestions(result.presentation.search_suggestions, doc.defaultView.DOMParser))) {
    careFeedback(doc, host, 'The grounded care response or its Google Search Suggestions could not be displayed. Nothing was published or staged; your saved sheet and manual edits are unchanged.');
    return false;
  }
  const region = careNode(doc, 'section', undefined, 'keeper-care-result');
  region.dataset.keeperCareResult = '';
  region.setAttribute('aria-label', result.action === 'draft' ? 'Care profile research draft' : 'Saved care sheet findings');
  region.append(careNode(doc, 'p', 'Review first · not veterinary advice', 'keeper-care-eyebrow'));
  region.append(careNode(doc, 'h4', result.action === 'compare' ? `Findings for ${result.species}` : result.disposition === 'draft_ready' ? `Draft for ${result.species}` : `View-only research for ${result.species}`));
  const p = result.provenance;
  region.append(careNode(doc, 'p', `${p.provider} · ${p.model} · ${p.model_version ?? 'Not supplied'} · HIGH thinking · ${p.generated_at}`, 'keeper-care-meta'));
  region.append(careNode(doc, 'p', 'Check source quality yourself. Preference: veterinarians, universities, zoos and vetted specialists. Keep uncertain or conflicting evidence visible; the app does not certify publishers or care guidance.', 'keeper-care-notice'));
  const content = careNode(doc, 'div', undefined, 'keeper-care-markdown');
  content.tabIndex = 0;
  content.setAttribute('role', 'region');
  content.setAttribute('aria-label', `${p.provider} grounded text with inline citations, read only`);
  const bytes = new TextEncoder().encode(result.content), decoder = new TextDecoder();
  const spans = result.presentation.provider === 'openai' ? result.presentation.citations : result.supports;
  const positions = new Map();
  for (const span of spans) {
    const ids = positions.get(span.end_byte) || new Set();
    span.source_ids.forEach(id => ids.add(id)); positions.set(span.end_byte, ids);
  }
  let cursor = 0;
  for (const [end, ids] of [...positions].sort((a, b) => a[0] - b[0])) {
    content.append(doc.createTextNode(decoder.decode(bytes.slice(cursor, end)))); cursor = end;
    for (const id of ids) {
      const source = result.sources.find(item => item.id === id);
      const link = careNode(doc, 'a', ` [${id}]`, 'keeper-care-inline-citation');
      Object.assign(link, { href: source.uri, target: '_blank', rel: 'noopener noreferrer', referrerPolicy: 'no-referrer' });
      link.setAttribute('aria-label', `Source ${id}: ${source.title}`); content.append(link);
    }
  }
  content.append(doc.createTextNode(decoder.decode(bytes.slice(cursor))));
  region.append(content);
  const sources = careNode(doc, 'details', undefined, 'keeper-care-sources');
  sources.append(careNode(doc, 'summary', `Source attribution · ${result.sources.length} cited ${result.sources.length === 1 ? 'link' : 'links'}`));
  const list = careNode(doc, 'ul');
  for (const source of result.sources) {
    const item = careNode(doc, 'li');
    const link = careNode(doc, 'a', `${source.id} · ${source.title}`);
    link.href = source.uri;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.referrerPolicy = 'no-referrer';
    item.append(link);
    list.append(item);
  }
  sources.append(list);
  region.append(sources);
  if (result.presentation.provider === 'google') {
   const suggestions = careNode(doc, 'iframe', undefined, 'keeper-care-suggestions');
  suggestions.title = 'Google Search Suggestions';
  suggestions.setAttribute('sandbox', 'allow-popups allow-popups-to-escape-sandbox');
  suggestions.referrerPolicy = 'no-referrer';
  // The provider payload is byte-for-byte unchanged inside a no-network, scriptless document.
  suggestions.srcdoc = '<!doctype html><html><head><meta name="referrer" content="no-referrer"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; base-uri \'none\'; form-action \'none\'"><style>html,body{margin:0;background:transparent;color-scheme:dark}</style></head><body>' + result.presentation.search_suggestions + '</body></html>';
  region.append(suggestions);
  }
  const usage = result.usage;
  region.append(careNode(doc, 'p', `Returned usage: ${usage.prompt_tokens} prompt · ${usage.tool_input_tokens ?? 'unknown'} tool input · ${usage.output_tokens} output · ${usage.thinking_tokens} thinking · ${usage.total_tokens} total tokens. ${p.provider === 'OpenAI' ? 'Thinking is included in OpenAI output, not added twice. ' : ''}Native search charges may also apply; missing usage is unknown, not zero.`, 'keeper-care-meta'));
  if (result.action === 'draft' && result.disposition === 'draft_ready') {
    region.append(careNode(doc, 'p', 'Review this draft and its sources before using it. Use Draft stages only the selected empty profile; then edit and use the existing Save action. No assignment, target or schedule changes.', 'keeper-care-notice'));
    region.append(careButton(doc, 'Use Draft', 'use'));
  } else if (result.action === 'compare') {
    region.append(careNode(doc, 'p', 'Read-only findings against the saved sheet. Unsaved edits are not sent or changed. Make any care changes manually, then Save.', 'keeper-care-notice'));
  } else {
    region.append(careNode(doc, 'p', 'View-only uncertainty. This result is not available as a care draft. Check the species identity and missing or insufficient evidence manually; no guidance was staged.', 'keeper-care-notice'));
  }
  host.append(region);
  return true;
}
