'use strict';

const {
  escapeRegExp,
  redactPrivatePaths,
  redactNetworkIdentifiers
} = require('../../lib/diagnostics-redaction');
const { redactAuditText } = require('../../lib/smart-plug-sync/audit-log');
const { redactIdentifiers, containsCredential } = require('../../lib/smart-plug-sync/private-text');

const REDACTED = '[REDACTED]';
const REDACTED_IP = '<REDACTED_IP>';
const REDACTED_MAC = '<REDACTED_MAC>';
const REDACTED_DEVICE_ID = '<REDACTED_DEVICE_ID>';

const IPV4_GLOBAL_RE = /\b(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\b/g;
const IPV6_TOKEN_RE = /(^|[\s(["'=])((?:[0-9a-f]{0,4}:){2,8}[0-9a-f]{0,4}(?:%[A-Za-z0-9_.-]+)?)(?=$|[\s)\]"',;])/gi;
const EXACT_COLON_MAC_RE = /^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$/i;
const MAC_DELIMITED_GLOBAL_RE = /\b(?:[0-9a-f]{2}[:-]){5}[0-9a-f]{2}\b/gi;
const SHELLY_DEVICE_ID_GLOBAL_RE = /\bshelly[a-z0-9]*-[0-9a-f]{6,24}\b/gi;
const DIGEST_HEADER_GLOBAL_RE = /\bDigest\s+[^\r\n]+/gi;
const DIGEST_UNREDACTED_RE = /\bDigest\s+(?!\[REDACTED\])/i;
const SENSITIVE_KEY_RE = /^(?:password|passphrase|secret|token|credential|credentials|authorization|www-authenticate|nonce|cnonce|response|realm|address|host|ip|ipv4|ipv6|deviceid|device_id|mac|serial|sn|auth_domain|headers|stack)$|(?:password|passphrase|secret|token|credential|serial_?(?:number|no|num|id)|mac_?addr(?:ess)?|ip_?addr(?:ess)?|api_?key|access_?key|private_?key|device_?id|auth_?domain)|(?:^|[_-])(?:serial|mac|ipv4|ipv6)(?:$|[_-])/i;
const CAMEL_SENSITIVE_KEY_RE = /[a-z0-9](?:Serial|SerialNo|SerialNum|SerialId|Mac)$/;

function isSensitiveKey(key) {
  return SENSITIVE_KEY_RE.test(key) || CAMEL_SENSITIVE_KEY_RE.test(key);
}

function normalizeMacVariants(raw) {
  if (typeof raw !== 'string') return [];
  const hex = raw.replace(/[^0-9a-f]/gi, '');
  if (hex.length !== 12) return [raw.trim()].filter(Boolean);
  const lower = hex.toLowerCase();
  const upper = hex.toUpperCase();
  const colonLower = lower.match(/.{2}/g).join(':');
  const colonUpper = upper.match(/.{2}/g).join(':');
  const dashLower = lower.match(/.{2}/g).join('-');
  const dashUpper = upper.match(/.{2}/g).join('-');
  return [...new Set([raw.trim(), lower, upper, colonLower, colonUpper, dashLower, dashUpper])];
}

function looksLikeIpv6Token(addr) {
  const raw = String(addr || '');
  const hasScope = raw.includes('%');
  const base = raw.split('%')[0];
  if (!hasScope && EXACT_COLON_MAC_RE.test(base)) return false;
  return (base.includes('::') && /[0-9a-f]/i.test(base)) || base.split(':').length >= 4;
}

function createRedactor({
  initialSensitive = [],
  pathReplacements = {},
  errorCode = 'CLI_REDACTION_LEAK'
} = {}) {
  const exactSecrets = new Map(); // value -> { replacement, caseInsensitive }
  const sensitiveEntries = [];
  const credentials = [];

  function addEntry(value, replacement, caseInsensitive, kind = 'secret') {
    if (typeof value !== 'string') return;
    const trimmed = value.trim();
    if (!trimmed) return;
    const key = `${caseInsensitive ? 'i:' : 's:'}${caseInsensitive ? trimmed.toLowerCase() : trimmed}`;
    if (exactSecrets.has(key)) return;
    const entry = { value: trimmed, replacement, caseInsensitive, kind };
    exactSecrets.set(key, entry);
    sensitiveEntries.push(entry);
    sensitiveEntries.sort((a, b) => b.value.length - a.value.length);
  }

  function addSensitive(value, kind = 'secret') {
    if (typeof value !== 'string') return;
    if (kind === 'password' || kind === 'secret') {
      credentials.push(value);
      if (value.length > 0) addEntry(value, REDACTED, false, kind);
      if (value.trim() && value.trim() !== value) addEntry(value.trim(), REDACTED, false, kind);
      return;
    }
    if (kind === 'mac') {
      for (const variant of normalizeMacVariants(value)) {
        addEntry(variant, REDACTED_MAC, true, 'mac');
      }
      return;
    }
    if (kind === 'ip') {
      addEntry(value, REDACTED_IP, true, 'ip');
      return;
    }
    if (kind === 'deviceId') {
      addEntry(value, REDACTED_DEVICE_ID, true, 'deviceId');
      return;
    }
    if (kind === 'serial') {
      addEntry(value, '<REDACTED_SERIAL>', true, 'serial');
      return;
    }
    if (kind === 'path') {
      addEntry(value, '<REDACTED_PATH>', false, 'path');
      return;
    }
    addEntry(value, REDACTED, false, kind);
  }

  for (const item of initialSensitive) {
    if (typeof item === 'string') addSensitive(item, 'secret');
    else if (item && typeof item === 'object') addSensitive(item.value, item.kind);
  }

  function applyExactEntries(text, predicate) {
    let out = text;
    for (const entry of sensitiveEntries) {
      if (!predicate(entry)) continue;
      const flags = entry.caseInsensitive ? 'gi' : 'g';
      out = out.replace(new RegExp(escapeRegExp(entry.value), flags), entry.replacement);
    }
    return out;
  }

  function redactLine(line) {
    if (!line.length) return '';
    // Apply non-MAC exact entries first, then complete IPv6 tokens before MAC exact/pattern
    // substitutions so a registered MAC substring inside an IPv6 address never leaves IPv6 residue.
    let out = applyExactEntries(line, entry => entry.kind !== 'mac');
    out = out
      .replace(DIGEST_HEADER_GLOBAL_RE, `Digest ${REDACTED}`)
      .replace(/\b(nonce|cnonce|response|realm|ha1|ha2|password|token|secret)\s*[:=]\s*"?[^",\s;]+"?/gi, `$1=${REDACTED}`)
      .replace(/\b(?:Sentry-)?Bearer\s+[A-Za-z0-9._~+/-]+={0,2}/gi, `Bearer ${REDACTED}`)
      .replace(/\b[0-9a-f]{32,}\b/gi, REDACTED)
      .replace(IPV6_TOKEN_RE, (full, prefix, addr) => (looksLikeIpv6Token(addr) ? `${prefix}${REDACTED_IP}` : full));
    out = applyExactEntries(out, entry => entry.kind === 'mac');
    out = out
      .replace(MAC_DELIMITED_GLOBAL_RE, REDACTED_MAC)
      .replace(SHELLY_DEVICE_ID_GLOBAL_RE, REDACTED_DEVICE_ID)
      .replace(IPV4_GLOBAL_RE, REDACTED_IP);
    out = redactPrivatePaths(out, pathReplacements);
    if (containsCredential(out, credentials)) return REDACTED;
    return redactNetworkIdentifiers(redactIdentifiers(out));
  }

  function redactText(input) {
    if (typeof input !== 'string') return input;
    if (input.includes('\n')) return redactMultilineText(input);
    const out = redactLine(input);
    return out ? redactAuditText(out, []) : '';
  }

  function redactMultilineText(input) {
    if (typeof input !== 'string') return input;
    const hasTrailingNewline = input.endsWith('\n');
    const joined = input.split('\n').map(redactLine).join('\n');
    return hasTrailingNewline && !joined.endsWith('\n') ? `${joined}\n` : joined;
  }

  function redactValue(value, depth = 0) {
    if (depth > 16) return REDACTED;
    if (value === null || value === undefined) return value;
    if (typeof value === 'string') return redactText(value);
    if (typeof value === 'number' || typeof value === 'boolean') return value;
    if (Array.isArray(value)) return value.map(item => redactValue(item, depth + 1));
    if (typeof value === 'object') {
      const out = {};
      for (const [key, val] of Object.entries(value)) {
        if (isSensitiveKey(key)) continue;
        out[key] = redactValue(val, depth + 1);
      }
      return out;
    }
    return undefined;
  }

  function findSensitiveLeaks(text) {
    if (typeof text !== 'string' || !text.length) return [];
    const leaks = [];
    if (containsCredential(text, credentials)) leaks.push('pattern:credential');
    if (redactIdentifiers(text) !== text) leaks.push('pattern:private-identifier');
    for (const entry of sensitiveEntries) {
      if (entry.value.length < 3 && entry.replacement !== REDACTED) continue;
      const found = entry.caseInsensitive
        ? text.toLowerCase().includes(entry.value.toLowerCase())
        : text.includes(entry.value);
      if (found) leaks.push(`known-sensitive:${entry.replacement}`);
    }
    if (new RegExp(IPV4_GLOBAL_RE.source).test(text)) leaks.push('pattern:ipv4');
    for (const match of text.matchAll(new RegExp(IPV6_TOKEN_RE.source, 'gi'))) {
      if (looksLikeIpv6Token(match[2])) {
        leaks.push('pattern:ipv6');
        break;
      }
    }
    if (new RegExp(MAC_DELIMITED_GLOBAL_RE.source, 'i').test(text)) leaks.push('pattern:mac');
    if (new RegExp(SHELLY_DEVICE_ID_GLOBAL_RE.source, 'i').test(text)) leaks.push('pattern:shelly-device-id');
    if (DIGEST_UNREDACTED_RE.test(text)) leaks.push('pattern:digest-header');
    return [...new Set(leaks)];
  }

  function assertNoSensitiveLeaks(text, label = 'output') {
    const leaks = findSensitiveLeaks(text);
    if (leaks.length > 0) {
      const err = new Error(`Refused to emit unredacted ${label} (${leaks.join(', ')}).`);
      err.code = errorCode;
      throw err;
    }
  }

  function findSensitiveLeaksInValue(value, pathPrefix = '$', depth = 0) {
    if (depth > 16 || value === null || value === undefined) return [];
    if (typeof value === 'string') {
      return findSensitiveLeaks(value).map(leak => `${pathPrefix}:${leak}`);
    }
    if (typeof value === 'number' || typeof value === 'boolean') return [];
    if (Array.isArray(value)) {
      const leaks = [];
      for (let i = 0; i < value.length; i++) {
        leaks.push(...findSensitiveLeaksInValue(value[i], `${pathPrefix}[${i}]`, depth + 1));
      }
      return leaks;
    }
    if (typeof value === 'object') {
      const leaks = [];
      for (const [key, val] of Object.entries(value)) {
        if (isSensitiveKey(key)) leaks.push(`${pathPrefix}.${key}:sensitive-key`);
        for (const keyLeak of findSensitiveLeaks(key)) leaks.push(`${pathPrefix}.${key}:key:${keyLeak}`);
        leaks.push(...findSensitiveLeaksInValue(val, `${pathPrefix}.${key}`, depth + 1));
      }
      return leaks;
    }
    return [];
  }

  function assertNoSensitiveValueLeaks(value, label = 'output') {
    const leaks = [...new Set(findSensitiveLeaksInValue(value))];
    if (leaks.length > 0) {
      const err = new Error(`Refused to emit unredacted ${label} (${leaks.length} sensitive fields).`);
      err.code = errorCode;
      throw err;
    }
  }

  return Object.freeze({
    addSensitive,
    redactText,
    redactMultilineText,
    redactValue,
    findSensitiveLeaks,
    findSensitiveLeaksInValue,
    assertNoSensitiveLeaks,
    assertNoSensitiveValueLeaks
  });
}

module.exports = {
  REDACTED,
  REDACTED_IP,
  REDACTED_MAC,
  REDACTED_DEVICE_ID,
  SENSITIVE_KEY_RE,
  normalizeMacVariants,
  looksLikeIpv6Token,
  createRedactor
};
