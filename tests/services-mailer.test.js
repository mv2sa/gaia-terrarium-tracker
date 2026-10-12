'use strict';

const { createMailer } = require('../lib/services/mailer');

function fullSmtpEnv(overrides = {}) {
  return {
    SMTP_HOST: 'smtp.example.com',
    SMTP_PORT: '465',
    SMTP_FROM: 'Sender <sender@example.com>',
    SMTP_USER: 'user',
    SMTP_PASSWORD: 'secret_pass',
    SMTP_SECURE: 'true',
    ...overrides
  };
}

describe('Mailer Service', () => {
  let mockLogger;

  beforeEach(() => {
    mockLogger = { info: jest.fn(), error: jest.fn() };
  });

  it('configures a real SMTP transport (implicit TLS) when SMTP_HOST/PORT/FROM are all set', async () => {
    const mockTransport = { sendMail: jest.fn().mockResolvedValue({ messageId: '123' }) };
    const createTransport = jest.fn().mockReturnValue(mockTransport);

    const mailer = createMailer({ env: fullSmtpEnv(), createTransport, logger: mockLogger });

    expect(mailer.configured).toBe(true);
    expect(createTransport).toHaveBeenCalledWith({
      host: 'smtp.example.com',
      port: 465,
      secure: true,
      requireTLS: false, // implicit TLS already encrypts, so no STARTTLS upgrade forced
      auth: { user: 'user', pass: 'secret_pass' }
    });

    const result = await mailer.sendEmail({ to: 'r@example.com', subject: 'Sub', text: 'T', html: '<p>H</p>' });
    expect(result).toEqual({ ok: true, configured: true });
    expect(mockTransport.sendMail).toHaveBeenCalledWith({
      from: 'Sender <sender@example.com>', to: 'r@example.com', subject: 'Sub', text: 'T', html: '<p>H</p>'
    });
    expect(mockLogger.info).not.toHaveBeenCalled();
  });

  it('requires STARTTLS when authenticating over a non-implicit-TLS connection', async () => {
    const createTransport = jest.fn().mockReturnValue({ sendMail: jest.fn() });
    createMailer({ env: fullSmtpEnv({ SMTP_PORT: '587', SMTP_SECURE: 'false' }), createTransport });
    expect(createTransport).toHaveBeenCalledWith(expect.objectContaining({
      port: 587, secure: false, requireTLS: true, auth: { user: 'user', pass: 'secret_pass' }
    }));
  });

  it('omits auth and does not force STARTTLS when SMTP_USER is not set', async () => {
    const createTransport = jest.fn().mockReturnValue({ sendMail: jest.fn() });
    createMailer({ env: fullSmtpEnv({ SMTP_USER: '', SMTP_PASSWORD: '', SMTP_SECURE: 'false', SMTP_PORT: '2525' }), createTransport });
    expect(createTransport).toHaveBeenCalledWith({
      host: 'smtp.example.com', port: 2525, secure: false, requireTLS: false, auth: undefined
    });
  });

  it('uses the dev-safe jsonTransport when SMTP is only partially configured (no FROM/PORT)', async () => {
    const mockTransport = { sendMail: jest.fn().mockResolvedValue({}) };
    const createTransport = jest.fn().mockReturnValue(mockTransport);
    const mailer = createMailer({ env: { SMTP_HOST: 'smtp.example.com' }, createTransport, logger: mockLogger });
    expect(mailer.configured).toBe(false);
    expect(createTransport).toHaveBeenCalledWith({ jsonTransport: true });
  });

  it('uses the dev-safe transport with no SMTP config and logs a local-render line (to+subject only)', async () => {
    const mockTransport = { sendMail: jest.fn().mockResolvedValue({}) };
    const createTransport = jest.fn().mockReturnValue(mockTransport);
    const mailer = createMailer({ env: {}, createTransport, logger: mockLogger });

    expect(mailer.configured).toBe(false);
    expect(createTransport).toHaveBeenCalledWith({ jsonTransport: true });

    const result = await mailer.sendEmail({ to: 'r@example.com', subject: 'Sub', text: 'body-text', html: '<p>body-html</p>' });
    expect(result).toEqual({ ok: true, configured: false });
    expect(mockLogger.info).toHaveBeenCalledWith('[mailer] Email rendered locally (not sent): to=r@example.com, subject=Sub');
    // Default from is used when SMTP_FROM is absent.
    expect(mockTransport.sendMail).toHaveBeenCalledWith(expect.objectContaining({ from: 'Gaia Terrarium Tracker <no-reply@localhost>' }));
    // Body is never logged.
    const logged = [...mockLogger.info.mock.calls, ...mockLogger.error.mock.calls].flat().join(' ');
    expect(logged).not.toContain('body-text');
    expect(logged).not.toContain('body-html');
  });

  it('returns MAIL_INVALID_INPUT for missing/empty to or subject', async () => {
    const mailer = createMailer({ env: {}, createTransport: () => ({ sendMail: jest.fn() }), logger: mockLogger });
    expect(await mailer.sendEmail({ to: '', subject: 'S' })).toEqual({ ok: false, code: 'MAIL_INVALID_INPUT' });
    expect(await mailer.sendEmail({ to: 'a@b.com', subject: '   ' })).toEqual({ ok: false, code: 'MAIL_INVALID_INPUT' });
    expect(await mailer.sendEmail({ to: null, subject: 'S' })).toEqual({ ok: false, code: 'MAIL_INVALID_INPUT' });
  });

  it('rejects CR/LF in the recipient or subject (header-injection guard)', async () => {
    const sendMail = jest.fn();
    const mailer = createMailer({ env: {}, createTransport: () => ({ sendMail }), logger: mockLogger });
    expect(await mailer.sendEmail({ to: 'a@b.com\r\nBcc: evil@x.com', subject: 'S' })).toEqual({ ok: false, code: 'MAIL_INVALID_INPUT' });
    expect(await mailer.sendEmail({ to: 'a@b.com', subject: 'S\nX-Injected: 1' })).toEqual({ ok: false, code: 'MAIL_INVALID_INPUT' });
    expect(sendMail).not.toHaveBeenCalled();
  });

  it('handles send failures with a sanitized code label and never logs the password or body', async () => {
    const sendMail = jest.fn().mockRejectedValue(Object.assign(new Error('Connection failed'), { code: 'ECONNREFUSED' }));
    const mailer = createMailer({ env: fullSmtpEnv(), createTransport: () => ({ sendMail }), logger: mockLogger });
    const result = await mailer.sendEmail({ to: 'r@example.com', subject: 'Sub', text: 'body-text', html: '<p>body-html</p>' });
    expect(result).toEqual({ ok: false, code: 'MAIL_SEND_FAILED' });
    expect(mockLogger.error).toHaveBeenCalledWith('[mailer] sendEmail failed: ECONNREFUSED');
    const logged = [...mockLogger.info.mock.calls, ...mockLogger.error.mock.calls].flat().join(' ');
    expect(logged).not.toContain('secret_pass');
    expect(logged).not.toContain('body-text');
    expect(logged).not.toContain('body-html');
  });

  it('falls back to the error name when there is no code', async () => {
    const sendMail = jest.fn().mockRejectedValue(new TypeError('boom'));
    const mailer = createMailer({ env: fullSmtpEnv(), createTransport: () => ({ sendMail }), logger: mockLogger });
    expect(await mailer.sendEmail({ to: 'r@example.com', subject: 'S' })).toEqual({ ok: false, code: 'MAIL_SEND_FAILED' });
    expect(mockLogger.error).toHaveBeenCalledWith('[mailer] sendEmail failed: TypeError');
  });

  it('falls back to UNKNOWN_ERROR when the thrown value has neither code nor name', async () => {
    const sendMail = jest.fn().mockRejectedValue({});
    const mailer = createMailer({ env: fullSmtpEnv(), createTransport: () => ({ sendMail }), logger: mockLogger });
    expect(await mailer.sendEmail({ to: 'r@example.com', subject: 'S' })).toEqual({ ok: false, code: 'MAIL_SEND_FAILED' });
    expect(mockLogger.error).toHaveBeenCalledWith('[mailer] sendEmail failed: UNKNOWN_ERROR');
  });

  it('falls back to port 587 when SMTP_PORT is non-numeric', async () => {
    const createTransport = jest.fn().mockReturnValue({ sendMail: jest.fn() });
    createMailer({ env: fullSmtpEnv({ SMTP_PORT: 'not-a-port', SMTP_USER: '', SMTP_SECURE: 'false' }), createTransport });
    expect(createTransport).toHaveBeenCalledWith(expect.objectContaining({ port: 587 }));
  });

  it('uses an empty password when SMTP_USER is set but SMTP_PASSWORD is empty', () => {
    const createTransport = jest.fn().mockReturnValue({ sendMail: jest.fn() });
    createMailer({ env: fullSmtpEnv({ SMTP_PASSWORD: '' }), createTransport });
    expect(createTransport).toHaveBeenCalledWith(expect.objectContaining({ auth: { user: 'user', pass: '' } }));
  });

  it('constructs with no arguments (defaults)', () => {
    const mailer = createMailer();
    expect(mailer).toHaveProperty('sendEmail');
    expect(mailer).toHaveProperty('configured');
  });
});
