import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createStagedRestoreController } from '../../public/app/features/backup-restore/staged-restore.js';
import { showToast } from '../../public/app/core/ui-primitives.js';
import { showConfirmDialog } from '../../public/components.js';
import * as settings from '../../public/app/features/settings/state.js';
import { experimentalIdentityKey } from '../../public/app/core/experimental-access.js';
import { ACTIVE_KEY_ID, activeStatus, cleanupTestEnvironment, installBrowserCrypto, ownerContextState,
  stagedJob, stagedPreview, submitOwnerConfirmation } from './backup-owner-test-fixtures.js';
const { activateSettingsSubPage, notifySettingsTabHidden, setupSettingsCollapsibles } = settings;
const source = fs.readFileSync('public/html/14-tab-settings-data-protection-support-manage.html', 'utf8');
const key = 'terrarium_selective_restore_job_v2';
const hash = 'a'.repeat(64);
const preview = { archive_scope: 'selective', checksum_verified: true,
  selection: { terrariums: ['fern'], categories: ['core'] }, categories: [{ id: 'core', status: 'included' }],
  files: [{ path: 'notes/fern/config.json', action: 'write' }], terrariums: [{ id: 'fern', name: 'Fern enclosure', action: 'create' }] };
const job = (extra = {}) => ({ id: 'restore-completion', sha256: hash, status: 'previewed', ...extra });
const response = (data, ok = true) => ({ ok, json: async () => data });
const applied = (extra = {}) => ({ success: true, job_id: 'restore-completion', mode: 'overwrite', files_written: ['notes/fern/config.json'], ...extra });
const warning = applied({ persistence_warning: {
  code: 'RESTORE_APPLY_PERSIST_FAILED', message: 'ENOSPC /private/synthetic-host-path', path: '/private/synthetic-host-path' } });
const keyAccountingWarning = { code: 'BACKUP_KEY_ACCOUNTING_UNCERTAIN' };
const combinedWarning = { ...warning, completion_pending: true, key_accounting_warning: keyAccountingWarning };
const combinedStatus = { status: 'applied', mode: 'overwrite', files_written_count: 1, completion_pending: true,
  persistence_warning: warning.persistence_warning, key_accounting_warning: keyAccountingWarning };
const saved = (extra = {}) => ({ id: 'restore-completion', sha256: hash, mode: 'overwrite', completion_pending: true, ...extra });
let dispose;

function fixture(toast = vi.fn()) {
  document.body.innerHTML = source;
  const ctx = { state: { backupAvailabilityKnown: true, experimentalFeatures: { features: { blue_whale: true } } } };
  const ports = { document, window, fetch: vi.fn(), currentRole: vi.fn(() => 'owner'), isExperimentalEnabled: vi.fn(() => true), isRecoveryAllowed: vi.fn(() => false), showToast: toast,
    showConfirmDialog: vi.fn().mockResolvedValue(true), anySettingsFormDirty: vi.fn(() => false),
    confirmDiscardSettingsChanges: vi.fn().mockResolvedValue(true), onApplied: vi.fn().mockResolvedValue(true), adoptProtectedJob: vi.fn(),
    isProtectedActive: vi.fn(() => false), syncExport: vi.fn(), getManagedRestoreSelections: vi.fn(() => []),
    confirmRestoreMaterial: vi.fn().mockResolvedValue(null), cancelRestoreMaterial: vi.fn(), refreshKeyStatus: vi.fn() };
  const controller = createStagedRestoreController(ctx, ports);
  dispose = controller.bind();
  const ids = { file: 'restore-archive-file', mode: 'restore-mode', apply: 'btn-restore-apply', cancel: 'btn-staged-restore-cancel',
    refresh: 'btn-staged-restore-refresh', output: 'restore-preview-output', recovery: 'staged-restore-recovery',
    accountingWarning: 'restore-key-accounting-warning' };
  const elements = Object.fromEntries(Object.entries(ids).map(([name, id]) => [name, document.getElementById(id)]));
  return { ctx, ports, controller, ...elements };
}

async function stagePending(f, applyWarning = warning) {
  Object.defineProperty(f.file, 'files', { value: [new File(['synthetic zip'], 'synthetic.zip')], configurable: true });
  f.controller.sync();
  f.ports.fetch.mockResolvedValueOnce(response(job({ status: 'uploaded' }))).mockResolvedValueOnce(response(job({ preview })));
  await f.controller.preview();
  f.mode.value = 'overwrite'; f.ports.showToast.mockClear();
  f.ports.fetch.mockResolvedValueOnce(response(applyWarning)); await f.controller.apply();
}

function statusOnly(f, status = {}) {
  f.ports.fetch.mockResolvedValueOnce(response(job({ status: 'applied', completion_pending: true, mode: 'overwrite', ...status })));
}
function uploadedStatus(f, { id, sha256 } = f.pointer) {
  f.ports.fetch.mockResolvedValueOnce(response({ id, sha256, status: 'uploaded', mode: null,
    size: 512, created_at: Date.now(), previewed_at: null, applied_at: null, error: null, files_written_count: 0 }));
}
async function reviewForDialog(f, action) {
  const resume = action === 'Resume';
  if (action === 'Finish' || resume) statusOnly(f, resume ? { status: 'interrupted', completion_pending: undefined } : {});
  else uploadedStatus(f);
  await f.controller.recover();
  if (action === 'Finish') return;
  previewResponse(f, resume ? { status: 'interrupted', mode: 'overwrite' } : { mode: null });
  await f.controller.preview();
  if (resume) return;
  f.mode.value = 'overwrite';
  f.mode.dispatchEvent(new Event('change', { bubbles: true }));
  expect(JSON.parse(localStorage.getItem(key))).toEqual(uploadPointer);
}
function previewResponse(f, extra = {}) {
  f.ports.fetch.mockResolvedValueOnce(response(job({ preview, ...extra })));
}

afterEach(() => { dispose?.(); dispose = null; window.localStorage.clear(); vi.restoreAllMocks(); document.body.innerHTML = ''; });

function coldStart() {
  const f = fixture(showToast);
  f.ctx.state.auth = { role: 'owner' };
  Object.assign(f.ctx.state.experimentalFeatures, { authorityVerified: true, identity: experimentalIdentityKey(f.ctx) });
  const splash = document.createElement('section');
  splash.id = 'app-loading-splash';
  document.body.prepend(splash);
  const panel = document.getElementById('data-protection-section');
  return { ...f, splash, panel };
}

async function noticesAfterHandoff() {
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  return [...document.querySelectorAll('.toast[role="status"]')].map(el => el.textContent);
}

const uploadPointer = { id: 'restore-completion', sha256: hash };
function workspaceFixture(enabled, pointer = { ...uploadPointer, mode: 'overwrite' }) {
  const f = fixture();
  f.ctx.state.auth = { role: 'owner', userId: 'synthetic' };
  Object.assign(f.ctx.state.experimentalFeatures, { authorityVerified: true, identity: experimentalIdentityKey(f.ctx) });
  f.ports.isExperimentalEnabled.mockReturnValue(enabled);
  f.ports.isRecoveryAllowed.mockReturnValue(true);
  document.body.insertAdjacentHTML('beforeend', '<form id="baseline-form"><input></form><form id="config-form" inert></form>');
  localStorage.setItem(key, JSON.stringify(pointer));
  const rebind = () => {
    dispose();
    f.controller = createStagedRestoreController(f.ctx, f.ports);
    dispose = f.controller.bind();
    return f.controller.recover();
  };
  const checkHold = (held, expected = held ? pointer : null, editor = document.getElementById('baseline-form')) => {
    expect(editor.hasAttribute('inert')).toBe(held);
    expect(document.getElementById('config-form').hasAttribute('inert')).toBe(true);
    expect(document.querySelectorAll('[data-restore-editor-hold]')).toHaveLength(held ? 1 : 0);
    expect(JSON.parse(localStorage.getItem(key))).toEqual(expected);
  };
  return Object.assign(f, { pointer, rebind, checkHold });
}

describe('restore ownership at asynchronous boundaries', () => {
  for (const enabled of [false, true]) {
    it.each(['status', 'preview', 'apply', 'finish'])('retains Finish before key accounting from %s, enabled: ' + enabled, async phase => {
      const f = workspaceFixture(enabled);
      if (phase === 'status' || phase === 'finish') statusOnly(f, phase === 'status' ? combinedStatus : {});
      else statusOnly(f, { status: 'uploaded', completion_pending: undefined });
      const keyRead = Promise.withResolvers();
      f.ports.refreshKeyStatus.mockReturnValueOnce(keyRead.promise);
      async function discover() {
        await f.controller.recover();
        if (phase === 'status') return;
        if (phase !== 'finish') {
          previewResponse(f, phase === 'preview' ? combinedStatus : {});
          await f.controller.preview();
          if (phase === 'preview') return;
          f.mode.value = 'overwrite';
        }
        f.ports.fetch.mockResolvedValueOnce(response(combinedWarning));
        await f.controller.apply();
      }
      const old = discover();
      await vi.waitFor(() => expect(f.ports.refreshKeyStatus).toHaveBeenCalledOnce());
      const early = JSON.parse(localStorage.getItem(key));
      // Simulate optional storage retaining only the original route to this archive.
      localStorage.setItem(key, JSON.stringify({ id: f.pointer.id, sha256: hash }));
      f.ports.fetch.mockRejectedValueOnce(new Error('offline'));
      await f.rebind();
      keyRead.resolve(); await old;
      expect(early).toEqual(saved());
      expect(f.controller.model.job).toMatchObject(saved());
      expect(f.apply.disabled).toBe(true);
      expect(f.cancel.hidden).toBe(true);
      expect(document.getElementById('baseline-form').hasAttribute('inert')).toBe(true);
      f.ports.fetch.mockResolvedValueOnce(response({ code: 'RESTORE_JOB_NOT_FOUND' }, false));
      await f.rebind();
      expect(f.controller.model.job).toMatchObject(saved());
      expect(f.ports.onApplied).not.toHaveBeenCalled();
      const calls = f.ports.fetch.mock.calls.length;
      await f.controller.cancel(); await f.controller.apply();
      expect(f.ports.fetch).toHaveBeenCalledTimes(calls);
      statusOnly(f); await f.controller.refresh();
      expect(f.apply.textContent).toBe('Finish restore');
      expect(f.apply.disabled).toBe(false);
      f.ports.fetch.mockResolvedValueOnce(response(applied()));
      await f.controller.apply();
      expect(JSON.parse(f.ports.fetch.mock.lastCall[1].body)).toEqual({ mode: 'overwrite', sha256: hash, completion_only: true });
      expect(f.ports.onApplied).toHaveBeenCalledOnce();
      f.checkHold(false);
    });
  }

  it.each([{ completion_pending: 'true' }, { completion_pending: false, persistence_warning: warning.persistence_warning },
    { status: 'failed', live_writes_performed: false, files_written_count: 0 }, { status: 'interrupted', mode: 'additive' },
    { status: 'interrupted', completion_pending: true }, { status: 'interrupted', persistence_warning: warning.persistence_warning }])(
    'rejects conflicting evidence for a known pending completion: %j', async status => {
      const f = workspaceFixture(true);
      localStorage.setItem(key, JSON.stringify(saved()));
      statusOnly(f, { completion_pending: undefined, ...status });
      await f.controller.recover();
      expect(f.controller.model.job).toMatchObject(saved());
      expect(f.cancel.hidden).toBe(true);
      expect(f.apply.disabled).toBe(true);
      expect(f.ports.onApplied).not.toHaveBeenCalled();
      expect(document.getElementById('baseline-form').hasAttribute('inert')).toBe(true);
      expect(JSON.parse(localStorage.getItem(key))).toEqual(saved());
    });

  it.each(['restore-preview-output', 'restore-mode', 'btn-restore-apply', 'restore-passphrase', 'unrelated'])(
    'moves focus only when replacing the occupied review control: %s', async id => {
      const f = workspaceFixture(true, uploadPointer);
      document.body.insertAdjacentHTML('beforeend', '<button id="unrelated">Other action</button>');
      await reviewForDialog(f);
      const target = document.getElementById(id);
      target.focus();
      expect(document.activeElement).toBe(target);
      replace({ ...replacement, id: f.pointer.id });
      window.dispatchEvent(new StorageEvent('storage', { key }));
      expect(document.activeElement).toBe(id === 'unrelated' ? target : f.recovery);
      expect(f.recovery.textContent).toContain('Reload the page');
      expect(f.apply.disabled).toBe(true);
      expect(f.ports.fetch).toHaveBeenCalledTimes(2);
    });

  const terminal = { status: 'applied', mode: 'overwrite', completion_pending: false, key_accounting_warning: keyAccountingWarning };
  const replacement = { id: 'other-archive', mode: 'overwrite', sha256: 'b'.repeat(64) };
  const replace = value => localStorage.setItem(key, JSON.stringify(value));
  function retired(f, expected = replacement) {
    expect(JSON.parse(localStorage.getItem(key))).toEqual(expected);
    expect(f.controller.model.preview).toBeNull();
    expect([f.apply, f.cancel, f.refresh, document.getElementById('btn-restore-dry-run')].every(x => x.disabled || x.hidden)).toBe(true);
    expect(f.recovery.hidden).toBe(false);
    expect(f.recovery.textContent).toContain('Reload the page');
    expect(f.output.textContent).not.toMatch(/Reloading|Reviewing|Applying/);
    expect(f.ports.showToast).not.toHaveBeenCalled();
  }

  it.each(['status', 'repeat preview'])('protects a confirmed %s while key accounting is unavailable', async phase => {
    const f = workspaceFixture(false);
    const pending = Promise.withResolvers();
    f.ports.refreshKeyStatus.mockReturnValueOnce(pending.promise);
    if (phase === 'repeat preview') {
      statusOnly(f, { status: 'uploaded', completion_pending: undefined });
      await f.controller.recover();
    }
    statusOnly(f, { ...terminal, ...(phase === 'repeat preview' ? { preview } : {}) });
    const old = phase === 'status' ? f.controller.recover() : f.controller.preview();
    await vi.waitFor(() => expect(f.ports.refreshKeyStatus).toHaveBeenCalledOnce());
    const editor = document.getElementById('baseline-form');
    const before = editor.hasAttribute('inert');
    f.ports.fetch.mockRejectedValueOnce(new Error('offline'));
    await f.rebind();
    pending.resolve(); await old;
    expect(before).toBe(true);
    f.checkHold(true);
    expect(f.ports.onApplied).not.toHaveBeenCalled();
    statusOnly(f, terminal); await f.controller.refresh();
    f.checkHold(false);
    expect(f.ports.onApplied).toHaveBeenCalledOnce();
    expect(f.ports.fetch.mock.calls.filter(([url]) => url.endsWith('/apply'))).toHaveLength(0);
  });

  it.each(['refresh', 'apply', 'finish', 'cancel', 'preview', 'digest', 'discard', 'late apply', 'late finish', 'late cancel', 'late preview'])(
    'retires a replaced archive during %s without overwriting the newer pointer', async phase => {
      const f = workspaceFixture(true);
      const finish = phase.includes('finish');
      if (finish) replace(saved());
      statusOnly(f, finish ? {} : { status: 'uploaded', completion_pending: undefined });
      await f.controller.recover();
      if (!finish) { previewResponse(f); await f.controller.preview(); }
      f.ports.fetch.mockClear(); f.ports.showToast.mockClear();
      const next = phase === 'digest' ? { ...replacement, id: f.pointer.id } : replacement;
      const boundary = Promise.withResolvers();
      const action = phase.includes('cancel') ? 'cancel' : phase.includes('preview') ? 'preview' : phase === 'refresh' ? 'refresh' : 'apply';
      const dispatched = phase.startsWith('late') || action === 'refresh';
      if (dispatched) f.ports.fetch.mockReturnValueOnce(boundary.promise);
      else if (phase === 'discard') {
        f.ports.anySettingsFormDirty.mockReturnValueOnce(true);
        f.ports.confirmDiscardSettingsChanges.mockReturnValueOnce(boundary.promise);
      } else if (action !== 'preview') f.ports.showConfirmDialog.mockReturnValueOnce(boundary.promise);
      else replace(next);
      const work = f.controller[action]();
      if (action !== 'preview' || dispatched) {
        const port = dispatched ? f.ports.fetch : phase === 'discard' ? f.ports.confirmDiscardSettingsChanges : f.ports.showConfirmDialog;
        await vi.waitFor(() => expect(port).toHaveBeenCalledOnce());
        replace(next);
        const result = action === 'cancel' ? { status: 'aborted' } : action === 'apply' ? applied() : job({ preview });
        boundary.resolve(dispatched ? response(result) : true);
      } else expect(f.ports.showConfirmDialog).not.toHaveBeenCalled();
      await work;
      await f.controller.apply(); await f.controller.preview(); await f.controller.cancel(); await f.controller.refresh();
      retired(f, next);
      expect(f.ports.fetch).toHaveBeenCalledTimes(dispatched ? 1 : 0);
      expect(f.ports.onApplied).not.toHaveBeenCalled();
    });

  it('retires the old job when another tab replaces it, without leaking confirmation material', async () => {
    const f = workspaceFixture(true);
    statusOnly(f, { status: 'interrupted', completion_pending: undefined });
    await f.controller.recover();
    f.ports.showToast.mockClear();
    const passphrase = document.getElementById('restore-passphrase');
    passphrase.value = randomUUID();
    replace(replacement);
    window.dispatchEvent(new StorageEvent('storage', { key }));
    retired(f);
    expect(passphrase.value).toBe('');
    expect(f.ports.fetch).toHaveBeenCalledOnce();
    expect(document.getElementById('baseline-form').hasAttribute('inert')).toBe(true);
  });

  it.each([
    'replacement', 'queued replacement', 'tab', 'subpage', 'queued exit', 'collapse', 'pagehide', 'status read', 'same view'
  ])('scopes the preview notice without retiring a separate result: %s', async move => {
    const f = fixture(showToast);
    const panel = document.getElementById('data-protection-section');
    panel.hidden = move.startsWith('queued');
    if (move === 'collapse') setupSettingsCollapsibles();
    replace(saved({ completion_pending: false }));
    statusOnly(f, { status: 'uploaded', completion_pending: undefined });
    await f.controller.recover();
    previewResponse(f); await f.controller.preview();
    const notice = document.querySelector('.toast.success');
    expect(notice.textContent).toBe(panel.hidden ? '' : 'Restore preview ready. Review it before applying.');
    showToast('Separate status', 'info');
    expect(document.querySelectorAll('.toast')).toHaveLength(2);
    const status = Promise.withResolvers();
    if (move === 'status read') f.ports.fetch.mockReturnValueOnce(status.promise);
    const pending = move === 'status read' && f.controller.refresh();
    if (move.endsWith('replacement')) {
      replace(replacement);
      window.dispatchEvent(new StorageEvent('storage', { key }));
    } else if (move === 'collapse') panel.querySelector('.settings-section-toggle').click();
    else if (move === 'pagehide') window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
    else if (move === 'tab') notifySettingsTabHidden();
    else activateSettingsSubPage(move === 'same view' ? 'data-support' : 'setup-hardware');
    expect(notice.isConnected).toBe(move === 'same view');
    status.resolve(response(job({ status: 'uploaded' })));
    await pending;
    expect(await noticesAfterHandoff()).toEqual(['Separate status']);
    expect(document.querySelectorAll('.toast')).toHaveLength(move === 'same view' ? 2 : 1);
  });

  it('does not replace another tab’s pointer when the initial upload finishes late', async () => {
    const f = fixture();
    Object.defineProperty(f.file, 'files', { value: [new File(['synthetic'], 'first.zip')] });
    const upload = Promise.withResolvers();
    f.ports.fetch.mockReturnValueOnce(upload.promise);
    const request = f.controller.preview();
    replace(replacement);
    upload.resolve(response(job({ status: 'uploaded' })));
    await request;
    retired(f);
    expect(f.ports.fetch).toHaveBeenCalledOnce();
  });

  it.each(['replace review', 'replace discard', 'leave discard', 'decline', 'accept'])(
    'binds both restore dialogs to the reviewed archive and retains the draft: %s', async decision => {
      const f = workspaceFixture(true, uploadPointer);
      settings.init({ deps: { showConfirmDialog } });
      settings.activateSettingsSubPage('data-support');
      const field = document.querySelector('#baseline-form input');
      field.id = 'synthetic-care';
      settings.markSettingsFormClean('enclosureBaseline');
      field.value = 'unsaved care edit';
      f.ports.showConfirmDialog.mockImplementation(showConfirmDialog);
      f.ports.anySettingsFormDirty.mockImplementation(settings.anySettingsFormDirty);
      f.ports.confirmDiscardSettingsChanges.mockImplementation(settings.confirmDiscardSettingsChanges);
      await reviewForDialog(f);

      // Even an accepted request must retain the pause if recording completion fails.
      f.ports.fetch.mockResolvedValueOnce(response(warning));
      const request = f.controller.apply();
      const [modal, confirm, cancel] = ['modal', 'confirm', 'cancel'].map(id => document.getElementById(`system-dialog-${id}`));
      const { signal } = f.ports.showConfirmDialog.mock.calls[0][0];
      const replaced = decision.startsWith('replace');
      const accepted = decision === 'accept';
      try {
        expect(modal.hidden).toBe(false);
        expect(modal.textContent).toContain(f.pointer.sha256);
        expect(confirm.textContent).toBe('Apply restore');
        if (decision === 'replace review') {
          expect(f.ports.confirmDiscardSettingsChanges).not.toHaveBeenCalled();
        } else {
          confirm.click();
          await vi.waitFor(() => expect(confirm.textContent).toBe('Discard changes'));
          expect(modal.hidden).toBe(false);
          expect(f.ports.confirmDiscardSettingsChanges.mock.calls[0][0].signal).toBe(signal);
        }
        if (replaced || decision === 'leave discard') {
          if (replaced) {
            replace(replacement);
            window.dispatchEvent(new StorageEvent('storage', { key }));
          } else settings.activateSettingsSubPage('setup-hardware');
          expect(modal.hidden).toBe(true);
          expect(signal.aborted).toBe(true);
          confirm.click(); // A late activation cannot authorize the old job.
        } else {
          // Refusing a move while discard is pending leaves this decision live.
          expect(await settings.switchSettingsSubPage('setup-hardware')).toBe(false);
          window.dispatchEvent(new PopStateEvent('popstate'));
          expect(modal.hidden).toBe(false);
          (accepted ? confirm : cancel).click();
        }
        await request;
        expect(modal.hidden).toBe(true);
        expect(field.value).toBe('unsaved care edit');
        expect(settings.isSettingsFormDirty('enclosureBaseline')).toBe(true);
        expect(f.ports.fetch.mock.calls.filter(([url]) => url.endsWith('/apply'))).toHaveLength(Number(accepted));
        expect(f.ports.onApplied).not.toHaveBeenCalled();
        f.checkHold(accepted || replaced, replaced ? replacement : accepted ? saved() : uploadPointer, field.form);
      } finally {
        cancel.click();
        settings.resetSettingsDirtyTrackers(['enclosureBaseline']);
      }
    });

  it.each(['Apply', 'Resume', 'Finish', 'Cancel', 'BFCache', 'unload'])(
    'retires %s on departure and ignores a late activation', async action => {
      const finish = action === 'Finish', resume = action === 'Resume';
      const f = workspaceFixture(!finish, finish || resume ? undefined : uploadPointer);
      await reviewForDialog(f, action);
      f.ports.fetch.mockClear().mockResolvedValue(response(warning));
      f.ports.showConfirmDialog.mockImplementation(showConfirmDialog);
      const work = action === 'Cancel' ? f.controller.cancel() : f.controller.apply();
      const [modal, confirm] = ['modal', 'confirm'].map(id => document.getElementById(`system-dialog-${id}`));
      const hiding = action === 'BFCache' || action === 'unload';
      expect(confirm.textContent).toContain(hiding ? 'Apply' : action);
      expect(modal.hidden).toBe(false);
      const pointer = localStorage.getItem(key);
      if (hiding) window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: action === 'BFCache' }));
      else if (resume) settings.activateSettingsSubPage('setup-hardware');
      else settings.notifySettingsTabHidden();
      const dismissed = modal.hidden;
      confirm.click();
      await work;
      expect(f.ports.fetch).not.toHaveBeenCalled();
      expect(dismissed).toBe(true);
      expect(localStorage.getItem(key)).toBe(pointer);
      f.checkHold(finish || resume, JSON.parse(pointer));
    });

  it('does not dispatch a retired approval or clear another operation’s busy flag', async () => {
    const f = workspaceFixture(true, uploadPointer);
    await reviewForDialog(f);
    const consent = Promise.withResolvers();
    f.ports.showConfirmDialog.mockReturnValueOnce(consent.promise);
    const work = f.controller.apply();
    f.ctx.state.dataProtectionBusy = true;
    settings.notifySettingsTabHidden();
    expect(f.ctx.state.dataProtectionBusy).toBe(true);
    f.ctx.state.dataProtectionBusy = false;
    settings.activateSettingsSubPage('data-support');
    f.ports.fetch.mockClear().mockResolvedValue(response(warning));
    const entry = document.getElementById('restore-passphrase');
    entry.value = 'new entry';
    consent.resolve(true);
    await work;
    expect(f.ports.fetch).not.toHaveBeenCalled();
    expect(entry.value).toBe('new entry');
    await f.controller.apply();
    expect(f.ports.showConfirmDialog).toHaveBeenCalledTimes(2);
    expect(f.ports.fetch).toHaveBeenCalledOnce();
    expect(JSON.parse(localStorage.getItem(key)).completion_pending).toBe(true);
  });

  it('preserves a background status read and an unrelated prompt on a Settings exit', async () => {
    const f = workspaceFixture(false);
    const reply = Promise.withResolvers();
    f.ports.fetch.mockReturnValueOnce(reply.promise);
    const status = f.controller.recover();
    const prompt = showConfirmDialog({ title: 'Other action' });
    notifySettingsTabHidden();
    expect(document.getElementById('system-dialog-modal').hidden).toBe(false);
    document.getElementById('system-dialog-cancel').click();
    await expect(prompt).resolves.toBe(false);
    reply.resolve(response(job(combinedStatus)));
    await status;
    expect(f.controller.model.job.completion_pending).toBe(true);
    expect(document.getElementById('baseline-form').hasAttribute('inert')).toBe(true);
    expect(f.ports.fetch).toHaveBeenCalledOnce();
  });

  it('revokes the actual confirmation signal when another tab supersedes a live review', async () => {
    const f = workspaceFixture(true, uploadPointer);
    await reviewForDialog(f);
    const consent = Promise.withResolvers();
    f.ports.showConfirmDialog.mockReturnValueOnce(consent.promise);
    const request = f.controller.apply();
    const { signal } = f.ports.showConfirmDialog.mock.calls[0][0];
    replace(replacement);
    window.dispatchEvent(new StorageEvent('storage', { key }));
    consent.resolve(true);
    await request;
    expect(signal.aborted).toBe(true);
    expect(f.ports.fetch).toHaveBeenCalledTimes(2);
    expect(f.ports.onApplied).not.toHaveBeenCalled();
    expect(JSON.parse(localStorage.getItem(key))).toEqual(replacement);
  });
});

describe('same-archive care pause across binding replacement', () => {
  for (const enabled of [false, true]) {
    it.each(['failed', 'deferred', 'in flight'])('keeps a cold applied job paused during %s reload, enabled: ' + enabled, async phase => {
      const f = workspaceFixture(enabled);
      statusOnly(f, { completion_pending: false });
      const late = Promise.withResolvers();
      if (phase === 'deferred') f.ports.anySettingsFormDirty.mockReturnValueOnce(true);
      f.ports.confirmDiscardSettingsChanges.mockResolvedValueOnce(false);
      if (phase !== 'deferred') f.ports.onApplied.mockResolvedValueOnce(phase === 'failed' ? false : late.promise);
      const first = f.controller.recover();
      await vi.waitFor(() => expect(f.controller.model.job?.workspacePending).toBe(true));
      f.checkHold(true);
      const retired = dispose;
      retired();
      const pausedAtAbort = document.getElementById('baseline-form').hasAttribute('inert');
      const read = Promise.withResolvers();
      f.ports.fetch.mockReturnValueOnce(read.promise);
      const second = f.rebind();
      late.resolve(true);
      await first;
      retired();
      const pausedDuringRead = document.getElementById('baseline-form').hasAttribute('inert');
      read.reject(new Error('offline'));
      await second;
      f.checkHold(true);
      expect([pausedAtAbort, pausedDuringRead]).toEqual([true, true]);
      expect(f.apply.disabled).toBe(true);
      f.ports.fetch.mockRejectedValueOnce(new Error('offline'));
      await f.rebind();
      f.checkHold(true);
      statusOnly(f, { completion_pending: false });
      const verified = Promise.withResolvers();
      f.ports.onApplied.mockReturnValueOnce(verified.promise);
      const retry = f.controller.refresh();
      await vi.waitFor(() => expect(f.controller.model.job?.reloadingWorkspace).toBe(true));
      f.checkHold(true);
      verified.resolve(true);
      await retry;
      f.checkHold(false);
      expect(f.ports.fetch.mock.calls.map(([url, options]) => [url, options.method ?? 'GET']))
        .toEqual(Array(4).fill(['/api/backup/restore/jobs/restore-completion', 'GET']));
    });
  }

  it.each(['wrong id', 'wrong hash', 'conflicting status', 'expired', 'lost authority', 'new owner'])(
    'requires verified workspace hydration across %s', async boundary => {
      const f = workspaceFixture(false);
      statusOnly(f, { completion_pending: false });
      f.ports.onApplied.mockResolvedValueOnce(false);
      await f.controller.recover();
      const read = Promise.withResolvers();
      f.ports.fetch.mockReturnValueOnce(read.promise);
      const next = f.rebind();
      if (boundary === 'lost authority') f.ctx.state.experimentalFeatures.authorityVerified = false;
      if (boundary === 'new owner') f.ctx.state.auth.userId = 'replacement';
      const changes = { 'wrong id': { id: 'other' }, 'wrong hash': { sha256: 'b'.repeat(64) },
        'conflicting status': { status: 'failed', files_written_count: 0, live_writes_performed: false } };
      f.ports.onApplied.mockResolvedValueOnce(false);
      read.resolve(boundary === 'expired' ? response({ code: 'RESTORE_JOB_NOT_FOUND' }, false)
        : response(job({ status: 'applied', mode: 'overwrite', completion_pending: false, ...changes[boundary] })));
      await next;
      f.checkHold(true);
      expect(f.ports.onApplied).toHaveBeenCalledTimes(boundary === 'expired' ? 2 : 1);
      expect(f.ports.fetch).toHaveBeenCalledTimes(2);
      expect(f.apply.disabled).toBe(true);
    });

  it.each(['absent', 'corrupt', 'replaced', 'already verified'])('does not strand an unrelated editor: %s', async boundary => {
    const f = workspaceFixture(true);
    statusOnly(f, { completion_pending: false });
    f.ports.onApplied.mockResolvedValueOnce(boundary === 'already verified');
    await f.controller.recover();
    dispose();
    if (boundary === 'absent') localStorage.removeItem(key);
    if (boundary === 'corrupt') localStorage.setItem(key, '{');
    if (boundary === 'replaced') {
      const upload = { id: f.pointer.id, sha256: 'b'.repeat(64) };
      localStorage.setItem(key, JSON.stringify(upload));
      uploadedStatus(f, upload);
    }
    await f.rebind();
    expect(document.getElementById('baseline-form').hasAttribute('inert')).toBe(false);
    expect(document.getElementById('config-form').hasAttribute('inert')).toBe(true);
    expect(document.querySelector('[data-restore-editor-hold]')).toBeNull();
    expect(f.ports.fetch).toHaveBeenCalledTimes(boundary === 'replaced' ? 2 : 1);
  });

  it('keeps a possible dispatch paused when the same job still reports uploaded', async () => {
    const f = workspaceFixture(true);
    uploadedStatus(f);
    await f.controller.recover();
    f.checkHold(true);
    expect(f.apply.disabled).toBe(true);
    expect(f.ports.fetch.mock.calls.map(([url, options]) => [url, options.method ?? 'GET']))
      .toEqual([['/api/backup/restore/jobs/restore-completion', 'GET']]);
    expect(f.ports.onApplied).not.toHaveBeenCalled();
  });

  it.each(['pending', 'interrupted', 'applied'])('hands off %s without stale controller effects', async state => {
    const f = workspaceFixture(true);
    statusOnly(f, { status: state === 'interrupted' ? state : 'applied', completion_pending: state === 'pending' });
    f.ports.onApplied.mockResolvedValueOnce(false);
    await f.controller.recover();
    const original = f.controller, oldDispose = dispose;
    // Binding a new controller can itself dispose the old one.
    const next = createStagedRestoreController(f.ctx, f.ports);
    dispose = next.bind();
    const read = Promise.withResolvers();
    f.ports.fetch.mockReturnValueOnce(read.promise);
    const recovery = next.recover();
    const current = f.ctx.state.stagedBackupRestore;
    oldDispose(); original.sync(); original.reset(); original.bind();
    await original.recover(); await original.preview(); await original.apply();
    read.reject(new Error('offline'));
    await recovery;
    expect(document.getElementById('baseline-form').hasAttribute('inert')).toBe(true);
    expect(f.ctx.state.stagedBackupRestore).toBe(current);
    expect(current.job.id).toBe(f.pointer.id);
    expect(f.ports.fetch).toHaveBeenCalledTimes(2);
    expect(f.ports.showConfirmDialog).not.toHaveBeenCalled();
    next.reset();
    expect(document.getElementById('baseline-form').hasAttribute('inert')).toBe(false);
    expect(document.getElementById('config-form').hasAttribute('inert')).toBe(true);
  });

  it('lets a freshly verified owner hydrate the same archive in a replacement context', async () => {
    const f = workspaceFixture(false);
    statusOnly(f, { completion_pending: false });
    f.ports.onApplied.mockResolvedValueOnce(false);
    await f.controller.recover();
    dispose();
    f.ctx = { state: { backupAvailabilityKnown: true, auth: { role: 'owner', userId: 'next-owner' } } };
    f.ctx.state.experimentalFeatures = { authorityVerified: true, identity: experimentalIdentityKey(f.ctx) };
    f.ports.fetch.mockRejectedValueOnce(new Error('offline'));
    await f.rebind();
    f.checkHold(true);
    statusOnly(f, { completion_pending: false });
    await f.controller.refresh();
    f.checkHold(false);
    expect(f.ports.fetch).toHaveBeenCalledTimes(3);
  });

  it.each(['status', 'hydration'])('does not clear a replacement pointer during %s', async phase => {
    const f = workspaceFixture(true);
    statusOnly(f, { completion_pending: false });
    f.ports.onApplied.mockResolvedValueOnce(false);
    await f.controller.recover();
    const read = Promise.withResolvers(), reload = Promise.withResolvers(), started = Promise.withResolvers();
    f.ports.fetch.mockReturnValueOnce(read.promise);
    f.ports.onApplied.mockImplementationOnce(() => {
      f.ctx.state.evidenceEpoch = 1; // The workspace registry refresh invalidates prior reads.
      started.resolve();
      return reload.promise;
    });
    const recovery = f.rebind();
    read.resolve(response(job({ status: 'applied', mode: 'overwrite', completion_pending: false })));
    if (phase === 'hydration') await started.promise;
    const replacement = { ...f.pointer, id: 'new-job' };
    localStorage.setItem(key, JSON.stringify(replacement));
    reload.resolve(true);
    await recovery;
    expect(JSON.parse(localStorage.getItem(key))).toEqual(replacement);
    expect(document.getElementById('baseline-form').hasAttribute('inert')).toBe(true);
    expect(f.recovery.textContent).toContain('Reload the page');
    expect(f.ports.fetch).toHaveBeenCalledTimes(2);
    expect(f.ports.onApplied).toHaveBeenCalledTimes(phase === 'status' ? 1 : 2);
  });
});

describe('staged restore terminal-record recovery', () => {
  it.each(['default', 'other', 'not registered', 'unknown explicit', 'different read'])(
    'trusts only the default established by the initial pending registry: %s', async result => {
      const f = coldStart();
      f.panel.hidden = true;
      const state = f.ctx.state;
      Object.assign(state, { activeTerrarium: result === 'unknown explicit' ? 'missing-64' : null,
        defaultTerrarium: null, terrariumsRegistry: [], registryRequestSequence: 1, registryReadinessKnown: false });
      localStorage.setItem(key, JSON.stringify(saved()));
      statusOnly(f);
      await f.controller.recover();
      expect(f.controller.active()).toBe(true);
      Object.assign(state, { activeTerrarium: state.activeTerrarium || (result === 'other' ? 'fern' : 'canopy-47'),
        defaultTerrarium: 'canopy-47', terrariumsRegistry: result === 'not registered' ? [] : [{ id: 'canopy-47' }, { id: 'fern' }],
        registryRequestSequence: result === 'different read' ? 2 : 1, registryReadinessKnown: true,
        registryNeedsSetup: false, registryReadinessScope: 'real' });
      f.splash.hidden = true;
      expect(await noticesAfterHandoff()).toEqual(result === 'default' ? ['A staged restore is waiting to finish in Settings → Data & Support.'] : []);
      expect(f.ports.fetch).toHaveBeenCalledOnce();
    });

  it.each(['pending', 'interrupted', 'completed'])('keeps a live result unique across the splash fade: %s', async kind => {
    const f = coldStart();
    document.body.classList.add('app-shell-ready');
    try {
      f.panel.hidden = false;
      localStorage.setItem(key, JSON.stringify(saved({ completion_pending: kind === 'pending' })));
      statusOnly(f, { status: kind === 'interrupted' ? 'interrupted' : 'applied', completion_pending: kind === 'pending' });
      await f.controller.recover();
      const published = f.output.firstChild;
      expect(published.textContent).toMatch(/completion is not recorded|Restore interrupted|Restore applied/);
      f.splash.hidden = true;
      expect(await noticesAfterHandoff()).toEqual([]);
      expect(f.output.firstChild).toBe(published);
    } finally { document.body.classList.remove('app-shell-ready'); }
  });

  it.each(['managed-key', 'recovery-file'])('rebinds real Owner confirmation for interrupted %s review', async sourceValue => {
    vi.resetModules();
    const backup = await import('../../public/app/features/backup-restore/index.js');
    installBrowserCrypto();
    document.body.innerHTML = source;
    document.getElementById('data-protection-section').hidden = false;
    const state = ownerContextState();
    const ctx = { state, deps: { document, window, showToast, getActiveTabId: () => 'tab-settings' } };
    Object.assign(state.experimentalFeatures, { features: { blue_whale: false }, authorityVerified: true, identity: experimentalIdentityKey(ctx) });
    const job = stagedJob({ status: 'interrupted', mode: 'overwrite' });
    localStorage.setItem(key, JSON.stringify(job));
    const writes = [];
    vi.stubGlobal('fetch', vi.fn(async (path, options = {}) => {
      if (options.method === 'POST') writes.push(path);
      if (path === '/api/backup/keys/status') return response(activeStatus());
      if (path === '/api/backup/keys/confirm') return response({ grant: 'synthetic', expiresAt: new Date(Date.now() + 60000).toISOString() });
      if (path.endsWith('/preview')) return response({ ...job, preview: stagedPreview() });
      return response(job);
    }));
    const bind = async signal => {
      backup.setupDataProtectionControls({ signal, recoveryOnly: true });
      await vi.waitFor(() => expect(state.stagedBackupRestore.job?.status).toBe('interrupted'));
    };
    const first = new AbortController(), next = new AbortController();
    const q = id => document.getElementById(id);
    try {
      backup.init(ctx);
      await bind(first.signal);
      first.abort();
      const rebound = bind(next.signal);
      const heldDuringRead = document.querySelector('[data-restore-editor-hold]');
      await rebound;
      document.querySelector(`[name="restore-material-source"][value="${sourceValue}"]`).click();
      if (sourceValue === 'managed-key') {
        await vi.waitFor(() => expect(q('restore-managed-key').disabled).toBe(false));
        q('restore-managed-key').value = ACTIVE_KEY_ID;
      } else {
        expect(q('restore-recovery-file-panel').hidden).toBe(false);
        const bytes = new TextEncoder().encode('{"fixture":true}');
        Object.defineProperty(q('restore-recovery-file'), 'files', { value: [{ size: bytes.length, arrayBuffer: async () => bytes.buffer }] });
      }
      q('btn-restore-dry-run').click();
      await vi.waitFor(() => expect(q('backup-key-confirmation').hidden).toBe(false));
      expect(heldDuringRead).not.toBeNull();
      expect(writes).toEqual([]);
      await submitOwnerConfirmation();
      await vi.waitFor(() => expect(q('btn-restore-apply').disabled).toBe(false));
      expect(writes).toEqual(['/api/backup/keys/confirm', `/api/backup/restore/jobs/${job.id}/preview`]);
      expect(q('backup-key-password').value).toBe('');
      expect(JSON.parse(localStorage.getItem(key)).id).toBe(job.id);
      expect(document.querySelector('[data-restore-editor-hold]')).not.toBeNull();
    } finally { first.abort(); next.abort(); cleanupTestEnvironment(); }
  });

  it('keeps Finish disabled until a failed startup read is retried without another announcement', async () => {
    const f = coldStart();
    f.panel.hidden = true;
    localStorage.setItem(key, JSON.stringify(saved()));
    f.ports.fetch.mockRejectedValueOnce(new Error('offline'));
    await f.controller.recover();
    expect(document.querySelector('.toast')).toBeNull();
    expect(f.controller.active()).toBe(true);
    expect(JSON.parse(localStorage.getItem(key))).toEqual(saved());
    f.splash.hidden = true;
    const expected = ['A staged restore is waiting to finish in Settings → Data & Support.'];
    expect(await noticesAfterHandoff()).toEqual(expected);
    notifySettingsTabHidden();
    expect(await noticesAfterHandoff()).toEqual(expected);
    expect(f.apply.disabled).toBe(true);
    statusOnly(f);
    await f.controller.refresh();
    expect(f.apply.disabled).toBe(false);
    expect(await noticesAfterHandoff()).toEqual(expected);
    expect(f.ports.fetch.mock.calls.map(([, options]) => options.method ?? 'GET')).toEqual(['GET', 'GET']);
    expect(f.ports.onApplied).not.toHaveBeenCalled();
  });

  it.each(['release', 'actor', 'job', 'scope', 'epoch', 'pointer', 'suspended', 'access', 'disposed'])(
    'retains the pending pause but drops stale startup notices: %s', async outcome => {
      const f = coldStart();
      f.panel.hidden = true;
      localStorage.setItem(key, JSON.stringify(saved()));
      statusOnly(f);
      await f.controller.recover();
      expect(document.querySelector('.toast')).toBeNull();
      expect(f.controller.active()).toBe(true);
      expect(JSON.parse(localStorage.getItem(key))).toEqual(saved());
      if (outcome === 'actor') f.ctx.state.auth.userId = 'new-owner';
      if (outcome === 'job') f.controller.model.job = job({ id: 'other' });
      if (outcome === 'scope') f.ctx.state.activeTerrarium = 'other';
      if (outcome === 'epoch') f.ctx.state.evidenceEpoch = 1;
      if (outcome === 'pointer') localStorage.removeItem(key);
      if (outcome === 'suspended') f.ctx.state.experimentalFeatures.suspended = true;
      if (outcome === 'access') f.ctx.state.experimentalFeatures.authorityVerified = false;
      if (outcome === 'disposed') dispose();
      f.splash.hidden = true;
      const expected = outcome === 'release' ? ['A staged restore is waiting to finish in Settings → Data & Support.'] : [];
      expect(await noticesAfterHandoff()).toEqual(expected);
      expect(f.ports.fetch).toHaveBeenCalledOnce();
      expect(f.ports.onApplied).not.toHaveBeenCalled();
    });

  it.each(['outside', 'inside', 'actor', 'reset', 'replaced', 'failed splash', 'failed reload'])(
    'publishes a recovered receipt only to the current owner after shell exposure: %s', async outcome => {
      const f = coldStart();
      const { splash, panel } = f;
      panel.hidden = outcome === 'inside';
      localStorage.setItem(key, JSON.stringify({ id: 'restore-completion', sha256: hash, mode: 'overwrite' }));
      statusOnly(f, { completion_pending: false, files_written_count: 2 });
      if (outcome === 'failed reload') f.ports.onApplied.mockResolvedValueOnce(false);
      await f.controller.recover();
      expect(f.ports.onApplied).toHaveBeenCalledOnce();
      expect(document.querySelector('.toast')).toBeNull();
      expect(Boolean(localStorage.getItem(key))).toBe(outcome === 'failed reload');
      const prior = f.output.firstChild;
      panel.hidden = outcome !== 'inside';
      if (outcome === 'actor') f.ctx.state.auth = { userId: 'different' };
      if (outcome === 'reset') f.controller.reset();
      if (outcome === 'replaced') f.controller.model.job = job({ id: 'new-job' });
      if (outcome === 'failed splash') splash.dataset.state = 'failed';
      else splash.hidden = true;
      const notices = await noticesAfterHandoff();
      expect(notices).toEqual(outcome === 'outside' ? ['The staged restore was applied.'] : []);
      expect(f.output.firstChild !== prior).toBe(['inside', 'reset'].includes(outcome));
      expect(f.ports.fetch).toHaveBeenCalledOnce();
    });

  it.each(['hidden', 'visible', 'rebind'])('the exposed recovery panel owns the announcement: %s', async state => {
    vi.resetModules();
    const backup = await import('../../public/app/features/backup-restore/index.js');
    document.body.innerHTML = source;
    document.getElementById('data-protection-section').hidden = state !== 'visible';
    const toast = vi.fn(showToast);
    const ctx = { state: { backupAvailabilityKnown: true, auth: { role: 'owner' }, experimentalFeatures: { authorityVerified: true } },
      deps: { document, window, getActiveTabId: () => 'tab-settings', showToast: toast } };
    ctx.state.experimentalFeatures.identity = experimentalIdentityKey(ctx);
    let owner = new AbortController();
    localStorage.setItem(key, JSON.stringify(saved()));
    vi.stubGlobal('fetch', vi.fn(async () => response(job({ status: 'applied', completion_pending: true, mode: 'overwrite' }))));
    try {
      if (state === 'rebind') document.body.insertAdjacentHTML('afterbegin', '<section id="app-loading-splash"></section>');
      backup.init(ctx);
      backup.setupDataProtectionControls({ signal: owner.signal, recoveryOnly: true });
      await vi.waitFor(() => expect(document.getElementById('restore-preview-output').textContent).toContain('completion is not recorded'));
      if (state === 'rebind') {
        owner.abort();
        owner = new AbortController();
        backup.init(ctx);
        backup.setupDataProtectionControls({ signal: owner.signal, recoveryOnly: true });
        await vi.waitFor(() => expect(document.getElementById('restore-preview-output').textContent).toContain('completion is not recorded'));
        expect(toast).not.toHaveBeenCalled();
        document.getElementById('app-loading-splash').hidden = true;
      } else expect(document.getElementById('app-loading-splash')).toBeNull();
      expect(await noticesAfterHandoff()).toEqual(state === 'visible' ? [] : ['A staged restore is waiting to finish in Settings → Data & Support.']);
      expect(fetch).toHaveBeenCalledTimes(state === 'rebind' ? 2 : 1);
      expect(toast).toHaveBeenCalledTimes(state === 'visible' ? 0 : 1);
      expect(JSON.parse(localStorage.getItem(key))).toEqual(saved());
    } finally { owner.abort(); vi.unstubAllGlobals(); }
  });
  it.each([false, true])('one owner for preview and restored receipt, hidden: %s', async hidden => {
    const f = fixture(showToast);
    document.getElementById('data-protection-section').hidden = hidden;
    Object.defineProperty(f.file, 'files', { value: [new File(['zip'], 'synthetic.zip')] });
    f.controller.sync();
    f.ports.fetch.mockResolvedValueOnce(response(job({ status: 'uploaded' }))).mockResolvedValueOnce(response(job({ preview })));
    await f.controller.preview();
    const roles = () => [...document.querySelectorAll('.toast.success')].map(el => el.getAttribute('role'));
    expect(f.output.textContent).toContain('Checksum verification: passed');
    expect.soft(roles()).toEqual([hidden ? 'status' : null]);
    f.mode.value = 'overwrite';
    f.ports.fetch.mockResolvedValueOnce(response(warning));
    await f.controller.apply();
    expect(roles()).toHaveLength(1);
    expect(JSON.parse(localStorage.getItem(key))).toEqual(saved());
    const reload = Promise.withResolvers();
    f.ports.onApplied.mockReturnValueOnce(reload.promise);
    f.ports.fetch.mockResolvedValueOnce(response(applied({ preview })));
    const finish = f.controller.apply();
    await vi.waitFor(() => expect(f.ports.onApplied).toHaveBeenCalledOnce());
    expect(roles()).toHaveLength(1);
    reload.resolve(true); await finish;
    expect(localStorage.getItem(key)).toBeNull();
    expect(f.output.textContent).toContain('Restore completion recorded');
    expect(roles()).toEqual(Array(2).fill(hidden ? 'status' : null));
  });
  it.each(['cancel', 'already aborted'])('cancellation after an interrupted restart cannot supply missing Finish evidence: %s', async action => {
    const f = fixture();
    document.body.insertAdjacentHTML('beforeend', '<form id="baseline-form"></form><form id="config-form" inert></form>');
    const editor = document.getElementById('baseline-form');
    await stagePending(f);
    expect(editor.hasAttribute('inert')).toBe(true);
    statusOnly(f, { status: 'interrupted', completion_pending: undefined });
    await f.controller.refresh();
    expect(f.cancel.disabled).toBe(false);
    f.ports.fetch.mockResolvedValueOnce(response(job({ status: 'aborted', mode: 'overwrite' })));
    if (action === 'cancel') await f.controller.cancel();
    else await f.controller.refresh();
    expect(f.controller.active()).toBe(true);
    expect(editor.hasAttribute('inert')).toBe(true);
    expect(JSON.parse(localStorage.getItem(key))).toEqual(saved());
    expect(f.ports.onApplied).not.toHaveBeenCalled();
    expect(document.getElementById('config-form').hasAttribute('inert')).toBe(true);
    expect(f.ports.fetch.mock.calls.filter(([url]) => url.endsWith('/apply'))).toHaveLength(1);
  });

  it('keeps the exact job, hash, original mode and source preview after a 200 persistence warning', async () => {
    const f = fixture(); await stagePending(f);
    expect(JSON.parse(window.localStorage.getItem(key))).toEqual(saved());
    expect(f.controller.model.preview).toEqual(preview); expect(f.controller.active()).toBe(true);
    expect(f.apply.textContent).toBe('Finish restore'); expect(f.apply.disabled).toBe(false);
    expect(f.mode.disabled).toBe(true); expect(f.file.disabled).toBe(true); expect(f.cancel.hidden).toBe(true);
    expect(f.refresh.hidden).toBe(false); expect(f.recovery.hidden).toBe(false);
    expect(f.output.textContent).toContain('Restore files are applied, but completion is not recorded. Care entries remain paused.');
    expect(f.output.textContent).toContain('Selective backup · format 2');
    expect(document.body.textContent).not.toContain('/private/');
    expect(f.ports.showToast).not.toHaveBeenCalled(); expect(f.ports.onApplied).not.toHaveBeenCalled();
    expect(f.ctx.state.dataProtectionBusy).toBe(false);
  });

  it('retries only the same apply with the immutable hash/mode, retaining repeated warnings until clean completion', async () => {
    const f = fixture(); await stagePending(f);
    f.ports.fetch.mockResolvedValueOnce(response(warning)); f.apply.click();
    await vi.waitFor(() => { expect(f.ports.fetch).toHaveBeenCalledTimes(4); expect(f.controller.model.busy).toBe(false); });
    expect(JSON.parse(window.localStorage.getItem(key))).toEqual(saved()); expect(f.apply.disabled).toBe(false);
    expect(f.ports.onApplied).not.toHaveBeenCalled(); expect(f.ports.showToast).not.toHaveBeenCalled();
    expect(f.ports.showConfirmDialog).toHaveBeenLastCalledWith(expect.objectContaining({ title: 'Finish this restore?', confirmLabel: 'Finish restore',
      message: expect.stringContaining(`original overwrite mode`), variant: 'danger' }));
    expect(f.ports.showConfirmDialog.mock.lastCall[0].message).toContain(hash);
    f.ports.fetch.mockResolvedValueOnce(response(applied({ preview }))); await f.controller.apply();
    const applyCalls = f.ports.fetch.mock.calls.filter(([url]) => url.endsWith('/apply'));
    expect(applyCalls).toHaveLength(3);
    for (const [index, [url, options]] of applyCalls.entries()) {
      expect(url).toBe('/api/backup/restore/jobs/restore-completion/apply');
      expect(JSON.parse(options.body)).toEqual(index === 0 ? { sha256: hash, mode: 'overwrite' } : { sha256: hash, mode: 'overwrite', completion_only: true });
    }
    expect(f.ports.fetch.mock.calls.filter(([, options]) => options?.body instanceof FormData)).toHaveLength(1);
    expect(window.localStorage.getItem(key)).toBeNull(); expect(f.controller.model.preview).toBeNull();
    expect(f.controller.active()).toBe(false); expect(f.ports.onApplied).toHaveBeenCalledOnce();
    expect(f.ports.showToast).toHaveBeenCalledOnce(); await f.controller.apply(); expect(f.ports.onApplied).toHaveBeenCalledOnce();
  });

  it('keeps key-accounting and completion warnings independent when apply reports both', async () => {
    const f = fixture(); await stagePending(f, combinedWarning);
    expect(f.controller.model.job).toMatchObject({ id: 'restore-completion', sha256: hash, mode: 'overwrite', status: 'applied',
      files_written: warning.files_written, completion_pending: true, key_accounting_warning: keyAccountingWarning,
      persistence_warning: warning.persistence_warning });
    expect(f.controller.model.preview).toEqual(preview); expect(f.controller.active()).toBe(true);
    expect(f.apply.textContent).toBe('Finish restore'); expect(f.apply.disabled).toBe(false);
    expect(f.mode.disabled).toBe(true); expect(f.file.disabled).toBe(true); expect(f.cancel.hidden).toBe(true);
    expect(f.accountingWarning.hidden).toBe(false);
    expect(f.accountingWarning.textContent).toContain('The restored files remain applied');
    expect(f.output.textContent).toContain('Care entries remain paused');
    expect(f.output.textContent).toContain('does not upload, decrypt, or reapply');
    expect(f.output.textContent).not.toContain('/private/');
    expect(JSON.parse(window.localStorage.getItem(key))).toEqual(saved());
    expect(f.ports.onApplied).not.toHaveBeenCalled(); expect(f.ports.refreshKeyStatus).toHaveBeenCalledOnce();
    expect(f.ports.confirmRestoreMaterial).not.toHaveBeenCalled();
    const applyCalls = f.ports.fetch.mock.calls.filter(([url]) => url.endsWith('/apply'));
    expect(applyCalls).toHaveLength(1);
    expect(JSON.parse(applyCalls[0][1].body)).toEqual({ sha256: hash, mode: 'overwrite' });
  });

  it('retains both warnings and the original completion pointer after a combined-warning GET refresh', async () => {
    const f = fixture(); await stagePending(f, combinedWarning);
    statusOnly(f, combinedStatus); f.refresh.click();
    await vi.waitFor(() => { expect(f.ports.fetch).toHaveBeenCalledTimes(4); expect(f.controller.model.busy).toBe(false); });
    expect(f.controller.model.job).toMatchObject({ id: 'restore-completion', sha256: hash, mode: 'overwrite', status: 'applied',
      files_written_count: 1, completion_pending: true, key_accounting_warning: keyAccountingWarning,
      persistence_warning: warning.persistence_warning });
    expect(f.controller.model.preview).toBeNull(); expect(f.controller.active()).toBe(true);
    expect(f.apply.textContent).toBe('Finish restore'); expect(f.apply.disabled).toBe(false);
    expect(f.accountingWarning.hidden).toBe(false); expect(f.accountingWarning.textContent).toContain('key accounting is uncertain');
    expect(f.output.textContent).toContain('Care entries remain paused');
    expect(JSON.parse(window.localStorage.getItem(key))).toEqual(saved());
    expect(f.ports.onApplied).not.toHaveBeenCalled(); expect(f.ports.refreshKeyStatus).toHaveBeenCalledTimes(2);
    expect(f.ports.fetch.mock.calls.filter(([url]) => url.endsWith('/preview'))).toHaveLength(1);
    expect(f.ports.fetch.mock.calls.filter(([url]) => url.endsWith('/apply'))).toHaveLength(1);
    expect(f.ports.fetch.mock.calls.filter(([, options]) => options?.body instanceof FormData)).toHaveLength(1);
  });

  it('reloads a combined-warning applied job as Finish-only without re-upload, preview, or key confirmation', async () => {
    window.localStorage.setItem(key, JSON.stringify(saved()));
    const f = fixture(); statusOnly(f, combinedStatus); await f.controller.recover();
    expect(f.controller.model.job).toMatchObject({ id: 'restore-completion', sha256: hash, mode: 'overwrite', status: 'applied',
      files_written_count: 1, completion_pending: true, key_accounting_warning: keyAccountingWarning,
      persistence_warning: warning.persistence_warning });
    expect(f.controller.model.preview).toBeNull(); expect(f.controller.active()).toBe(true);
    expect(f.apply.textContent).toBe('Finish restore'); expect(f.apply.disabled).toBe(false);
    expect(f.accountingWarning.hidden).toBe(false); expect(f.output.textContent).toContain('Care entries remain paused');
    expect(JSON.parse(window.localStorage.getItem(key))).toEqual(saved());
    expect(f.ports.fetch).toHaveBeenCalledOnce(); expect(f.ports.fetch.mock.calls[0][0]).toBe('/api/backup/restore/jobs/restore-completion');
    expect(f.ports.fetch.mock.calls.some(([, options]) => options?.body instanceof FormData)).toBe(false);
    expect(f.ports.onApplied).not.toHaveBeenCalled(); expect(f.ports.confirmRestoreMaterial).not.toHaveBeenCalled();
    expect(f.ports.refreshKeyStatus).toHaveBeenCalledOnce();
  });

  it('keeps malformed combined completion status fenced and displays the independent key warning', async () => {
    window.localStorage.setItem(key, JSON.stringify(saved()));
    const f = fixture(); statusOnly(f, { ...combinedStatus, completion_pending: 'true' }); await f.controller.recover();
    expect(f.controller.model.job).toMatchObject({ id: 'restore-completion', sha256: hash, mode: 'overwrite', status: 'applied',
      completion_pending: true, key_accounting_warning: keyAccountingWarning });
    expect(f.controller.active()).toBe(true); expect(f.apply.textContent).toBe('Finish restore'); expect(f.apply.disabled).toBe(true);
    expect(f.cancel.hidden).toBe(true); expect(f.file.disabled).toBe(true);
    expect(f.accountingWarning.hidden).toBe(false); expect(f.accountingWarning.textContent).toContain('The restored files remain applied');
    expect(f.output.textContent).toContain('completion could not be verified');
    expect(f.output.textContent).toContain('Care entries may remain paused');
    expect(JSON.parse(window.localStorage.getItem(key))).toEqual(saved());
    await f.controller.apply();
    expect(f.ports.fetch).toHaveBeenCalledOnce(); expect(f.ports.onApplied).not.toHaveBeenCalled();
    expect(f.ports.confirmRestoreMaterial).not.toHaveBeenCalled();
  });

  it('replays completion only, keeps the key warning, and resumes care only after a clean Finish response', async () => {
    const f = fixture(); await stagePending(f, combinedWarning);
    const managedSelection = { mode: 'managed-key', modelId: 'synthetic-model', keyId: 'synthetic-key',
      fingerprint: 'b'.repeat(64), expectedRevision: 7 };
    f.ports.getManagedRestoreSelections.mockReturnValue([{ selection: managedSelection, generation: 1,
      role: 'decrypt-only', fingerprint: managedSelection.fingerprint }]);
    const managedSource = document.querySelector('[name="restore-material-source"][value="managed-key"]');
    managedSource.checked = true; managedSource.dispatchEvent(new Event('change', { bubbles: true }));
    document.getElementById('restore-managed-key').value = managedSelection.keyId;
    let complete;
    f.ports.fetch.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    const finish = f.controller.apply();
    await vi.waitFor(() => expect(complete).toBeTypeOf('function'));
    expect(f.ports.onApplied).not.toHaveBeenCalled();
    expect(f.ports.confirmRestoreMaterial).not.toHaveBeenCalled();
    const finishCall = f.ports.fetch.mock.lastCall;
    expect(finishCall[0]).toBe('/api/backup/restore/jobs/restore-completion/apply');
    expect(JSON.parse(finishCall[1].body)).toEqual({ sha256: hash, mode: 'overwrite', completion_only: true });
    expect(JSON.parse(finishCall[1].body)).not.toHaveProperty('keyConfirmation');
    expect(f.ports.fetch.mock.calls.filter(([url]) => url.endsWith('/preview'))).toHaveLength(1);
    expect(f.ports.fetch.mock.calls.filter(([, options]) => options?.body instanceof FormData)).toHaveLength(1);
    complete(response(applied({ completion_pending: false })));
    await finish;
    expect(f.controller.model.job).toMatchObject({ id: 'restore-completion', sha256: hash, mode: 'overwrite', status: 'applied',
      completion_pending: false, key_accounting_warning: keyAccountingWarning });
    expect(f.controller.active()).toBe(false); expect(window.localStorage.getItem(key)).toBeNull();
    expect(f.output.textContent).toContain('Restore completion recorded');
    expect(f.accountingWarning.hidden).toBe(false); expect(f.accountingWarning.textContent).toContain('The restored files remain applied');
    expect(f.ports.onApplied).toHaveBeenCalledOnce(); expect(f.ports.refreshKeyStatus).toHaveBeenCalledTimes(2);
    expect(f.ports.fetch.mock.calls.filter(([url]) => url.endsWith('/apply'))).toHaveLength(2);
  });

  it('refreshes applied completion status without resending restore material or re-previewing the terminal job', async () => {
    const f = fixture(); await stagePending(f); statusOnly(f); f.refresh.click();
    await vi.waitFor(() => { expect(f.ports.fetch).toHaveBeenCalledTimes(4); expect(f.controller.model.busy).toBe(false); });
    expect(f.apply.textContent).toBe('Finish restore'); expect(f.apply.disabled).toBe(false);
    expect(f.controller.model.job.status).toBe('applied'); expect(f.controller.model.preview).toBeNull();
    expect(f.mode.value).toBe('overwrite'); expect(JSON.parse(window.localStorage.getItem(key))).toEqual(saved());
    expect(f.ports.onApplied).not.toHaveBeenCalled();
    expect(f.ports.fetch.mock.calls.some(([url]) => url.endsWith('/preview') && url !== '/api/backup/restore/jobs')).toBe(true);
    expect(f.ports.fetch.mock.calls.filter(([url]) => url.endsWith('/preview'))).toHaveLength(1);
  });

  it('recovers a page reload with no file and persists no care content, filenames or paths', async () => {
    window.localStorage.setItem(key, JSON.stringify(saved({ private_preview: preview, host_path: '/private/synthetic' })));
    const f = fixture(); Object.defineProperty(f.file, 'files', { value: [], configurable: true }); statusOnly(f); await f.controller.recover();
    expect(f.file.files).toHaveLength(0); expect(f.apply.textContent).toBe('Finish restore'); expect(f.apply.disabled).toBe(false);
    expect(f.ports.fetch).toHaveBeenCalledTimes(1); expect(f.ports.fetch.mock.calls[0][0]).toBe('/api/backup/restore/jobs/restore-completion');
    expect(f.ports.fetch.mock.calls.some(([, options]) => options?.body instanceof FormData)).toBe(false);
    expect(f.ports.fetch.mock.calls.some(([url]) => url.endsWith('/preview'))).toBe(false);
    expect(JSON.parse(window.localStorage.getItem(key))).toEqual(saved()); expect(f.ports.onApplied).not.toHaveBeenCalled();
  });

  it('retries an initial recovery read once after startup registry loading changes the evidence epoch', async () => {
    window.localStorage.setItem(key, JSON.stringify(saved())); const f = fixture(); let complete;
    f.ports.fetch.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    const recovery = f.controller.recover(); f.ctx.state.evidenceEpoch = 1;
    statusOnly(f); complete(response(job({ status: 'applied', completion_pending: true, mode: 'overwrite' }))); await recovery;
    expect(f.ports.fetch).toHaveBeenCalledTimes(2); expect(f.apply.disabled).toBe(false);
    expect(f.controller.model.epoch).toBe(1); expect(f.controller.model.preview).toBeNull();
    expect(f.ports.fetch.mock.calls.filter(([url]) => url.endsWith('/apply'))).toHaveLength(0);
    expect(JSON.parse(window.localStorage.getItem(key))).toEqual(saved());
  });

  it('does not retry a stale recovery read after a demo/reset boundary', async () => {
    window.localStorage.setItem(key, JSON.stringify(saved())); const f = fixture(); let complete;
    f.ports.fetch.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    const recovery = f.controller.recover(); f.ctx.state.demoModeActive = true; f.controller.reset();
    complete(response(job({ status: 'applied', completion_pending: true, mode: 'overwrite' }))); await recovery;
    expect(f.ports.fetch).toHaveBeenCalledOnce(); expect(f.controller.model.job).toBeNull(); expect(f.controller.model.preview).toBeNull();
    expect(f.apply.disabled).toBe(true); expect(JSON.parse(window.localStorage.getItem(key))).toEqual(saved());
  });

  it('uses the restarted server interrupted state and original mode for the existing Resume flow', async () => {
    window.localStorage.setItem(key, JSON.stringify(saved())); const f = fixture();
    statusOnly(f, { status: 'interrupted', completion_pending: undefined }); await f.controller.recover();
    expect(f.apply.textContent).toBe('Resume restore'); expect(f.mode.value).toBe('overwrite'); expect(f.mode.disabled).toBe(true);
    expect(f.output.textContent).toContain('does not roll them back'); expect(f.cancel.hidden).toBe(false); expect(f.apply.disabled).toBe(true);
    previewResponse(f, { status: 'interrupted' }); await f.controller.preview(); expect(f.apply.disabled).toBe(false);
    expect(JSON.parse(window.localStorage.getItem(key))).toEqual(saved());
    f.ports.fetch.mockResolvedValueOnce(response(applied({ files_written: [] }))); await f.controller.apply();
    expect(JSON.parse(f.ports.fetch.mock.lastCall[1].body)).toEqual({ sha256: hash, mode: 'overwrite' });
    expect(f.ports.onApplied).toHaveBeenCalledOnce(); expect(window.localStorage.getItem(key)).toBeNull();
  });

  it.each([undefined, false])('does not auto-complete a known pending restore when refreshed status has completion_pending=%s', async flag => {
    window.localStorage.setItem(key, JSON.stringify(saved())); const f = fixture();
    statusOnly(f, { completion_pending: flag }); await f.controller.recover();
    expect(f.apply.textContent).toBe('Finish restore'); expect(f.apply.disabled).toBe(false);
    expect(JSON.parse(window.localStorage.getItem(key))).toEqual(saved()); expect(f.ports.onApplied).not.toHaveBeenCalled();
    expect(f.ports.fetch.mock.calls.some(([url]) => url.endsWith('/apply'))).toBe(false);
    expect(f.ports.fetch.mock.calls.some(([url]) => url.endsWith('/preview'))).toBe(false);
  });

  it.each([null, '', 'true', 1, {}, []])('fails closed for a malformed completion_pending status marker %j', async flag => {
    const f = fixture(); window.localStorage.setItem(key, JSON.stringify({ id: 'restore-completion', sha256: hash }));
    f.ports.fetch.mockResolvedValueOnce(response(job({ status: 'applied', mode: 'overwrite', completion_pending: flag })));
    await f.controller.recover();
    expect(f.controller.active()).toBe(true); expect(f.apply.disabled).toBe(true); expect(f.cancel.hidden).toBe(true);
    expect(f.file.disabled).toBe(true); expect(f.output.textContent).toContain('Care entries may remain paused');
    expect(JSON.parse(window.localStorage.getItem(key))).toEqual(saved()); expect(f.ports.fetch).toHaveBeenCalledOnce();
  });

  it('requires a verified original mode before a recovered Finish is enabled', async () => {
    const f = fixture(); window.localStorage.setItem(key, JSON.stringify({ id: 'restore-completion', sha256: hash }));
    f.ports.fetch.mockResolvedValueOnce(response(job({ status: 'applied', completion_pending: true, mode: 'invalid' })));
    await f.controller.recover(); expect(f.apply.disabled).toBe(true); expect(f.controller.active()).toBe(true);
    expect(f.ports.fetch).toHaveBeenCalledOnce(); statusOnly(f, { mode: 'overwrite', completion_pending: true }); await f.controller.refresh();
    expect(f.apply.disabled).toBe(false); expect(f.mode.value).toBe('overwrite');
  });

  it('retains safe recovery when completion status is unavailable or unexpectedly missing', async () => {
    const f = fixture(); await stagePending(f);
    for (const data of [{ error: 'ENOSPC /private/synthetic-host-path' }, { code: 'RESTORE_JOB_NOT_FOUND', error: '/private/synthetic-host-path' }]) {
      f.ports.fetch.mockResolvedValueOnce(response(data, false)); await f.controller.refresh();
      expect(f.controller.active()).toBe(true); expect(f.apply.disabled).toBe(true); expect(f.cancel.hidden).toBe(true);
      expect(f.output.textContent).not.toContain('/private/'); expect(window.localStorage.getItem(key)).not.toBeNull();
    }
    statusOnly(f); await f.controller.refresh(); expect(f.apply.disabled).toBe(false);
  });

  it('fences Finish after a transport error until status refresh without exposing host-error content', async () => {
    const f = fixture(); await stagePending(f); f.ports.fetch.mockRejectedValueOnce(new Error('ENOSPC /private/synthetic-host-path'));
    await f.controller.apply(); expect(f.apply.disabled).toBe(true); expect(f.controller.model.preview).toBeNull();
    expect(f.output.textContent).not.toContain('/private/'); expect(JSON.parse(window.localStorage.getItem(key))).toEqual(saved());
    expect(f.ports.onApplied).not.toHaveBeenCalled();
    statusOnly(f); await f.controller.refresh(); expect(f.apply.disabled).toBe(false);
    f.ports.fetch.mockResolvedValueOnce(response(applied({ files_written: [] })));
    await f.controller.apply(); expect(f.ports.onApplied).toHaveBeenCalledOnce();
  });

  it.each([
    applied({ persistence_warning: { code: 'UNKNOWN', message: '/private/synthetic' } }),
    applied({ completion_pending: null }),
    applied({ completion_pending: 'true' })
  ])('never treats an unverified 200 completion response %j as clean success', async data => {
    const f = fixture(); await stagePending(f); f.ports.fetch.mockResolvedValueOnce(response(data)); await f.controller.apply();
    expect(f.controller.active()).toBe(true); expect(f.apply.textContent).toBe('Finish restore');
    expect(f.apply.disabled).toBe(Object.prototype.hasOwnProperty.call(data, 'completion_pending'));
    expect(f.output.textContent).toContain('completion could not be verified'); expect(f.output.textContent).not.toContain('/private/');
    expect(f.ports.onApplied).not.toHaveBeenCalled(); expect(window.localStorage.getItem(key)).not.toBeNull();
  });

  it('cannot abandon completion by changing mode, choosing another file, or invoking Cancel directly', async () => {
    const f = fixture(); await stagePending(f); f.mode.value = 'additive'; f.mode.dispatchEvent(new Event('change'));
    expect(f.mode.value).toBe('overwrite');
    Object.defineProperty(f.file, 'files', { value: [new File(['another'], 'another.zip')], configurable: true });
    f.file.dispatchEvent(new Event('change')); expect(f.ports.showToast).toHaveBeenCalledWith(expect.stringContaining('Care entries remain paused'), 'error');
    expect(f.controller.model.preview).toEqual(preview); const calls = f.ports.fetch.mock.calls.length;
    f.cancel.dispatchEvent(new Event('click')); await f.controller.preview(); expect(f.ports.fetch).toHaveBeenCalledTimes(calls);
    expect(JSON.parse(window.localStorage.getItem(key))).toEqual(saved());
    f.ports.fetch.mockResolvedValueOnce(response(applied({ files_written: [] }))); await f.controller.apply();
    expect(JSON.parse(f.ports.fetch.mock.lastCall[1].body)).toEqual({ sha256: hash, mode: 'overwrite', completion_only: true });
  });

  it('keeps confirmation and the existing unsaved-Settings prompt ahead of a Finish retry', async () => {
    const f = fixture(); await stagePending(f); const calls = f.ports.fetch.mock.calls.length;
    f.ports.showConfirmDialog.mockResolvedValueOnce(false); await f.controller.apply(); expect(f.ports.fetch).toHaveBeenCalledTimes(calls);
    f.ports.anySettingsFormDirty.mockReturnValue(true); f.ports.confirmDiscardSettingsChanges.mockResolvedValueOnce(false);
    await f.controller.apply(); expect(f.ports.fetch).toHaveBeenCalledTimes(calls); expect(f.ports.onApplied).not.toHaveBeenCalled();
    expect(f.ports.confirmDiscardSettingsChanges).toHaveBeenCalledWith({ reason: 'apply this staged restore', resetOnConfirm: false, signal: expect.any(AbortSignal) });
    f.ports.fetch.mockResolvedValueOnce(response(applied({ files_written: [] }))); await f.controller.apply(); expect(f.ports.onApplied).toHaveBeenCalledOnce();
    expect(f.ports.confirmDiscardSettingsChanges).toHaveBeenCalledTimes(2);
    expect(f.ports.confirmDiscardSettingsChanges).toHaveBeenLastCalledWith({ reason: 'apply this staged restore', resetOnConfirm: false, signal: expect.any(AbortSignal) });
    expect(JSON.parse(f.ports.fetch.mock.lastCall[1].body)).toEqual({ sha256: hash, mode: 'overwrite', completion_only: true });
  });

  it('fences Finish at evidence-epoch changes until a fresh status and preview review', async () => {
    const f = fixture(); await stagePending(f); f.ctx.state.evidenceEpoch = 1; f.controller.sync();
    expect(f.apply.disabled).toBe(true); expect(f.recovery.textContent).toContain('context changed');
    await f.controller.apply(); expect(f.ports.fetch).toHaveBeenCalledTimes(3);
    statusOnly(f); await f.controller.refresh(); expect(f.apply.disabled).toBe(false); expect(f.ports.onApplied).not.toHaveBeenCalled();
  });

  it.each(['keeper', 'demo', 'unknown-availability', 'active-demo', 'protected-job'])('makes no pending recovery requests for %s', async unavailable => {
    window.localStorage.setItem(key, JSON.stringify(saved())); const f = fixture();
    if (['keeper', 'demo'].includes(unavailable)) f.ports.currentRole.mockReturnValue(unavailable);
    if (unavailable === 'unknown-availability') f.ctx.state.backupAvailabilityKnown = false;
    if (unavailable === 'active-demo') f.ctx.state.demoModeActive = true;
    if (unavailable === 'protected-job') f.ports.isProtectedActive.mockReturnValue(true);
    await f.controller.recover(); await f.controller.apply(); expect(f.ports.fetch).not.toHaveBeenCalled();
    expect(f.apply.disabled).toBe(true); expect(window.localStorage.getItem(key)).not.toBeNull();
  });

  it('fences a stale Finish response at a demo/reset boundary without deleting the recovery pointer', async () => {
    const f = fixture(); await stagePending(f); let complete;
    f.ports.fetch.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    const pending = f.controller.apply(); await vi.waitFor(() => expect(complete).toBeTypeOf('function'));
    f.ctx.state.demoModeActive = true; f.controller.reset(); complete(response(applied({ files_written: [] }))); await pending;
    expect(f.controller.model.job).toBeNull(); expect(f.controller.model.preview).toBeNull(); expect(f.ctx.state.dataProtectionBusy).toBe(false);
    expect(f.ports.onApplied).not.toHaveBeenCalled(); expect(f.output.textContent).toBe('No restore preview run yet.');
    expect(JSON.parse(window.localStorage.getItem(key))).toEqual(saved());
  });

  it('keeps server recovery authoritative when optional browser storage cannot be written', async () => {
    const f = fixture(); vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('Storage unavailable'); });
    await stagePending(f); expect(f.controller.active()).toBe(true); expect(f.apply.disabled).toBe(false);
    expect(f.ports.onApplied).not.toHaveBeenCalled(); f.ports.fetch.mockResolvedValueOnce(response(applied({ files_written: [], completion_pending: false })));
    await f.controller.apply(); expect(f.ports.onApplied).toHaveBeenCalledOnce();
  });
});
