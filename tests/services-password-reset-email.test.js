'use strict';

const { renderPasswordResetEmail, createPasswordResetEmailHook } = require('../lib/services/password-reset-email');
const { emailServiceBehavior } = require('./helpers/email-service-harness');

describe('Password Reset Email Service', () => {
  describe('renderPasswordResetEmail', () => {
    it('should render subject, text, and html with escaped values', () => {
      const resetUrl = 'https://example.com/reset-password#token=abc';
      const result = renderPasswordResetEmail({ resetUrl });

      expect(result.subject).toBe('Reset your Gaia Terrarium Tracker password');
      expect(result.text).toContain(resetUrl);
      expect(result.text).toContain('If you did not request this reset');
      expect(result.html).toContain('href="https://example.com/reset-password#token=abc"');
      expect(result.html).toContain('If you did not request this reset');
    });

    it('should handle non-string resetUrl gracefully', () => {
      const result = renderPasswordResetEmail({ resetUrl: null });
      expect(result.html).toContain('href=""');
    });

    it('escapes HTML metacharacters in reset links without changing plain text', () => {
      const resetUrl = 'https://tenant.example/reset-password#token=<>&"\'';
      const result = renderPasswordResetEmail({ resetUrl });
      expect(result.text).toContain(resetUrl);
      expect(result.html).toContain('href="https://tenant.example/reset-password#token=&lt;&gt;&amp;&quot;&#39;"');
    });
  });

  emailServiceBehavior({ describe, it, beforeEach, expect, jest }, {
    createHook: createPasswordResetEmailHook,
    hookName: 'createPasswordResetEmailHook',
    rendererName: 'renderPasswordResetEmail',
    event: { token: 'token123', email: 'user@example.com' },
    subject: 'Reset your Gaia Terrarium Tracker password',
    route: 'reset-password',
    logPrefix: '[reset-mail]',
    warning: '[reset-mail] APP_BASE_URL is not a valid absolute URL; using a relative reset link (dev-safe mode only, email not sent).',
    invalidBaseError: '[reset-mail] APP_BASE_URL must be an absolute http(s) URL to send password reset emails; delivery failed.'
  });
});
