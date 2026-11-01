import { requirePorts } from '../../core/ports.js';
import { prepareFieldDraftCommit } from '../../core/field-drafts.js';
import { stagedRestoreSummary, validateStagedPreview } from './selective-view.js';
import { DORMANT_NOTICE } from './sensor-authority-view.js';

const STORAGE_KEY = 'terrarium_selective_restore_job_v2';
const bindings = new WeakMap();
const validJob = job => typeof job?.id === 'string' && Boolean(job.id) && /^[a-f0-9]{64}$/.test(job.sha256 || '');
const validMode = mode => ['additive', 'overwrite'].includes(mode);
const COMPLETION_PENDING_MESSAGE = 'Files were restored, but completion could not be recorded. Care entries remain paused. Free space, then finish this restore.';

export function createStagedRestoreController(ctx, capabilities) {
  const ports = Object.freeze({ ...requirePorts('staged-backup-restore', capabilities, ['fetch', 'currentRole', 'showToast', 'showConfirmDialog', 'anySettingsFormDirty', 'confirmDiscardSettingsChanges', 'onApplied', 'adoptProtectedJob', 'isProtectedActive', 'syncExport']), document: capabilities.document, window: capabilities.window });
  const d = ports.document;
  const el = Object.fromEntries(Object.entries({ file: 'restore-archive-file', mode: 'restore-mode', preview: 'btn-restore-dry-run', apply: 'btn-restore-apply', output: 'restore-preview-output', cancel: 'btn-staged-restore-cancel', refresh: 'btn-staged-restore-refresh', recovery: 'staged-restore-recovery' }).map(([key, id]) => [key, d.getElementById(id)]));
  const model = ctx.state.stagedBackupRestore = { job: null, preview: null, generation: 0, busy: false, file: null, epoch: null };
  let disposed = false;
  const allowed = () => !disposed && ctx.state.backupAvailabilityKnown === true && !ctx.state.demoModeActive && ports.currentRole() === 'owner';
  const completionPending = () => model.job?.completion_pending === true;
  const active = () => Boolean(model.job && (completionPending() || !['applied', 'aborted'].includes(model.job.status)));
  const current = generation => allowed() && generation === model.generation && model.epoch === (ctx.state.evidenceEpoch || 0);
  const url = suffix => `/api/backup/restore/jobs/${encodeURIComponent(model.job.id)}${suffix}`;

  function persist() {
    try {
      if (active()) ports.window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ id: model.job.id, sha256: model.job.sha256,
        ...(validMode(model.job.mode) ? { mode: model.job.mode } : {}), ...(completionPending() ? { completion_pending: true } : {}) }));
      else ports.window.localStorage.removeItem(STORAGE_KEY);
    } catch { /* Storage is optional; server staging remains authoritative. */ }
  }

  function render() {
    const external = ctx.state.dataProtectionBusy && !model.busy;
    const protectedActive = ports.isProtectedActive();
    const blocked = !allowed() || model.busy || external || protectedActive;
    const stale = active() && model.epoch !== (ctx.state.evidenceEpoch || 0);
    const pending = completionPending();
    if ((pending || model.job?.status === 'interrupted') && validMode(model.job.mode)) el.mode.value = model.job.mode;
    el.preview.disabled = blocked || active() || !el.file.files?.[0];
    el.apply.disabled = blocked || stale || !model.preview || (pending ? !validMode(model.job.mode) : !['previewed', 'interrupted'].includes(model.job?.status));
    el.apply.textContent = pending ? 'Finish restore' : model.job?.status === 'interrupted' ? 'Resume restore' : 'Apply Restore';
    el.mode.disabled = blocked || pending || model.job?.status === 'interrupted' || model.preview?.archive_scope === 'keeper_continuity';
    el.cancel.hidden = !active() || pending; el.cancel.disabled = blocked || pending || ['applying', 'aborting'].includes(model.job?.status);
    el.refresh.hidden = !active(); el.refresh.disabled = blocked;
    el.file.disabled = blocked || pending;
    const recovery = active() && (pending || !model.preview || stale);
    el.recovery.hidden = !recovery;
    if (recovery) el.recovery.textContent = stale ? 'Restore context changed. Refresh status and review the archive again before applying.'
      : pending ? 'Finish this same staged archive to record completion. Already-restored files are not rolled back.'
        : 'A staged restore needs review. Refresh its status before applying or cancel it before selecting another archive.';
    ports.syncExport();
  }

  async function request(path, options) {
    const response = await ports.fetch(path, options);
    const data = await response.json();
    if (!response.ok) throw Object.assign(new Error(data.error || 'Restore could not be completed.'), { code: data.code });
    return data;
  }

  function busy(value) {
    model.busy = value; ctx.state.dataProtectionBusy = value; render();
  }

  function reset() {
    model.generation++;
    if (model.busy) ctx.state.dataProtectionBusy = false;
    model.busy = false; model.preview = null; model.job = null; model.file = null;
    model.epoch = ctx.state.evidenceEpoch || 0;
    el.output.textContent = 'No restore preview run yet.';
    render();
  }

  function showPendingCompletion() {
    el.output.textContent = `${COMPLETION_PENDING_MESSAGE}\n\n${stagedRestoreSummary(model.preview)}`;
  }

  async function preview() {
    render();
    if (el.preview.disabled) return;
    model.file = el.file.files[0]; model.epoch = ctx.state.evidenceEpoch || 0;
    const file = model.file;
    const generation = ++model.generation;
    busy(true); el.output.textContent = 'Uploading once and validating the backup ZIP… Keep this page open.';
    try {
      const form = new FormData(); form.append('archive', file, file.name || 'backup.zip');
      const uploaded = await request('/api/backup/restore/jobs', { method: 'POST', body: form });
      if (!current(generation) || el.file.files[0] !== file) return;
      if (!validJob(uploaded)) throw new Error('The staged archive confirmation could not be verified. Choose the archive and preview again.');
      model.job = uploaded; persist();
      const result = await request(url('/preview'), { method: 'POST' });
      if (!current(generation)) return;
      if (!validJob(result) || result.id !== uploaded.id || result.sha256 !== uploaded.sha256 || !result.preview) throw new Error('The preview does not match the uploaded archive. Nothing was applied.');
      validateStagedPreview(result.preview);
      if (result.preview.archive_scope === 'protected_resident_profile') {
        model.job = null; persist();
        await ports.adoptProtectedJob(result);
        return;
      }
      model.job = result; model.preview = result.preview;
      el.output.textContent = stagedRestoreSummary(result.preview);
      if (result.preview.archive_scope === 'keeper_continuity') el.mode.value = 'additive';
      ports.showToast('Restore preview ready. Review it before applying.', 'success');
    } catch (error) {
      if (current(generation)) el.output.textContent = `Restore preview unavailable. ${error.message} Nothing was applied.`;
    } finally { if (generation === model.generation) busy(false); }
  }

  async function refresh() {
    if (!allowed() || !model.job || model.busy || ctx.state.dataProtectionBusy || ports.isProtectedActive()) return;
    model.epoch = ctx.state.evidenceEpoch || 0;
    const generation = ++model.generation;
    busy(true);
    try {
      const status = await request(url(''));
      if (!current(generation)) return;
      if (!validJob(status) || status.id !== model.job.id || status.sha256 !== model.job.sha256) throw new Error('The staged archive no longer matches its confirmation. Nothing was applied.');
      const previous = model.job;
      const pending = status.status === 'applied' && (status.completion_pending === true || completionPending());
      const mode = validMode(status.mode) ? status.mode : previous.mode;
      model.job = { ...status, ...(validMode(mode) ? { mode } : {}), ...(pending ? { completion_pending: true } : {}) };
      if (status.status === 'applied' && status.completion_pending !== undefined && typeof status.completion_pending !== 'boolean') {
        model.job.completion_pending = true; persist();
        throw new Error('Restore completion could not be verified. Refresh status before finishing this archive.');
      }
      persist();
      if (!active()) { model.preview = null; el.output.textContent = `Restore ${status.status}.`; return; }
      if (['applying', 'aborting'].includes(status.status)) { model.preview = null; el.output.textContent = 'This restore is already in progress. Refresh status to check its outcome; do not start another restore.'; return; }
      if ((pending || status.status === 'interrupted') && !validMode(mode)) throw new Error('The original restore mode could not be verified. Refresh status before continuing.');
      const result = await request(url('/preview'), { method: 'POST' });
      if (!current(generation)) return;
      if (result.id !== status.id || result.sha256 !== status.sha256 || !result.preview) throw new Error('The preview could not be verified.');
      validateStagedPreview(result.preview);
      model.job = { ...model.job, ...result, status: pending ? 'applied' : status.status === 'interrupted' ? 'interrupted' : result.status,
        ...(validMode(mode) ? { mode } : {}), completion_pending: pending };
      model.preview = result.preview;
      el.output.textContent = stagedRestoreSummary(result.preview);
      if (pending) showPendingCompletion();
      if (status.status === 'interrupted') el.output.textContent += '\nRestore interrupted. Earlier files may already be written. Resume this same archive, or cancel to stop without rolling back those files.';
      if (validMode(mode)) el.mode.value = mode;
      persist();
    } catch (error) {
      if (current(generation)) {
        model.preview = null;
        if (completionPending()) el.output.textContent = 'Restore completion could not be verified. Care entries may remain paused. Refresh status to retry this same archive.';
        else if (error.code === 'RESTORE_JOB_NOT_FOUND') {
          model.job = null; persist();
          el.output.textContent = 'The staged archive expired or is no longer available. Choose a ZIP and preview it again.';
        } else el.output.textContent = `Restore status unavailable. ${error.message} Refresh status to retry.`;
      }
    }
    finally { if (generation === model.generation) busy(false); }
  }

  async function apply() {
    render();
    if (el.apply.disabled) return;
    const generation = model.generation;
    const job = model.job;
    const pending = completionPending();
    const mode = pending || job.status === 'interrupted' ? job.mode : el.mode.value;
    const zones = (model.preview.terrariums || []).map(t => t.name || t.id).join(', ');
    const dormantNotice = model.preview.sensor_authority ? `\n\nCanonical sensor history: ${DORMANT_NOTICE}` : '';
    const confirmed = await ports.showConfirmDialog({ title: pending ? 'Finish this restore?' : job.status === 'interrupted' ? 'Resume this restore?' : 'Apply this staged restore?',
      message: pending ? `Files were already restored. Finish tries to record completion for the same staged archive in its original ${mode} mode. Care entries resume only after completion is recorded. It does not upload another ZIP or roll back restored files.${dormantNotice}\n\nArchive confirmation: ${job.sha256}`
        : `${mode === 'overwrite' ? 'Explicit overwrite may replace conflicting files in the listed enclosures.' : 'Additive restore refuses existing enclosure or file conflicts.'}${zones ? `\nAffected enclosures / reference zones: ${zones}.` : ''} Unselected data stays untouched. Each file is atomic, not the whole restore.${dormantNotice}\n\nArchive confirmation: ${job.sha256}`,
      confirmLabel: pending ? 'Finish restore' : job.status === 'interrupted' ? 'Resume restore' : 'Apply restore', cancelLabel: 'Cancel', variant: 'danger', icon: '⚠️',
      scrollable: true, reviewLabel: 'Restore confirmation details' });
    if (!confirmed || !current(generation) || model.job !== job || el.mode.value !== mode) return;
    if (ports.anySettingsFormDirty() && !await ports.confirmDiscardSettingsChanges({ reason: 'apply this staged restore' })) return;
    if (!current(generation) || model.job !== job || el.mode.value !== mode || ctx.state.dataProtectionBusy) return;
    model.job = { ...job, mode }; persist();
    const commitFile = prepareFieldDraftCommit(el.file, { owner: 'backup-restore' });
    const commitMode = prepareFieldDraftCommit(el.mode, { owner: 'backup-restore' });
    busy(true); el.output.textContent = pending ? 'Recording completion for this same staged archive… Keep this page open.' : 'Applying the reviewed staged archive… Keep this page open.';
    try {
      const result = await request(url('/apply'), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sha256: job.sha256, mode }) });
      if (!current(generation)) return;
      if (result.persistence_warning || (result.completion_pending !== undefined && result.completion_pending !== false)) {
        model.job = { ...job, mode, status: 'applied', completion_pending: true }; persist();
        if (result.persistence_warning?.code === 'RESTORE_APPLY_PERSIST_FAILED') showPendingCompletion();
        else el.output.textContent = 'Restore completion could not be verified. Care entries may remain paused. Refresh status before finishing this same archive.';
        return;
      }
      model.job = { ...job, mode, status: 'applied', completion_pending: false }; model.preview = null; persist();
      commitFile();
      commitMode();
      el.output.textContent = result.archive_scope === 'keeper_continuity'
        ? `Keeper continuity restored: ${result.additions} additions; ${result.no_ops} already present. Accounts and access stay unchanged.`
        : `Restore applied: ${result.files_written?.length || 0} file(s) written.\n${result.preview ? stagedRestoreSummary(result.preview) : ''}`;
      ports.showToast('The staged restore was applied.', 'success');
      await ports.onApplied(result);
    } catch (error) {
      if (!current(generation)) return;
      if (completionPending()) showPendingCompletion();
      else {
        el.output.textContent = `Restore did not complete. ${error.message} Earlier files may already be restored. Refresh status before continuing.`;
        model.preview = null;
      }
    } finally { if (generation === model.generation) busy(false); }
  }

  async function cancel() {
    if (!allowed() || !active() || completionPending() || model.busy || ctx.state.dataProtectionBusy) return;
    const generation = model.generation;
    const job = model.job;
    const confirmed = await ports.showConfirmDialog({ title: 'Cancel this staged restore?', message: 'This stops the staged restore and releases its recovery lock. Files already restored are not rolled back.', confirmLabel: 'Cancel restore', cancelLabel: 'Keep staged restore', variant: 'danger' });
    if (!confirmed || !current(generation) || model.job !== job || ctx.state.dataProtectionBusy) return;
    const commitFile = prepareFieldDraftCommit(el.file, { owner: 'backup-restore' });
    const commitMode = prepareFieldDraftCommit(el.mode, { owner: 'backup-restore' });
    busy(true);
    try {
      const result = await request(url('/abort'), { method: 'POST' });
      if (!current(generation)) return;
      if (result.status !== 'aborted') throw new Error('Cancellation is not complete. Refresh status.');
      model.job = null; model.preview = null; persist();
      commitFile();
      commitMode();
      el.output.textContent = 'Staged restore cancelled. Already-restored files remain in place.';
    } catch (error) { if (current(generation)) el.output.textContent = `Restore could not be cancelled. ${error.message}`; }
    finally { if (generation === model.generation) busy(false); }
  }

  async function recover() {
    if (!allowed() || model.job || ports.isProtectedActive()) return;
    try {
      const record = JSON.parse(ports.window.localStorage.getItem(STORAGE_KEY) || 'null');
      if (!validJob(record)) return;
      model.job = { id: record.id, sha256: record.sha256, ...(validMode(record.mode) ? { mode: record.mode } : {}),
        ...(record.completion_pending === true ? { status: 'applied', completion_pending: true } : {}) };
      await refresh();
      // Initial registry loading can invalidate the first recovery read. Retry
      // that read once in the new epoch; never retry a mutation or revive a reset.
      if (allowed() && model.job && model.epoch !== (ctx.state.evidenceEpoch || 0)) await refresh();
    } catch { /* Corrupt or disabled storage does not authorize a restore. */ }
  }

  function bind({ signal } = {}) {
    bindings.get(el.file)?.();
    const binding = new AbortController(); const options = { signal: binding.signal };
    el.preview.addEventListener('click', () => void preview(), options);
    el.apply.addEventListener('click', () => void apply(), options);
    el.cancel.addEventListener('click', () => void cancel(), options);
    el.refresh.addEventListener('click', () => void refresh(), options);
    el.file.addEventListener('change', () => {
      if (active() || ports.isProtectedActive()) { el.file.value = ''; ports.showToast(completionPending() ? 'Finish this restore before choosing another archive. Care entries remain paused.' : 'Finish or cancel the staged restore before choosing another archive.', 'error'); }
      else { reset(); el.output.textContent = 'Preview the selected archive before applying.'; }
      render();
    }, options);
    el.mode.addEventListener('change', render, options);
    const dispose = () => { reset(); disposed = true; binding.abort(); bindings.delete(el.file); };
    bindings.set(el.file, dispose);
    signal?.addEventListener('abort', dispose, { once: true });
    if (signal?.aborted) dispose(); else render();
    return dispose;
  }
  return { bind, preview, apply, cancel, refresh, recover, reset, sync: render, active, model };
}
