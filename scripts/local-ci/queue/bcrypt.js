'use strict';

const crypto = require('node:crypto');

const DEFAULT_COST = 12;
const MIN_COST = 4;
const MAX_COST = 30;
const MAX_PASSWORD_BYTES = 72;
const BCRYPT_HASH = /^\$2[ab]\$(?:0[4-9]|[12]\d|30)\$[./A-Za-z0-9]{53}$/;
const B64 = './ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const MAGIC_WORDS = Object.freeze([0x4f727068, 0x65616e42, 0x65686f6c, 0x64657253, 0x63727944, 0x6f756274]);

let cachedTables = null;

function atanInv(k, scale) {
  const k2 = BigInt(k) * BigInt(k);
  let term = scale / BigInt(k);
  let sum = term;
  let n = 3n;
  let sign = -1n;
  while (term !== 0n) {
    term /= k2;
    sum += sign * (term / n);
    n += 2n;
    sign = -sign;
  }
  return sum;
}

function piTables() {
  if (cachedTables) return cachedTables;
  const words = 18 + 1024;
  const guard = 64n;
  const shift = BigInt(words * 32) + guard;
  const scale = 1n << shift;
  const pi = 16n * atanInv(5, scale) - 4n * atanInv(239, scale);
  let frac = (pi - (3n << shift)) >> guard;
  const P = new Int32Array(18);
  const S = new Int32Array(1024);
  for (let i = words - 1; i >= 0; i--) {
    const word = Number(frac & 0xffffffffn) | 0;
    frac >>= 32n;
    if (i < 18) P[i] = word;
    else S[i - 18] = word;
  }
  cachedTables = { P, S };
  return cachedTables;
}

function encodeBase64(bytes, len) {
  let out = '';
  let i = 0;
  while (i < len) {
    let c1 = bytes[i++];
    out += B64[(c1 >> 2) & 0x3f];
    c1 = (c1 & 0x03) << 4;
    if (i >= len) { out += B64[c1 & 0x3f]; break; }
    const c2 = bytes[i++];
    c1 |= (c2 >> 4) & 0x0f;
    out += B64[c1 & 0x3f];
    c1 = (c2 & 0x0f) << 2;
    if (i >= len) { out += B64[c1 & 0x3f]; break; }
    const c3 = bytes[i++];
    c1 |= (c3 >> 6) & 0x03;
    out += B64[c1 & 0x3f];
    out += B64[c3 & 0x3f];
  }
  return out;
}

function decodeBase64(text, maxBytes) {
  const out = Buffer.alloc(maxBytes);
  let off = 0;
  let olen = 0;
  const idx = ch => B64.indexOf(ch);
  while (off < text.length - 1 && olen < maxBytes) {
    const c1 = idx(text[off++]);
    const c2 = idx(text[off++]);
    if (c1 < 0 || c2 < 0) throw new Error('GAIA_QUEUE_BCRYPT_INVALID');
    out[olen++] = ((c1 << 2) | ((c2 & 0x30) >> 4)) & 0xff;
    if (olen >= maxBytes || off >= text.length) break;
    const c3 = idx(text[off++]);
    if (c3 < 0) throw new Error('GAIA_QUEUE_BCRYPT_INVALID');
    out[olen++] = (((c2 & 0x0f) << 4) | ((c3 & 0x3c) >> 2)) & 0xff;
    if (olen >= maxBytes || off >= text.length) break;
    const c4 = idx(text[off++]);
    if (c4 < 0) throw new Error('GAIA_QUEUE_BCRYPT_INVALID');
    out[olen++] = (((c3 & 0x03) << 6) | c4) & 0xff;
  }
  return out;
}

function encipher(P, S, lr, off) {
  let l = lr[off];
  let r = lr[off + 1];
  l ^= P[0];
  for (let i = 0; i < 16; i += 2) {
    r ^= (((S[(l >>> 24) & 0xff] + S[256 + ((l >>> 16) & 0xff)]) ^ S[512 + ((l >>> 8) & 0xff)]) + S[768 + (l & 0xff)]) ^ P[i + 1];
    l ^= (((S[(r >>> 24) & 0xff] + S[256 + ((r >>> 16) & 0xff)]) ^ S[512 + ((r >>> 8) & 0xff)]) + S[768 + (r & 0xff)]) ^ P[i + 2];
  }
  lr[off] = r ^ P[17];
  lr[off + 1] = l;
}

function nextWord(buf, cursor) {
  let word = 0;
  for (let i = 0; i < 4; i++) {
    word = (word << 8) | buf[cursor.off];
    cursor.off = (cursor.off + 1) % buf.length;
  }
  return word;
}

function expandKey(P, S, salt, key) {
  const kCursor = { off: 0 };
  const sCursor = { off: 0 };
  for (let i = 0; i < 18; i++) P[i] ^= nextWord(key, kCursor);
  const lr = new Int32Array(2);
  for (let i = 0; i < 18; i += 2) {
    lr[0] ^= nextWord(salt, sCursor);
    lr[1] ^= nextWord(salt, sCursor);
    encipher(P, S, lr, 0);
    P[i] = lr[0];
    P[i + 1] = lr[1];
  }
  for (let i = 0; i < 1024; i += 2) {
    lr[0] ^= nextWord(salt, sCursor);
    lr[1] ^= nextWord(salt, sCursor);
    encipher(P, S, lr, 0);
    S[i] = lr[0];
    S[i + 1] = lr[1];
  }
}

function keySchedule(P, S, data) {
  const cursor = { off: 0 };
  for (let i = 0; i < 18; i++) P[i] ^= nextWord(data, cursor);
  const lr = new Int32Array(2);
  for (let i = 0; i < 18; i += 2) { encipher(P, S, lr, 0); P[i] = lr[0]; P[i + 1] = lr[1]; }
  for (let i = 0; i < 1024; i += 2) { encipher(P, S, lr, 0); S[i] = lr[0]; S[i + 1] = lr[1]; }
}

function computeHash(password, cost, salt, prefix = '$2a$') {
  if (typeof password !== 'string') throw new Error('GAIA_QUEUE_BCRYPT_PASSWORD');
  const pwBytes = Buffer.from(password, 'utf8');
  if (pwBytes.length > MAX_PASSWORD_BYTES) throw new Error('GAIA_QUEUE_BCRYPT_PASSWORD');
  if (!Number.isInteger(cost) || cost < MIN_COST || cost > MAX_COST) throw new Error('GAIA_QUEUE_BCRYPT_COST');
  if (!Buffer.isBuffer(salt) || salt.length !== 16) throw new Error('GAIA_QUEUE_BCRYPT_SALT');
  const key = Buffer.concat([pwBytes, Buffer.from([0])]).subarray(0, MAX_PASSWORD_BYTES);
  const init = piTables();
  const P = new Int32Array(init.P);
  const S = new Int32Array(init.S);
  expandKey(P, S, salt, key);
  const rounds = 2 ** cost;
  for (let i = 0; i < rounds; i++) {
    keySchedule(P, S, key);
    keySchedule(P, S, salt);
  }
  const cdata = new Int32Array(MAGIC_WORDS);
  for (let i = 0; i < 64; i++) {
    encipher(P, S, cdata, 0);
    encipher(P, S, cdata, 2);
    encipher(P, S, cdata, 4);
  }
  const digest = Buffer.alloc(24);
  for (let i = 0; i < 6; i++) digest.writeInt32BE(cdata[i], i * 4);
  const costText = String(cost).padStart(2, '0');
  return `${prefix}${costText}$${encodeBase64(salt, 16)}${encodeBase64(digest, 23)}`;
}

function hashPassword(password, { cost = DEFAULT_COST, salt = crypto.randomBytes(16) } = {}) {
  return computeHash(password, cost, salt, '$2a$');
}

function verifyPassword(password, hash) {
  if (typeof password !== 'string' || typeof hash !== 'string' || !BCRYPT_HASH.test(hash)) return false;
  if (Buffer.byteLength(password, 'utf8') > MAX_PASSWORD_BYTES) return false;
  const prefix = hash.slice(0, 4);
  const cost = Number(hash.slice(4, 6));
  const salt = decodeBase64(hash.slice(7, 29), 16);
  const computed = computeHash(password, cost, salt, prefix);
  return crypto.timingSafeEqual(Buffer.from(computed, 'ascii'), Buffer.from(hash, 'ascii'));
}

module.exports = { DEFAULT_COST, BCRYPT_HASH, hashPassword, verifyPassword };
