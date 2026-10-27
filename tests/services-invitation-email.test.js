'use strict';

const { renderInvitationEmail, createInvitationEmailDeliveryHook } = require('../lib/services/invitation-email');
const { emailServiceBehavior } = require('./helpers/email-service-harness');

describe('Invitation Email Service', () => {
  describe('renderInvitationEmail', () => {
    it('should render subject, text, and html with escaped values', () => {
      const acceptUrl = 'https://example.com/accept-invite#token=abc';
      const role = 'keeper & admin';
      const expiresAt = '2026-07-18T12:00:00.000Z';
      const result = renderInvitationEmail({ acceptUrl, role, expiresAt });

      expect(result.subject).toBe("You're invited to Gaia Terrarium Tracker");
      expect(result.text).toContain('keeper & admin');
      expect(result.text).toContain(acceptUrl);
      expect(result.text).toContain(new Date(expiresAt).toUTCString());
      expect(result.html).toContain('keeper &amp; admin');
      expect(result.html).toContain('href="https://example.com/accept-invite#token=abc"');
      expect(result.html).toContain('Sat, 18 Jul 2026 12:00:00 GMT');
    });

    it('should handle non-string role/expiry gracefully', () => {
      const result = renderInvitationEmail({ acceptUrl: 'url', role: null, expiresAt: '2026-07-18T12:00:00.000Z' });
      expect(result.html).toContain('<strong></strong>');
    });

    it('escapes HTML metacharacters in invitation links and roles without changing plain text', () => {
      const acceptUrl = 'https://tenant.example/accept-invite#token=<>&"\'';
      const role = '<keeper> & "admin\'';
      const result = renderInvitationEmail({ acceptUrl, role, expiresAt: '2026-07-18T12:00:00.000Z' });
      expect(result.text).toContain(acceptUrl);
      expect(result.text).toContain(role);
      expect(result.html).toContain('href="https://tenant.example/accept-invite#token=&lt;&gt;&amp;&quot;&#39;"');
      expect(result.html).toContain('<strong>&lt;keeper&gt; &amp; &quot;admin&#39;</strong>');
    });
  });

  emailServiceBehavior({ describe, it, beforeEach, expect, jest }, {
    createHook: createInvitationEmailDeliveryHook,
    hookName: 'createInvitationEmailDeliveryHook',
    rendererName: 'renderInvitationEmail',
    event: {
      token: 'token123', recipientEmail: 'user@example.com',
      role: 'keeper', expiresAt: '2026-07-18T12:00:00.000Z'
    },
    subject: "You're invited to Gaia Terrarium Tracker",
    route: 'accept-invite',
    logPrefix: '[invite-mail]',
    warning: '[invite-mail] APP_BASE_URL is not a valid absolute URL; using a relative invite link (dev-safe mode only, email not sent).',
    invalidBaseError: '[invite-mail] APP_BASE_URL must be an absolute http(s) URL to send invitation emails; delivery failed.'
  });
});
