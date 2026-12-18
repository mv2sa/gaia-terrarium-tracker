'use strict';

const crypto = require('node:crypto');
const { isIP, isIPv4, isIPv6 } = require('node:net');

const MAX_ENDPOINT_LENGTH = 2048;
const BASE64URL_RE = /^[A-Za-z0-9_-]+={0,2}$/;
const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const BLOCKED_HOST_SUFFIXES = Object.freeze([
  '.localhost', '.local', '.internal', '.home.arpa', '.lan',
  '.localdomain', '.invalid', '.corp', '.intranet'
]);

function isBlockedIpv4(ip) {
  if (typeof ip !== 'string' || !isIPv4(ip)) return true;
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some(part => !Number.isInteger(part) || part < 0 || part > 255)) return true;
  const [a, b, c] = parts;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 192 && b === 88 && c === 99) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  return false;
}

function parseIpv6Part(segment) {
  if (!/^[0-9a-f]{1,4}$/i.test(segment)) return null;
  return Number.parseInt(segment, 16);
}

function expandIpv6Side(raw) {
  if (!raw) return [];
  const items = raw.split(':');
  const groups = [];
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (i === items.length - 1 && item.includes('.')) {
      if (!isIPv4(item)) return null;
      const octets = item.split('.').map(Number);
      groups.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
    } else {
      const value = parseIpv6Part(item);
      if (value === null) return null;
      groups.push(value);
    }
  }
  return groups;
}

function parseIpv6Groups(ip) {
  if (typeof ip !== 'string' || ip.includes('%') || !isIPv6(ip)) return null;
  const halves = ip.split('::');
  if (halves.length > 2) return null;
  const left = expandIpv6Side(halves[0]);
  if (!left) return null;
  if (halves.length === 1) return left.length === 8 ? left : null;
  const right = expandIpv6Side(halves[1]);
  if (!right) return null;
  const fill = 8 - (left.length + right.length);
  if (fill < 1) return null;
  return [...left, ...Array(fill).fill(0), ...right];
}

function isBlockedIpv6(ip) {
  const g = parseIpv6Groups(ip);
  if (!g) return true;
  const allZeroPrefix6 = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0;
  if (allZeroPrefix6) return true; // ::, ::1, and deprecated IPv4-compatible ::/96
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
    const ipv4 = `${g[6] >> 8}.${g[6] & 0xff}.${g[7] >> 8}.${g[7] & 0xff}`;
    return isBlockedIpv4(ipv4);
  }
  if (g[0] === 0x0064 && g[1] === 0xff9b) return true; // NAT64 well-known/local prefix
  if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true; // Discard-Only 100::/64
  if (g[0] === 0x2001 && (g[1] === 0x0000 || g[1] === 0x0db8)) return true; // Teredo and documentation
  if (g[0] === 0x2002) return true; // 6to4
  if ((g[0] & 0xfe00) === 0xfc00) return true; // Unique local fc00::/7
  if ((g[0] & 0xffc0) === 0xfe80) return true; // Link-local fe80::/10
  if ((g[0] & 0xffc0) === 0xfec0) return true; // Deprecated site-local fec0::/10
  if ((g[0] & 0xff00) === 0xff00) return true; // Multicast ff00::/8
  return false;
}

function isBlockedIp(raw) {
  if (typeof raw !== 'string') return true;
  const trimmed = raw.trim();
  const bare = trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed;
  if (isIPv4(bare)) return isBlockedIpv4(bare);
  if (isIPv6(bare)) return isBlockedIpv6(bare);
  return true;
}

function isValidPublicHostname(hostname) {
  if (typeof hostname !== 'string' || !hostname || hostname.length > 253) return false;
  const bare = hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
  if (isIP(bare) !== 0) return false;
  if (bare === 'localhost' || bare.endsWith('.') || !bare.includes('.')) return false;
  if (BLOCKED_HOST_SUFFIXES.some(suffix => bare.endsWith(suffix))) return false;
  const labels = bare.split('.');
  return labels.length >= 2 && labels.every(label => DNS_LABEL_RE.test(label));
}

function validatePushEndpoint(endpoint) {
  if (typeof endpoint !== 'string' || endpoint.length === 0 || endpoint.length > MAX_ENDPOINT_LENGTH) return null;
  if (/[\u0000-\u0020\u007f]/.test(endpoint)) return null;
  let parsed;
  try {
    parsed = new URL(endpoint);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password || parsed.hash) return null;
  if (parsed.port !== '' && parsed.port !== '443') return null;
  const hostname = parsed.hostname.toLowerCase();
  if (!isValidPublicHostname(hostname)) return null;
  if (!parsed.pathname || parsed.pathname === '/') return null;
  if (parsed.href.length > MAX_ENDPOINT_LENGTH) return null;
  return { href: parsed.href, origin: parsed.origin, hostname };
}

function decodeBase64UrlFixed(value, expectedBytes) {
  if (typeof value !== 'string' || !BASE64URL_RE.test(value)) return null;
  const unpadded = value.replace(/=+$/, '');
  const buffer = Buffer.from(unpadded, 'base64url');
  if (buffer.length !== expectedBytes || buffer.toString('base64url') !== unpadded) return null;
  return { buffer, canonical: unpadded };
}

function validatePushKeys(keys) {
  if (!keys || typeof keys !== 'object' || Array.isArray(keys)) return null;
  const proto = Object.getPrototypeOf(keys);
  if (proto !== Object.prototype && proto !== null) return null;
  if (Object.keys(keys).length !== 2 || !Object.hasOwn(keys, 'p256dh') || !Object.hasOwn(keys, 'auth')) return null;
  const p256dh = decodeBase64UrlFixed(keys.p256dh, 65);
  const auth = decodeBase64UrlFixed(keys.auth, 16);
  if (!p256dh || !auth || p256dh.buffer[0] !== 0x04) return null;
  try {
    crypto.createPublicKey({
      key: {
        kty: 'EC',
        crv: 'P-256',
        x: p256dh.buffer.subarray(1, 33).toString('base64url'),
        y: p256dh.buffer.subarray(33, 65).toString('base64url')
      },
      format: 'jwk'
    });
  } catch {
    return null;
  }
  return { p256dh: p256dh.canonical, auth: auth.canonical };
}

function hashEndpoint(endpoint) {
  return crypto.createHash('sha256').update(String(endpoint), 'utf8').digest('hex');
}

module.exports = {
  MAX_ENDPOINT_LENGTH,
  isBlockedIpv4,
  isBlockedIpv6,
  isBlockedIp,
  isValidPublicHostname,
  validatePushEndpoint,
  decodeBase64UrlFixed,
  validatePushKeys,
  hashEndpoint
};
