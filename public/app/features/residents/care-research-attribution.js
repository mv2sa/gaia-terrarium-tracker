import { readCardResearch, detachCardResearch, canonicalCareSheet, careSpeciesKey } from '../../domain/care-research-provenance.js';
import { safeCareHref } from './keeper-care-model.js';
const bindings = new WeakMap();
const cardBasis = card => ({ species: careSpeciesKey(card.querySelector('[data-care-profile-field="species"]')?.value),
  content: canonicalCareSheet(card.querySelector('[data-care-profile-field="care_sheet"]')?.value) });

export function renderCardResearch(card, metadata = readCardResearch(card)) {
  const host = card.querySelector('[data-care-profile-provenance]');
  if (!host) return;
  const doc = card.ownerDocument;
  host.replaceChildren();
  const input = doc.createElement('input');
  input.type = 'hidden';
  input.dataset.careResearchMetadata = '';
  input.value = metadata === undefined ? '' : JSON.stringify(metadata);
  host.append(input);
  if (!metadata) return;
  if (metadata.citations?.length) bindings.set(card, cardBasis(card));
  const details = doc.createElement('details');
  details.className = 'keeper-care-sources';
  const summary = doc.createElement('summary');
  summary.textContent = metadata.citations?.length ? 'Research origin · passage citations retained' : 'Research origin · edited, passage citations detached';
  details.append(summary);
  const copy = doc.createElement('p');
  copy.textContent = `${metadata.provider === 'openai' ? 'OpenAI' : 'Google'} · ${metadata.model} · ${metadata.generated_at}. Recorded attribution only, not verified care guidance. ${metadata.citations?.length ? 'Source links do not establish that a statement is correct.' : 'The original links and content hash are retained; they do not cite your edited text.'}`;
  details.append(copy);
  const origin = doc.createElement('details'), originSummary = doc.createElement('summary');
  originSummary.textContent = 'Recorded origin details'; origin.append(originSummary);
  const identity = doc.createElement('p'); identity.className = 'keeper-care-meta';
  identity.textContent = `Origin species: ${metadata.species}. Native model version: ${metadata.model_version ?? 'Not supplied'}. Research contract: ${metadata.contract_version}. Source policy: ${metadata.source_policy_version}.`;
  const hash = doc.createElement('p'); hash.className = 'keeper-care-meta';
  hash.textContent = `Original text SHA-256: ${metadata.content_sha256}. This is a recorded content fingerprint, not authenticated authorship or verified care guidance.`;
  origin.append(identity, hash); details.append(origin);
  const list = doc.createElement('ul');
  for (const source of metadata.sources || []) {
    if (!safeCareHref(source.url)) continue;
    const item = doc.createElement('li'), link = doc.createElement('a');
    Object.assign(link, { href: source.url, textContent: `${source.id} · ${source.title}`, target: '_blank', rel: 'noopener noreferrer', referrerPolicy: 'no-referrer' });
    item.append(link); list.append(item);
  }
  details.append(list);
  const remove = doc.createElement('button');
  Object.assign(remove, { type: 'button', className: 'btn tertiary small', textContent: 'Remove research attribution' });
  remove.addEventListener('click', () => {
    renderCardResearch(card, null);
    input.dispatchEvent(new doc.defaultView.Event('input', { bubbles: true }));
    card.dispatchEvent(new doc.defaultView.Event('input', { bubbles: true }));
  });
  details.append(remove); host.append(details);
}

export function bindCardResearch(card, metadata) {
  renderCardResearch(card, metadata);
  const edited = () => {
    const basis = bindings.get(card), now = cardBasis(card);
    if (basis && (now.species !== basis.species || now.content !== basis.content) && detachCardResearch(card)) renderCardResearch(card);
  };
  for (const field of card.querySelectorAll('[data-care-profile-field="species"], [data-care-profile-field="care_sheet"]')) {
    field.addEventListener('input', edited);
    field.addEventListener('change', edited);
  }
}
