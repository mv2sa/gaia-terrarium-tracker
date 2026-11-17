'use strict';

const parse5 = require('parse5');
const { CARE_ERROR_CODES } = require('./contract');

function createGroundingError(message) {
  const err = new Error(message);
  err.code = CARE_ERROR_CODES.CARE_INVALID_GROUNDING;
  return err;
}

function isUtf8CodepointBoundary(buf, offset) {
  if (offset === 0 || offset === buf.length) return true;
  return (buf[offset] & 0xC0) !== 0x80;
}

const RESERVED_QUERY_KEYS = new Set([
  'key',
  'api_key',
  'apikey',
  'access_token',
  'token',
  'auth',
  'authorization',
  'secret',
  'password',
  'credential',
  'credentials',
  'signature'
]);

function toSnakeCase(str) {
  return str.replace(/([a-z\d])([A-Z])/g, '$1_$2').toLowerCase();
}

function hasCredentialQuery(searchParams) {
  for (const [key] of searchParams) {
    const rawKey = key.trim().toLowerCase();
    const snakeKey = toSnakeCase(key.trim());
    if (RESERVED_QUERY_KEYS.has(rawKey) || RESERVED_QUERY_KEYS.has(snakeKey)) {
      return true;
    }
  }
  return false;
}

function isPublicHttpsDomain(host) {
  // Reject IP addresses (IPv4 or IPv6)
  if (/^(\d{1,3}\.){3}\d{1,3}$/.test(host)) return false;
  if (host.includes(':') || host.startsWith('[') || host.endsWith(']')) return false;

  // Single-label hostnames rejected
  if (!host.includes('.')) return false;

  // Reject local/internal/test/invalid suffixes
  if (/(?:^|\.)(?:localhost|local|internal|lan|home|test|invalid)$/.test(host)) {
    return false;
  }

  // Domain labels syntax
  const labels = host.split('.');
  if (labels.some(l => !l || l.length > 63 || !/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/i.test(l))) {
    return false;
  }

  return true;
}

function isValidSourceUri(uri) {
  if (typeof uri !== 'string' || !uri.startsWith('https://')) {
    return false;
  }
  if (/[\s\\\u0000-\u001f\u007f]/u.test(uri)) {
    return false;
  }
  let parsed;
  try {
    parsed = new URL(uri);
  } catch (_) {
    return false;
  }
  if (parsed.port !== '' && parsed.port !== '443') {
    return false;
  }
  if (parsed.username || parsed.password) {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  if (!isPublicHttpsDomain(host)) {
    return false;
  }
  if (hasCredentialQuery(parsed.searchParams)) {
    return false;
  }
  return true;
}

const ADMITTED_TAGS = new Set([
  'HTML', 'HEAD', 'BODY', 'STYLE', 'DIV', 'SPAN', 'P', 'A', 'UL', 'LI', 'SVG', 'PATH'
]);

const ADMITTED_ATTRS = new Set([
  'class', 'style', 'href', 'target', 'rel', 'aria-label', 'aria-hidden',
  'role', 'viewbox', 'width', 'height', 'fill', 'd', 'xmlns'
]);

function validateSearchSuggestionsHtml(html) {
  if (/@import|url\s*\(|expression\s*\(|behavior\s*:|javascript:|data:/i.test(html)) return false;

  // Reject resource-bearing/unknown tags before parsing
  for (const match of html.matchAll(/<\s*\/?\s*([a-z][a-z0-9:-]*)\b/gi)) {
    if (!ADMITTED_TAGS.has(match[1].toUpperCase())) return false;
  }

  let fragment;
  try {
    fragment = parse5.parseFragment(html);
  } catch (_) {
    return false;
  }

  let links = 0;
  const stack = [...fragment.childNodes];

  while (stack.length > 0) {
    const node = stack.pop();

    if (node.nodeName === '#text') {
      continue;
    }

    if (node.nodeName === '#comment') {
      continue;
    }

    const tagName = node.tagName.toUpperCase();
    if (!ADMITTED_TAGS.has(tagName)) {
      return false;
    }

    const attrs = node.attrs;
    let hrefValue = null;
    let targetValue = null;

    for (const attr of attrs) {
      const attrName = attr.name.toLowerCase();
      if (!ADMITTED_ATTRS.has(attrName)) {
        return false;
      }
      if (attrName === 'style' && /@import|url\s*\(|expression\s*\(|behavior\s*:|\\/i.test(attr.value)) {
        return false;
      }
      if (attrName === 'href') {
        hrefValue = attr.value;
      }
      if (attrName === 'target') {
        targetValue = attr.value;
      }
    }

    if (tagName === 'A') {
      if (!isValidSourceUri(hrefValue) || targetValue !== '_blank') {
        return false;
      }
      links += 1;
    }

    if (tagName === 'STYLE') {
      const textContent = node.childNodes.map(c => c.value).join('');
      if (/@import|url\s*\(|expression\s*\(|behavior\s*:|\\/i.test(textContent)) {
        return false;
      }
    }

    if (node.childNodes.length > 0) {
      stack.push(...node.childNodes);
    }
  }

  return links > 0;
}

function extractGroundingSources(rawChunks) {
  if (!Array.isArray(rawChunks) || rawChunks.length === 0) {
    throw createGroundingError('Grounding chunks must be a non-empty array.');
  }

  const sources = [];
  for (let i = 0; i < rawChunks.length; i++) {
    const chunk = rawChunks[i];
    if (!chunk || typeof chunk !== 'object' || Array.isArray(chunk)) {
      throw createGroundingError('Invalid grounding chunk item.');
    }

    const web = chunk.web;
    if (!web || typeof web !== 'object' || Array.isArray(web)) {
      throw createGroundingError('Missing web object in grounding chunk.');
    }

    const uri = web.uri;
    if (!isValidSourceUri(uri)) {
      throw createGroundingError('Invalid, insecure, private, or non-standard source URI.');
    }

    const title = typeof web.title === 'string' && web.title.trim()
      ? web.title.trim()
      : uri;

    sources.push({
      id: `G${i + 1}`,
      title,
      uri,
      verified_publisher: false
    });
  }

  return sources;
}

function validateAndExtractGrounding(groundingMetadata, visibleText) {
  if (!groundingMetadata || typeof groundingMetadata !== 'object' || Array.isArray(groundingMetadata)) {
    throw createGroundingError('Missing or invalid groundingMetadata.');
  }

  // 1. Search suggestions (searchEntryPoint.renderedContent)
  const entryPoint = groundingMetadata.searchEntryPoint;
  if (!entryPoint || typeof entryPoint !== 'object' || Array.isArray(entryPoint)) {
    throw createGroundingError('Missing searchEntryPoint in groundingMetadata.');
  }
  const renderedContent = entryPoint.renderedContent;
  if (typeof renderedContent !== 'string' || !renderedContent.trim()) {
    throw createGroundingError('Missing or empty search suggestions in searchEntryPoint.');
  }

  if (!validateSearchSuggestionsHtml(renderedContent)) {
    throw createGroundingError('Search suggestions HTML violates safety and admission policy.');
  }

  // 2. Official native groundingChunks
  const sources = extractGroundingSources(groundingMetadata.groundingChunks);

  // 3. Official native groundingSupports
  const rawSupports = groundingMetadata.groundingSupports;
  if (!Array.isArray(rawSupports) || rawSupports.length === 0) {
    throw createGroundingError('Grounding supports must be a non-empty array.');
  }

  const textBuf = Buffer.from(visibleText, 'utf8');
  const textBufLen = textBuf.length;
  const supports = [];

  for (let i = 0; i < rawSupports.length; i++) {
    const item = rawSupports[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw createGroundingError('Invalid grounding support item.');
    }

    const segment = item.segment;
    if (!segment || typeof segment !== 'object' || Array.isArray(segment)) {
      throw createGroundingError('Missing segment in grounding support item.');
    }

    if (segment.partIndex !== undefined && segment.partIndex !== 0) {
      throw createGroundingError('Invalid partIndex in grounding segment: only single visible text supported.');
    }

    const startIndex = segment.startIndex !== undefined ? segment.startIndex : 0;
    const endIndex = segment.endIndex;

    if (!Number.isSafeInteger(startIndex) || !Number.isSafeInteger(endIndex)) {
      throw createGroundingError('Invalid start or end byte offset in grounding segment.');
    }

    if (startIndex < 0 || endIndex <= startIndex || endIndex > textBufLen) {
      throw createGroundingError('Grounding segment byte range is out of bounds.');
    }

    if (!isUtf8CodepointBoundary(textBuf, startIndex) || !isUtf8CodepointBoundary(textBuf, endIndex)) {
      throw createGroundingError('Grounding segment byte offsets do not align to UTF-8 codepoint boundaries.');
    }

    const sliced = textBuf.subarray(startIndex, endIndex).toString('utf8');
    if (typeof segment.text === 'string' && segment.text !== sliced) {
      throw createGroundingError('Grounding segment text does not match content byte slice.');
    }

    const chunkIndices = item.groundingChunkIndices;
    if (!Array.isArray(chunkIndices) || chunkIndices.length === 0) {
      throw createGroundingError('Grounding support item must reference at least one source chunk.');
    }

    const sourceIds = [];
    for (const idx of chunkIndices) {
      if (!Number.isSafeInteger(idx) || idx < 0 || idx >= sources.length) {
        throw createGroundingError('Grounding support references an out-of-range source index.');
      }
      sourceIds.push(sources[idx].id);
    }

    supports.push({
      start_byte: startIndex,
      end_byte: endIndex,
      source_ids: sourceIds
    });
  }

  return {
    sources,
    supports,
    search_suggestions: renderedContent
  };
}

module.exports = {
  validateAndExtractGrounding
};
