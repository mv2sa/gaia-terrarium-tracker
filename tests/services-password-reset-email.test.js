'use strict';

const { renderPasswordResetEmail, createPasswordResetEmailHook } = require('../lib/services/password-reset-email');

describe('Password Reset Email Service', () => {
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

  describe('renderPasswordResetEmail', () => {
    it('should render subject, text, and html with escaped values', () => {
      const resetUrl = 'https://example.com/reset-password#token=abc';

      const result = renderPasswordResetEmail({ resetUrl });

      expect(result.subject).toBe("Reset your Gaia Terrarium Tracker password");
      expect(result.text).toContain(resetUrl);
      expect(result.text).toContain('If you did not request this reset');

      expect(result.html).toContain('href="https://example.com/reset-password#token=abc"');
      expect(result.html).toContain('If you did not request this reset');
    });

    it('should handle non-string resetUrl gracefully', () => {
      const result = renderPasswordResetEmail({ resetUrl: null });
      expect(result.html).toContain('href=""');
    });
  });

  describe('createPasswordResetEmailHook', () => {
    it('should return queued status synchronously and send email asynchronously', async () => {
      const hook = createPasswordResetEmailHook({
        mailer: mockMailer,
        appBaseUrl: 'https://example.com',
        logger: mockLogger
      });

      const event = {
        token: 'token123',
        email: 'user@example.com'
      };

      const result = hook.request(event);
      expect(result).toEqual({ status: 'queued' });
      expect(mockMailer.sendEmail).not.toHaveBeenCalled();

      // Wait for async send to complete
      await new Promise(resolve => setTimeout(resolve, 10));

      expect(mockMailer.sendEmail).toHaveBeenCalledWith({
        to: 'user@example.com',
        subject: "Reset your Gaia Terrarium Tracker password",
        text: expect.stringContaining('https://example.com/reset-password#token=token123'),
        html: expect.stringContaining('href="https://example.com/reset-password#token=token123"')
      });
    });

    it('normalizes a base URL with a trailing slash', async () => {
      const hook = createPasswordResetEmailHook({ mailer: mockMailer, appBaseUrl: 'https://example.com/', logger: mockLogger });
      hook.request({ token: 't1', email: 'user@example.com' });
      await new Promise(resolve => setTimeout(resolve, 10));
      expect(mockMailer.sendEmail).toHaveBeenCalledWith(expect.objectContaining({
        html: expect.stringContaining('href="https://example.com/reset-password#token=t1"')
      }));
    });

    it('preserves and trims a base URL that includes a path', async () => {
      const hook = createPasswordResetEmailHook({ mailer: mockMailer, appBaseUrl: 'https://example.com/app/', logger: mockLogger });
      hook.request({ token: 'tp', email: 'user@example.com' });
      await new Promise(resolve => setTimeout(resolve, 10));
      expect(mockMailer.sendEmail).toHaveBeenCalledWith(expect.objectContaining({
        html: expect.stringContaining('href="https://example.com/app/reset-password#token=tp"')
      }));
    });

    it('uses a relative URL and warns once when the base URL is missing/invalid AND SMTP is not configured', async () => {
      mockMailer.configured = false;
      const hook = createPasswordResetEmailHook({ mailer: mockMailer, appBaseUrl: '', logger: mockLogger });
      const event = { token: 'token123', email: 'user@example.com' };

      const result = hook.request(event);
      expect(result).toEqual({ status: 'queued' });
      await new Promise(resolve => setTimeout(resolve, 10));

      expect(mockLogger.warn).toHaveBeenCalledWith(
        '[reset-mail] APP_BASE_URL is not a valid absolute URL; using a relative reset link (dev-safe mode only, email not sent).'
      );
      expect(mockMailer.sendEmail).toHaveBeenCalledWith(expect.objectContaining({
        html: expect.stringContaining('href="/reset-password#token=token123"')
      }));

      // Warning is emitted at most once per hook instance (closure state).
      mockLogger.warn.mockClear();
      hook.request(event);
      await new Promise(resolve => setTimeout(resolve, 10));
      expect(mockLogger.warn).not.toHaveBeenCalled();
    });

    it('treats a non-http(s) base URL as invalid', async () => {
      mockMailer.configured = false;
      const hook = createPasswordResetEmailHook({ mailer: mockMailer, appBaseUrl: 'ftp://example.com', logger: mockLogger });
      hook.request({ token: 'tX', email: 'user@example.com' });
      await new Promise(resolve => setTimeout(resolve, 10));
      expect(mockMailer.sendEmail).toHaveBeenCalledWith(expect.objectContaining({
        html: expect.stringContaining('href="/reset-password#token=tX"')
      }));
    });

    it('treats a malformed base URL (throws in URL parsing) as invalid', async () => {
      mockMailer.configured = false;
      const hook = createPasswordResetEmailHook({ mailer: mockMailer, appBaseUrl: 'not a url', logger: mockLogger });
      hook.request({ token: 'tY', email: 'user@example.com' });
      await new Promise(resolve => setTimeout(resolve, 10));
      expect(mockMailer.sendEmail).toHaveBeenCalledWith(expect.objectContaining({
        html: expect.stringContaining('href="/reset-password#token=tY"')
      }));
    });

    it('FAILS CLOSED (status:failed, no send) when SMTP is configured but the base URL is missing/invalid', async () => {
      mockMailer.configured = true;
      const hook = createPasswordResetEmailHook({ mailer: mockMailer, appBaseUrl: '', logger: mockLogger });
      const result = hook.request({ token: 'token123', email: 'user@example.com' });
      expect(result).toEqual({ status: 'failed' });
      await new Promise(resolve => setTimeout(resolve, 10));
      expect(mockMailer.sendEmail).not.toHaveBeenCalled();
      expect(mockLogger.error).toHaveBeenCalledWith(
        '[reset-mail] APP_BASE_URL must be an absolute http(s) URL to send password reset emails; delivery failed.'
      );
    });

    it('should log error if mailer returns not ok', async () => {
      mockMailer.sendEmail.mockResolvedValue({ ok: false, code: 'SOME_ERROR' });

      const hook = createPasswordResetEmailHook({
        mailer: mockMailer,
        appBaseUrl: 'https://example.com',
        logger: mockLogger
      });

      hook.request({
        token: 'token123',
        email: 'user@example.com'
      });

      await new Promise(resolve => setTimeout(resolve, 10));
      expect(mockLogger.error).toHaveBeenCalledWith('[reset-mail] delivery failed:', 'SOME_ERROR');
    });

    it('should log error if mailer returns not ok without code', async () => {
      mockMailer.sendEmail.mockResolvedValue({ ok: false });

      const hook = createPasswordResetEmailHook({
        mailer: mockMailer,
        appBaseUrl: 'https://example.com',
        logger: mockLogger
      });

      hook.request({
        token: 'token123',
        email: 'user@example.com'
      });

      await new Promise(resolve => setTimeout(resolve, 10));
      expect(mockLogger.error).toHaveBeenCalledWith('[reset-mail] delivery failed:', 'UNKNOWN');
    });

    it('should log error if mailer throws', async () => {
      mockMailer.sendEmail.mockRejectedValue(Object.assign(new Error('Send failed'), { code: 'ECONNRESET' }));

      const hook = createPasswordResetEmailHook({
        mailer: mockMailer,
        appBaseUrl: 'https://example.com',
        logger: mockLogger
      });

      hook.request({
        token: 'token123',
        email: 'user@example.com'
      });

      await new Promise(resolve => setTimeout(resolve, 10));
      expect(mockLogger.error).toHaveBeenCalledWith('[reset-mail] delivery threw:', 'ECONNRESET');
    });

    it('should log error if mailer throws without code', async () => {
      mockMailer.sendEmail.mockRejectedValue({});

      const hook = createPasswordResetEmailHook({
        mailer: mockMailer,
        appBaseUrl: 'https://example.com',
        logger: mockLogger
      });

      hook.request({
        token: 'token123',
        email: 'user@example.com'
      });

      await new Promise(resolve => setTimeout(resolve, 10));
      expect(mockLogger.error).toHaveBeenCalledWith('[reset-mail] delivery threw:', 'UNKNOWN_ERROR');
    });

    it('should support default parameters for logger and renderPasswordResetEmail', async () => {
      const hook = createPasswordResetEmailHook({
        mailer: mockMailer,
        appBaseUrl: 'https://example.com'
      });
      const event = {
        token: 'token123',
        email: 'user@example.com'
      };
      const result = hook.request(event);
      expect(result).toEqual({ status: 'queued' });
      await new Promise(resolve => setTimeout(resolve, 10));
      expect(mockMailer.sendEmail).toHaveBeenCalled();
    });
  });
});
