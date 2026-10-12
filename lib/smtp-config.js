'use strict';

const REQUIRED_SMTP_FIELDS = ['SMTP_HOST', 'SMTP_PORT', 'SMTP_FROM'];
const OPTIONAL_SMTP_FIELDS = ['SMTP_USER', 'SMTP_PASSWORD', 'SMTP_SECURE'];

function readSmtpConfig(env = process.env) {
  return {
    host: String(env.SMTP_HOST || '').trim(),
    port: String(env.SMTP_PORT || '').trim(),
    user: String(env.SMTP_USER || '').trim(),
    passwordConfigured: !!String(env.SMTP_PASSWORD || '').trim(),
    from: String(env.SMTP_FROM || '').trim(),
    secure: String(env.SMTP_SECURE || '').trim().toLowerCase() === 'true'
  };
}

function smtpMissingFields(env = process.env) {
  return REQUIRED_SMTP_FIELDS.filter(field => !String(env[field] || '').trim());
}

function smtpConfigured(env = process.env) {
  return smtpMissingFields(env).length === 0;
}

function smtpValidationCheck(env = process.env) {
  const missing = smtpMissingFields(env);
  if (!Object.values(readSmtpConfig(env)).some(Boolean)) {
    return {
      id: 'smtp-email-recovery',
      label: 'Email recovery SMTP',
      status: 'not_configured',
      severity: 'info',
      summary: 'SMTP email recovery is not configured. Set SMTP_HOST, SMTP_PORT, and SMTP_FROM in the app environment to enable it; setup-token recovery remains available.',
      missing
    };
  }
  if (missing.length) {
    return {
      id: 'smtp-email-recovery',
      label: 'Email recovery SMTP',
      status: 'partial',
      severity: 'warning',
      summary: `SMTP email recovery is missing required field(s): ${missing.join(', ')}. Update .env or the Docker environment, then restart the app and retest.`,
      missing
    };
  }
  return {
    id: 'smtp-email-recovery',
    label: 'Email recovery SMTP',
    status: 'configured',
    severity: 'ok',
    summary: 'SMTP email recovery settings are present; send a test email before relying on recovery.',
    missing: []
  };
}

function isEmailLike(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value || '').trim());
}

function userRecoveryEmail(user = {}) {
  const source = user || {};
  if (isEmailLike(source.email)) return String(source.email).trim().toLowerCase();
  if (isEmailLike(source.username)) return String(source.username).trim().toLowerCase();
  return null;
}

function usersNeedingSmtpEmailBackfill(users = [], env = process.env) {
  if (!smtpConfigured(env)) return [];
  return (Array.isArray(users) ? users : []).filter(user => !userRecoveryEmail(user));
}

module.exports = {
  REQUIRED_SMTP_FIELDS,
  OPTIONAL_SMTP_FIELDS,
  readSmtpConfig,
  smtpMissingFields,
  smtpConfigured,
  smtpValidationCheck,
  isEmailLike,
  userRecoveryEmail,
  usersNeedingSmtpEmailBackfill
};
