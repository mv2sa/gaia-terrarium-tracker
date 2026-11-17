// Attribution is a recorded origin, never proof of scientific or model qualification.
export const canonicalCareSheet = value => String(value ?? '').trim();
export const careSpeciesKey = value => String(value ?? '').trim().toLowerCase();
const clone = value => JSON.parse(JSON.stringify(value));

export async function careSheetSha256(value, cryptoApi = globalThis.crypto) {
  if (!cryptoApi?.subtle) throw Object.assign(new Error('Secure hashing unavailable'), { code: 'CARE_HASH_UNAVAILABLE' });
  const digest = await cryptoApi.subtle.digest('SHA-256', new TextEncoder().encode(canonicalCareSheet(value)));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

function canonicalCareCitations(content, supports) {
  const original = String(content);
  const start = new TextEncoder().encode(original.slice(0, original.length - original.trimStart().length)).length;
  const length = new TextEncoder().encode(canonicalCareSheet(original)).length;
  return supports.map(span => ({ start_byte: Math.max(0, span.start_byte - start),
    end_byte: Math.min(length, span.end_byte - start), source_ids: [...span.source_ids] }))
    .filter(span => span.start_byte < span.end_byte && span.end_byte > 0 && span.start_byte < length);
}

export async function provenanceFromCareResult(result) {
  const p = result.provenance;
  return { version: 1, species: result.species.trim(), provider: p.provider === 'OpenAI' ? 'openai' : 'google',
    model: p.model, model_version: p.model_version, generated_at: p.generated_at,
    contract_version: p.contract_version, source_policy_version: p.source_policy_version || 'keeper-care-sources-v1',
    text_basis: 'care-sheet-v1', content_sha256: await careSheetSha256(result.content),
    sources: result.sources.map(({ id, title, uri }) => ({ id, title, url: uri })),
    citations: canonicalCareCitations(result.content, result.supports) };
}

export function readCardResearch(card) {
  const input = card?.querySelector('[data-care-research-metadata]');
  if (!input || input.value === '') return undefined;
  try { return JSON.parse(input.value); } catch { return undefined; }
}

export function detachCardResearch(card) {
  const input = card?.querySelector('[data-care-research-metadata]');
  const origin = readCardResearch(card);
  if (!input || !origin?.citations?.length) return false;
  const next = clone(origin);
  next.citations = [];
  input.value = JSON.stringify(next);
  return true;
}

export function careMarkdownWithAttribution(content, metadata, species) {
  if (!metadata?.sources?.length) return content;
  const bound = metadata.citations?.length && careSpeciesKey(species) === careSpeciesKey(metadata.species);
  let text = canonicalCareSheet(content);
  if (bound) {
    const bytes = new TextEncoder().encode(text);
    const decoder = new TextDecoder();
    const positions = new Map();
    for (const citation of metadata.citations) {
      const ids = positions.get(citation.end_byte) || new Set();
      citation.source_ids.forEach(id => ids.add(id)); positions.set(citation.end_byte, ids);
    }
    for (const [end, ids] of [...positions].sort((a, b) => b[0] - a[0])) {
      text = decoder.decode(bytes.slice(0, end)) + [...ids].map(id => ` [${id}]`).join('') + text.slice(decoder.decode(bytes.slice(0, end)).length);
    }
  }
  return `${text}\n\n---\n\n### ${bound ? 'Research citations' : 'Research origin — edited; passage citations detached'}\n\n${metadata.provider === 'openai' ? 'OpenAI' : 'Google'} · ${metadata.model} · ${metadata.generated_at}\n\nRecorded attribution only, not verified care guidance. Original SHA-256: ${metadata.content_sha256}\n\n${metadata.sources.map(source => `- [${source.id}] ${source.title}: <${source.url}>`).join('\n')}\n`;
}
