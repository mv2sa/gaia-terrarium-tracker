import { providerDisplayName, providerIdOf } from '../keeper-ai/providers.js';

export const CARE_CONTRACT = 'keeper-ai-care-v2';
export const speciesKey = value => String(value || '').trim().toLowerCase();

export function careCandidates(baseline = {}, profiles = baseline.care_profiles || []) {
  const distinct = new Map();
  for (const resident of baseline.residents || []) {
    const species = String(resident.species || '').trim();
    if (!resident.id || resident.active === false || !species) continue;
    const key = speciesKey(species);
    if (distinct.has(key)) continue;
    const matching = profiles.filter(profile => speciesKey(profile.species) === key);
    distinct.set(key, {
      species, resident_id: resident.id,
      existing: matching.filter(profile => String(profile.care_sheet || '').trim()),
      blanks: matching.filter(profile => !String(profile.care_sheet || '').trim()),
      target: null
    });
  }
  return [...distinct.values()];
}

export function comparableProfiles(baseline = {}) {
  return (baseline.care_profiles || []).filter(profile => profile.id && speciesKey(profile.species)
    && String(profile.care_sheet || '').trim() && (baseline.residents || []).some(resident =>
    resident.active !== false && resident.care_profile_id === profile.id
    && speciesKey(resident.species) === speciesKey(profile.species)));
}

export function careContextReady(context) {
  // Authenticated Owner/Keeper eligibility only; fresh status owns global AI enablement.
  return !!context?.scopeId && context.canUseProvider === true && context.isDemo === false
    && context.experimentsEnabled === true && context.settingsLoaded === true && context.settingsBusy === false && !!context.baseline;
}

export function careQualified(status) {
  const care = status?.capabilities?.care;
  return ['google', 'openai'].includes(providerIdOf(status)) && status?.configured === true && status.enabled === true && status.validated === true
    && typeof status.model === 'string' && !!status.model && care?.ready === true
    && care.validation_state === 'validated' && care.thinking_level === 'HIGH'
    && care.contract_version === CARE_CONTRACT;
}

export function safeCareHref(value) {
  if (typeof value !== 'string' || /[\s\\\u0000-\u001f\u007f]/u.test(value)) return false;
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase();
    if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443')) return false;
    // No address literals, local names or credentials. Native public queries stay unchanged.
    if (!host.includes('.') || /^(?:\d+\.){3}\d+$/.test(host) || host.includes(':') || host.startsWith('[')
      || /(?:^|\.)(?:localhost|local|internal|lan|home|test|invalid)$/.test(host)) return false;
    for (const key of url.searchParams.keys()) {
      const normalized = key.replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
        .replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
      if (/(?:^|[_\W])(?:api_key|key|access_token|token|auth|authorization|secret|password|credential|signature)(?:$|[_\W])/.test(normalized)) return false;
    }
    return true;
  } catch { return false; }
}

function closed(value, names) {
  return value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name));
}

const text = value => typeof value === 'string' && !!value.trim();
const count = value => Number.isSafeInteger(value) && value >= 0;

export function validCareResult(result, captured) {
  if (!result || Object.keys(result).some(key => !['action', 'disposition', 'species', 'profile_id', 'content', 'sources', 'supports', 'search_suggestions', 'presentation', 'provenance', 'usage', 'context'].includes(key))
    || !['draft', 'compare'].includes(result.action) || result.action !== captured.action || result.species !== captured.species
    || !['draft_ready', 'review_only'].includes(result.disposition) || (result.action === 'compare' && result.disposition !== 'review_only')
    || result.profile_id !== (captured.action === 'compare' ? captured.profile_id : (captured.targetProfileId || null))
    || !text(result.content)
    || !Array.isArray(result.sources) || !result.sources.length || !Array.isArray(result.supports) || !result.supports.length) return false;
  const provenance = result.provenance;
  if (!provenance || !['Google', 'OpenAI'].includes(provenance.provider) || provenance.thinking_level !== 'HIGH'
    || provenance.contract_version !== CARE_CONTRACT || !text(provenance.model) || provenance.model !== captured.model
    || (provenance.model_version !== null && !text(provenance.model_version))
    || (Object.hasOwn(captured, 'provider') && provenance.provider !== providerDisplayName(captured.provider))
    || !text(provenance.generated_at) || !Number.isFinite(Date.parse(provenance.generated_at))) return false;
  if (!result.usage || !['prompt_tokens', 'output_tokens', 'thinking_tokens', 'total_tokens'].every(key => count(result.usage[key]))
    || !(result.usage.tool_input_tokens === null || count(result.usage.tool_input_tokens))
    || !text(result.context?.fingerprint)) return false;
  const usage = result.usage;
  if (usage.total_tokens < usage.output_tokens) return false;
  if (provenance.provider === 'Google' && usage.tool_input_tokens !== null) {
    const total = usage.prompt_tokens + usage.tool_input_tokens + usage.output_tokens + usage.thinking_tokens;
    if (!Number.isSafeInteger(total) || total !== usage.total_tokens) return false;
  }
  const ids = new Set();
  for (const source of result.sources) {
    if (!closed(source, ['id', 'title', 'uri', 'verified_publisher']) || !/^[A-Za-z][A-Za-z0-9_-]*$/.test(source.id)
      || ids.has(source.id) || !text(source.title) || !safeCareHref(source.uri) || source.verified_publisher !== false) return false;
    ids.add(source.id);
  }
  const bytes = new TextEncoder().encode(result.content);
  const boundary = index => index === bytes.length || (bytes[index] & 0xc0) !== 0x80;
  const validSpan = support => closed(support, ['start_byte', 'end_byte', 'source_ids'])
    && count(support.start_byte) && count(support.end_byte) && support.start_byte < support.end_byte
    && support.end_byte <= bytes.length && boundary(support.start_byte) && boundary(support.end_byte)
    && Array.isArray(support.source_ids) && support.source_ids.length > 0
    && new Set(support.source_ids).size === support.source_ids.length && Array.from(support.source_ids).every(id => ids.has(id));
  if (!Array.from(result.supports).every(validSpan)) return false;
  const presentation = result.presentation;
  if (provenance.provider === 'Google') return presentation?.provider === 'google' && text(presentation.search_suggestions);
  return presentation?.provider === 'openai' && Array.isArray(presentation.citations) && presentation.citations.length > 0
    && Array.from(presentation.citations).every(validSpan);
}

// Inspect detached markup, but never repair or insert a provider widget into the app DOM.
export function validSearchSuggestions(html, Parser = DOMParser) {
  const tags = new Set(['HTML', 'HEAD', 'BODY', 'STYLE', 'DIV', 'SPAN', 'P', 'A', 'UL', 'LI', 'SVG', 'PATH']);
  if (!text(html) || /@import|url\s*\(|expression\s*\(|behavior\s*:|javascript:|data:/i.test(html)) return false;
  // Reject resource-bearing/unknown tags before parsing, including SVG image/use.
  for (const match of html.matchAll(/<\s*\/?\s*([a-z][a-z0-9:-]*)\b/gi)) {
    if (!tags.has(match[1].toUpperCase())) return false;
  }
  const doc = new Parser().parseFromString(html, 'text/html');
  const attributes = new Set(['class', 'style', 'href', 'target', 'rel', 'aria-label', 'aria-hidden', 'role', 'viewbox', 'width', 'height', 'fill', 'd', 'xmlns']);
  let links = 0;
  for (const node of doc.querySelectorAll('*')) {
    if (!tags.has(node.tagName.toUpperCase())) return false;
    for (const attr of node.attributes) {
      if (!attributes.has(attr.name.toLowerCase())) return false;
      if (attr.name === 'style' && /@import|url\s*\(|expression\s*\(|behavior\s*:|\\/i.test(attr.value)) return false;
    }
    if (node.tagName.toUpperCase() === 'A') {
      if (!safeCareHref(node.getAttribute('href')) || node.getAttribute('target') !== '_blank') return false;
      links += 1;
    }
    if (node.tagName.toUpperCase() === 'STYLE' && /@import|url\s*\(|expression\s*\(|behavior\s*:|\\/i.test(node.textContent)) return false;
  }
  return links > 0;
}
