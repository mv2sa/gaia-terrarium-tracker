'use strict';

const {
  REQUIRED_SMTP_FIELDS,
  OPTIONAL_SMTP_FIELDS,
  readSmtpConfig,
  smtpMissingFields,
  smtpConfigured,
  smtpValidationCheck,
  isEmailLike,
  userRecoveryEmail,
  usersNeedingSmtpEmailBackfill
} = require('../lib/smtp-config');

describe('smtp-config', () => {
  const completeEnv = {
    SMTP_HOST: 'smtp.example.test',
    SMTP_PORT: '587',
    SMTP_FROM: 'terrarium@example.test',
    SMTP_USER: 'mailer',
    SMTP_PASSWORD: 'secret',
    SMTP_SECURE: 'true'
  };

  function withClearedSmtpEnv(fn) {
    const keys = ['SMTP_HOST', 'SMTP_PORT', 'SMTP_FROM', 'SMTP_USER', 'SMTP_PASSWORD', 'SMTP_SECURE'];
    const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
    keys.forEach(key => { delete process.env[key]; });
    try {
      return fn();
    } finally {
      keys.forEach(key => {
        if (previous[key] === undefined) delete process.env[key];
        else process.env[key] = previous[key];
      });
    }
  }

  test('reads SMTP config from environment-like input', () => {
    expect(REQUIRED_SMTP_FIELDS).toEqual(['SMTP_HOST', 'SMTP_PORT', 'SMTP_FROM']);
    expect(OPTIONAL_SMTP_FIELDS).toContain('SMTP_PASSWORD');
    expect(readSmtpConfig(completeEnv)).toEqual({
      host: 'smtp.example.test',
      port: '587',
      user: 'mailer',
      passwordConfigured: true,
      from: 'terrarium@example.test',
      secure: true
    });
    expect(readSmtpConfig({ SMTP_SECURE: 'false' }).secure).toBe(false);
    expect(readSmtpConfig({})).toMatchObject({
      host: '',
      port: '',
      user: '',
      passwordConfigured: false,
      from: '',
      secure: false
    });
    withClearedSmtpEnv(() => {
      expect(readSmtpConfig()).toMatchObject({ host: '', passwordConfigured: false });
    });
  });

  test('reports missing required fields and configured status', () => {
    expect(smtpMissingFields({})).toEqual(['SMTP_HOST', 'SMTP_PORT', 'SMTP_FROM']);
    expect(smtpMissingFields({ SMTP_HOST: 'smtp', SMTP_PORT: '587', SMTP_FROM: 'a@example.test' })).toEqual([]);
    expect(smtpConfigured({})).toBe(false);
    expect(smtpConfigured(completeEnv)).toBe(true);
    withClearedSmtpEnv(() => {
      expect(smtpMissingFields()).toEqual(['SMTP_HOST', 'SMTP_PORT', 'SMTP_FROM']);
      expect(smtpConfigured()).toBe(false);
    });
  });

  test('builds setup validation check states for SMTP recovery', () => {
    expect(smtpValidationCheck({})).toMatchObject({
      id: 'smtp-email-recovery',
      status: 'not_configured',
      severity: 'info'
    });
    expect(smtpValidationCheck({ SMTP_HOST: 'smtp.example.test' })).toMatchObject({
      status: 'partial',
      severity: 'warning',
      missing: ['SMTP_PORT', 'SMTP_FROM']
    });
    expect(smtpValidationCheck(completeEnv)).toMatchObject({
      status: 'configured',
      severity: 'ok',
      missing: []
    });
    withClearedSmtpEnv(() => {
      expect(smtpValidationCheck()).toMatchObject({ status: 'not_configured' });
    });
  });

  test('detects recovery emails from email field or username', () => {
    expect(isEmailLike('keeper@example.test')).toBe(true);
    expect(isEmailLike('not-email')).toBe(false);
    expect(userRecoveryEmail({ email: 'Keeper@Example.Test' })).toBe('keeper@example.test');
    expect(userRecoveryEmail({ username: 'Admin@Example.Test' })).toBe('admin@example.test');
    expect(userRecoveryEmail({ username: 'admin' })).toBeNull();
    expect(userRecoveryEmail()).toBeNull();
    expect(userRecoveryEmail(null)).toBeNull();
  });

  test('lists existing users that need email backfill only when SMTP is configured', () => {
    const users = [
      { id: 'u1', username: 'admin' },
      { id: 'u2', username: 'keeper@example.test' },
      { id: 'u3', username: 'other', email: 'other@example.test' }
    ];
    expect(usersNeedingSmtpEmailBackfill(users, {})).toEqual([]);
    expect(usersNeedingSmtpEmailBackfill(users, completeEnv)).toEqual([{ id: 'u1', username: 'admin' }]);
    expect(usersNeedingSmtpEmailBackfill(null, completeEnv)).toEqual([]);
    withClearedSmtpEnv(() => {
      expect(usersNeedingSmtpEmailBackfill()).toEqual([]);
    });
  });
});
