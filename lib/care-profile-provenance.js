'use strict';

const crypto = require('crypto');
const net = require('net');

const SOURCE_POLICY_VERSION = 'keeper-care-sources-v1';
const TEXT_BASIS = 'care-sheet-v1';
const CONTRACT_VERSION = 'keeper-ai-care-v2';
const MAX_NATIVE_BYTES = 2 * 1024 * 1024;
// Transport-derived defensive inventory bounds, not a smaller research source quota.
const LIMITS = Object.freeze({ sources: MAX_NATIVE_BYTES / 64, citations: MAX_NATIVE_BYTES / 64,
  text: MAX_NATIVE_BYTES, title: 500, url: 2048, id: 128, model: 200, version: 200, date: 80 });
const canonicalCareSheet = text => typeof text === 'string' ? text.trim() : '';
const fingerprintCareSheet = text => crypto.createHash('sha256').update(canonicalCareSheet(text), 'utf8').digest('hex');

function bounded(value, limit) {
  return typeof value === 'string' && value.length > 0 && value.length <= limit && !/[\u0000-\u001f\u007f]/.test(value);
}

function safeSourceUrl(value) {
  if (!bounded(value, LIMITS.url)) return false;
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase().replace(/\.+$/, '');
    if (url.protocol !== 'https:' || url.username || url.password || url.port || !host ||
        net.isIP(host.replace(/^\[|\]$/g, ''))) return false;
    if (host === 'localhost' || !host.includes('.') || host.endsWith('.localhost') ||
        ['.local', '.internal', '.lan', '.home', '.home.arpa', '.corp', '.test', '.invalid'].some(suffix => host.endsWith(suffix))) return false;
    const secretName = /^(?:key|api[_-]?key|(?:access|refresh|id)[_-]?token|token|(?:client[_-]?)?secret|password|auth|authorization|credential|signature|sig|code|x-(?:amz|goog)-(?:signature|credential))$/i;
    if ([...url.searchParams.keys(), ...new URLSearchParams(url.hash.slice(1)).keys()].some(key => secretName.test(key))) return false;
    return true;
  } catch (_) { return false; }
}

function normalizeResearchProvenance(raw, { sheet, species } = {}) {
  const allowed = ['version', 'species', 'provider', 'model', 'model_version', 'generated_at', 'contract_version',
    'source_policy_version', 'text_basis', 'content_sha256', 'sources', 'citations'];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).some(key => !allowed.includes(key)) || raw.version !== 1 ||
      !bounded(raw.species, 200) || !bounded(raw.model, LIMITS.model) ||
      !(raw.model_version === null || bounded(raw.model_version, LIMITS.version)) ||
      !bounded(raw.generated_at, LIMITS.date) || !/^\d{4}-\d\d-\d\dT/.test(raw.generated_at) || Number.isNaN(Date.parse(raw.generated_at)) ||
      !bounded(raw.contract_version, 100) ||
      raw.source_policy_version !== SOURCE_POLICY_VERSION || raw.text_basis !== TEXT_BASIS ||
      !/^[a-f0-9]{64}$/.test(raw.content_sha256) ||
      !['google', 'openai'].includes(raw.provider) || !Array.isArray(raw.sources) ||
      raw.sources.length === 0 || raw.sources.length > LIMITS.sources || !Array.isArray(raw.citations) || raw.citations.length > LIMITS.citations) return null;
  const ids = new Set();
  const sources = [];
  for (const source of raw.sources) {
    if (!source || typeof source !== 'object' || Array.isArray(source) ||
        Object.keys(source).some(key => !['id', 'title', 'url'].includes(key)) ||
        !bounded(source.id, LIMITS.id) || ids.has(source.id) ||
        !bounded(source.title, LIMITS.title) || !safeSourceUrl(source.url)) return null;
    ids.add(source.id);
    sources.push({ id: source.id, title: source.title, url: source.url });
  }
  const citations = [];
  const suppliedSheet = typeof sheet === 'string' ? sheet : '';
  const text = canonicalCareSheet(suppliedSheet);
  const boundToCurrent = raw.content_sha256 === fingerprintCareSheet(text) &&
    String(raw.species).trim().toLowerCase() === String(species || '').trim().toLowerCase();
  const bytes = Buffer.from(text, 'utf8');
  const isBoundary = (value, offset) => {
    if (offset === 0 || offset === value.length) return true;
    return (value[offset] & 0xc0) !== 0x80;
  };
  for (const item of raw.citations) {
    if (!item || !Number.isSafeInteger(item.start_byte) || !Number.isSafeInteger(item.end_byte) ||
        Object.keys(item).some(key => !['start_byte', 'end_byte', 'source_ids'].includes(key)) ||
        item.start_byte < 0 || item.end_byte > LIMITS.text || item.end_byte <= item.start_byte ||
        (boundToCurrent && (item.end_byte > bytes.length ||
        !isBoundary(bytes, item.start_byte) || !isBoundary(bytes, item.end_byte))) ||
        !Array.isArray(item.source_ids) || item.source_ids.length === 0 ||
        item.source_ids.some(id => !ids.has(id))) return null;
    if (boundToCurrent) citations.push({ start_byte: item.start_byte, end_byte: item.end_byte, source_ids: [...new Set(item.source_ids)] });
  }
  const result = {
    version: 1, species: raw.species, provider: raw.provider, model: raw.model,
    model_version: raw.model_version, generated_at: raw.generated_at,
    contract_version: raw.contract_version, source_policy_version: SOURCE_POLICY_VERSION,
    text_basis: TEXT_BASIS, content_sha256: raw.content_sha256, sources, citations
  };
  return provenanceForCurrentSheet(result, text, species);
}

function provenanceForCurrentSheet(provenance, sheet, species) {
  if (!provenance) return null;
  const text = canonicalCareSheet(sheet);
  const unchanged = provenance.content_sha256 === fingerprintCareSheet(text) &&
    String(provenance.species || '').trim().toLowerCase() === String(species || '').trim().toLowerCase();
  return unchanged ? provenance : { ...provenance, citations: [] };
}

function researchProvenanceFromResult(result) {
  if (!result || !result.provenance || !Array.isArray(result.sources) || !Array.isArray(result.supports)) return null;
  const native = result.provenance;
  if (native.contract_version !== CONTRACT_VERSION) return null;
  const content = typeof result.content === 'string' ? result.content : '';
  const leading = Buffer.byteLength(content.slice(0, content.length - content.trimStart().length), 'utf8');
  const end = leading + Buffer.byteLength(canonicalCareSheet(content), 'utf8');
  const bytes = Buffer.from(content, 'utf8');
  const boundary = offset => offset === bytes.length || (offset >= 0 && offset < bytes.length && (bytes[offset] & 0xc0) !== 0x80);
  if (result.supports.some(span => !Number.isSafeInteger(span.start_byte) || !Number.isSafeInteger(span.end_byte) ||
      span.start_byte < 0 || span.end_byte <= span.start_byte || span.end_byte > bytes.length ||
      !boundary(span.start_byte) || !boundary(span.end_byte))) return null;
  const raw = {
    version: 1, species: result.species, provider: native.provider === 'Google' ? 'google' : native.provider === 'OpenAI' ? 'openai' : '',
    model: native.model, model_version: native.model_version ?? null, generated_at: native.generated_at,
    contract_version: native.contract_version, source_policy_version: SOURCE_POLICY_VERSION,
    text_basis: TEXT_BASIS, content_sha256: fingerprintCareSheet(result.content),
    sources: result.sources.map(source => ({ id: source.id, title: source.title, url: source.uri })),
    citations: result.supports.map(support => ({ start_byte: Math.max(support.start_byte, leading) - leading,
      end_byte: Math.min(support.end_byte, end) - leading, source_ids: support.source_ids }))
      .filter(span => span.end_byte > span.start_byte)
  };
  return normalizeResearchProvenance(raw, { sheet: result.content, species: result.species });
}

function normalizeProfileResearch(profile) {
  const next = { ...profile };
  if (!Object.hasOwn(next, 'research_provenance')) return next;
  const provenance = normalizeResearchProvenance(next.research_provenance, { sheet: next.care_sheet, species: next.species });
  delete next.research_provenance;
  if (provenance) {
    next.care_sheet = canonicalCareSheet(next.care_sheet);
    next.research_provenance = provenance;
  }
  return next;
}

module.exports = { canonicalCareSheet, fingerprintCareSheet, normalizeResearchProvenance, provenanceForCurrentSheet,
  researchProvenanceFromResult, normalizeProfileResearch };
