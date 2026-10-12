'use strict';
const { createAuthRuntimeOwnership } = require('../auth-v2/runtime-ownership');

function escapeHtml(str) {
  if (typeof str !== 'string') return '';
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderPasswordResetEmail({ resetUrl }) {
  const escapedUrl = escapeHtml(resetUrl);

  const subject = "Reset your Gaia Terrarium Tracker password";
  const text = `You have requested to reset your Gaia Terrarium Tracker password.\n\n` +
    `Please reset your password by visiting the following link:\n` +
    `${resetUrl}\n\n` +
    `This link is short-lived and will expire soon. If you did not request this reset, you can safely ignore this email.`;

  const html = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <title>Reset your Gaia Terrarium Tracker password</title>
</head>
<body>
  <p>You have requested to reset your Gaia Terrarium Tracker password.</p>
  <p>Please reset your password by clicking the link below:</p>
  <p><a href="${escapedUrl}">Reset Password</a></p>
  <p>Or copy and paste this URL into your browser:</p>
  <p>${escapedUrl}</p>
  <p>This link is short-lived and will expire soon. If you did not request this reset, you can safely ignore this email.</p>
</body>
</html>`;

  return { subject, text, html };
}

function normalizeBaseUrl(base) {
  if (!base || typeof base !== 'string') return null;
  let url;
  try {
    url = new URL(base);
  } catch (_err) {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  const path = url.pathname === '/' ? '' : url.pathname.replace(/\/+$/, '');
  return `${url.origin}${path}`;
}

function createPasswordResetEmailHook({ mailer, appBaseUrl, renderPasswordResetEmail: renderEmail = renderPasswordResetEmail, logger = console, runtimeLifecycle, dispatch = queueMicrotask }) {
  const normalizedBase = normalizeBaseUrl(appBaseUrl);
  const ownership = createAuthRuntimeOwnership({ runtimeLifecycle, label: 'password-reset-email' });
  let warnedBaseUrl = false;
  return {
    close: ownership.close,
    request(event) {
      let resetUrl;
      if (normalizedBase) {
        resetUrl = `${normalizedBase}/reset-password#token=${encodeURIComponent(event.token)}`;
      } else {
        if (mailer.configured) {
          logger.error('[reset-mail] APP_BASE_URL must be an absolute http(s) URL to send password reset emails; delivery failed.');
          return { status: 'failed' };
        }
        if (!warnedBaseUrl) {
          logger.warn('[reset-mail] APP_BASE_URL is not a valid absolute URL; using a relative reset link (dev-safe mode only, email not sent).');
          warnedBaseUrl = true;
        }
        resetUrl = `/reset-password#token=${encodeURIComponent(event.token)}`;
      }

      const { subject, text, html } = renderEmail({ resetUrl });

      ownership.defer(dispatch, async () => {
          const r = await mailer.sendEmail({ to: event.email, subject, text, html });
          if (!r || !r.ok) {
            logger.error('[reset-mail] delivery failed:', (r && r.code) || 'UNKNOWN');
            throw new Error('MAIL_DELIVERY_FAILED');
          }
        })
        .catch(err => {
          logger.error('[reset-mail] delivery threw:', (err && (err.code || err.name)) || 'UNKNOWN_ERROR');
        });

      return { status: 'queued' };
    }
  };
}

module.exports = {
  renderPasswordResetEmail,
  createPasswordResetEmailHook
};
