'use strict';

const EMAIL_PATTERN = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const PHONE_PATTERN = /(?:\+?\d{1,3}[-. ]?)?(?:\(\d{3}\)|\d{3})[-. ]?\d{3}[-. ]?\d{4}\b/g;
const IP_PATTERN = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;
const LOCALHOST_PATTERN = /\b(?:localhost|127\.0\.0\.1|0\.0\.0\.0|::1|[a-z0-9-]+\.local)\b/gi;
const BEARER_PATTERN = /Bearer\s+[A-Za-z0-9._~+/-]+=*/gi;
const API_KEY_PATTERN = /\b(?:AIza[0-9A-Za-z-_]{20,}|(?:ghp|gho|ghu|ghs|ghr|github_pat)_[0-9A-Za-z_]{20,}|sk-(?:(?:or-v1|proj|svcacct)-)?[0-9A-Za-z_-]{20,}|[0-9a-fA-F]{32,64})\b/g;
const ENV_SECRET_PATTERN = /\b(SETUP_TOKEN|APP_PASSWORD|SMTP_PASSWORD|BETTER_AUTH_SECRET|AUTH_SECRET|GEMINI_API_KEY|GOOGLE_API_KEY|OPENAI_API_KEY|OPENROUTER_API_KEY|GITHUB_TOKEN|GITHUB_MODELS_TOKEN)\s*=\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s;]+)/gi;
const QUERY_SECRET_PATTERN = /([?&](?:key|api_key|token|auth)=)[^&\s"']+/gi;
const HEADER_SECRET_PATTERN = /\b(password|passcode|pass|pw|pin|token|secret|api_?key)\s*([:=])\s*([^\s,;]+)/gi;
const UNIX_PATH_PATTERN = /(?:^|[\s"'`=:(])(\/(?!\/)[A-Za-z0-9_.-][^\s"'`()<>]*)/g;
const HOME_PATH_PATTERN = /(?:^|[\s"'`=:(])(~\/[^\s"'`()<>]+)/g;
const WIN_PATH_PATTERN = /(?:^|[\s"'`=:])([A-Za-z]:\\[^\s"'`]*|[A-Za-z]:\/[^\s"'`]*)/g;
const ANCESTOR_PATH_PATTERN = /(?:^|[\s"'`=:=(])((?:\.\.[/\\])+[^\s"'`)]*)/g;
const UNC_PATH_PATTERN = /(?:^|[\s"'`=:(])(\\\\[A-Za-z0-9._-]+\\[^\s"'`<>]+)/g;
const RELATIVE_PATH_PATTERN = /(?:^|[\s"'`=:(])(\.[/\\][A-Za-z0-9_.-][^\s"'`()<>]*)/g;
const IMAGE_URL_PATTERN = /\bhttps?:\/\/[^\s"'`]+\.(?:png|jpg|jpeg|webp|gif|svg)(?:\?[^\s"'`]*)?\b/gi;
const URL_PATTERN = /\b(?:https?|file):\/\/[^\s"'`]+/gi;
const DATA_IMAGE_PATTERN = /data:image\/[a-zA-Z0-9.+]+;base64,[A-Za-z0-9+/=]+/gi;

const SENSITIVE_OR_TECHNICAL_KEY = /(?:^|[_-])(photos?|images?|camera_frame|passwords?|secrets?|tokens?|api[_-]?keys?|author_?ids?|account_?ids?)(?:$|[_-])/i;
const PRIVATE_KEYS = new Set(['auth', 'authorization', 'cookie', 'cookies', 'session', 'session_id',
  'user_id', 'actor_id', 'author_id', 'account_id', 'created_by', 'private_path', 'path', 'file',
  'filename', 'directory', 'url', 'uri', 'endpoint', 'hostname', 'ip_address', '__proto__', 'constructor', 'prototype']);
const normalizedKey = key => key.replace(/([a-z\d])([A-Z])/g, '$1_$2').toLowerCase();

const NOTE_KEYS = new Set([
  'note',
  'notes',
  'resident_notes',
  'keeper_notes',
  'user_note',
  'caretaker_note',
  'caretaker_notes',
  'comment',
  'comments'
]);

function redactText(text) {
  if (typeof text !== 'string') return '';
  return text
    .replace(EMAIL_PATTERN, '[redacted-email]')
    .replace(PHONE_PATTERN, '[redacted-phone]')
    .replace(BEARER_PATTERN, 'Bearer [redacted]')
    .replace(ENV_SECRET_PATTERN, '$1=[redacted-key]')
    .replace(QUERY_SECRET_PATTERN, '$1[redacted-key]')
    .replace(HEADER_SECRET_PATTERN, '$1$2 [redacted-key]')
    .replace(API_KEY_PATTERN, '[redacted-key]')
    .replace(LOCALHOST_PATTERN, '[redacted-ip]')
    .replace(IP_PATTERN, '[redacted-ip]')
    .replace(DATA_IMAGE_PATTERN, '[redacted-image]')
    .replace(IMAGE_URL_PATTERN, '[redacted-url]')
    .replace(URL_PATTERN, '[redacted-url]')
    .replace(HOME_PATH_PATTERN, (match, p1) => match.replace(p1, '[redacted-path]'))
    .replace(UNIX_PATH_PATTERN, (match, p1) => match.replace(p1, '[redacted-path]'))
    .replace(WIN_PATH_PATTERN, (match, p1) => match.replace(p1, '[redacted-path]'))
    .replace(ANCESTOR_PATH_PATTERN, (match, p1) => match.replace(p1, '[redacted-path]'))
    .replace(UNC_PATH_PATTERN, (match, p1) => match.replace(p1, '[redacted-path]'))
    .replace(RELATIVE_PATH_PATTERN, (match, p1) => match.replace(p1, '[redacted-path]'));
}

function redactObject(val, seen = new WeakSet()) {
  if (typeof val === 'string') {
    return redactText(val);
  }
  if (typeof val === 'number' || typeof val === 'boolean' || val === null || val === undefined) {
    return val;
  }
  if (Array.isArray(val)) {
    if (seen.has(val)) return [];
    seen.add(val);
    const out = val.map(item => redactObject(item, seen));
    seen.delete(val);
    return out;
  }
  if (typeof val === 'object') {
    if (seen.has(val)) return {};
    seen.add(val);
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      if (SENSITIVE_OR_TECHNICAL_KEY.test(normalizedKey(k)) || PRIVATE_KEYS.has(normalizedKey(k))) {
        continue;
      }
      const cleanKey = redactText(k);
      out[cleanKey] = redactObject(v, seen);
    }
    seen.delete(val);
    return out;
  }
  return val;
}

function stripNoteFields(record, seen = new WeakSet()) {
  if (!record || typeof record !== 'object') return record;
  if (seen.has(record)) return null;
  seen.add(record);
  try {
    if (Array.isArray(record)) return record.map(item => stripNoteFields(item, seen));
    const out = {};
    for (const [key, value] of Object.entries(record)) {
      if (NOTE_KEYS.has(normalizedKey(key)) || PRIVATE_KEYS.has(normalizedKey(key))) continue;
      out[key] = stripNoteFields(value, seen);
    }
    return out;
  } finally {
    seen.delete(record);
  }
}

module.exports = {
  redactText,
  redactObject,
  stripNoteFields
};
