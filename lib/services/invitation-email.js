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

function renderInvitationEmail({ acceptUrl, role, expiresAt }) {
  const escapedRole = escapeHtml(role);
  const formattedExpiry = new Date(expiresAt).toUTCString();
  const escapedExpiry = escapeHtml(formattedExpiry);
  const escapedUrl = escapeHtml(acceptUrl);

  const subject = "You're invited to Gaia Terrarium Tracker";
  const text = `You have been invited to join Gaia Terrarium Tracker as a ${role}.\n\n` +
    `Please accept the invitation by visiting the following link:\n` +
    `${acceptUrl}\n\n` +
    `This invitation expires on ${formattedExpiry}.`;

  const html = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <title>Invitation to Gaia Terrarium Tracker</title>
</head>
<body>
  <p>You have been invited to join Gaia Terrarium Tracker as a <strong>${escapedRole}</strong>.</p>
  <p>Please accept the invitation by clicking the link below:</p>
  <p><a href="${escapedUrl}">Accept Invitation</a></p>
  <p>Or copy and paste this URL into your browser:</p>
  <p>${escapedUrl}</p>
  <p>This invitation expires on <em>${escapedExpiry}</em>.</p>
</body>
</html>`;

  return { subject, text, html };
}

// Validate + normalize an absolute http(s) base URL. Returns the origin+path with any trailing
// slash removed, or null when the value is missing / not an absolute http(s) URL.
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

function createInvitationEmailDeliveryHook({ mailer, appBaseUrl, renderInvitationEmail: renderEmail = renderInvitationEmail, logger = console, runtimeLifecycle, dispatch = queueMicrotask }) {
  const normalizedBase = normalizeBaseUrl(appBaseUrl);
  const ownership = createAuthRuntimeOwnership({ runtimeLifecycle, label: 'invitation-email' });
  let warnedBaseUrl = false;
  return {
    requiresActivation: mailer.configured === true,
    close: ownership.close,
    request(event) {
      let acceptUrl;
      if (normalizedBase) {
        acceptUrl = `${normalizedBase}/accept-invite#token=${encodeURIComponent(event.token)}`;
      } else {
        // No valid absolute base URL. A relative link is unusable inside an email, so if SMTP is
        // actually configured to send, fail closed (the invitation is marked delivery_failed) rather
        // than send a broken link. In the dev-safe (no-SMTP) mode nothing is really sent, so a
        // relative link is acceptable and we only warn once.
        if (mailer.configured) {
          logger.error('[invite-mail] APP_BASE_URL must be an absolute http(s) URL to send invitation emails; delivery failed.');
          return { status: 'failed' };
        }
        if (!warnedBaseUrl) {
          logger.warn('[invite-mail] APP_BASE_URL is not a valid absolute URL; using a relative invite link (dev-safe mode only, email not sent).');
          warnedBaseUrl = true;
        }
        acceptUrl = `/accept-invite#token=${encodeURIComponent(event.token)}`;
      }

      const { subject, text, html } = renderEmail({ acceptUrl, role: event.role, expiresAt: event.expiresAt });

      ownership.defer(dispatch, async () => {
          const r = await mailer.sendEmail({ to: event.recipientEmail, subject, text, html });
          if (!r || !r.ok) {
            logger.error('[invite-mail] delivery failed:', (r && r.code) || 'UNKNOWN');
            throw new Error('MAIL_DELIVERY_FAILED');
          }
        })
        .catch(err => {
          logger.error('[invite-mail] delivery threw:', (err && (err.code || err.name)) || 'UNKNOWN_ERROR');
        });

      return { status: 'queued' };
    }
  };
}

module.exports = {
  renderInvitationEmail,
  createInvitationEmailDeliveryHook
};
