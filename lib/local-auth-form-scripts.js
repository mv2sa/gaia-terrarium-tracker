'use strict';

// Inlined under the auth page nonce. Bound the response body read as well as the connection.
const authRequestScript = `
    async function authRequest(url, body) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 15000);
      try {
        const options = { credentials: 'same-origin', cache: 'no-store', signal: controller.signal };
        if (body) Object.assign(options, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
        });
        const response = await fetch(url, options);
        const data = await response.json();
        if (!data || typeof data !== 'object' || controller.signal.aborted) throw new Error();
        return { response, data };
      } finally { clearTimeout(timeout); }
    }
    function setBusy(button, message) {
      button.disabled = true;
      button.setAttribute('aria-busy', 'true');
      const label = button.textContent;
      button.textContent = message;
      return () => {
        button.disabled = false;
        button.removeAttribute('aria-busy');
        button.textContent = label;
      };
    }`;

const authStatusScript = `
    const submitBtn = document.getElementById('submit');
    const recheck = document.getElementById('auth-recheck');
    async function checkStatus(onReady) {
      const passkey = document.getElementById('passkey-signin-btn');
      if (passkey) {
        passkey.disabled = true;
        passkey.hidden = true;
        passkey.dispatchEvent(new Event('statuschange'));
      }
      const retry = !recheck.hidden;
      recheck.hidden = true;
      submitBtn.hidden = false;
      err.textContent = '';
      const restore = setBusy(submitBtn, 'Checking…');
      try {
        const { response, data } = await authRequest('/api/auth/status');
        if (!response.ok || typeof data.authenticated !== 'boolean' || typeof data.configured !== 'boolean') throw new Error();
        if (data.authenticated) { location.replace('/'); return; }
        restore();
        onReady(data.configured);
        if (passkey) {
          passkey.disabled = false;
          passkey.dispatchEvent(new Event('statuschange'));
        }
        if (retry) form.querySelector('input:not(:disabled)')?.focus();
      } catch {
        restore();
        submitBtn.disabled = true;
        submitBtn.hidden = true;
        err.textContent = 'Could not check sign-in status. Check your connection and try again.';
        recheck.hidden = false;
        recheck.focus();
      }
    }
    function requireStatus(onReady) {
      recheck.addEventListener('click', () => checkStatus(onReady));
      checkStatus(onReady);
    }`;

// Local password rules apply only on creation/change. A sign-in password is byte-exact.
const authValidationScript = String.raw`
    function fieldMessage(field, required) {
      const value = field.value;
      if (field.id === 'password') {
        if (!value) return 'Enter a password.';
        if (field.autocomplete === 'new-password' && value.length < 12) return 'Password must be at least 12 characters.';
      } else if (field.id === 'confirmPassword') {
        if (!value) return 'Confirm your password.';
        if (value !== document.getElementById('password').value) return 'Password confirmation does not match.';
      } else if (!value.trim()) return required;
      else if (field.id === 'username' && !/^[a-z0-9][a-z0-9._@-]{2,119}$/.test(value.trim().toLowerCase())) {
        return 'Use 3–120 characters. Start with a letter or number. Use only letters, numbers, dots, underscores, @ or hyphens.';
      } else if (field.type === 'email' && (value.trim().length > 320 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim()))) return 'Enter a valid email address.';
      return '';
    }
    function validateField(field, required, show) {
      const message = fieldMessage(field, required);
      if (!message) clearAuthFieldError(field);
      else if (show) setAuthFieldError(field, message);
      return !message;
    }
    function bindAuthFieldClearing(ids) {
      ids.forEach(id => {
        const field = document.getElementById(id);
        field.addEventListener('blur', () => {
          if (field.disabled || field.closest('[hidden]')) return;
          if (['email', 'username', 'identifier'].includes(id)) field.value = field.value.trim();
          validateField(field, 'This field is required.', true);
        });
        field.addEventListener('input', () => {
          validateField(field, 'This field is required.', field.hasAttribute('aria-invalid'));
          const confirm = document.getElementById('confirmPassword');
          if (id === 'password' && confirm?.hasAttribute('aria-invalid')) validateField(confirm, '', true);
        });
      });
    }
    function reportRequiredAuthFields(specs) {
      let first;
      for (const spec of specs) {
        const field = document.getElementById(spec.id);
        if (!validateField(field, spec.message, true) && !first) first = field;
      }
      first?.focus();
      return !first;
    }
    function passwordFields() { return [{ id: 'password' }, { id: 'confirmPassword' }]; }`;

module.exports = { authRequestScript, authStatusScript, authValidationScript };
