// Shared accessible form-validation and whitespace normalization contracts (Project Redline & Issue #601).
//
// Pure DOM helpers with no feature or app-state imports, reusable across app-shell forms.
//
// Form validation contracts (per DESIGN.md "Forms"):
//   - Invalid fields get aria-invalid="true" + the `.field-invalid` class (red outline);
//   - Each invalid field gets an inline `.field-error` message linked via aria-describedby;
//   - Validation marks every failing field but focuses only the first invalid control;
//   - Indications clear live on input/change once valid, and revalidate on blur.
//
// Whitespace normalization policy (per Issue #601):
//   - Ordinary user-facing text inputs and textareas normalize leading and trailing ASCII whitespace
//     (space, tab, CR, LF) on focusout/blur and at review/submit boundaries.
//   - Internal whitespace and line breaks are preserved verbatim.
//   - Keystrokes/input events never mutate values in place while typing.
//   - Strict positive allowlist & sensitive exclusion policy:
//     Passwords/passphrases, autocomplete password inputs, API keys/tokens (data-dirty-ignore="true"),
//     file inputs, readonly/disabled controls, non-text structured inputs,
//     and significant-whitespace editors (data-preserve-whitespace="true") are strictly excluded.

const INVALID_FIELD_CLASS = 'field-invalid';
const INLINE_ERROR_CLASS = 'field-error';
const ASCII_EDGE_WHITESPACE = /^[ \t\r\n]+|[ \t\r\n]+$/g;

// Trim only ASCII leading and trailing space, tab, CR, and LF.
export function trimAsciiWhitespace(value) {
  if (typeof value !== 'string') return value == null ? '' : String(value);
  return value.replace(ASCII_EDGE_WHITESPACE, '');
}

// Positive allowlist for ordinary text controls, with strict exclusions for credentials,
// tokens, file inputs, readonly/disabled fields, and significant-whitespace editors.
export function isNormalizableTextControl(field) {
  if (!field || typeof field !== 'object' || field.nodeType !== 1) return false;
  if (field.disabled || field.readOnly || field.hasAttribute?.('disabled') || field.hasAttribute?.('readonly')) return false;
  return isSemanticTextControl(field);
}

// Invariant semantic text control check for snapshot comparison. Unlike runtime normalization,
// eligibility does not vary when controls are disabled by Hydra panels or temporary save locks.
export function isSemanticTextControl(field) {
  if (!field || typeof field !== 'object' || field.nodeType !== 1) return false;
  const tag = field.tagName?.toUpperCase();
  if (tag !== 'INPUT' && tag !== 'TEXTAREA') return false;
  if (tag === 'INPUT' && !/^(text|search|url|tel|email)$/i.test(field.type || 'text')) return false;
  const ds = field.dataset;
  if (ds?.preserveWhitespace === 'true' || ds?.dirtyIgnore === 'true') return false;
  if (field.getAttribute?.('data-preserve-whitespace') === 'true' || field.getAttribute?.('data-dirty-ignore') === 'true') return false;
  const autocomplete = (field.autocomplete || field.getAttribute?.('autocomplete') || '').toLowerCase();
  if (/password|passphrase|one-time-code/.test(autocomplete)) return false;
  if (ds?.sensorIdentity === 'true' || field.getAttribute?.('data-sensor-identity') === 'true') return false;
  return true;
}

// Normalizes field value in place if eligible; optionally dispatches bubbling input event
// on actual change so dirty tracking observes the normalized value without fake dirtying.
export function normalizeFieldWhitespace(field, { dispatch = false } = {}) {
  if (!isNormalizableTextControl(field)) return field?.value ?? '';
  const current = field.value;
  if (typeof current === 'string') {
    const normalized = trimAsciiWhitespace(current);
    if (current !== normalized) {
      field.value = normalized;
      if (dispatch && typeof field.dispatchEvent === 'function') {
        field.dispatchEvent(new Event('input', { bubbles: true }));
      }
    }
    return normalized;
  }
  return current;
}

// Reusable submit/review-boundary normalization helper for collections or containers.
export function normalizeControlsWhitespace(containerOrControls) {
  if (!containerOrControls) return [];
  const list = containerOrControls.querySelectorAll
    ? containerOrControls.querySelectorAll('input, textarea')
    : (containerOrControls[Symbol.iterator] ? Array.from(containerOrControls) : [containerOrControls]);
  for (const control of list) {
    normalizeFieldWhitespace(control);
  }
  return list;
}

// Bounded delegated app-shell binding for focusout normalization and form submit boundary.
export function bindAppWhitespaceNormalization(root = (typeof document !== 'undefined' ? document : null)) {
  const target = root?.body || root;
  if (!target || target.dataset?.whitespaceNormBound === 'true') return;
  if (target.dataset) target.dataset.whitespaceNormBound = 'true';
  target.addEventListener('focusout', event => {
    if (isNormalizableTextControl(event.target)) {
      normalizeFieldWhitespace(event.target, { dispatch: true });
    }
  });
  target.addEventListener('submit', event => {
    const form = event.target;
    if (form && form.querySelectorAll) {
      normalizeControlsWhitespace(form.querySelectorAll('input, textarea'));
    }
  }, { capture: true });
}

const anonymousErrorIds = new WeakMap();
let anonymousErrorIdCounter = 0;

function inlineErrorId(field, { allocate = false } = {}) {
  if (field.id) return `${field.id}-error`;
  let id = anonymousErrorIds.get(field);
  if (!id && allocate) {
    anonymousErrorIdCounter += 1;
    id = `redline-error-${anonymousErrorIdCounter}`;
    anonymousErrorIds.set(field, id);
  }
  return id || null;
}

function describedByTokens(field) {
  return (field.getAttribute('aria-describedby') || '').split(/\s+/).filter(Boolean);
}

function setDescribedBy(field, id, add) {
  if (!id) return;
  const tokens = describedByTokens(field).filter(token => token !== id);
  if (add) tokens.push(id);
  if (tokens.length) field.setAttribute('aria-describedby', tokens.join(' '));
  else field.removeAttribute('aria-describedby');
}

export function clearFieldValidity(field) {
  if (!field) return;
  field.removeAttribute('aria-invalid');
  field.classList.remove(INVALID_FIELD_CLASS);
  const id = inlineErrorId(field, { allocate: false });
  if (id) {
    setDescribedBy(field, id, false);
    const existing = field.ownerDocument?.getElementById(id);
    if (existing?.dataset?.fieldError === 'inline') existing.remove();
  }
}

export function applyFieldValidity(field, message, { container, live = false, errorClass } = {}) {
  if (!field) return false;
  const text = String(message || '').trim();
  if (!text) {
    clearFieldValidity(field);
    return true;
  }
  const doc = field.ownerDocument || document;
  field.setAttribute('aria-invalid', 'true');
  field.classList.add(INVALID_FIELD_CLASS);
  const id = inlineErrorId(field, { allocate: true });
  let error = doc.getElementById(id);
  if (!error) {
    error = Object.assign(doc.createElement('span'), {
      id,
      className: errorClass ? `${INLINE_ERROR_CLASS} ${errorClass}` : INLINE_ERROR_CLASS
    });
    error.dataset.fieldError = 'inline';
    if (live) error.setAttribute('role', 'alert');
    (container || field).insertAdjacentElement(container ? 'beforeend' : 'afterend', error);
  } else if (errorClass && !error.classList.contains(errorClass)) {
    error.classList.add(errorClass);
  }
  error.textContent = text;
  setDescribedBy(field, id, true);
  return false;
}

function focusInvalid(field, focusField) {
  if (!field) return;
  if (typeof focusField === 'function') focusField(field);
  else field.focus({ preventScroll: true });
}

export function validateFieldGroup(fields, validator, { focus = true, focusField, applyOptions, normalize = true } = {}) {
  const invalid = [];
  for (const field of fields) {
    if (!field || field.disabled) {
      if (field) clearFieldValidity(field);
      continue;
    }
    if (normalize && isNormalizableTextControl(field)) normalizeFieldWhitespace(field);
    const message = String(validator(field) || '').trim();
    if (message) {
      applyFieldValidity(field, message, typeof applyOptions === 'function' ? applyOptions(field) : applyOptions);
      invalid.push({ field, message });
    } else {
      clearFieldValidity(field);
    }
  }
  if (invalid.length && focus) focusInvalid(invalid[0].field, focusField);
  return {
    ok: invalid.length === 0,
    firstInvalid: invalid[0]?.field || null,
    message: invalid[0]?.message || '',
    invalid
  };
}

export function bindLiveValidityClearing(container, resolve, options = {}) {
  if (!container || container.dataset?.redlineLiveBound === 'true') return;
  if (container.dataset) container.dataset.redlineLiveBound = 'true';

  const update = (target, onlyIfShown) => {
    if (!target || target.disabled) return;
    if (!onlyIfShown && isNormalizableTextControl(target)) {
      normalizeFieldWhitespace(target, { dispatch: true });
    }
    const message = resolve(target);
    if (message === null || message === undefined) return;
    if (onlyIfShown && target.getAttribute('aria-invalid') !== 'true') return;
    applyFieldValidity(target, message, typeof options.applyOptions === 'function' ? options.applyOptions(target) : options.applyOptions);
  };

  container.addEventListener('focusout', event => update(event.target, false));
  container.addEventListener('input', event => update(event.target, true));
  container.addEventListener('change', event => update(event.target, true));
}

export function nativeConstraintMessage(field, label = 'this field') {
  if (!field || field.disabled || !field.willValidate || field.checkValidity()) return '';
  const v = field.validity;
  if (v.valueMissing) return `Complete ${label} before saving.`;
  if (v.rangeUnderflow || v.rangeOverflow || v.stepMismatch) {
    const limits = [field.min, field.max].filter(value => value !== '' && value != null);
    return `Enter ${label} within the allowed range${limits.length ? ` (${limits.join('\u2013')})` : ''} before saving.`;
  }
  if (v.tooShort) return `${label} is too short.`;
  if (v.tooLong) return `${label} is too long.`;
  return `Enter a valid value for ${label} before saving.`;
}
