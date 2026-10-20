import { beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  applyFieldValidity,
  clearFieldValidity,
  validateFieldGroup,
  bindLiveValidityClearing,
  nativeConstraintMessage,
  trimAsciiWhitespace,
  isNormalizableTextControl,
  normalizeFieldWhitespace,
  normalizeControlsWhitespace,
  bindAppWhitespaceNormalization
} from '../../public/app/core/form-validation.js';

function field(html) {
  document.body.innerHTML = `<form>${html}</form>`;
  return document.querySelector('input, select, textarea');
}

describe('core/form-validation', () => {
  beforeEach(() => { document.body.innerHTML = ''; });

  describe('trimAsciiWhitespace', () => {
    it('trims leading and trailing ASCII spaces, tabs, CR, and LF', () => {
      expect(trimAsciiWhitespace('  hello world  ')).toBe('hello world');
      expect(trimAsciiWhitespace('\t\r\nhello \n world\r\n\t ')).toBe('hello \n world');
      expect(trimAsciiWhitespace('   ')).toBe('');
      expect(trimAsciiWhitespace('')).toBe('');
    });

    it('preserves all internal whitespace, tabs, and newlines exactly', () => {
      expect(trimAsciiWhitespace('  two   spaces  and\t\ttabs\n\nnewlines  ')).toBe('two   spaces  and\t\ttabs\n\nnewlines');
    });

    it('does not trim Unicode whitespace like non-breaking spaces', () => {
      expect(trimAsciiWhitespace('\u00A0keep non-breaking\u00A0')).toBe('\u00A0keep non-breaking\u00A0');
    });

    it('handles non-string and falsy values safely', () => {
      expect(trimAsciiWhitespace(null)).toBe('');
      expect(trimAsciiWhitespace(undefined)).toBe('');
      expect(trimAsciiWhitespace(123)).toBe('123');
    });
  });

  describe('isNormalizableTextControl', () => {
    it('accepts ordinary text inputs and textareas', () => {
      expect(isNormalizableTextControl(field('<input>'))).toBe(true);
      expect(isNormalizableTextControl(field('<input type="text">'))).toBe(true);
      expect(isNormalizableTextControl(field('<input type="search">'))).toBe(true);
      expect(isNormalizableTextControl(field('<input type="url">'))).toBe(true);
      expect(isNormalizableTextControl(field('<input type="tel">'))).toBe(true);
      expect(isNormalizableTextControl(field('<input type="email">'))).toBe(true);
      expect(isNormalizableTextControl(field('<textarea></textarea>'))).toBe(true);
    });

    it('excludes password and passphrase controls', () => {
      expect(isNormalizableTextControl(field('<input type="password">'))).toBe(false);
      expect(isNormalizableTextControl(field('<input type="text" autocomplete="current-password">'))).toBe(false);
      expect(isNormalizableTextControl(field('<input type="text" autocomplete="new-password">'))).toBe(false);
      expect(isNormalizableTextControl(field('<input type="text" autocomplete="one-time-code">'))).toBe(false);
      expect(isNormalizableTextControl(field('<input type="text" autocomplete="user-password">'))).toBe(false);
    });

    it('excludes API key and token controls', () => {
      expect(isNormalizableTextControl(field('<input type="text" data-dirty-ignore="true">'))).toBe(false);
    });

    it('excludes non-text structured inputs and file inputs', () => {
      expect(isNormalizableTextControl(field('<input type="file">'))).toBe(false);
      expect(isNormalizableTextControl(field('<input type="number">'))).toBe(false);
      expect(isNormalizableTextControl(field('<input type="checkbox">'))).toBe(false);
      expect(isNormalizableTextControl(field('<input type="radio">'))).toBe(false);
      expect(isNormalizableTextControl(field('<input type="date">'))).toBe(false);
      expect(isNormalizableTextControl(field('<select><option>a</option></select>'))).toBe(false);
    });

    it('excludes readonly, disabled, and explicit data-preserve-whitespace controls', () => {
      expect(isNormalizableTextControl(field('<input type="text" readonly>'))).toBe(false);
      expect(isNormalizableTextControl(field('<input type="text" disabled>'))).toBe(false);
      expect(isNormalizableTextControl(field('<input type="text" data-preserve-whitespace="true">'))).toBe(false);
      expect(isNormalizableTextControl(null)).toBe(false);
    });
  });

  describe('normalizeFieldWhitespace / normalizeControlsWhitespace', () => {
    it('normalizes ordinary text inputs and updates their DOM value', () => {
      const input = field('<input type="text" value="  canopy name  ">');
      expect(normalizeFieldWhitespace(input)).toBe('canopy name');
      expect(input.value).toBe('canopy name');
    });

    it('preserves excluded controls byte-exact', () => {
      const pw = field('<input type="password" value="  secret pass  ">');
      expect(normalizeFieldWhitespace(pw)).toBe('  secret pass  ');
      expect(pw.value).toBe('  secret pass  ');

      const key = field('<input type="text" data-dirty-ignore="true" value="  bearer-key  ">');
      expect(normalizeFieldWhitespace(key)).toBe('  bearer-key  ');
      expect(key.value).toBe('  bearer-key  ');

      const preserved = field('<input type="text" data-preserve-whitespace="true" value="  exact  ">');
      expect(normalizeFieldWhitespace(preserved)).toBe('  exact  ');
      expect(preserved.value).toBe('  exact  ');
    });

    it('normalizes collections of controls', () => {
      document.body.innerHTML = `<form>
        <input id="a" value="  alpha  ">
        <textarea id="b">  beta  </textarea>
        <input id="c" type="password" value="  gamma  ">
      </form>`;
      normalizeControlsWhitespace(document.querySelectorAll('input, textarea'));
      expect(document.getElementById('a').value).toBe('alpha');
      expect(document.getElementById('b').value).toBe('beta');
      expect(document.getElementById('c').value).toBe('  gamma  ');
    });
  });

  describe('applyFieldValidity / clearFieldValidity', () => {
    it('marks a field invalid with an inline error linked via aria-describedby', () => {
      const input = field('<input id="species">');
      applyFieldValidity(input, 'Species is required.');
      expect(input.getAttribute('aria-invalid')).toBe('true');
      expect(input.classList.contains('field-invalid')).toBe(true);
      const error = document.getElementById('species-error');
      expect(error).not.toBeNull();
      expect(error.className).toBe('field-error');
      expect(error.textContent).toBe('Species is required.');
      expect(input.getAttribute('aria-describedby')).toContain('species-error');
      // no role by default (submit-time marking relies on focusing the first field)
      expect(error.hasAttribute('role')).toBe(false);
    });

    it('preserves pre-existing aria-describedby tokens when adding and removing the error', () => {
      const input = field('<input id="hum" aria-describedby="hum-help">');
      applyFieldValidity(input, 'Out of range.');
      expect(input.getAttribute('aria-describedby')).toBe('hum-help hum-error');
      clearFieldValidity(input);
      expect(input.getAttribute('aria-describedby')).toBe('hum-help');
      expect(input.hasAttribute('aria-invalid')).toBe(false);
      expect(document.getElementById('hum-error')).toBeNull();
    });

    it('adds role=alert only when live, and supports an extra error class + container', () => {
      const input = field('<input id="cap"><span id="slot"></span>');
      const slot = document.getElementById('slot');
      applyFieldValidity(input, 'Enter a number.', { live: true, errorClass: 'oracle-limit-error', container: slot });
      const error = document.getElementById('cap-error');
      expect(error.getAttribute('role')).toBe('alert');
      expect(error.classList.contains('oracle-limit-error')).toBe(true);
      expect(error.parentElement).toBe(slot);
    });

    it('clears when given an empty message', () => {
      const input = field('<input id="x">');
      applyFieldValidity(input, 'bad');
      expect(applyFieldValidity(input, '')).toBe(true);
      expect(input.hasAttribute('aria-invalid')).toBe(false);
      expect(document.getElementById('x-error')).toBeNull();
    });

    it('allocates a lazy error id for fields without one without mutating field.id', () => {
      const input = field('<input>');
      applyFieldValidity(input, 'bad');
      expect(input.id).toBe('');
      const describedBy = input.getAttribute('aria-describedby');
      expect(describedBy).toMatch(/^redline-error-\d+$/);
      expect(document.getElementById(describedBy)).not.toBeNull();
    });
  });

  describe('validateFieldGroup', () => {
    it('marks every invalid field but focuses only the first', () => {
      document.body.innerHTML = `<form>
        <input id="a"><input id="b"><input id="c">
      </form>`;
      const a = document.getElementById('a');
      const b = document.getElementById('b');
      const c = document.getElementById('c');
      const focusA = vi.spyOn(a, 'focus');
      const focusB = vi.spyOn(b, 'focus');
      const result = validateFieldGroup([a, b, c], f => (f.id === 'c' ? '' : `${f.id} bad`));
      expect(result.ok).toBe(false);
      expect(result.invalid.map(i => i.field.id)).toEqual(['a', 'b']);
      expect(result.firstInvalid).toBe(a);
      expect(focusA).toHaveBeenCalledWith({ preventScroll: true });
      expect(focusB).not.toHaveBeenCalled();
      expect(c.hasAttribute('aria-invalid')).toBe(false);
    });

    it('skips and clears disabled fields', () => {
      document.body.innerHTML = `<form><input id="a" disabled aria-invalid="true" aria-describedby="a-error"><span id="a-error" data-field-error="inline">old</span></form>`;
      const a = document.getElementById('a');
      const result = validateFieldGroup([a], () => 'should be ignored');
      expect(result.ok).toBe(true);
      expect(a.hasAttribute('aria-invalid')).toBe(false);
      expect(document.getElementById('a-error')).toBeNull();
    });

    it('uses a custom focusField navigator when provided', () => {
      const input = field('<input id="hidden">');
      const focusField = vi.fn();
      validateFieldGroup([input], () => 'bad', { focusField });
      expect(focusField).toHaveBeenCalledWith(input);
    });

    it('does not focus when focus:false', () => {
      const input = field('<input id="a">');
      const spy = vi.spyOn(input, 'focus');
      validateFieldGroup([input], () => 'bad', { focus: false });
      expect(spy).not.toHaveBeenCalled();
    });
  });

  describe('bindLiveValidityClearing', () => {
    it('shows on blur, updates/clears an already-shown error on input, and ignores unmanaged targets', () => {
      document.body.innerHTML = `<form id="f"><input id="a"><input id="unmanaged"></form>`;
      const form = document.getElementById('f');
      const a = document.getElementById('a');
      const resolve = f => (f.id === 'unmanaged' ? null : (f.value ? '' : 'required'));
      bindLiveValidityClearing(form, resolve);

      // input before blur: not yet shown -> no error introduced
      a.dispatchEvent(new Event('input', { bubbles: true }));
      expect(a.hasAttribute('aria-invalid')).toBe(false);

      // blur with empty value -> shows
      a.dispatchEvent(new Event('focusout', { bubbles: true }));
      expect(a.getAttribute('aria-invalid')).toBe('true');

      // typing a value -> clears live
      a.value = 'gecko';
      a.dispatchEvent(new Event('input', { bubbles: true }));
      expect(a.hasAttribute('aria-invalid')).toBe(false);

      // unmanaged target is ignored
      const unmanaged = document.getElementById('unmanaged');
      unmanaged.dispatchEvent(new Event('focusout', { bubbles: true }));
      expect(unmanaged.hasAttribute('aria-invalid')).toBe(false);
    });

    it('binds a container only once', () => {
      const form = field('<input id="a">').closest('form');
      bindLiveValidityClearing(form, () => '');
      expect(form.dataset.redlineLiveBound).toBe('true');
      // second bind is a no-op (no throw, still bound)
      bindLiveValidityClearing(form, () => 'x');
      expect(form.dataset.redlineLiveBound).toBe('true');
    });

    it('normalizes whitespace on focusout before validating and never mutates on input/keystroke', () => {
      document.body.innerHTML = `<form id="f"><input id="title" value="  gecko  "></form>`;
      const form = document.getElementById('f');
      const input = document.getElementById('title');
      let validatedValue = null;
      bindLiveValidityClearing(form, field => {
        validatedValue = field.value;
        return field.value ? '' : 'required';
      });

      // While typing (input event), value is not trimmed/mutated
      input.value = '  typing with spaces  ';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      expect(input.value).toBe('  typing with spaces  ');

      // On focusout, field is normalized before validator runs
      input.dispatchEvent(new Event('focusout', { bubbles: true }));
      expect(input.value).toBe('typing with spaces');
      expect(validatedValue).toBe('typing with spaces');
      expect(input.hasAttribute('aria-invalid')).toBe(false);

      // Whitespace-only becomes empty and fails required check
      input.value = '   \t  ';
      input.dispatchEvent(new Event('focusout', { bubbles: true }));
      expect(input.value).toBe('');
      expect(validatedValue).toBe('');
      expect(input.getAttribute('aria-invalid')).toBe('true');
    });
  });

  describe('bindAppWhitespaceNormalization', () => {
    it('normalizes ordinary text inputs on blur across the container and ignores excluded inputs', () => {
      document.body.innerHTML = `<div>
        <input id="user-text" value="  canopy name  ">
        <input id="user-pass" type="password" value="  pass  ">
        <input id="user-key" type="text" data-dirty-ignore="true" value="  token-val  ">
      </div>`;
      bindAppWhitespaceNormalization(document.body);

      const text = document.getElementById('user-text');
      const pass = document.getElementById('user-pass');
      const key = document.getElementById('user-key');

      text.dispatchEvent(new Event('focusout', { bubbles: true }));
      expect(text.value).toBe('canopy name');

      pass.dispatchEvent(new Event('focusout', { bubbles: true }));
      expect(pass.value).toBe('  pass  ');

      key.dispatchEvent(new Event('focusout', { bubbles: true }));
      expect(key.value).toBe('  token-val  ');
    });

    it('dispatches a bubbling input event only when focusout normalization changes the field value', () => {
      document.body.innerHTML = `<form id="f">
        <input id="f1" value="  changed  ">
        <input id="f2" value="unchanged">
        <input id="f3" type="password" value="  password  ">
      </form>`;
      bindAppWhitespaceNormalization(document.body);

      const f1 = document.getElementById('f1');
      const f2 = document.getElementById('f2');
      const f3 = document.getElementById('f3');

      const onInput1 = vi.fn();
      const onInput2 = vi.fn();
      const onInput3 = vi.fn();
      f1.addEventListener('input', onInput1);
      f2.addEventListener('input', onInput2);
      f3.addEventListener('input', onInput3);

      f1.dispatchEvent(new Event('focusout', { bubbles: true }));
      expect(f1.value).toBe('changed');
      expect(onInput1).toHaveBeenCalledTimes(1);
      expect(onInput1.mock.calls[0][0].target.value).toBe('changed');

      f2.dispatchEvent(new Event('focusout', { bubbles: true }));
      expect(f2.value).toBe('unchanged');
      expect(onInput2).not.toHaveBeenCalled();

      f3.dispatchEvent(new Event('focusout', { bubbles: true }));
      expect(f3.value).toBe('  password  ');
      expect(onInput3).not.toHaveBeenCalled();
    });

    it('preserves significant-whitespace textareas byte-exact on focusout', () => {
      document.body.innerHTML = '<textarea id="markdown" data-preserve-whitespace="true"> \t first\n  second \r\n </textarea>';
      bindAppWhitespaceNormalization(document.body);
      const textarea = document.getElementById('markdown');
      const original = textarea.value;
      const onInput = vi.fn();
      textarea.addEventListener('input', onInput);

      textarea.dispatchEvent(new Event('focusout', { bubbles: true }));

      expect(textarea.value).toBe(original);
      expect(onInput).not.toHaveBeenCalled();
    });

    it('normalizes ordinary controls within a submitted form before submit handlers execute', () => {
      document.body.innerHTML = `<form id="sub-form">
        <input id="txt" value="  submittable  ">
        <input id="pw" type="password" value="  pass  ">
        <textarea id="desc" data-preserve-whitespace="true">  raw markdown  </textarea>
      </form>`;
      bindAppWhitespaceNormalization(document.body);

      const form = document.getElementById('sub-form');
      let capturedText = null;
      let capturedPw = null;
      let capturedDesc = null;

      form.addEventListener('submit', event => {
        event.preventDefault();
        capturedText = document.getElementById('txt').value;
        capturedPw = document.getElementById('pw').value;
        capturedDesc = document.getElementById('desc').value;
      });

      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));

      expect(capturedText).toBe('submittable');
      expect(capturedPw).toBe('  pass  ');
      expect(capturedDesc).toBe('  raw markdown  ');
    });
  });

  describe('Real-markup security and preservation gate', () => {
    it('verifies all sensitive, credential, and significant-whitespace controls in public/index.html are excluded from normalization', () => {
      const htmlPath = path.resolve(__dirname, '../../public/index.html');
      const html = fs.readFileSync(htmlPath, 'utf8');
      const parser = new DOMParser();
      const doc = parser.parseFromString(html, 'text/html');

      // 1. Passwords and Oracle keys
      const passwordInputs = doc.querySelectorAll('input[type="password"]');
      expect(passwordInputs.length).toBeGreaterThan(0);
      for (const input of passwordInputs) {
        expect(isNormalizableTextControl(input)).toBe(false);
      }

      const dirtyIgnore = doc.querySelectorAll('[data-dirty-ignore="true"]');
      for (const el of dirtyIgnore) {
        expect(isNormalizableTextControl(el)).toBe(false);
      }

      // 2. Significant whitespace / Markdown editors
      const preserved = doc.querySelectorAll('[data-preserve-whitespace="true"]');
      expect(preserved.length).toBeGreaterThanOrEqual(2);
      for (const el of preserved) {
        expect(isNormalizableTextControl(el)).toBe(false);
      }

      expect(isNormalizableTextControl(doc.getElementById('upload-instructions'))).toBe(false);
      expect(isNormalizableTextControl(doc.getElementById('care-sheet'))).toBe(false);
      expect(isNormalizableTextControl(doc.getElementById('gen-instructions'))).toBe(false);
      expect(isNormalizableTextControl(doc.getElementById('ob-care-sheet'))).toBe(false);

      // 3. File, hidden, disabled inputs
      for (const file of doc.querySelectorAll('input[type="file"]')) {
        expect(isNormalizableTextControl(file)).toBe(false);
      }
      for (const hidden of doc.querySelectorAll('input[type="hidden"]')) {
        expect(isNormalizableTextControl(hidden)).toBe(false);
      }

      // 4. Ordinary user-facing text inputs intended for normalization
      const ordinaryInputs = [
        doc.getElementById('terrarium-display-name'),
        doc.getElementById('terrarium-icon'),
        doc.getElementById('terrarium-camera-prefix'),
        doc.getElementById('ob-name'),
        doc.getElementById('ob-species')
      ].filter(Boolean);

      expect(ordinaryInputs.length).toBeGreaterThan(0);
      for (const el of ordinaryInputs) {
        expect(isNormalizableTextControl(el)).toBe(true);
      }
    });
  });

  describe('nativeConstraintMessage', () => {
    it('describes valueMissing, range, and valid states with the field label', () => {
      const required = field('<input id="a" required>');
      expect(nativeConstraintMessage(required, 'Name')).toBe('Complete Name before saving.');
      const range = field('<input id="b" type="number" min="0" max="100" value="101">');
      expect(nativeConstraintMessage(range, 'Humidity')).toBe('Enter Humidity within the allowed range (0\u2013100) before saving.');
      const ok = field('<input id="c" value="fine">');
      expect(nativeConstraintMessage(ok, 'Ok')).toBe('');
      const disabled = field('<input id="d" required disabled>');
      expect(nativeConstraintMessage(disabled, 'Skip')).toBe('');
    });
  });
});
