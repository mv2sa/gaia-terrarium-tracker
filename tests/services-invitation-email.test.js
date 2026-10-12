'use strict';

const { renderInvitationEmail, createInvitationEmailDeliveryHook } = require('../lib/services/invitation-email');

describe('Invitation Email Service', () => {
  let mockMailer;
  let mockLogger;

  beforeEach(() => {
    mockMailer = {
      configured: false,
      sendEmail: jest.fn().mockResolvedValue({ ok: true })
    };
    mockLogger = {
      warn: jest.fn(),
      error: jest.fn()
    };
  });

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
      expect(result.html).toContain(escapeHtml(new Date(expiresAt).toUTCString()));
    });

    it('should handle non-string role/expiry gracefully', () => {
      const result = renderInvitationEmail({ acceptUrl: 'url', role: null, expiresAt: '2026-07-18T12:00:00.000Z' });
      expect(result.html).toContain('<strong></strong>');
    });
  });

  describe('createInvitationEmailDeliveryHook', () => {
    it('should return queued status synchronously and send email asynchronously', async () => {
      const hook = createInvitationEmailDeliveryHook({
        mailer: mockMailer,
        appBaseUrl: 'https://example.com',
        logger: mockLogger
      });

      const event = {
        token: 'token123',
        recipientEmail: 'user@example.com',
        role: 'keeper',
        expiresAt: '2026-07-18T12:00:00.000Z'
      };

      const result = hook.request(event);
      expect(result).toEqual({ status: 'queued' });
      expect(mockMailer.sendEmail).not.toHaveBeenCalled();

      // Wait for async send to complete
      await new Promise(resolve => setTimeout(resolve, 10));

      expect(mockMailer.sendEmail).toHaveBeenCalledWith({
        to: 'user@example.com',
        subject: "You're invited to Gaia Terrarium Tracker",
        text: expect.stringContaining('https://example.com/accept-invite#token=token123'),
        html: expect.stringContaining('href="https://example.com/accept-invite#token=token123"')
      });
    });

    it('normalizes a base URL with a trailing slash', async () => {
      const hook = createInvitationEmailDeliveryHook({ mailer: mockMailer, appBaseUrl: 'https://example.com/', logger: mockLogger });
      hook.request({ token: 't1', recipientEmail: 'user@example.com', role: 'keeper', expiresAt: '2026-07-18T12:00:00.000Z' });
      await new Promise(resolve => setTimeout(resolve, 10));
      expect(mockMailer.sendEmail).toHaveBeenCalledWith(expect.objectContaining({
        html: expect.stringContaining('href="https://example.com/accept-invite#token=t1"')
      }));
    });

    it('preserves and trims a base URL that includes a path', async () => {
      const hook = createInvitationEmailDeliveryHook({ mailer: mockMailer, appBaseUrl: 'https://example.com/app/', logger: mockLogger });
      hook.request({ token: 'tp', recipientEmail: 'user@example.com', role: 'keeper', expiresAt: '2026-07-18T12:00:00.000Z' });
      await new Promise(resolve => setTimeout(resolve, 10));
      expect(mockMailer.sendEmail).toHaveBeenCalledWith(expect.objectContaining({
        html: expect.stringContaining('href="https://example.com/app/accept-invite#token=tp"')
      }));
    });

    it('uses a relative URL and warns once when the base URL is missing/invalid AND SMTP is not configured', async () => {
      mockMailer.configured = false;
      const hook = createInvitationEmailDeliveryHook({ mailer: mockMailer, appBaseUrl: '', logger: mockLogger });
      const event = { token: 'token123', recipientEmail: 'user@example.com', role: 'keeper', expiresAt: '2026-07-18T12:00:00.000Z' };

      const result = hook.request(event);
      expect(result).toEqual({ status: 'queued' });
      await new Promise(resolve => setTimeout(resolve, 10));

      expect(mockLogger.warn).toHaveBeenCalledWith(
        '[invite-mail] APP_BASE_URL is not a valid absolute URL; using a relative invite link (dev-safe mode only, email not sent).'
      );
      expect(mockMailer.sendEmail).toHaveBeenCalledWith(expect.objectContaining({
        html: expect.stringContaining('href="/accept-invite#token=token123"')
      }));

      // Warning is emitted at most once per hook instance (closure state).
      mockLogger.warn.mockClear();
      hook.request(event);
      await new Promise(resolve => setTimeout(resolve, 10));
      expect(mockLogger.warn).not.toHaveBeenCalled();
    });

    it('treats a non-http(s) base URL as invalid', async () => {
      mockMailer.configured = false;
      const hook = createInvitationEmailDeliveryHook({ mailer: mockMailer, appBaseUrl: 'ftp://example.com', logger: mockLogger });
      hook.request({ token: 'tX', recipientEmail: 'user@example.com', role: 'keeper', expiresAt: '2026-07-18T12:00:00.000Z' });
      await new Promise(resolve => setTimeout(resolve, 10));
      expect(mockMailer.sendEmail).toHaveBeenCalledWith(expect.objectContaining({
        html: expect.stringContaining('href="/accept-invite#token=tX"')
      }));
    });

    it('treats a malformed base URL (throws in URL parsing) as invalid', async () => {
      mockMailer.configured = false;
      const hook = createInvitationEmailDeliveryHook({ mailer: mockMailer, appBaseUrl: 'not a url', logger: mockLogger });
      hook.request({ token: 'tY', recipientEmail: 'user@example.com', role: 'keeper', expiresAt: '2026-07-18T12:00:00.000Z' });
      await new Promise(resolve => setTimeout(resolve, 10));
      expect(mockMailer.sendEmail).toHaveBeenCalledWith(expect.objectContaining({
        html: expect.stringContaining('href="/accept-invite#token=tY"')
      }));
    });

    it('FAILS CLOSED (status:failed, no send) when SMTP is configured but the base URL is missing/invalid', async () => {
      mockMailer.configured = true;
      const hook = createInvitationEmailDeliveryHook({ mailer: mockMailer, appBaseUrl: '', logger: mockLogger });
      const result = hook.request({ token: 'token123', recipientEmail: 'user@example.com', role: 'keeper', expiresAt: '2026-07-18T12:00:00.000Z' });
      expect(result).toEqual({ status: 'failed' });
      await new Promise(resolve => setTimeout(resolve, 10));
      expect(mockMailer.sendEmail).not.toHaveBeenCalled();
      expect(mockLogger.error).toHaveBeenCalledWith(
        '[invite-mail] APP_BASE_URL must be an absolute http(s) URL to send invitation emails; delivery failed.'
      );
    });

    it('should log error if mailer returns not ok', async () => {
      mockMailer.sendEmail.mockResolvedValue({ ok: false, code: 'SOME_ERROR' });

      const hook = createInvitationEmailDeliveryHook({
        mailer: mockMailer,
        appBaseUrl: 'https://example.com',
        logger: mockLogger
      });

      hook.request({
        token: 'token123',
        recipientEmail: 'user@example.com',
        role: 'keeper',
        expiresAt: '2026-07-18T12:00:00.000Z'
      });

      await new Promise(resolve => setTimeout(resolve, 10));
      expect(mockLogger.error).toHaveBeenCalledWith('[invite-mail] delivery failed:', 'SOME_ERROR');
    });

    it('should log error if mailer returns not ok without code', async () => {
      mockMailer.sendEmail.mockResolvedValue({ ok: false });

      const hook = createInvitationEmailDeliveryHook({
        mailer: mockMailer,
        appBaseUrl: 'https://example.com',
        logger: mockLogger
      });

      hook.request({
        token: 'token123',
        recipientEmail: 'user@example.com',
        role: 'keeper',
        expiresAt: '2026-07-18T12:00:00.000Z'
      });

      await new Promise(resolve => setTimeout(resolve, 10));
      expect(mockLogger.error).toHaveBeenCalledWith('[invite-mail] delivery failed:', 'UNKNOWN');
    });

    it('should log error if mailer throws', async () => {
      mockMailer.sendEmail.mockRejectedValue(Object.assign(new Error('Send failed'), { code: 'ECONNRESET' }));

      const hook = createInvitationEmailDeliveryHook({
        mailer: mockMailer,
        appBaseUrl: 'https://example.com',
        logger: mockLogger
      });

      hook.request({
        token: 'token123',
        recipientEmail: 'user@example.com',
        role: 'keeper',
        expiresAt: '2026-07-18T12:00:00.000Z'
      });

      await new Promise(resolve => setTimeout(resolve, 10));
      expect(mockLogger.error).toHaveBeenCalledWith('[invite-mail] delivery threw:', 'ECONNRESET');
    });

    it('should log error if mailer throws without code', async () => {
      mockMailer.sendEmail.mockRejectedValue({});

      const hook = createInvitationEmailDeliveryHook({
        mailer: mockMailer,
        appBaseUrl: 'https://example.com',
        logger: mockLogger
      });

      hook.request({
        token: 'token123',
        recipientEmail: 'user@example.com',
        role: 'keeper',
        expiresAt: '2026-07-18T12:00:00.000Z'
      });

      await new Promise(resolve => setTimeout(resolve, 10));
      expect(mockLogger.error).toHaveBeenCalledWith('[invite-mail] delivery threw:', 'UNKNOWN_ERROR');
    });

    it('should support default parameters for logger and renderInvitationEmail', async () => {
      const hook = createInvitationEmailDeliveryHook({
        mailer: mockMailer,
        appBaseUrl: 'https://example.com'
      });
      const event = {
        token: 'token123',
        recipientEmail: 'user@example.com',
        role: 'keeper',
        expiresAt: '2026-07-18T12:00:00.000Z'
      };
      const result = hook.request(event);
      expect(result).toEqual({ status: 'queued' });
      await new Promise(resolve => setTimeout(resolve, 10));
      expect(mockMailer.sendEmail).toHaveBeenCalled();
    });
  });
});

function escapeHtml(str) {
  if (typeof str !== 'string') return '';
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
