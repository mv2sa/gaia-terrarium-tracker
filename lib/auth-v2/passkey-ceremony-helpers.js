'use strict';

// Shared pure helpers for the passkey registration and sign-in ceremonies. Extracted so both the
// registration and sign-in services can use them without importing one another (services must not
// import other services — see docs/backend-architecture.md "Module boundaries").

// Parses the effective challenge cookie `name=value` out of a Set-Cookie header string. Better Auth
// applies configured/default names and secure prefixes (e.g. `__Secure-better-auth.better-auth-passkey`),
// so the name is derived, not hard-coded — we only require that it references the passkey cookie key.
function parseChallengeCookie(setCookie) {
  if (typeof setCookie !== 'string' || !setCookie) return null;
  const first = setCookie.split(';', 1)[0];
  const eq = first.indexOf('=');
  if (eq <= 0) return null;
  const name = first.slice(0, eq).trim();
  const value = first.slice(eq + 1).trim();
  if (!name || !value || !/passkey/i.test(name)) return null;
  return { name, value };
}

// Sanitized error label for logs: a stable code/name, never raw messages, paths, or stacks.
function sanitizedErrorLabel(err) {
  return err && (err.code || err.name) ? (err.code || err.name) : 'UNKNOWN_ERROR';
}

module.exports = { parseChallengeCookie, sanitizedErrorLabel };
