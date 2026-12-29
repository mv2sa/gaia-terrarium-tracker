import { requirePorts } from '../../core/ports.js';
import { applyFieldValidity } from '../../core/form-validation.js';
import { experimentalLocalOwner, experimentalRecoveryAuthorityVerified, experimentalFeatureEnabled } from '../../core/experimental-access.js';
import { readAuthState } from '../auth/role.js';
import { createBackupOwnerAccess } from './owner-access.js';
import { buildPolicy, bindPreview, applyRequest, reconcileRequest, auditLines, auditReference, errorCopy } from './retention-contract.js';
import { createCard, renderPreview, confirmation } from './retention-render.js';

const statusCopy = {
  empty: 'No history found for this selection.',
  not_configured: 'Storage is not configured.',
  fail_closed: 'Inspection blocked. Review the reasons below.',
  partial_fail_closed: 'Some evidence could not be verified. Review the blocked scopes.',
  ok: 'Preview complete. Nothing has been deleted.'
};

export function createRetentionController(ctx, capabilities) {
  const { root, document, window } = capabilities;
  const ports = Object.freeze({ document, window, ...requirePorts('retention', capabilities,
    ['currentRole', 'fetch', 'showConfirmDialog', 'refreshHealth', 'conflictingWork']) });
  const host = root.querySelector('[data-retention-mount]');
  const access = createBackupOwnerAccess(ctx, ports, root.parentElement);
  let identity, registry, archive, sensor, work, disposed = false, denial;
  const contention = 'Finish current backup, delivery or restore work first.';
  let interrupted = false;
  let pendingReview;
  const allowed = () => !disposed && access.allowed() && access.active() && experimentalLocalOwner(ctx)
    && ctx.state.restoredReadOnly === false && experimentalRecoveryAuthorityVerified(ctx)
    && experimentalFeatureEnabled(ctx, 'blue_whale');
  const current = op => op === work && !op.detached && !op.signal.aborted && allowed()
    && identity === access.identity() && registry === ctx.state.terrariumsRegistry;

  function syncBackupControls() {
    // Rendering a sibling must never release a dispatched write's admission guard.
    try { capabilities.syncBackupControls?.(); }
    catch { if (archive) archive.status.textContent = 'Reload backup controls after retention finishes.'; }
  }

  function reset() {
    pendingReview = null;
    const previous = work;
    if (previous?.sent) {
      previous.detached = true;
      previous.ui = null;
      interrupted = true;
    } else work = null;
    previous?.resume?.();
    archive = sensor = registry = identity = null;
    root.hidden = true;
    root.setAttribute('aria-busy', 'false');
    host.replaceChildren();
    if (!previous?.sent) previous?.abort();
  }

  function sync() {
    if (disposed) return;
    const decision = ctx.state.experimentalFeatures;
    const probing = decision?.request && !decision.request.feature && !decision.suspended
      && !decision.scopeChanged && access.allowed() && ctx.state.restoredReadOnly === false
      && ctx.state.activeSettingsSubPage === 'data-support'
      && document.getElementById('tab-settings')?.classList.contains('active') !== false;
    // A focus probe temporarily hides the whole section. Only form values and
    // audit text can return; the preview, confirmation and recovery choices expire.
    if (probing && !work?.sent && archive
        && identity === access.identity() && registry === ctx.state.terrariumsRegistry) {
      const saved = { identity, registry, lines: Array.from(archive.audit.children, p => p.textContent),
        forms: [archive, sensor].map(ui => ({ fields: new window.FormData(ui.form),
          open: ui.form.querySelector('details').open, reviewed: Boolean(ui.binding) })) };
      reset();
      pendingReview = saved;
      return;
    }
    if (pendingReview && probing && pendingReview.identity === access.identity()
        && pendingReview.registry === ctx.state.terrariumsRegistry) return;
    const saved = pendingReview;
    pendingReview = null;
    // A focus refresh briefly withdraws admission. Keep the dispatched write
    // single-flight, but don't publish its result until the grant is verified.
    if (work?.sent && !work.detached && probing && identity === access.identity()
        && registry === ctx.state.terrariumsRegistry && access.active()) {
      if (!root.hidden) root.hidden = true;
      return;
    }
    work?.resume?.();
    if (!allowed()) {
      if (archive || !root.hidden) reset();
      return;
    }
    if (archive && root.hidden) root.hidden = false;
    if (denial && denial.owner !== ctx.state.auth.userId) denial = null;
    if (denial) {
      if (root.hidden) root.hidden = false;
      host.textContent = denial.message;
      return;
    }
    if (archive && identity === access.identity() && registry === ctx.state.terrariumsRegistry) return;
    reset();
    identity = access.identity();
    registry = ctx.state.terrariumsRegistry;
    archive = createCard(host, false, registry);
    sensor = createCard(host, true, registry || []);
    if (saved && saved.identity === identity && saved.registry === registry) {
      showAudit(saved.lines);
      [archive, sensor].forEach((ui, index) => restorePolicy(ui, saved.forms[index]));
    }
    else if (interrupted) showAudit([work?.sent ? 'Retention is still running. Keep this page open.' : errorCopy('', true)]);
    root.hidden = false;
    controls();
  }

  function restorePolicy(ui, { fields, open, reviewed }) {
    const selected = new Set(fields.getAll('scope'));
    for (const field of ui.form.elements) {
      if (!field.name) continue;
      if (field.name === 'scope') field.checked = selected.has(field.value);
      else if (field.name === 'all') field.checked = fields.has('all');
      else field.value = fields.get(field.name) ?? '';
      if (['all', 'rule'].includes(field.name)) edit({ target: field });
    }
    ui.form.querySelector('details').open = open;
    if (reviewed) ui.status.textContent = 'Settings refreshed. Preview again to review current coverage.';
  }

  function controls() {
    if (!archive) return;
    root.setAttribute('aria-busy', String(Boolean(work)));
    archive.apply.disabled = Boolean(work) || !applyRequest(archive.binding);
    archive.reconcile.disabled = Boolean(work);
    archive.preview.disabled = Boolean(work);
    sensor.preview.disabled = Boolean(work) || !registry?.length;
    for (const form of [archive.form, sensor.form]) {
      form.inert = Boolean(work?.sent);
    }
  }

  function invalidate(ui) {
    ui.binding = null;
    ui.result.replaceChildren();
    ui.status.textContent = '';
    if (work?.ui === ui && !work.sent) {
      const previous = work;
      work = null;
      previous.abort();
    }
    controls();
  }

  function policy(ui) {
    const fields = new window.FormData(ui.form);
    return buildPolicy({ ...Object.fromEntries(fields), scope: fields.getAll('scope'),
      value: String(fields.get('value') || '').trim() }, ui === sensor, (registry || []).map(t => t.id));
  }

  function recovery() {
    return reconcileRequest(archive.card.querySelector('[name=apply_id]').value.trim(),
      archive.card.querySelector('[name=allInterrupted]').checked);
  }

  function edit(event) {
    if (!archive || work?.sent) return;
    const field = event.target;
    const ui = sensor.card.contains(field) ? sensor : archive;
    invalidate(ui);
    if (!field.form) {
      const id = archive.card.querySelector('[name=apply_id]');
      const all = archive.card.querySelector('[name=allInterrupted]');
      id.disabled = all.checked;
      if (all.checked) id.value = '';
      applyFieldValidity(id, '');
      return;
    }
    if (field.name === 'rule') {
      const input = ui.form.elements.namedItem('value');
      input.value = '';
      input.disabled = !field.value;
      const date = field.value === 'older_than_iso';
      input.inputMode = date ? 'text' : 'numeric';
      input.placeholder = date ? '2025-01-01T00:00:00.000Z' : '';
      input.labels[0].textContent = date ? 'UTC instant (YYYY-MM-DDTHH:mm:ss.sssZ)'
        : field.value === 'keep_days' ? 'Days to keep' : field.value ? 'Points to keep per destination' : 'Rule value';
      applyFieldValidity(input, '');
    }
    if (field.name === 'all') {
      for (const box of ui.form.querySelectorAll('[name=scope]')) {
        box.checked = false;
        box.disabled = field.checked;
      }
    }
    const target = ['all', 'scope'].includes(field.name) ? ui.form.querySelector('[name=scope]') : field;
    if (target?.hasAttribute('aria-invalid')) applyFieldValidity(target, policy(ui).errors[target.name]);
  }

  function begin(ui) {
    if (work || ctx.state.retentionWriteBusy || denial || !allowed() || identity !== access.identity() || registry !== ctx.state.terrariumsRegistry) {
      sync();
      return null;
    }
    work = Object.assign(new AbortController(), { ui });
    controls();
    return work;
  }

  function finish(op) {
    if (work !== op) return;
    if (op.sent) {
      if (!current(op)) interrupted = true;
      ctx.state.retentionWriteBusy = false;
      if (interrupted && archive) showAudit([errorCopy('', true)]);
    }
    work = null;
    sync();
    controls();
    if (op.sent) syncBackupControls();
  }

  function revoke(restored, reference = '') {
    reset();
    const message = restored ? 'Retention is unavailable in restored read-only mode.'
      : `Owner access could not be verified. Sign in and reload. ${reference}`;
    denial = { owner: ctx.state.auth.userId, message };
    root.hidden = false;
    host.textContent = message;
  }

  async function send(op, endpoint, body) {
    const response = await ports.fetch(`/api/backup/retention/${endpoint}`, {
      method: 'POST', cache: 'no-store', signal: op.signal,
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    });
    const data = await response.json().catch(() => null);
    if (work === op && op.sent && !op.detached && root.hidden) await new Promise(resolve => { op.resume = resolve; });
    if (!current(op)) return null;
    const restored = ['BACKUP_RETENTION_RESTORED_READ_ONLY', 'RESTORED_INSTALLATION_READ_ONLY'].includes(data?.code);
    if (restored || response.status === 401 || response.status === 403 || data?.code === 'EXPERIMENTAL_FEATURE_DISABLED') {
      revoke(restored, response.status === 403 && op.sent && data?.code === 'BACKUP_RETENTION_AUTHORITY_REQUIRED'
        ? auditReference(data?.audit_reference) : '');
      return null;
    }
    if (!response.ok) {
      if (op.sent && !data?.partial_apply) showWriteFailure(data?.code, response.status);
      else {
        op.ui.status.textContent = errorCopy(data?.code, op.sent);
        if (op.sent) showAudit(['Partial changes reported.', ...auditLines(data.partial_apply, body, true)]);
      }
      return null;
    }
    if (!data) throw new Error('Missing response');
    return data;
  }

  async function preview(ui) {
    if (work || !ui) return;
    invalidate(ui);
    const { body, errors } = policy(ui);
    let first;
    for (const [key, message] of Object.entries(errors)) {
      const input = ui.form.querySelector(`[name="${key}"]`);
      if (!input) continue;
      const disclosure = input.closest('details');
      if (disclosure) disclosure.open = true;
      applyFieldValidity(input, message, { container: input.closest('fieldset') });
      first ||= input;
    }
    if (Object.keys(errors).length) {
      first?.focus();
      return;
    }
    const op = begin(ui);
    if (!op) return;
    ui.status.textContent = 'Inspecting evidence…';
    try {
      const data = await send(op, ui === sensor ? 'sensor-preview' : 'preview', body);
      if (!data || !current(op) || JSON.stringify(body) !== JSON.stringify(policy(ui).body)) return;
      const binding = bindPreview(body, data);
      renderPreview(ui.result, binding);
      ui.binding = binding;
      ui.status.textContent = statusCopy[data.status];
      if (ui === archive && data.totals.candidate_points && !applyRequest(binding)) {
        ui.status.textContent += ' Apply blocked. Check all selected scopes and preview again.';
      }
    } catch {
      if (current(op)) ui.status.textContent = errorCopy('', false);
    } finally { finish(op); }
  }

  function showAudit(lines) {
    archive.audit.replaceChildren(...lines.map(line => {
      const p = document.createElement('p');
      p.textContent = line;
      return p;
    }));
  }

  function showWriteFailure(code, status) {
    const message = errorCopy(code, true);
    const unknown = errorCopy('', true);
    if (status === 409 && code === 'BACKUP_RETENTION_PREVIEW_STALE') {
      // A stale digest belongs to this preview only.
      archive.status.textContent = message;
      return;
    }
    archive.status.textContent = 'Retention request failed. Review the outcome below.';
    showAudit(message === unknown ? [unknown] : [message, unknown]);
  }

  function revealReviewFocus(target) {
    // Buttons transition all properties. Measure the final focus ring immediately,
    // leaving color and other transitions alone so no later scroll is needed.
    for (const animation of target.getAnimations?.() ?? []) {
      if (['outline-width', 'outline-offset'].includes(animation.transitionProperty)) animation.finish();
    }
    const style = window.getComputedStyle(target);
    const ring = Math.max(0, parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset) || 0);
    const reveal = (scroller, top, bottom) => {
      const box = target.getBoundingClientRect();
      if (!box.height || document.activeElement !== target) return;
      // Round outward: native scrolling can leave a fractional edge and the outline clipped.
      const start = box.top - ring - top;
      const end = box.bottom + ring - bottom;
      const tooTall = box.height + 2 * ring > bottom - top;
      const delta = start < 0 || tooTall ? Math.floor(start) : Math.max(0, Math.ceil(end));
      if (delta) scroller.scrollBy({ top: delta, behavior: 'instant' });
    };

    // Reveal within each scrollport before measuring the remaining page overlap.
    for (let pane = target.parentElement; pane && pane !== document.scrollingElement; pane = pane.parentElement) {
      if (pane.scrollHeight <= pane.clientHeight || !['auto', 'scroll'].includes(window.getComputedStyle(pane).overflowY)) continue;
      const top = pane.getBoundingClientRect().top + pane.clientTop;
      reveal(pane, top, top + pane.clientHeight);
    }
    let top = 0;
    const box = target.getBoundingClientRect();
    for (const bar of document.querySelectorAll('.app-header, .control-panel')) {
      if (!['sticky', 'fixed'].includes(window.getComputedStyle(bar).position)) continue;
      const rect = bar.getBoundingClientRect();
      if (rect.left < box.right && rect.right > box.left && rect.top < window.innerHeight) top = Math.max(top, rect.bottom);
    }
    reveal(window, top, window.innerHeight);
  }

  function restoreReviewFocus(op, reconcile) {
    if (!archive || archive !== op.ui || work || !allowed()) return;
    // The dialog closes while the trigger is disabled. Until layout runs,
    // activeElement can still be inside the dismissed dialog instead of body.
    const active = document.activeElement;
    if (active !== document.body && !active?.closest('#system-dialog-modal[hidden]')) return;
    if ([...document.querySelectorAll('[aria-modal="true"], dialog[open]')]
      .some(el => !el.closest('[hidden]') && window.getComputedStyle(el).display !== 'none')) return;

    const action = reconcile ? archive.reconcile : archive.apply;
    const eligible = el => el.isConnected && !el.closest('[hidden], [inert], [aria-hidden="true"], :disabled, details:not([open])') &&
      el.checkVisibility?.({ visibilityProperty: true, opacityProperty: true }) !== false;
    const target = op.sent || !eligible(action) ? archive.status : action;
    if (!eligible(target) || !target.textContent.trim()) return;
    target.focus({ preventScroll: true });
    if (document.activeElement === target) revealReviewFocus(target);
  }

  async function mutate(reconcile) {
    if (!archive || work) return;
    if (ports.conflictingWork()) {
      archive.status.textContent = contention;
      return;
    }
    const binding = archive.binding;
    const body = reconcile ? recovery() : applyRequest(binding);
    if (!body) {
      if (reconcile) {
        const input = archive.card.querySelector('[name=apply_id]');
        applyFieldValidity(input, 'Enter a valid operation UUID or explicitly choose all interrupted operations.');
        input.focus();
      } else {
        invalidate(archive);
        archive.status.textContent = errorCopy('PREVIEW_STALE');
      }
      return;
    }
    const op = begin(archive);
    if (!op) return;
    try {
      const review = reconcile ? {
        title: 'Reconcile interrupted work?', variant: 'danger', confirmLabel: 'Reconcile',
        scrollable: true, reviewLabel: 'Retention review',
        message: `Update audit records for ${body.apply_id || 'ALL interrupted operations'}. This neither resumes nor reverses deletion.`
      } : confirmation(binding);
      if (!await ports.showConfirmDialog({ ...review, signal: op.signal }) || !current(op)) return;
      const auth = await readAuthState(async (...args) => {
        const response = await ports.fetch(...args);
        if (response.headers?.get('x-gaia-restored-mode') === 'read-only' && current(op)) revoke(true);
        return response;
      }, { signal: op.signal });
      if (!current(op)) return;
      if (!auth.enabled || !auth.authenticated || auth.role !== 'owner' || auth.userId !== ctx.state.auth.userId) {
        revoke(false);
        return;
      }
      const valid = reconcile ? JSON.stringify(recovery()) === JSON.stringify(body)
        : archive.binding === binding && applyRequest(binding)
          && JSON.stringify(policy(archive).body) === JSON.stringify(binding.request);
      if (!valid) {
        invalidate(archive);
        archive.status.textContent = errorCopy('PREVIEW_STALE');
        return;
      }
      if (ports.conflictingWork() || ctx.state.retentionWriteBusy) {
        archive.status.textContent = contention;
        return;
      }
      op.sent = true;
      ctx.state.retentionWriteBusy = true;
      interrupted = false;
      invalidate(archive);
      invalidate(sensor);
      archive.audit.replaceChildren();
      archive.status.textContent = reconcile ? 'Reconciling audit records…' : 'Verifying survivors and applying retention. Keep this page open…';
      const pending = send(op, reconcile ? 'reconcile' : 'apply', body);
      syncBackupControls();
      const data = await pending;
      if (!data || !current(op)) return;
      showAudit(auditLines(data, body));
      archive.status.textContent = reconcile ? 'Audit check complete.' : 'Retention operation complete.';
    } catch {
      if (op.sent && work === op && !op.detached && root.hidden) await new Promise(resolve => { op.resume = resolve; });
      if (current(op)) {
        if (!op.sent) revoke(false);
        else showWriteFailure();
      }
    } finally {
      const owned = current(op);
      finish(op);
      if (owned) restoreReviewFocus(op, reconcile);
      if (op.sent && owned) ports.refreshHealth();
    }
  }

  function bind({ signal = new AbortController().signal } = {}) {
    if (signal.aborted) return;
    access.bind(sync, reset, { signal });
    signal.addEventListener('abort', () => { disposed = true; reset(); }, { once: true });
    for (const type of ['input', 'change']) host.addEventListener(type, edit, { signal });
    host.addEventListener('submit', event => {
      event.preventDefault();
      void preview(event.target === sensor?.form ? sensor : archive);
    }, { signal });
    host.addEventListener('click', event => {
      if (event.target === archive?.apply) void mutate(false);
      if (event.target === archive?.reconcile) void mutate(true);
    }, { signal });
    sync();
  }
  return Object.freeze({ bind, reset, sync, active: () => Boolean(work) });
}
