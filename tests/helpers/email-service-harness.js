'use strict';

// Test APIs and service contracts are injected; importing this helper does no I/O.
function emailServiceBehavior({ describe, it, beforeEach, expect, jest }, contract) {
  const { createHook, event, subject, route, warning, invalidBaseError, logPrefix, rendererName } = contract;
  let mailer;
  let logger;
  function setup(appBaseUrl = 'https://example.com', options = {}) {
    return createHook({ mailer, appBaseUrl, logger, ...options });
  }
  function link(base, token) {
    return `${base}/${route}#token=${encodeURIComponent(token)}`;
  }
  function expectLink(url) {
    expect(mailer.sendEmail).toHaveBeenCalledWith(expect.objectContaining({
      html: expect.stringContaining(`href="${url}"`)
    }));
  }

  beforeEach(() => {
    mailer = { configured: false, sendEmail: jest.fn().mockResolvedValue({ ok: true }) };
    logger = { warn: jest.fn(), error: jest.fn() };
  });

  describe(contract.hookName, () => {
    it('should return queued status synchronously and send email asynchronously', async () => {
      const hook = setup();
      expect(hook.request(event)).toEqual({ status: 'queued' });
      expect(mailer.sendEmail).not.toHaveBeenCalled();
      // Public close() drains owned delivery promises, including rejection handlers.
      // No timer, fake clock, or guessed number of microtask turns is involved.
      await hook.close();
      const url = link('https://example.com', event.token);
      expect(mailer.sendEmail).toHaveBeenCalledWith({
        to: 'user@example.com', subject,
        text: expect.stringContaining(url),
        html: expect.stringContaining(`href="${url}"`)
      });
    });

    it('waits for an in-flight mailer result before delivery completion', async () => {
      let releaseDelivery;
      let notifyStarted;
      const delivery = new Promise(resolve => { releaseDelivery = resolve; });
      const started = new Promise(resolve => { notifyStarted = resolve; });
      mailer.sendEmail.mockImplementation(() => {
        notifyStarted();
        return delivery;
      });
      const hook = setup();
      hook.request(event);
      let completed = false;
      const completion = hook.close().then(() => { completed = true; });
      await started;
      expect(completed).toBe(false);
      releaseDelivery({ ok: false, code: 'DEFERRED_FAILURE' });
      await completion;
      expect(completed).toBe(true);
      expect(logger.error).toHaveBeenCalledWith(`${logPrefix} delivery failed:`, 'DEFERRED_FAILURE');
      expect(logger.error).toHaveBeenCalledWith(`${logPrefix} delivery threw:`, 'Error');
    });

    it.each([
      ['normalizes a base URL with a trailing slash', 'https://example.com/', 'https://example.com', 't1'],
      ['preserves and trims a base URL that includes a path', 'https://example.com/app/', 'https://example.com/app', 'tp'],
      ['preserves arbitrary tenant paths and encodes token delimiters', 'https://tenant-73.example.org/habitats/arbitrary///?ignored=yes#ignored', 'https://tenant-73.example.org/habitats/arbitrary', 'private token&/#?='],
      ['accepts HTTP origins with ports', 'http://localhost:8080/tenant/', 'http://localhost:8080/tenant', 'http-token']
    ])('%s', async (_name, base, normalized, token) => {
      const hook = setup(base);
      hook.request({ ...event, token });
      await hook.close();
      expectLink(link(normalized, token));
    });

    it('uses a relative URL and warns once when the base URL is missing/invalid AND SMTP is not configured', async () => {
      const hook = setup('');
      expect(hook.request(event)).toEqual({ status: 'queued' });
      expect(logger.warn).toHaveBeenCalledWith(warning);
      expect(logger.warn).toHaveBeenCalledTimes(1);
      logger.warn.mockClear();
      hook.request(event);
      await hook.close();
      expectLink(link('', event.token));
      expect(mailer.sendEmail).toHaveBeenCalledTimes(2);
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it.each([
      ['treats a non-http(s) base URL as invalid', 'ftp://example.com', 'tX'],
      ['treats a malformed base URL (throws in URL parsing) as invalid', 'not a url', 'tY'],
      ['treats a non-string base URL as invalid', { tenant: 'arbitrary' }, 'tZ']
    ])('%s', async (_name, base, token) => {
      const hook = setup(base);
      hook.request({ ...event, token });
      await hook.close();
      expectLink(link('', token));
    });

    it.each([
      ['FAILS CLOSED (status:failed, no send) when SMTP is configured but the base URL is missing/invalid', ''],
      ['fails closed for an SMTP-configured non-http(s) base URL', 'ftp://example.com'],
      ['fails closed for an SMTP-configured malformed base URL', 'not a url'],
      ['fails closed for an SMTP-configured non-string base URL', { tenant: 'arbitrary' }]
    ])('%s', async (_name, base) => {
      mailer.configured = true;
      const hook = setup(base);
      expect(hook.request(event)).toEqual({ status: 'failed' });
      await hook.close();
      expect(mailer.sendEmail).not.toHaveBeenCalled();
      expect(logger.error).toHaveBeenCalledWith(invalidBaseError);
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it.each([
      ['should log error if mailer returns not ok', 'resolve', { ok: false, code: 'SOME_ERROR' }, 'failed', 'SOME_ERROR'],
      ['should log error if mailer returns not ok without code', 'resolve', { ok: false }, 'failed', 'UNKNOWN'],
      ['should log error if mailer throws', 'reject', Object.assign(new Error('Send failed'), { code: 'ECONNRESET' }), 'threw', 'ECONNRESET'],
      ['should log error if mailer throws without code', 'reject', {}, 'threw', 'UNKNOWN_ERROR'],
      ['logs an unknown delivery failure for an empty mailer result', 'resolve', undefined, 'failed', 'UNKNOWN']
    ])('%s', async (_name, outcome, value, verb, code) => {
      if (outcome === 'reject') mailer.sendEmail.mockRejectedValue(value);
      else mailer.sendEmail.mockResolvedValue(value);
      const hook = setup();
      hook.request(event);
      await hook.close();
      expect(logger.error).toHaveBeenCalledWith(`${logPrefix} delivery ${verb}:`, code);
      const logs = JSON.stringify([logger.error.mock.calls, logger.warn.mock.calls]);
      expect(logs).not.toContain(event.token);
      expect(logs).not.toContain('user@example.com');
    });

    it(`should support default parameters for logger and ${rendererName}`, async () => {
      const hook = setup('https://example.com', { logger: undefined });
      expect(hook.request(event)).toEqual({ status: 'queued' });
      await hook.close();
      expect(mailer.sendEmail).toHaveBeenCalled();
    });
  });
}

module.exports = { emailServiceBehavior };
