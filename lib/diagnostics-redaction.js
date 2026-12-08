'use strict';

const path = require('path');

const REDACTION = '[REDACTED]';
const NOTE_REDACTION = '[REDACTED_FEEDBACK_NOTE]';

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function redactKnownValue(text, value, replacement = REDACTION) {
  const source = String(text || '');
  if (!value || typeof value !== 'string') return text;
  const trimmed = value.trim();
  if (!trimmed) return source;
  return source.replace(new RegExp(escapeRegExp(trimmed), 'g'), replacement);
}

function redactPrivatePaths(text, replacements = {}) {
  let out = String(text || '');
  const notesDir = replacements.notesDir && path.resolve(replacements.notesDir);
  const timelapseDir = replacements.timelapseDir && path.resolve(replacements.timelapseDir);
  const timelapseHostDir = replacements.timelapseHostDir && path.resolve(replacements.timelapseHostDir);
  const publicDir = replacements.publicDir && path.resolve(replacements.publicDir);
  out = redactKnownValue(out, notesDir, '<NOTES_DIR>');
  out = redactKnownValue(out, timelapseDir, '<TIMELAPSE_DIR>');
  out = redactKnownValue(out, timelapseHostDir, '<TIMELAPSE_HOST_DIR>');
  out = redactKnownValue(out, publicDir, '<PUBLIC_DIR>');
  out = out.replace(/\/home\/[^/\s]+/g, '/home/<USER>');
  return out;
}

function redactCredentials(text) {
  return String(text || '')
    .replace(/\b(SETUP_TOKEN|APP_PASSWORD|SMTP_PASSWORD|BETTER_AUTH_SECRET|AUTH_SECRET|GEMINI_API_KEY|GOOGLE_API_KEY|OPENAI_API_KEY|OPENROUTER_API_KEY|GITHUB_TOKEN|GITHUB_MODELS_TOKEN|SENTRY_DSN|SENTRY_AUTH_TOKEN)=([^\s]+)/gi, '$1=[REDACTED]')
    .replace(/https:\/\/[^\s/@]+@(?:sentry\.io|[a-z0-9.-]*ingest[a-z0-9.-]*\.sentry\.io)\/[^\s"'<>]+/gi, '[REDACTED_SENTRY_DSN]')
    .replace(/\bsntry[us]_[0-9A-Za-z_.-]{16,}\b/g, REDACTION)
    .replace(/"((?:password|token|secret)[^"]*)"\s*:\s*"[^"]*"/gi, '"$1":"[REDACTED]"')
    .replace(/"((?:api_?key|key)[^"]*)"\s*:\s*"[^"]*"/gi, '"$1":"[REDACTED]"')
    .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, REDACTION)
    .replace(/\b(?:github_pat|ghp|gho|ghu|ghs|ghr)_[0-9A-Za-z_]{20,}\b/g, REDACTION)
    .replace(/\bsk-or-v1-[0-9A-Za-z_-]{20,}\b/g, REDACTION)
    .replace(/([?&](?:key|api_key)=)[^&\s"']+/gi, '$1[REDACTED]')
    .replace(/\b(?:Sentry-)?Bearer\s+[A-Za-z0-9._~+/-]+={0,2}/gi, 'Bearer [REDACTED]')
    .replace(/\b(password|token|secret)\b\s*[:=]\s*([^\s,;]+)/gi, '$1=[REDACTED]')
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, REDACTION);
}

function redactNetworkIdentifiers(text) {
  return String(text || '')
    .replace(/\b(?:(?:10|127)(?:\.\d{1,3}){3}|(?:172\.(?:1[6-9]|2\d|3[0-1])|192\.168|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7]))(?:\.\d{1,3}){2})\b/g, '<PRIVATE_IP>')
    .replace(/\b[a-z0-9-]+\.local\b/gi, '<LOCAL_HOSTNAME>');
}

function redactFeedbackNote(text, feedbackNote) {
  return redactKnownValue(String(text || ''), feedbackNote, NOTE_REDACTION);
}

function redactDiagnosticsLog(text, options = {}) {
  let out = String(text || '');
  out = redactFeedbackNote(out, options.feedbackNote);
  out = redactPrivatePaths(out, options);
  out = redactCredentials(out);
  out = redactNetworkIdentifiers(out);
  return out;
}

function sensorDiagnosticsLabel(status = {}) {
  const state = String(status.state || status.code || '').toLowerCase();
  if (state === 'ok' || status.ok === true) return 'Sensor connectivity status: connected';
  if (state === 'offline' || state === 'pi_offline' || status.ok === false) return 'Sensor connectivity status: offline';
  if (state === 'unconfigured') return 'Sensor connectivity status: not configured';
  return 'Sensor connectivity status: unknown';
}

module.exports = {
  REDACTION,
  NOTE_REDACTION,
  escapeRegExp,
  redactKnownValue,
  redactPrivatePaths,
  redactCredentials,
  redactNetworkIdentifiers,
  redactFeedbackNote,
  redactDiagnosticsLog,
  sensorDiagnosticsLabel
};
