'use strict';

const net = require('node:net');

// The trailing group of a UUID is not a MAC. Preserve the local correlation IDs.
const identifiers = /(?<![\w-])[0-9a-f]{12}(?![\w-])|\b(?:[0-9a-f]{2}[:-]){5}[0-9a-f]{2}\b|\bshelly[a-z0-9]*-[0-9a-f]{6,24}\b|\b(?:s\/?n|serial(?:\s+number)?)\s*[:=#]\s*[\w.-]+|(?<![\w/])(?:[a-z]:[\\/]|\/)[^\s/\\]+[\\/][^\s]+/gi;
const addressCandidate = /(?<![\da-f])((?:[\da-f]{1,4}:|::)[\da-f:]{0,37}(?:(?:\.\d{1,3}){3})?)(?:%[\w.-]+)?(?:\/\d{1,3})?/gi;

function redactIdentifiers(value) {
  return value.replace(addressCandidate, (match, address) => {
    if (net.isIP(address) === 6) return '[REDACTED]';
    if (address.endsWith(':') && net.isIP(address.slice(0, -1)) === 6) return '[REDACTED]:';
    return match;
  }).replace(identifiers, '[REDACTED]');
}

function decoded(value) {
  return value.replace(/(?:%[\da-f]{2})+/gi, chunk => {
    try { return decodeURIComponent(chunk); } catch (_) { return chunk; }
  }).normalize('NFC');
}

function containsCredential(value, secrets, minimum = 1) {
  if (!Array.isArray(secrets) || !secrets.length) return false;
  const plain = decoded(value);
  return secrets.some(secret => {
    if (typeof secret !== 'string' || !secret.length) return false;
    const token = (secret.trim() || secret).normalize('NFC');
    if (token.length < minimum) return plain === token || value === token;
    if (value.includes(token) || plain.includes(token)) return true;
    // Catch clipped credentials without treating ordinary short words as secrets.
    const chars = Array.from(token);
    const length = Math.max(8, Math.ceil(chars.length * 0.75));
    return chars.length > length && (plain.includes(chars.slice(0, length).join('')) ||
      plain.includes(chars.slice(-length).join('')));
  });
}

module.exports = { redactIdentifiers, containsCredential };
