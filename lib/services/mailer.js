'use strict';

const { readSmtpConfig, smtpConfigured } = require('../smtp-config');
const { createAuthRuntimeOwnership } = require('../auth-v2/runtime-ownership');

// Injectable transactional mailer. Uses the canonical SMTP_* contract (lib/smtp-config.js:
// SMTP_HOST/SMTP_PORT/SMTP_FROM required, SMTP_USER/SMTP_PASSWORD/SMTP_SECURE optional). When SMTP
// is not fully configured, a dev-safe nodemailer jsonTransport is used: messages are serialized, not
// sent over the network, and only recipient/subject metadata is logged. Credentials and message
// bodies are NEVER logged.
function createMailer({ env = process.env, createTransport, logger = console, runtimeLifecycle, closeAfter = [] } = {}) {
  const transportCreator = createTransport || require('nodemailer').createTransport;
  const configured = smtpConfigured(env);
  const cfg = readSmtpConfig(env);

  let transport;
  if (configured) {
    const auth = cfg.user ? { user: cfg.user, pass: String(env.SMTP_PASSWORD || '') } : undefined;
    transport = transportCreator({
      host: cfg.host,
      port: Number(cfg.port) || 587,
      secure: cfg.secure,
      // When authenticating over a non-implicit-TLS connection, require a STARTTLS upgrade so
      // credentials are never sent in the clear. Implicit TLS (SMTP_SECURE=true) already encrypts.
      requireTLS: !!auth && !cfg.secure,
      auth
    });
  } else {
    transport = transportCreator({ jsonTransport: true });
  }

  const from = cfg.from || 'Gaia Terrarium Tracker <no-reply@localhost>';
  const ownership = createAuthRuntimeOwnership({ runtimeLifecycle, label: 'mailer',
    after: closeAfter,
    closeResource: () => transport.close?.() });

  async function sendEmail({ to, subject, text, html }) {
    if (typeof to !== 'string' || !to.trim() || typeof subject !== 'string' || !subject.trim()) {
      return { ok: false, code: 'MAIL_INVALID_INPUT' };
    }
    // Reject CR/LF in the recipient/subject to prevent header injection and log ambiguity.
    if (/[\r\n]/.test(to) || /[\r\n]/.test(subject)) {
      return { ok: false, code: 'MAIL_INVALID_INPUT' };
    }

    try {
      await ownership.run(() => transport.sendMail({ from, to, subject, text, html }));
      if (!configured) {
        logger.info(`[mailer] Email rendered locally (not sent): to=${to}, subject=${subject}`);
      }
      return { ok: true, configured };
    } catch (err) {
      const label = (err && (err.code || err.name)) || 'UNKNOWN_ERROR';
      logger.error(`[mailer] sendEmail failed: ${label}`);
      return { ok: false, code: 'MAIL_SEND_FAILED' };
    }
  }

  return { sendEmail, configured, close: ownership.close };
}

module.exports = { createMailer };
