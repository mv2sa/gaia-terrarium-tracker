import { registerUnloadGuard } from './unload-guard.js';
import { isSemanticTextControl, trimAsciiWhitespace } from './form-validation.js';

const ALLOWED_DRAFT_POLICIES = new Set(['fields', 'semantic', 'ignore']);
const ALLOWED_DRAFT_OWNERS = new Set([
  'settings',
  'sensors',
  'generic-field',
  'weights',
  'backup-restore',
  'reports',
  'residents',
  'observations',
  'timelapse'
]);
const ALLOWED_DRAFT_SURFACES = new Set([
  'settings',
  'sensors',
  'overview',
  'trends',
  'observations',
  'residents',
  'weights',
  'account',
  'onboarding',
  'lifecycle',
  'reports',
  'timelapse',
  'backup-restore',
  'diagnostics',
  'uploads',
  'unknown'
]);
const ALLOWED_DRAFT_LIFECYCLES = new Set([
  'edit',
  'review',
  'loading',
  'confirming',
  'active',
  'idle'
]);

const originals = new Map();
const drafts = new Map();
const captureMeta = new Map();
const lifetimes = new Map();

const value = el => {
  if (['checkbox', 'radio'].includes(el.type)) return el.checked;
  if (el.type === 'file') return Array.from(el.files || []);
  return el.value;
};

const comparable = el => {
  const current = value(el) ?? el.textContent;
  return (typeof current === 'string' && isSemanticTextControl(el)) ? trimAsciiWhitespace(current) : current;
};

const equivalent = (left, right) => Array.isArray(left) && Array.isArray(right)
  ? left.length === right.length && left.every((file, index) => file === right[index])
  : left === right;

export function fieldRole(el) {
  if (!el || typeof el !== 'object') return 'unknown';
  const tag = el.tagName?.toUpperCase();
  const type = String(el.type || el.getAttribute?.('type') || '').toLowerCase();
  const autocomplete = String(el.autocomplete || el.getAttribute?.('autocomplete') || '').toLowerCase();
  if (type === 'password' || /password|passphrase|one-time-code/.test(autocomplete)) {
    return 'password';
  }
  if (tag === 'TEXTAREA' || el.isContentEditable) return 'textarea';
  if (tag === 'SELECT') return 'select';
  if (['checkbox', 'radio'].includes(type)) return 'checkbox';
  if (['number', 'range'].includes(type)) return 'number';
  if (['date', 'datetime-local', 'month', 'time', 'week'].includes(type)) return 'schedule';
  if (['text', 'search', 'url', 'tel', 'email'].includes(type)) return 'text';
  return 'unknown';
}

export function resolveDraftPolicy(el) {
  let policy = 'unclassified';
  let owner = 'generic-field';
  let surface = 'unknown';
  let lifecycle = 'edit';

  let curr = el;
  let hasPolicy = false;
  let hasOwner = false;
  let hasSurface = false;
  let hasLifecycle = false;

  while (curr && curr.nodeType === 1) {
    const ds = curr.dataset;
    if (ds) {
      if (!hasPolicy) {
        if (ds.dirtyIgnore === 'true') {
          policy = 'ignore';
          hasPolicy = true;
        } else if (ALLOWED_DRAFT_POLICIES.has(ds.draftPolicy)) {
          policy = ds.draftPolicy;
          hasPolicy = true;
        }
      }
      if (!hasOwner && ALLOWED_DRAFT_OWNERS.has(ds.draftOwner)) {
        owner = ds.draftOwner;
        hasOwner = true;
      }
      if (!hasSurface && ALLOWED_DRAFT_SURFACES.has(ds.draftSurface)) {
        surface = ds.draftSurface;
        hasSurface = true;
      }
      if (!hasLifecycle && ALLOWED_DRAFT_LIFECYCLES.has(ds.draftLifecycle)) {
        lifecycle = ds.draftLifecycle;
        hasLifecycle = true;
      }
      if (hasPolicy && hasOwner && hasSurface && hasLifecycle) break;
    }
    curr = curr.parentElement;
  }

  return { policy, owner, surface, lifecycle };
}

function isCssVisible(el, win) {
  const targetWin = win || el?.ownerDocument?.defaultView || (typeof window !== 'undefined' ? window : null);
  if (!targetWin || typeof targetWin.getComputedStyle !== 'function') return true;
  let curr = el;
  while (curr && curr.nodeType === 1) {
    const style = targetWin.getComputedStyle(curr);
    if (style && (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse')) {
      return false;
    }
    curr = curr.parentElement;
  }
  return true;
}

function isAdmissibleControl(el, { win, rendered } = {}) {
  if (!el || typeof el !== 'object' || el.nodeType !== 1) return false;
  if (!el.isConnected) return false;
  if (el.disabled || el.hasAttribute('disabled') || Boolean(el.closest('[disabled]'))) return false;
  if (el.readOnly || el.hasAttribute('readonly')) return false;
  if (el.inert || el.hasAttribute('inert') || Boolean(el.closest('[inert]'))) return false;
  if (el.hidden || el.hasAttribute('hidden') || Boolean(el.closest('[hidden]')) || Boolean(el.closest('[aria-hidden="true"]'))) {
    return false;
  }

  const { policy } = resolveDraftPolicy(el);
  if (policy !== 'fields') return false;

  if (!isCssVisible(el, win)) return false;

  if (typeof rendered === 'function') {
    return Boolean(rendered(el));
  }

  if (typeof el.checkVisibility === 'function') {
    return el.checkVisibility({ checkVisibilityCSS: true });
  }
  if (typeof el.getClientRects === 'function') {
    return el.getClientRects().length > 0;
  }
  return true;
}

function isCandidateField(el) {
  return Boolean(el?.matches?.('input, textarea, select, [contenteditable="true"]'));
}

function resolveInteractedField(target) {
  if (!target) return null;
  if (isCandidateField(target)) return target;
  if (target.matches?.('label')) {
    if (target.htmlFor) {
      const linked = target.ownerDocument?.getElementById(target.htmlFor);
      if (isCandidateField(linked)) return linked;
    }
    const nested = target.querySelector('input, textarea, select, [contenteditable="true"]');
    if (isCandidateField(nested)) return nested;
  }
  return null;
}

function pruneDrafts() {
  for (const el of [...drafts.keys()]) {
    if (!originals.has(el) || equivalent(comparable(el), originals.get(el)) || (el.type === 'file' && !el.files?.length)) {
      drafts.delete(el);
    }
  }
  return drafts.size;
}

export function hasUnsavedDrafts({ owner } = {}) {
  if (!pruneDrafts()) return false;
  return !owner || [...drafts.keys()].some(el => matchOwner(el, owner));
}

function matchOwner(el, owner) {
  if (!owner) return true;
  const meta = captureMeta.get(el);
  const elOwner = meta?.owner || resolveDraftPolicy(el).owner;
  return elOwner === owner;
}

function fieldLifetime(el) {
  const { policy, owner, surface } = resolveDraftPolicy(el);
  const root = el.closest('[data-draft-policy]');
  const previous = lifetimes.get(el);
  if (previous?.policy === policy && previous.owner === owner && previous.surface === surface && previous.root === root) return previous;
  const lifetime = { policy, owner, surface, root };
  lifetimes.set(el, lifetime);
  return lifetime;
}

export function releaseFieldDrafts(container, { owner } = {}) {
  if (!container || typeof container.contains !== 'function') return;
  const isTarget = el => (container === el || container.contains(el)) && matchOwner(el, owner);
  for (const el of [...lifetimes.keys()]) {
    if (isTarget(el)) {
      drafts.delete(el);
      originals.delete(el);
      captureMeta.delete(el);
      lifetimes.delete(el);
    }
  }
}

export function markFieldDraftsClean(container, { owner } = {}) {
  if (!container || typeof container.contains !== 'function') return;
  const isTarget = el => (container === el || container.contains(el)) && matchOwner(el, owner);
  for (const el of [...originals.keys()]) {
    if (isTarget(el)) {
      drafts.delete(el);
      originals.set(el, comparable(el));
    }
  }
}

// Bind success to the submitted fields and their current tracking session, not a later DOM draft.
export function prepareFieldDraftCommit(container, { owner } = {}) {
  const submitted = [...originals.keys()]
    .filter(el => (container === el || container?.contains?.(el)) && matchOwner(el, owner))
    .map(el => ({ el, value: comparable(el), meta: captureMeta.get(el), lifetime: lifetimes.get(el) }));
  return () => {
    for (const item of submitted) {
      if (item.el.isConnected) fieldLifetime(item.el);
      if (lifetimes.get(item.el) !== item.lifetime) continue;
      if (!captureMeta.has(item.el)) captureMeta.set(item.el, item.meta);
      originals.set(item.el, item.value);
      const current = comparable(item.el);
      if (equivalent(current, item.value)) drafts.delete(item.el);
      else drafts.set(item.el, current);
    }
  };
}

export function draftDetails() {
  pruneDrafts();
  const el = [...drafts.keys()].find(field => originals.has(field) && !equivalent(comparable(field), originals.get(field)));
  if (!el) return null;
  const meta = captureMeta.get(el) || resolveDraftPolicy(el);

  const connected = Boolean(el.isConnected);
  const visible = connected
    && !el.hidden
    && !el.hasAttribute('hidden')
    && !el.closest('[hidden], [aria-hidden="true"]')
    && isCssVisible(el, el.ownerDocument?.defaultView);

  return {
    owner: meta.owner || 'generic-field',
    surface: meta.surface || 'unknown',
    reason: 'draft-present',
    fieldRole: fieldRole(el),
    lifecycle: meta.lifecycle || 'edit',
    source: meta.source || 'unknown',
    connected,
    visible
  };
}

registerUnloadGuard('unsaved-field-draft', () => hasUnsavedDrafts(), draftDetails);

export function bindFieldDrafts({ doc = document, win = window, rendered } = {}) {
  originals.clear();
  drafts.clear();
  captureMeta.clear();
  lifetimes.clear();

  const options = { win, rendered };
  let activeGestureTarget = null;

  const checkStale = el => {
    if (el && originals.has(el) && !drafts.has(el) && !isAdmissibleControl(el, options)) {
      originals.delete(el);
      captureMeta.delete(el);
    }
  };

  const captureWithSource = (event, source) => {
    const el = resolveInteractedField(event.target);
    if (!el) {
      checkStale(event.target);
      return;
    }
    if (!isAdmissibleControl(el, options)) {
      checkStale(el);
      return;
    }

    fieldLifetime(el);

    const isNewGesture = source === 'pointer' || source === 'focus' || el !== activeGestureTarget;
    if (isNewGesture) {
      activeGestureTarget = el;
      if (drafts.has(el)) return;
    } else if (originals.has(el)) {
      return;
    }

    const baseline = comparable(el);
    originals.set(el, baseline);
    const { owner, surface, lifecycle } = resolveDraftPolicy(el);
    captureMeta.set(el, { owner, surface, lifecycle, source });
  };

  const onEdit = event => {
    const el = resolveInteractedField(event.target);
    if (!el) return;
    if (!isAdmissibleControl(el, options)) {
      if (!drafts.has(el)) {
        checkStale(el);
        return;
      }
      if (equivalent(comparable(el), originals.get(el))) {
        drafts.delete(el);
      }
      return;
    }
    if (!originals.has(el)) return;
    fieldLifetime(el);
    if (!equivalent(comparable(el), originals.get(el))) {
      drafts.set(el, comparable(el));
    } else {
      drafts.delete(el);
    }
  };

  const onFocusOut = event => {
    const el = resolveInteractedField(event.target);
    if (el) {
      if (activeGestureTarget === el) {
        activeGestureTarget = null;
      }
      checkStale(el);
    }
  };

  const listeners = [
    ['focusin', event => captureWithSource(event, 'focus')],
    ['beforeinput', event => captureWithSource(event, 'beforeinput')],
    ['pointerdown', event => captureWithSource(event, 'pointer'), true],
    ['keydown', event => captureWithSource(event, 'key'), true],
    ['compositionstart', event => captureWithSource(event, 'key'), true],
    ['input', onEdit],
    ['change', onEdit],
    ['compositionend', onEdit],
    ['focusout', onFocusOut],
    ['reset', event => releaseFieldDrafts(event.target)]
  ];
  for (const [type, fn, capture] of listeners) doc.addEventListener(type, fn, capture);

  return () => {
    for (const [type, fn, capture] of listeners) doc.removeEventListener(type, fn, capture);
    drafts.clear();
    originals.clear();
    captureMeta.clear();
    lifetimes.clear();
    activeGestureTarget = null;
  };
}
