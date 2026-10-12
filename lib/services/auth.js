'use strict';

const crypto = require('crypto');
const { GAIA_COMPACT_INLINE_SVG } = require('../generated/gaia-inline-mark');

// A fresh per-response nonce authorizes exactly the inline <style>/<script> tags this server emits.
// Combined with the strict CSP in authPageSecurityHeaders(), it blocks any injected inline script.
function authPageNonce() {
  return crypto.randomBytes(16).toString('base64');
}

// Strict Content-Security-Policy for every server-rendered Local Auth surface: only same-origin
// fetches, nonce-authorized inline script/style, no framing, no <base>, self-only form submission.
// 'strict-dynamic' lets the nonced passkey module import its same-origin dependencies, while
// browsers without strict-dynamic fall back to 'self'. Set alongside each page's Cache-Control /
// Referrer-Policy headers.
function authPageSecurityHeaders(res, nonce) {
  res.setHeader('Content-Security-Policy', [
    "default-src 'none'",
    `script-src 'nonce-${nonce}' 'strict-dynamic' 'self'`,
    `style-src 'nonce-${nonce}'`,
    "connect-src 'self'",
    // These pages submit exclusively via fetch(); block ANY native form submission so a
    // JS-disabled/failed fallback can never GET credentials/tokens into the URL query + access logs.
    "form-action 'none'",
    "frame-ancestors 'none'",
    "base-uri 'none'"
  ].join('; '));
}

// Critical first-paint contract (color-scheme + theme-color + minimal background style) shared by
// every auth page. The inline <style> carries the per-response nonce so it survives the strict CSP.
const criticalFirstPaintContract = '<meta name="color-scheme" content="dark">\n  <meta name="theme-color" content="#050d05">\n  <style>html,body{background:#050d05;color:#f1f8f1}</style>';
function criticalFirstPaint(nonce) {
  return criticalFirstPaintContract.replace('<style>', `<style nonce="${nonce}">`);
}

// Shared dark forest/glass token set + base rules for every server-rendered Local Auth surface
// (sign-in/setup and the interim break-glass recovery page). Kept as one constant so both pages
// stay visually and structurally identical rather than drifting — see DESIGN.md "Local Auth
// surfaces".
const sharedAuthStyles = `:root{--auth-bg:#07140f;--auth-panel-bg:rgba(9,31,23,.84);--auth-input-bg:#06100c;--auth-control-bg:rgba(176,255,203,.12);--auth-text:#f3fff7;--auth-muted:#99b7a8;--auth-copy:#bad8c7;--auth-primary:#83f7a8;--auth-primary-text:#032015;--auth-border:rgba(176,255,203,.25);--auth-panel-border:rgba(176,255,203,.22);--auth-danger:#ffb3a8;--auth-mark-accent:#5fae70;--auth-space-1:6px;--auth-space-2:8px;--auth-space-3:12px;--auth-space-4:14px;--auth-space-5:18px;--auth-space-6:28px;--auth-radius-input:12px;--auth-radius-card:24px;--auth-radius-pill:999px;--auth-control-size:44px;--auth-icon-size:20px;--auth-mark-size:40px;--auth-mark-gap:10px;--auth-text-sm:.9rem;--auth-text-lg:1.6rem;--auth-shadow-card:0 24px 80px rgba(0,0,0,.35)}
    *,*::before,*::after{box-sizing:border-box}html,body{max-width:100%;overflow-x:hidden}
    body{margin:0;min-height:100vh;display:grid;place-items:center;padding:var(--auth-space-4);background:var(--auth-bg);color:var(--auth-text);font-family:Inter,system-ui,sans-serif}
    main{width:min(100%,440px);padding:var(--auth-space-6);border:1px solid var(--auth-panel-border);border-radius:var(--auth-radius-card);background:var(--auth-panel-bg);box-shadow:var(--auth-shadow-card)}
    .auth-brand{margin:0 0 var(--auth-space-5);text-align:center}.auth-brand-mark{width:var(--auth-mark-size);height:var(--auth-mark-size);margin:0 auto var(--auth-mark-gap)}.auth-brand-mark .gaia-compact-mark{display:block;width:100%;height:100%}.auth-brand-eyebrow{margin:0;color:var(--auth-muted);font-size:var(--auth-text-sm);font-weight:700;letter-spacing:.14em;text-transform:uppercase}
    h1{margin:0 0 var(--auth-space-2);font-size:var(--auth-text-lg)}p{color:var(--auth-copy);line-height:1.45}label{display:block;margin:var(--auth-space-4) 0 var(--auth-space-1);font-weight:700}
    input{width:100%;min-width:0;padding:var(--auth-space-3);border-radius:var(--auth-radius-input);border:1px solid var(--auth-border);background:var(--auth-input-bg);color:var(--auth-text)}
    .auth-submit{width:100%;margin-top:var(--auth-space-5);padding:var(--auth-space-3);border:0;border-radius:var(--auth-radius-pill);background:var(--auth-primary);color:var(--auth-primary-text);font-weight:800;cursor:pointer}
    .auth-submit[aria-busy="true"]{opacity:.7;cursor:progress}
    .auth-secondary{width:100%;margin-top:var(--auth-space-3);padding:var(--auth-space-3);border:1px solid var(--auth-border);border-radius:var(--auth-radius-pill);background:var(--auth-control-bg);color:var(--auth-text);font-weight:700;cursor:pointer}
    .auth-secondary[aria-busy="true"]{opacity:.7;cursor:progress}
    .auth-secondary[hidden]{display:none}
    .password-shell{display:flex;width:100%;min-width:0;gap:var(--auth-space-2);align-items:center}.password-shell input{flex:1 1 auto;min-width:0}.password-toggle{flex:0 0 var(--auth-control-size);width:var(--auth-control-size);height:var(--auth-control-size);margin-top:0;padding:0;display:inline-flex;align-items:center;justify-content:center;border-radius:var(--auth-radius-input);background:var(--auth-control-bg);color:var(--auth-text);border:1px solid var(--auth-border);cursor:pointer}.password-toggle svg{width:var(--auth-icon-size);height:var(--auth-icon-size);stroke:currentColor}.password-toggle .eye-closed{display:none}.password-toggle[aria-pressed="true"] .eye-open{display:none}.password-toggle[aria-pressed="true"] .eye-closed{display:block}
    .error{color:var(--auth-danger);margin:0;min-height:1.4em}.success{color:var(--auth-primary);margin:0;min-height:1.4em}.muted{font-size:var(--auth-text-sm);color:var(--auth-muted)}.setup-only[hidden],.login-only[hidden]{display:none}
    .field-invalid{border-color:var(--auth-danger) !important;box-shadow:0 0 0 2px color-mix(in srgb,var(--auth-danger) 30%,transparent) !important}
    .field-invalid:focus-visible{outline:2px solid var(--auth-danger);outline-offset:2px}
    .auth-field-error{display:block;margin-top:var(--auth-space-1);color:var(--auth-danger);font-size:var(--auth-text-sm)}
    @media (max-width:360px){body{padding:var(--auth-space-3)}main{padding:var(--auth-space-4)}}`;

// Build-generated compact mark is shared byte-for-byte with
// the app splash. It stays inline so strict CSP needs no img-src relaxation or asset request.
const authBrandMarkup = `<div class="auth-brand">
      <div class="auth-brand-mark" aria-hidden="true">${GAIA_COMPACT_INLINE_SVG}</div>
      <p class="auth-brand-eyebrow">Gaia Terrarium Tracker</p>
    </div>`;

// Shared password-visibility-toggle button markup (SVG open/closed eye icons). `fieldId` is the
// input it controls; `label` is the accessible name suffix (e.g. "password", "password
// confirmation").
function passwordToggleButton(fieldId, label) {
  return `<button type="button" class="password-toggle" data-password-toggle="${fieldId}" data-password-toggle-label="${label}" aria-label="Show ${label}" aria-pressed="false">
          <svg class="eye-open" viewBox="0 0 24 24" fill="none" aria-hidden="true" focusable="false"><path d="M2.75 12s3.5-6 9.25-6 9.25 6 9.25 6-3.5 6-9.25 6-9.25-6-9.25-6Z" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/><circle cx="12" cy="12" r="2.5" stroke-width="1.8"/></svg>
          <svg class="eye-closed" viewBox="0 0 24 24" fill="none" aria-hidden="true" focusable="false" hidden><path d="M3 12s3.3-5.5 9-5.5 9 5.5 9 5.5" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/><path d="M5 5l14 14" stroke-width="1.8" stroke-linecap="round"/></svg>
        </button>`;
}

// Shared password-visibility-toggle click behavior, identical on every Local Auth page.
const passwordToggleScript = `document.querySelectorAll('[data-password-toggle]').forEach(btn => {
      btn.addEventListener('click', () => {
        const input = document.getElementById(btn.dataset.passwordToggle);
        if (!input) return;
        const reveal = input.type === 'password';
        input.type = reveal ? 'text' : 'password';
        btn.setAttribute('aria-label', (reveal ? 'Hide ' : 'Show ') + (btn.dataset.passwordToggleLabel || 'password'));
        btn.setAttribute('aria-pressed', String(reveal));
        const openEye = btn.querySelector('.eye-open');
        const closedEye = btn.querySelector('.eye-closed');
        if (openEye) openEye.hidden = reveal;
        if (closedEye) closedEye.hidden = !reveal;
      });
    });`;

// Shared per-field validation indication for the Local Auth pages (Project Redline, issue #286).
// Because the strict per-response nonce CSP forbids importing public/app/core/form-validation.js,
// this reproduces that contract as a nonce-inlined script string: a failing field gets
// aria-invalid + `.field-invalid` (red outline) and an inline `.auth-field-error` message linked
// via aria-describedby; the form-level `#auth-error` stays reserved for generic server/token
// failures that must not point at a specific credential field. No regex is used so the string
// survives template-literal embedding unescaped.
const authFieldValidationScript = `function setAuthFieldError(field, message) {
        if (!field) return;
        field.setAttribute('aria-invalid', 'true');
        field.classList.add('field-invalid');
        var id = field.id + '-error';
        var err = document.getElementById(id);
        if (!err) {
          err = document.createElement('span');
          err.id = id;
          err.className = 'auth-field-error';
          err.dataset.authFieldError = '1';
          (field.closest('.password-shell') || field).insertAdjacentElement('afterend', err);
        }
        err.textContent = message;
        var tokens = (field.getAttribute('aria-describedby') || '').split(' ').filter(Boolean);
        if (tokens.indexOf(id) < 0) { tokens.push(id); field.setAttribute('aria-describedby', tokens.join(' ')); }
      }
      function clearAuthFieldError(field) {
        if (!field) return;
        field.removeAttribute('aria-invalid');
        field.classList.remove('field-invalid');
        var id = field.id + '-error';
        var tokens = (field.getAttribute('aria-describedby') || '').split(' ').filter(function (t) { return t && t !== id; });
        if (tokens.length) field.setAttribute('aria-describedby', tokens.join(' '));
        else field.removeAttribute('aria-describedby');
        var el = document.getElementById(id);
        if (el && el.dataset.authFieldError === '1') el.remove();
      }
      function clearAuthFieldErrors(ids) { ids.forEach(function (fid) { clearAuthFieldError(document.getElementById(fid)); }); }
      function bindAuthFieldClearing(ids) {
        ids.forEach(function (fid) {
          var field = document.getElementById(fid);
          if (field) field.addEventListener('input', function () { clearAuthFieldError(field); });
        });
      }
      // Mark the first empty required field inline and focus it. Returns true when all are filled.
      function reportRequiredAuthFields(specs) {
        for (var i = 0; i < specs.length; i++) {
          var field = document.getElementById(specs[i].id);
          if (field && !String(field.value || '').trim()) {
            setAuthFieldError(field, specs[i].message);
            field.focus();
            return false;
          }
        }
        return true;
      }`;

// Shared new-password validation (empty -> empty-confirm -> length -> mismatch), identical on
// every Local Auth surface that collects a new password + confirmation. Marks the specific field
// (the confirmation field for a mismatch, the password field otherwise) inline and focuses it;
// returns false when invalid, true when the pair is usable.
const passwordFieldsValidationScript = `function reportPasswordFieldError(err, password, confirmPassword) {
        var p = document.getElementById('password');
        var c = document.getElementById('confirmPassword');
        clearAuthFieldError(p); clearAuthFieldError(c);
        if (!password) { setAuthFieldError(p, 'Enter a password.'); p.focus(); return false; }
        if (!confirmPassword) { setAuthFieldError(c, 'Confirm your password.'); c.focus(); return false; }
        if (password.length < 12) { setAuthFieldError(p, 'Password must be at least 12 characters.'); p.focus(); return false; }
        if (password !== confirmPassword) { setAuthFieldError(c, 'Password confirmation does not match.'); c.focus(); return false; }
        return true;
      }`;

// "Sign in with a passkey" secondary control (A2-09.3d), additive and visually secondary to the
// primary password "Continue" button. Hidden by default; the passkey module script below is the
// only thing that ever reveals the button, and only once the capability check confirms this
// origin/server combination can actually complete a sign-in ceremony. Lives in the same
// login-only group as the "Forgot your password?" link so setup mode never shows it.
function passkeySigninMarkup(initialSetup) {
  return `<div class="login-only"${initialSetup ? ' hidden' : ''}>
      <button type="button" id="passkey-signin-btn" class="auth-secondary" hidden>\ud83d\udd11 Sign in with a passkey</button>
    </div>`;
}

// Thin DOM-orchestration wiring around the fully-tested public/app/domain/passkey-signin.js.
// Loaded as a native ES module directly from public/ (see DESIGN.md "Local Auth surfaces");
// import failures or an ineligible capability response simply leave the button hidden -- password
// sign-in is entirely unaffected either way.
const passkeySigninScript = `import { startAuthentication } from '/vendor/simplewebauthn-browser/index.js';
    import { fetchPasskeySigninCapability, authenticatePasskey, shouldRevealPasskeySigninButton } from '/app/domain/passkey-signin.js';

    const passkeyBtn = document.getElementById('passkey-signin-btn');
    const passkeyErr = document.getElementById('auth-error');
    const passkeyOriginalText = passkeyBtn ? passkeyBtn.textContent : '';

    async function revealPasskeyButtonIfEligible() {
      if (!passkeyBtn) return;
      try {
        await window.__ttAuthStatusReady;
        const setupTokenField = document.getElementById('setup-token-field');
        const inSetupMode = !!setupTokenField && !setupTokenField.hidden;
        if (inSetupMode) return;
        const capability = await fetchPasskeySigninCapability({ fetchImpl: fetch });
        // window.isSecureContext catches an origin the SERVER cannot see: capability.secureContextEligible
        // is derived from the server's configured BETTER_AUTH_BASE_URL, not this browser's actual
        // origin, so a plain-HTTP LAN/Tailscale address must still hide the button even when the
        // server-configured base URL is loopback.
        if (!shouldRevealPasskeySigninButton(capability, window.isSecureContext)) return;
        passkeyBtn.hidden = false;
      } catch (_err) {
        // Any import/capability failure leaves the button hidden -- nothing actionable to show.
      }
    }

    async function onPasskeySigninClick() {
      if (!passkeyBtn) return;
      passkeyBtn.disabled = true;
      passkeyBtn.setAttribute('aria-busy', 'true');
      passkeyBtn.textContent = 'Waiting for your device\u2026';
      if (passkeyErr) passkeyErr.textContent = '';
      const result = await authenticatePasskey({ fetchImpl: fetch, startAuthenticationImpl: startAuthentication });
      if (result.ok) { location.replace('/'); return; }
      if (passkeyErr) passkeyErr.textContent = result.message;
      passkeyBtn.disabled = false;
      passkeyBtn.removeAttribute('aria-busy');
      passkeyBtn.textContent = passkeyOriginalText || '\ud83d\udd11 Sign in with a passkey';
    }

    if (passkeyBtn) passkeyBtn.addEventListener('click', onPasskeySigninClick);
    revealPasskeyButtonIfEligible();`;

function createAuthService(deps) {
  const {
    notesDir,
    env,
    localAuthRuntime,
    ensureAuthStorage,
    createLocalAuthService,
    localAuthEnabled: localAuthEnabledFlag,
    invitationDeliveryHook,
    resetEmailHook,
    reauthGrantStore,
    reauthRateLimit,
    ownerAuthorityDependencies,
    continuityPublisher
  } = deps;

  function localAuthEnabled() {
    return localAuthEnabledFlag();
  }

function getLocalAuthService() {
  if (!localAuthRuntime.service) {
    const authStorage = ensureAuthStorage(notesDir);
    localAuthRuntime.service = createLocalAuthService({
      runtimeLifecycle: deps.runtimeLifecycle,
      notesDir,
      setupTokenFile: authStorage.setupTokenFile,
      secureCookies: env.LOCAL_AUTH_COOKIE_SECURE === '1',
      resetEmailHook,
      reauthGrantStore,
      publishContinuity: continuityPublisher?.publish,
      reserveContinuity: continuityPublisher?.reserve,
      cancelContinuity: continuityPublisher?.cancel,
      reconcileContinuity: continuityPublisher?.reconcile,
      ownerAuthorityDependencies: typeof ownerAuthorityDependencies === 'function' ? ownerAuthorityDependencies() : ownerAuthorityDependencies
    });
  }
  return localAuthRuntime.service;
}

function localAuthPageScript(nonce, initialSetup) {
  return `<script nonce="${nonce}">
    const form = document.getElementById('auth-form');
    const err = document.getElementById('auth-error');
    let setup = ${initialSetup ? 'true' : 'false'};
    let resolveAuthStatusReady;
    window.__ttAuthStatusReady = new Promise(resolve => { resolveAuthStatusReady = resolve; });
    const applyMode = (nextSetup) => {
      setup = nextSetup;
      const title = setup ? 'Create Account' : 'Sign in';
      document.title = title;
      document.getElementById('auth-title').textContent = title;
      document.getElementById('setup-token-field').hidden = !setup;
      document.querySelectorAll('.setup-only').forEach(el => { el.hidden = !setup; });
      document.querySelectorAll('.login-only').forEach(el => { el.hidden = setup; });
      document.getElementById('confirmPassword').required = setup;
      document.getElementById('confirmPassword').disabled = !setup;
      document.getElementById('username').required = setup;
      document.getElementById('username').disabled = !setup;
      document.getElementById('email-label').textContent = setup ? 'Email' : 'Email or username';
      document.getElementById('email').type = setup ? 'email' : 'text';
      document.getElementById('password').autocomplete = setup ? 'new-password' : 'current-password';
      document.getElementById('mode-copy').textContent = setup ? 'Create the first local admin account.' : 'Sign in to Gaia Terrarium Tracker.';
    };
    applyMode(setup);
    fetch('/api/auth/status', { credentials: 'same-origin' }).then(r => r.json()).then(data => {
      if (data.authenticated) { location.replace('/'); return; }
      applyMode(!data.configured);
    }).catch(() => { err.textContent = 'Unable to load auth status.'; }).finally(() => { resolveAuthStatusReady(); });
    ${passwordToggleScript}
    ${authFieldValidationScript}
    ${passwordFieldsValidationScript}
    bindAuthFieldClearing(['setupToken', 'username', 'email', 'password', 'confirmPassword']);
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      err.textContent = '';
      clearAuthFieldErrors(['setupToken', 'username', 'email', 'password', 'confirmPassword']);
      const body = Object.fromEntries(new FormData(form).entries());
      if (setup && !reportRequiredAuthFields([{ id: 'setupToken', message: 'Enter the setup token.' }, { id: 'username', message: 'Enter an admin username.' }, { id: 'email', message: 'Enter an email address.' }])) return;
      if (setup && !reportPasswordFieldError(err, body.password, body.confirmPassword)) return;
      if (!setup && !reportRequiredAuthFields([{ id: 'email', message: 'Enter your email or username.' }])) return;
      if (!setup && !body.password) { const p = document.getElementById('password'); setAuthFieldError(p, 'Enter a password.'); if (p) p.focus(); return; }
      const response = await fetch(setup ? '/api/auth/setup' : '/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify(body)
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) { err.textContent = data.error || 'Authentication failed.'; return; }
      location.replace('/');
    });
  </script>`;
}

function localAuthPageHtml({ nonce, initialSetup, initialTitle }) {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">${criticalFirstPaint(nonce)}
  <title>${initialTitle}</title>
  <style nonce="${nonce}">
    ${sharedAuthStyles}
  </style>
</head>
<body>
  <main>
    ${authBrandMarkup}
    <h1 id="auth-title">${initialTitle}</h1>
    <p id="mode-copy">${initialSetup ? 'Create the first local admin account.' : 'Sign in to Gaia Terrarium Tracker.'}</p>
    <form id="auth-form" method="post" novalidate>
      <div id="setup-token-field"${initialSetup ? '' : ' hidden'}>
        <label for="setupToken">Setup token</label>
        <input id="setupToken" name="setupToken" autocomplete="one-time-code">
        <p class="muted">Read the setup token locally from NOTES_DIR/setup-token.txt. The token is never shown on this page.</p>
      </div>
      <div class="setup-only"${initialSetup ? '' : ' hidden'}>
        <label for="username">Admin username</label>
        <input id="username" name="username" autocomplete="username" minlength="3"${initialSetup ? ' required' : ' disabled'}>
      </div>
      <label for="email"><span id="email-label">${initialSetup ? 'Email' : 'Email or username'}</span></label>
      <input id="email" name="email" type="${initialSetup ? 'email' : 'text'}" autocomplete="email" required>
      <label for="password">Password</label>
      <div class="password-shell">
        <input id="password" name="password" type="password" autocomplete="${initialSetup ? 'new-password' : 'current-password'}" minlength="12" required>
        <button type="button" class="password-toggle" data-password-toggle="password" data-password-toggle-label="password" aria-label="Show password" aria-pressed="false">
          <svg class="eye-open" viewBox="0 0 24 24" fill="none" aria-hidden="true" focusable="false"><path d="M2.75 12s3.5-6 9.25-6 9.25 6 9.25 6-3.5 6-9.25 6-9.25-6-9.25-6Z" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/><circle cx="12" cy="12" r="2.5" stroke-width="1.8"/></svg>
          <svg class="eye-closed" viewBox="0 0 24 24" fill="none" aria-hidden="true" focusable="false" hidden><path d="M3 12s3.3-5.5 9-5.5 9 5.5 9 5.5" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/><path d="M5 5l14 14" stroke-width="1.8" stroke-linecap="round"/></svg>
        </button>
      </div>
      <div class="setup-only"${initialSetup ? '' : ' hidden'}>
        <label for="confirmPassword">Confirm password</label>
        <div class="password-shell">
          <input id="confirmPassword" name="confirmPassword" type="password" autocomplete="new-password" minlength="12"${initialSetup ? ' required' : ' disabled'}>
          <button type="button" class="password-toggle" data-password-toggle="confirmPassword" data-password-toggle-label="password confirmation" aria-label="Show password confirmation" aria-pressed="false">
            <svg class="eye-open" viewBox="0 0 24 24" fill="none" aria-hidden="true" focusable="false"><path d="M2.75 12s3.5-6 9.25-6 9.25 6 9.25 6-3.5 6-9.25 6-9.25-6-9.25-6Z" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/><circle cx="12" cy="12" r="2.5" stroke-width="1.8"/></svg>
            <svg class="eye-closed" viewBox="0 0 24 24" fill="none" aria-hidden="true" focusable="false" hidden><path d="M3 12s3.3-5.5 9-5.5 9 5.5 9 5.5" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/><path d="M5 5l14 14" stroke-width="1.8" stroke-linecap="round"/></svg>
          </button>
        </div>
      </div>
      <p class="muted">Password must be at least 12 characters.</p>
      <p id="auth-error" class="error" role="alert"></p>
      <button id="submit" class="auth-submit">Continue</button>
    </form>
    ${passkeySigninMarkup(initialSetup)}
    <p class="muted login-only"${initialSetup ? ' hidden' : ''}><a href="/reset-request">Forgot your password?</a></p>
  </main>
  ${localAuthPageScript(nonce, initialSetup)}
  <script type="module" nonce="${nonce}">
    ${passkeySigninScript}
  </script>
</body>
</html>`;
}

function renderLocalAuthPage(req, res) {
  const initialSetup = !getLocalAuthService().configured();
  const initialTitle = initialSetup ? 'Create Account' : 'Sign in';
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  const nonce = authPageNonce();
  authPageSecurityHeaders(res, nonce);
  res.type('html').send(localAuthPageHtml({ nonce, initialSetup, initialTitle }));
}

// Interim Local Auth break-glass recovery page (Amora 2.0 A2-04). Server-rendered like
// renderLocalAuthPage, sharing the same critical first-paint contract, dark forest/glass token
// set, and one-primary-CTA rule (see DESIGN.md "Local Auth surfaces"). Reachable only once an
// account already exists; if setup has not happened yet, or the visitor already has a valid
// session, the client redirects away rather than showing a form that could never succeed.
function renderLocalAuthRecoveryPage(req, res) {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  const nonce = authPageNonce();
  authPageSecurityHeaders(res, nonce);
  res.type('html').send(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">${criticalFirstPaint(nonce)}
  <title>Reset password</title>
  <style nonce="${nonce}">
    ${sharedAuthStyles}
  </style>
</head>
<body>
  <main>
    ${authBrandMarkup}
    <h1 id="auth-title">Reset password</h1>
    <p>Use the current setup token from <code>NOTES_DIR/setup-token.txt</code> on this host, plus your account email or username, to set a new password.</p>
    <p class="muted">Completing this signs every session for this account out and writes a new setup token to the same file — the token you use now stops working immediately afterward.</p>
    <form id="recover-form" method="post" novalidate>
      <label for="setupToken">Setup token</label>
      <input id="setupToken" name="setupToken" autocomplete="one-time-code" required>
      <p class="muted">Read the setup token locally from NOTES_DIR/setup-token.txt. The token is never shown on this page.</p>
      <label for="identifier">Email or username</label>
      <input id="identifier" name="identifier" type="text" autocomplete="username" required>
      <label for="password">New password</label>
      <div class="password-shell">
        <input id="password" name="password" type="password" autocomplete="new-password" minlength="12" required>
        ${passwordToggleButton('password', 'password')}
      </div>
      <label for="confirmPassword">Confirm new password</label>
      <div class="password-shell">
        <input id="confirmPassword" name="confirmPassword" type="password" autocomplete="new-password" minlength="12" required>
        ${passwordToggleButton('confirmPassword', 'password confirmation')}
      </div>
      <p class="muted">Password must be at least 12 characters.</p>
      <p id="auth-error" class="error" role="alert"></p>
      <button id="submit" type="submit" class="auth-submit">Reset password</button>
    </form>
    <p id="auth-success" class="success" role="status"></p>
    <p class="muted"><a href="/login">Back to sign in</a></p>
  </main>
  <script nonce="${nonce}">
    const form = document.getElementById('recover-form');
    const err = document.getElementById('auth-error');
    const success = document.getElementById('auth-success');
    const submitBtn = document.getElementById('submit');
    fetch('/api/auth/status', { credentials: 'same-origin' }).then(r => r.json()).then(data => {
      if (data.authenticated) { location.replace('/'); return; }
      if (!data.configured) location.replace('/login');
    }).catch(() => { err.textContent = 'Unable to load auth status.'; });
    ${passwordToggleScript}
    ${authFieldValidationScript}
    ${passwordFieldsValidationScript}
    bindAuthFieldClearing(['setupToken', 'identifier', 'password', 'confirmPassword']);
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      err.textContent = '';
      success.textContent = '';
      clearAuthFieldErrors(['setupToken', 'identifier', 'password', 'confirmPassword']);
      const body = Object.fromEntries(new FormData(form).entries());
      if (!reportRequiredAuthFields([
        { id: 'setupToken', message: 'Enter the current setup token.' },
        { id: 'identifier', message: 'Enter your email or username.' }
      ])) return;
      if (!reportPasswordFieldError(err, body.password, body.confirmPassword)) return;
      submitBtn.disabled = true;
      submitBtn.setAttribute('aria-busy', 'true');
      submitBtn.textContent = 'Resetting…';
      try {
        const response = await fetch('/api/auth/recover', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify(body)
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) {
          err.textContent = data.error || 'Recovery failed.';
          submitBtn.disabled = false;
          submitBtn.removeAttribute('aria-busy');
          submitBtn.textContent = 'Reset password';
          return;
        }
        form.hidden = true;
        success.textContent = data.cleanupPending
          ? 'Password updated. Secure cleanup will finish on the next recovery check or server restart. Redirecting to sign in…'
          : 'Password updated. Redirecting to sign in…';
        setTimeout(() => { location.replace('/login'); }, 1500);
      } catch (_networkError) {
        err.textContent = 'Unable to reach the server. Try again.';
        submitBtn.disabled = false;
        submitBtn.removeAttribute('aria-busy');
        submitBtn.textContent = 'Reset password';
      }
    });
  </script>
</body>
</html>`);
}

function invitationAcceptScript(nonce) {
  return `<script nonce="${nonce}">
    const form = document.getElementById('activate-form');
    const explanation = document.getElementById('auth-explanation');
    const err = document.getElementById('auth-error');
    const success = document.getElementById('auth-success');
    const submitBtn = document.getElementById('submit');

    const token = new URLSearchParams(location.hash.slice(1)).get('token');
    if (!token) {
      explanation.textContent = 'This invitation link is missing its token.';
      form.hidden = true;
    } else {
      // Strip the bearer token from the visible URL / history so it is not retained in the address
      // bar, browser history, or any subsequent same-document Referer.
      try { history.replaceState(null, '', location.pathname); } catch (_e) {}
      ${passwordToggleScript}
      ${authFieldValidationScript}
      ${passwordFieldsValidationScript}
      bindAuthFieldClearing(['password', 'confirmPassword']);
      form.addEventListener('submit', async (event) => {
        event.preventDefault();
        err.textContent = '';
        success.textContent = '';
        clearAuthFieldErrors(['password', 'confirmPassword']);
        const password = document.getElementById('password').value;
        const confirmPassword = document.getElementById('confirmPassword').value;

        if (!reportPasswordFieldError(err, password, confirmPassword)) return;
        submitBtn.disabled = true;
        submitBtn.setAttribute('aria-busy', 'true');
        submitBtn.textContent = 'Activating…';

        try {
          const response = await fetch('/api/auth/invitations/activate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'same-origin',
            body: JSON.stringify({ token, password, confirmPassword })
          });
          const data = await response.json().catch(() => ({}));
          if (!response.ok) {
            err.textContent = data.error || 'Failed to activate account.';
            submitBtn.disabled = false;
            submitBtn.removeAttribute('aria-busy');
            submitBtn.textContent = 'Activate account';
            return;
          }
          form.hidden = true;
          explanation.hidden = true;
          success.textContent = 'Account activated — redirecting to sign in…';
          setTimeout(() => { location.replace('/login'); }, 1500);
        } catch (_networkError) {
          err.textContent = 'Unable to reach the server. Try again.';
          submitBtn.disabled = false;
          submitBtn.removeAttribute('aria-busy');
          submitBtn.textContent = 'Activate account';
        }
      });
    }
  </script>`;
}

function invitationAcceptPageHtml(nonce) {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">${criticalFirstPaint(nonce)}
  <title>Activate account</title>
  <style nonce="${nonce}">
    ${sharedAuthStyles}
  </style>
</head>
<body>
  <main>
    ${authBrandMarkup}
    <h1 id="auth-title">Activate account</h1>
    <p id="auth-explanation">Set a password to activate your invited Gaia Terrarium Tracker account. After activating, sign in with your email and this password.</p>
    <form id="activate-form" method="post" novalidate>
      <label for="password">Password</label>
      <div class="password-shell">
        <input id="password" name="password" type="password" autocomplete="new-password" minlength="12" required>
        ${passwordToggleButton('password', 'password')}
      </div>
      <label for="confirmPassword">Confirm password</label>
      <div class="password-shell">
        <input id="confirmPassword" name="confirmPassword" type="password" autocomplete="new-password" minlength="12" required>
        ${passwordToggleButton('confirmPassword', 'password confirmation')}
      </div>
      <p class="muted">Password must be at least 12 characters.</p>
      <p id="auth-error" class="error" role="alert"></p>
      <button id="submit" type="submit" class="auth-submit">Activate account</button>
    </form>
    <p id="auth-success" class="success" role="status"></p>
    <p class="muted"><a href="/login">Back to sign in</a></p>
  </main>
  ${invitationAcceptScript(nonce)}
</body>
</html>`;
}

function renderInvitationAcceptPage(req, res) {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  const nonce = authPageNonce();
  authPageSecurityHeaders(res, nonce);
  // The invite link carries the bearer token in the URL FRAGMENT (#token=...), which browsers never
  // send in any HTTP request — so it reaches neither this server's nor any proxy's access logs. The
  // client reads it below and immediately strips it from the visible URL/history; Referrer-Policy:
  // no-referrer additionally prevents any Referer leak to other origins.
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.type('html').send(invitationAcceptPageHtml(nonce));
}

function renderPasswordResetPage(req, res) {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  const nonce = authPageNonce();
  authPageSecurityHeaders(res, nonce);
  // The reset link carries the bearer token in the URL FRAGMENT (#token=...), which browsers never
  // send in any HTTP request; the client reads it below and strips it from the visible URL/history.
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.type('html').send(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">${criticalFirstPaint(nonce)}
  <title>Reset password</title>
  <style nonce="${nonce}">
    ${sharedAuthStyles}
  </style>
</head>
<body>
  <main>
    ${authBrandMarkup}
    <h1 id="auth-title">Reset password</h1>
    <p id="auth-explanation">Enter a new password for your account.</p>
    <form id="reset-form" method="post" novalidate>
      <label for="password">New password</label>
      <div class="password-shell">
        <input id="password" name="password" type="password" autocomplete="new-password" minlength="12" required>
        ${passwordToggleButton('password', 'password')}
      </div>
      <label for="confirmPassword">Confirm new password</label>
      <div class="password-shell">
        <input id="confirmPassword" name="confirmPassword" type="password" autocomplete="new-password" minlength="12" required>
        ${passwordToggleButton('confirmPassword', 'password confirmation')}
      </div>
      <p class="muted">Password must be at least 12 characters.</p>
      <p id="auth-error" class="error" role="alert"></p>
      <button id="submit" type="submit" class="auth-submit">Reset password</button>
    </form>
    <p id="auth-success" class="success" role="status"></p>
    <p class="muted"><a href="/login">Back to sign in</a></p>
  </main>
  <script nonce="${nonce}">
    const form = document.getElementById('reset-form');
    const explanation = document.getElementById('auth-explanation');
    const err = document.getElementById('auth-error');
    const success = document.getElementById('auth-success');
    const submitBtn = document.getElementById('submit');

    const token = new URLSearchParams(location.hash.slice(1)).get('token');
    if (!token) {
      explanation.textContent = 'This password reset link is missing its token.';
      form.hidden = true;
    } else {
      try { history.replaceState(null, '', location.pathname); } catch (_e) {}
      ${passwordToggleScript}
      ${authFieldValidationScript}
      ${passwordFieldsValidationScript}
      bindAuthFieldClearing(['password', 'confirmPassword']);
      form.addEventListener('submit', async (event) => {
        event.preventDefault();
        err.textContent = '';
        success.textContent = '';
        clearAuthFieldErrors(['password', 'confirmPassword']);
        const password = document.getElementById('password').value;
        const confirmPassword = document.getElementById('confirmPassword').value;

        if (!reportPasswordFieldError(err, password, confirmPassword)) return;

        submitBtn.disabled = true;
        submitBtn.setAttribute('aria-busy', 'true');
        submitBtn.textContent = 'Resetting…';

        try {
          const response = await fetch('/api/auth/reset-complete', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'same-origin',
            body: JSON.stringify({ token, password, confirmPassword })
          });
          const data = await response.json().catch(() => ({}));
          if (!response.ok) {
            err.textContent = data.error || 'Failed to reset password.';
            submitBtn.disabled = false;
            submitBtn.removeAttribute('aria-busy');
            submitBtn.textContent = 'Reset password';
            return;
          }
          form.hidden = true;
          explanation.hidden = true;
          success.textContent = 'Password updated — every session was signed out; sign in with your new password.';
        } catch (_networkError) {
          err.textContent = 'Unable to reach the server. Try again.';
          submitBtn.disabled = false;
          submitBtn.removeAttribute('aria-busy');
          submitBtn.textContent = 'Reset password';
        }
      });
    }
  </script>
</body>
</html>`);
}

function renderPasswordResetRequestPage(req, res) {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  const nonce = authPageNonce();
  authPageSecurityHeaders(res, nonce);
  res.type('html').send(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">${criticalFirstPaint(nonce)}
  <title>Reset your password</title>
  <style nonce="${nonce}">
    ${sharedAuthStyles}
  </style>
</head>
<body>
  <main>
    ${authBrandMarkup}
    <h1 id="auth-title">Reset your password</h1>
    <p id="auth-explanation">Enter your account email. If it matches an account with email set up, we'll send a password reset link. The link expires shortly and can be used once.</p>
    <form id="request-form" method="post" novalidate>
      <label for="identifier">Email or username</label>
      <input id="identifier" name="identifier" type="text" autocomplete="username" required>
      <p id="auth-error" class="error" role="alert"></p>
      <button id="submit" type="submit" class="auth-submit">Send reset link</button>
    </form>
    <p id="auth-success" class="success" role="status"></p>
    <p class="muted">No email set up, or SMTP not configured? Use the <a href="/recover">setup-token recovery</a> on this host instead.</p>
    <p class="muted"><a href="/login">Back to sign in</a></p>
  </main>
  <script nonce="${nonce}">
    const form = document.getElementById('request-form');
    const err = document.getElementById('auth-error');
    const success = document.getElementById('auth-success');
    const submitBtn = document.getElementById('submit');
    ${authFieldValidationScript}
    bindAuthFieldClearing(['identifier']);
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      err.textContent = '';
      success.textContent = '';
      clearAuthFieldErrors(['identifier']);
      if (!reportRequiredAuthFields([{ id: 'identifier', message: 'Enter your email or username.' }])) return;
      submitBtn.disabled = true;
      submitBtn.setAttribute('aria-busy', 'true');
      submitBtn.textContent = 'Sending…';
      const identifier = document.getElementById('identifier').value;
      try {
        await fetch('/api/auth/reset-request', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify({ identifier })
        });
      } catch (_networkError) {
        // Intentionally ignored: the response is non-enumerating, so we show the same confirmation
        // regardless of outcome. A transient network error should not reveal anything either.
      }
      form.hidden = true;
      success.textContent = 'If an account with that email exists, a password reset link has been sent. Check your inbox.';
    });
  </script>
</body>
</html>`);
}

  return {
    getLocalAuthService,
    renderLocalAuthPage,
    renderLocalAuthRecoveryPage,
    renderInvitationAcceptPage,
    renderPasswordResetPage,
    renderPasswordResetRequestPage,
    localAuthEnabled,
    invitationDeliveryHook,
    resetEmailHook,
    reauthGrantStore,
    reauthRateLimit
  };
}

module.exports = { createAuthService };
