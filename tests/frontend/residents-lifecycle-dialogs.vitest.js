import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appState } from '../../public/app/app-state.js';
import { renderEmptyState, renderErrorState } from '../../public/components.js';
import { bindIdleReturn, hasUnsavedDrafts } from '../../public/app/core/idle-return.js';
import { blockingReasons } from '../../public/app/core/unload-guard.js';
import { init as initResidents } from '../../public/app/features/residents/index.js';
import {
  init as initSettingsState,
  confirmDiscardSettingsChanges as realConfirmDiscardSettingsChanges,
  invalidateSettingsForms,
  isSettingsFormDirty,
  markSettingsFormClean as realMarkSettingsFormClean
} from '../../public/app/features/settings/state.js';
import {
  closeLifecycleModal,
  openArchiveDialog,
  openCreateResidentDialog,
  openReactivateDialog,
  openSuccessionDialog
} from '../../public/app/features/residents/lifecycle-dialogs.js';
import { renderResidentRoster, setupResidentRosterControls } from '../../public/app/features/residents/roster.js';

const EPOCH = 'a'.repeat(64);

function fixtureHtml() {
  document.body.innerHTML = `
    <form id="baseline-form" data-draft-policy="semantic" data-draft-owner="settings" data-draft-surface="settings">
      <div class="resident-roster-header">
        <button type="button" id="btn-start-succession" hidden>Start Succession</button>
        <button type="button" id="btn-add-resident">Add Resident</button>
      </div>
      <div class="settings-capability-empty" id="resident-roster-topology-note"></div>
      <div id="resident-roster"></div>
      <p id="resident-roster-status"></p>
      <div class="resident-roster-archived-section" id="resident-roster-archived-section" hidden>
        <div id="resident-roster-archived"></div>
      </div>
      <!-- Stands in for an unrelated, still-editable baseline section (e.g. Environmental Setup /
           Bioactive Inventory) that shares the same #baseline-form / enclosureBaseline dirty
           tracker as the resident roster above, per finding 7. -->
      <input id="unrelated-baseline-field" type="text" value="">
    </form>
    <form id="terrarium-branding-form" data-draft-policy="semantic" data-draft-owner="settings" data-draft-surface="settings">
      <input id="unrelated-branding-field" type="text" value="">
    </form>
    <div id="resident-lifecycle-modal" data-draft-policy="fields" data-draft-owner="residents" data-draft-surface="lifecycle" hidden>
      <div class="lifecycle-modal-card">
        <h3 id="resident-lifecycle-modal-title"></h3>
        <button type="button" id="resident-lifecycle-modal-close">Close</button>
        <div id="resident-lifecycle-modal-body"></div>
        <p id="resident-lifecycle-modal-error" hidden></p>
        <button type="button" id="resident-lifecycle-modal-cancel">Cancel</button>
        <button type="button" id="resident-lifecycle-modal-submit">Continue</button>
      </div>
    </div>
  `;
}

function jsonResponse(status, body) {
  return Promise.resolve({ ok: status >= 200 && status < 300, status, json: () => Promise.resolve(body) });
}

const operationId = 'b2fd768d-b4bd-42c1-b358-7d4626195ef5';
function activeAuthority({ residents, primaryId = null, epoch = 'b'.repeat(64) }) {
  return { ok: true, operation_id: operationId, context_epoch: epoch, authority: { residents, primary_resident_id: primaryId, context_epoch: epoch } };
}

describe('resident lifecycle dialogs and archived roster (Evergreen EV-01B)', () => {
  let showToast;
  let confirmDiscardSettingsChanges;

  beforeEach(() => {
    fixtureHtml();
    vi.spyOn(crypto, 'randomUUID').mockReturnValue(operationId);
    showToast = vi.fn();
    confirmDiscardSettingsChanges = vi.fn().mockResolvedValue(true);
    appState.activeTerrarium = 'gaia';
    appState.baselineFormTerrarium = 'gaia';
    appState.currentBaseline = null;
    initResidents({
      deps: {
        escapeHtml: value => String(value == null ? '' : value).replace(/[&<>'"]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[ch])),
        escapeAttr: value => String(value == null ? '' : value).replace(/[&<>'"]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[ch])),
        showToast,
        showConfirmDialog: vi.fn().mockResolvedValue(true),
        confirmDiscardSettingsChanges,
        renderEmptyState,
        renderErrorState,
        apiPathForTerrarium: (path, terrarium) => `${path}?terrarium=${terrarium || appState.activeTerrarium}`,
        scheduleCareReconciliationRefresh: vi.fn(),
        updateCareSheetLabels: vi.fn(),
        lockBodyScroll: vi.fn(),
        unlockBodyScroll: vi.fn(),
        getActiveTerrarium: () => ({ has_camera: true }),
        getTerrariumName: () => 'Gaia',
        // `lifecycle-dialogs.js` re-renders the roster through the same `call('renderResidentRoster')`
        // seam production wiring uses (`public/app.js` registers the real implementation as a dep) --
        // this must point at the same `roster.js` implementation under test, not a stub, or a
        // successful lifecycle mutation would silently leave the roster DOM stale.
        renderResidentRoster: (...args) => renderResidentRoster(...args)
      },
      actions: {}
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  describe('Mirror Stone: lifecycle ownership and civil days', () => {
    const el = id => document.getElementById(id);
    const submit = () => el('resident-lifecycle-modal-submit').click();
    const cases = [
      ['create', openCreateResidentDialog],
      ['archive', () => openArchiveDialog('same--id')],
      ['reactivate', () => openReactivateDialog('former')],
      ['succession', openSuccessionDialog]
    ];
    function display(terrarium) {
      appState.activeTerrarium = appState.baselineFormTerrarium = terrarium;
      appState.currentBaseline = {
        context_epoch: EPOCH, primary_resident_id: 'same--id', installation_timezone: 'America/Los_Angeles',
        residents: [{ id: 'same--id', name: terrarium, active: true }, { id: 'former', active: false }],
        periods: [{ resident_id: 'former', arrival_date: '2020-01-01', departure_date: '2020-02-01' }]
      };
      renderResidentRoster(appState.currentBaseline);
    }
    function navigate(terrarium) {
      appState.activeTerrarium = terrarium;
      appState.evidenceEpoch++;
      invalidateSettingsForms();
      display(terrarium);
    }
    function fill(operation) {
      const field = key => el(`lifecycle-${operation}-${key}`);
      if (field('reason')) field('reason').value = 'other';
      if (field('name')) field('name').value = 'New';
      if (field('species')) field('species').value = 'Synthetic';
    }
    beforeEach(() => {
      display('second');
      setupResidentRosterControls();
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, json: async () => ({ code: 'LIFECYCLE_EPOCH_CONFLICT' }) }));
    });

    it.each(cases)('rejects %s after Back and Forward even with identical IDs and revisions', async (operation, open) => {
      for (const target of ['first', 'second']) {
        await open();
        fill(operation);
        const staleSubmit = el('resident-lifecycle-modal-submit').onclick;
        expect(el('resident-lifecycle-modal').hidden).toBe(false);
        navigate(target);
        staleSubmit();
        submit();
        expect(fetch).not.toHaveBeenCalled();
        expect(el('resident-lifecycle-modal').hidden).toBe(true);
        expect(appState.currentBaseline.residents[0].active).toBe(true);
      }
    });

    it('does not transfer consent, submit callbacks or a changed revision to the current dialog', async () => {
      let approve;
      confirmDiscardSettingsChanges.mockReturnValueOnce(new Promise(resolve => { approve = resolve; }));
      const pending = openArchiveDialog('same--id');
      navigate('first');
      approve(true);
      await pending;
      expect(el('resident-lifecycle-modal').hidden).toBe(true);
      await openArchiveDialog('same--id');
      const old = el('resident-lifecycle-modal-submit').onclick;
      closeLifecycleModal();
      await openArchiveDialog('same--id');
      fill('archive');
      old();
      expect(fetch).not.toHaveBeenCalled();
      appState.currentBaseline.context_epoch = 'd'.repeat(64);
      submit();
      expect(fetch).not.toHaveBeenCalled();
    });

    it('blocks a mismatched owner at open and a changed resident identity at submit without relying on navigation hooks', async () => {
      appState.baselineFormTerrarium = 'first';
      await openArchiveDialog('same--id');
      expect(el('resident-lifecycle-modal').hidden).toBe(true);
      appState.baselineFormTerrarium = 'second';
      await openArchiveDialog('same--id');
      fill('archive');
      appState.currentBaseline.residents[0].id = 'same-id';
      submit();
      expect(fetch).not.toHaveBeenCalled();
      expect(el('resident-lifecycle-modal').hidden).toBe(true);
    });

    it.each([200, 503])('ignores a delayed committed %i reply after Back and Forward, including its cleanup', async status => {
      let resolveBody;
      const body = new Promise(resolve => { resolveBody = resolve; });
      fetch.mockResolvedValueOnce({ ok: status === 200, json: () => body });
      await openArchiveDialog('same--id');
      fill('archive');
      const firstRequest = el('resident-lifecycle-modal-submit').onclick();
      expect(fetch).toHaveBeenCalledWith('/api/residents/same--id/archive?terrarium=second', expect.anything());
      navigate('first');
      navigate('second');
      await openCreateResidentDialog();
      fill('create');
      const response = activeAuthority({ residents: [] });
      resolveBody(status === 200 ? response : { committed: true, response });
      await firstRequest;
      expect(appState.currentBaseline.context_epoch).toBe(EPOCH);
      expect(el('resident-lifecycle-modal').hidden).toBe(false);
      expect(el('lifecycle-create-name').value).toBe('New');
      expect(showToast).not.toHaveBeenCalled();
    });

    it.each(cases)('keeps the %s draft on a missing, impossible or future date; only explicit Now sends null', async (operation, open) => {
      const saved = JSON.stringify(appState.currentBaseline.periods);
      await open();
      fill(operation);
      const prefixes = operation === 'succession' ? ['succession-departure', 'succession-arrival'] : [operation];
      for (const prefix of prefixes) {
        const now = el(`lifecycle-${prefix}-now`);
        const date = el(`lifecycle-${prefix}-date`);
        now.click();
        for (const invalid of ['', '2025-02-29', '9999-01-01']) {
          date.value = invalid;
          submit();
          expect(fetch).not.toHaveBeenCalled();
          expect(document.activeElement).toBe(date);
          expect(date.getAttribute('aria-invalid')).toBe('true');
          expect(el(date.getAttribute('aria-describedby')).textContent).toMatch(/date|day/i);
          expect(el('resident-lifecycle-modal').hidden).toBe(false);
        }
        now.click();
        expect(date.hasAttribute('aria-invalid')).toBe(false);
      }
      expect(JSON.stringify(appState.currentBaseline.periods)).toBe(saved);
      submit();
      expect(fetch).toHaveBeenCalledOnce();
      const request = JSON.parse(fetch.mock.calls[0][1].body);
      const departing = ['archive', 'succession'].includes(operation);
      const creating = ['create', 'succession'].includes(operation);
      expect(request.arrival_date).toBe(operation === 'archive' ? undefined : null);
      expect(request.departure_date).toBe(departing ? null : undefined);
      expect(request.reason).toBe(departing ? 'other' : undefined);
      expect(request.resident?.name).toBe(creating ? 'New' : undefined);
    });

    it('requires a completed last day and allows arrival today in the installation zone; Cancel writes nothing', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2024-03-02T03:00:00Z'));
      await openArchiveDialog('same--id');
      fill('archive');
      el('lifecycle-archive-now').click();
      el('resident-lifecycle-modal-cancel').click();
      expect(fetch).not.toHaveBeenCalled();
      await openSuccessionDialog();
      fill('succession');
      el('lifecycle-succession-departure-now').click();
      el('lifecycle-succession-arrival-now').click();
      const leave = el('lifecycle-succession-departure-date');
      const arrive = el('lifecycle-succession-arrival-date');
      leave.value = '2024-03-01';
      arrive.value = '2024-03-02';
      submit();
      expect(fetch).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(leave);
      expect(arrive.getAttribute('aria-invalid')).toBe('true');
      leave.value = arrive.value = '2024-02-29';
      submit();
      expect(fetch).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(arrive);
      arrive.value = '2024-03-01';
      arrive.dispatchEvent(new Event('input'));
      expect(arrive.hasAttribute('aria-invalid')).toBe(false);
      submit();
      expect(JSON.parse(fetch.mock.calls[0][1].body)).toMatchObject({ departure_date: '2024-02-29', arrival_date: '2024-03-01' });
    });
  });

  describe('renderResidentRoster() lifecycle-ready branch', () => {
    it('renders a primary badge and an enabled Archive button instead of the frozen topology lock once context_epoch is present', () => {
      renderResidentRoster({
        context_epoch: EPOCH,
        primary_resident_id: 'gaia',
        residents: [{ id: 'gaia', name: 'Gaia', species: 'Abronia graminea', active: true }]
      });
      expect(document.querySelector('.resident-primary-badge').textContent).toContain('Primary');
      const archiveBtn = document.querySelector('.resident-archive');
      expect(archiveBtn.disabled).toBe(false);
      expect(archiveBtn.dataset.residentLifecycleId).toBe('gaia');
      expect(archiveBtn.getAttribute('aria-label')).toBe('Archive Gaia');
      expect(document.querySelector('.resident-card-header .resident-archive')).toBeNull();
      expect(document.querySelector('.resident-remove')).toBeNull();
      expect(document.getElementById('resident-roster-topology-note').hidden).toBe(true);
      expect(document.getElementById('btn-add-resident').disabled).toBe(false);
    });

    it('keeps the exact EV-01A2 frozen lock experience when there is no context_epoch (compatibility fallback)', () => {
      renderResidentRoster({
        primary_resident_id: 'gaia',
        residents: [{ id: 'gaia', name: 'Gaia', species: 'Abronia graminea', active: true }]
      });
      const remove = document.querySelector('.resident-card-header .resident-remove');
      expect(remove.disabled).toBe(true);
      expect(remove.textContent).toBe('Remove resident');
      expect(remove.getAttribute('aria-describedby')).toBe('resident-roster-topology-note');
      const primary = document.querySelector('.resident-card-header .resident-primary');
      expect(primary.disabled).toBe(true);
      expect(primary.getAttribute('aria-describedby')).toBe('resident-roster-topology-note');
      expect(document.getElementById('resident-roster-topology-note').hidden).toBe(false);
      expect(document.getElementById('btn-add-resident').disabled).toBe(true);
      expect(document.querySelector('.resident-archive')).toBeNull();
      expect(document.querySelector('.resident-card-actions').children).toHaveLength(2);
      expect(document.querySelector('.resident-card-actions .resident-weight-action')).not.toBeNull();
    });

    it('gives every active card exactly one Archive action after Weight history, outside its header', () => {
      const residents = [
        { id: 'gaia', name: 'Gaia', species: 'Abronia graminea', active: true },
        { id: 'mango', name: 'Mango', species: 'Correlophus ciliatus', active: true }
      ];
      renderResidentRoster({ context_epoch: EPOCH, primary_resident_id: 'gaia', residents });
      const cards = document.querySelectorAll('#resident-roster .resident-card');
      expect(cards).toHaveLength(2);
      cards.forEach((card, index) => {
        expect(card.querySelector('.resident-card-header .resident-archive')).toBeNull();
        expect(card.querySelectorAll('.resident-archive')).toHaveLength(1);
        const weight = card.querySelector('.resident-weight-action');
        const archive = card.querySelector('.resident-archive');
        expect(weight.parentElement.classList.contains('resident-card-actions')).toBe(true);
        expect(weight.nextElementSibling.matches('[data-resident-notes]')).toBe(true);
        expect(weight.nextElementSibling.nextElementSibling).toBe(archive);
        expect(archive.parentElement.lastElementChild).toBe(archive);
        expect(archive.dataset.residentLifecycleId).toBe(residents[index].id);
        expect(archive.getAttribute('aria-label')).toBe(`Archive ${residents[index].name}`);
      });
      expect(cards[0].querySelector('.resident-card-title').textContent).toContain('★ Primary');
      expect(cards[1].querySelector('.resident-card-title').textContent).toContain('Resident 2');
    });

    it('disables Add at the five-active cap even when lifecycle-ready', () => {
      renderResidentRoster({
        context_epoch: EPOCH,
        primary_resident_id: 'resident-1',
        residents: [1, 2, 3, 4, 5].map(n => ({ id: `resident-${n}`, name: `R${n}`, species: 'S', active: true }))
      });
      expect(document.getElementById('btn-add-resident').disabled).toBe(true);
    });

    it('shows Start Succession only when there is a current primary', () => {
      renderResidentRoster({ context_epoch: EPOCH, primary_resident_id: 'gaia', residents: [{ id: 'gaia', name: 'Gaia', species: 'S', active: true }] });
      expect(document.getElementById('btn-start-succession').hidden).toBe(false);
      renderResidentRoster({ context_epoch: EPOCH, primary_resident_id: null, residents: [] });
      expect(document.getElementById('btn-start-succession').hidden).toBe(true);
    });

    it('renders the archived section only once there is at least one archived resident, with grounded reason/date copy', () => {
      renderResidentRoster({ context_epoch: EPOCH, primary_resident_id: 'gaia', residents: [{ id: 'gaia', name: 'Gaia', species: 'S', active: true }] });
      expect(document.getElementById('resident-roster-archived-section').hidden).toBe(true);

      renderResidentRoster({
        context_epoch: EPOCH,
        primary_resident_id: 'gaia',
        residents: [
          { id: 'gaia', name: 'Gaia', species: 'S', active: true },
          { id: 'mango', name: 'Mango', species: 'Correlophus ciliatus', active: false, arrival_date: '2025-01-01', departure_date: '2026-01-10', archive_reason: 'rehomed' },
          { id: 'legacy', name: 'Legacy', species: 'S', active: false }
        ]
      });
      const section = document.getElementById('resident-roster-archived-section');
      expect(section.hidden).toBe(false);
      const cards = document.querySelectorAll('#resident-roster-archived .resident-card-archived');
      expect(cards).toHaveLength(2);
      expect(cards[0].textContent).toContain('Reason: Rehomed');
      expect(cards[0].textContent).toContain('2025-01-01 \u2192 2026-01-10');
      expect(cards[1].textContent).toContain('Reason not recorded');
      for (const [index, [id, name]] of [['mango', 'Mango'], ['legacy', 'Legacy']].entries()) {
        const card = cards[index];
        const actions = card.querySelector(':scope > .resident-card-header + .section-desc + .resident-archived-actions');
        expect(actions.children).toHaveLength(4);
        const [legacy, reactivate, measurements, notes] = actions.children;
        expect(legacy.matches('.resident-legacy-profile')).toBe(true);
        expect(legacy.dataset.residentLifecycleId).toBe(id);
        expect(legacy.getAttribute('aria-label')).toBe(`Legacy profile for ${name}`);
        expect(reactivate.matches('.resident-reactivate')).toBe(true);
        expect(reactivate.dataset.residentLifecycleId).toBe(id);
        expect(reactivate.getAttribute('aria-label')).toBe(`Reactivate ${name}`);
        expect(measurements.dataset.residentWeights).toBe(id);
        expect(measurements.getAttribute('aria-label')).toBe(`Measurements for archived resident ${name}`);
        expect(notes.dataset.residentNotes).toBe(id);
        expect(notes.getAttribute('aria-label')).toBe(`Notes for ${name}`);
        expect([measurements, notes].every(button => button.dataset.archived === 'true' && button.dataset.residentName === name)).toBe(true);
        expect(card.querySelector('.resident-archive')).toBeNull();
      }
    });

    it('never shows the archived section for the compatibility fallback (no context_epoch), even with inactive residents present', () => {
      renderResidentRoster({
        primary_resident_id: 'gaia',
        residents: [
          { id: 'gaia', name: 'Gaia', species: 'S', active: true },
          { id: 'retired', name: 'Retired', species: 'S', active: false }
        ]
      });
      expect(document.getElementById('resident-roster-archived-section').hidden).toBe(true);
    });
  });

  describe('Archive dialog', () => {
    beforeEach(() => {
      appState.currentBaseline = {
        context_epoch: EPOCH,
        primary_resident_id: 'gaia',
        residents: [
          { id: 'gaia', name: 'Gaia', species: 'Abronia graminea', active: true },
          { id: 'mango', name: 'Mango', species: 'Correlophus ciliatus', active: true }
        ]
      };
      renderResidentRoster(appState.currentBaseline);
      setupResidentRosterControls();
    });

    it.each([['gaia', 'Gaia'], ['mango', 'Mango']])('opens the correct resident dialog from %s\'s bottom action in a multi-resident roster', async (id, name) => {
      const archiveButton = document.querySelector(`.resident-card-actions .resident-archive[data-resident-lifecycle-id="${id}"]`);
      archiveButton.focus();
      archiveButton.click();
      await vi.waitFor(() => expect(document.getElementById('resident-lifecycle-modal').hidden).toBe(false));
      expect(document.getElementById('resident-lifecycle-modal-title').textContent).toBe(`Archive ${name}`);
      expect(Boolean(document.getElementById('lifecycle-archive-replacement'))).toBe(id === 'gaia');
      document.getElementById('resident-lifecycle-modal-cancel').click();
      expect(document.getElementById('resident-lifecycle-modal').hidden).toBe(true);
      expect(document.activeElement).toBe(archiveButton);
    });

    it('requires a reason and, when archiving the primary with another active resident, a replacement primary', async () => {
      await openArchiveDialog('gaia');
      expect(document.getElementById('resident-lifecycle-modal').hidden).toBe(false);
      expect(document.getElementById('resident-lifecycle-modal-title').textContent).toBe('Archive Gaia');
      expect(document.getElementById('lifecycle-archive-replacement')).not.toBeNull();
      expect(document.getElementById('resident-lifecycle-modal-body').textContent).toContain('Choose who becomes primary');

      document.getElementById('resident-lifecycle-modal-submit').click();
      await Promise.resolve();
      expect(document.getElementById('resident-lifecycle-modal-error').hidden).toBe(false);
      expect(document.getElementById('resident-lifecycle-modal-error').textContent).toContain('reason');

      document.getElementById('lifecycle-archive-reason').value = 'rehomed';
      document.getElementById('resident-lifecycle-modal-submit').click();
      await Promise.resolve();
      expect(document.getElementById('resident-lifecycle-modal-error').textContent).toContain('primary');
    });

    it('does not ask for a replacement primary when archiving a non-primary resident', async () => {
      await openArchiveDialog('mango');
      expect(document.getElementById('lifecycle-archive-replacement')).toBeNull();
      expect(document.getElementById('resident-lifecycle-modal-body').textContent).not.toContain('Choose who becomes primary');
    });

    it('submits the exact archive request, applies the response, closes the modal, and restores focus', async () => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse(200, activeAuthority({
        residents: [
          { id: 'gaia', name: 'Gaia', species: 'Abronia graminea', active: false, archive_reason: 'rehomed', departure_date: null },
          { id: 'mango', name: 'Mango', species: 'Correlophus ciliatus', active: true }
        ],
        primaryId: 'mango'
      }))));
      const archiveButton = document.querySelector('.resident-archive[data-resident-lifecycle-id="gaia"]');
      archiveButton.focus();
      archiveButton.click();
      await vi.waitFor(() => expect(document.getElementById('lifecycle-archive-reason')).not.toBeNull());
      document.getElementById('lifecycle-archive-reason').value = 'rehomed';
      document.getElementById('lifecycle-archive-replacement').value = 'mango';

      document.getElementById('resident-lifecycle-modal-submit').click();
      await vi.waitFor(() => expect(document.getElementById('resident-lifecycle-modal').hidden).toBe(true));

      const [, options] = global.fetch.mock.calls[0];
      expect(global.fetch.mock.calls[0][0]).toBe('/api/residents/gaia/archive?terrarium=gaia');
      expect(JSON.parse(options.body)).toMatchObject({ reason: 'rehomed', departure_date: null, replacement_primary_id: 'mango' });
      expect(document.getElementById('resident-lifecycle-modal').hidden).toBe(true);
      expect(appState.currentBaseline.primary_resident_id).toBe('mango');
      expect(showToast).toHaveBeenCalledWith('Resident archived.', 'success');
      expect(document.querySelector('.resident-primary-badge').closest('.resident-card').dataset.residentId).toBe('mango');
      // Gaia's own archive button no longer exists post-archive (gaia is no longer active) --
      // focus falls back to the always-present Add Resident control rather than nowhere.
      expect(document.activeElement).toBe(document.getElementById('btn-add-resident'));
    });

    it('"Leaving now" defaults checked and reveals an exact date field when unchecked', async () => {
      await openArchiveDialog('mango');
      const now = document.getElementById('lifecycle-archive-now');
      const group = document.getElementById('lifecycle-archive-date-group');
      expect(now.checked).toBe(true);
      expect(group.hidden).toBe(true);
      now.checked = false;
      now.dispatchEvent(new Event('change'));
      expect(group.hidden).toBe(false);
    });

    it('shows a distinct, non-closing error on a stale epoch (409) and keeps the dialog open for retry', async () => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse(409, { code: 'LIFECYCLE_EPOCH_CONFLICT', error: 'stale' })));
      await openArchiveDialog('mango');
      document.getElementById('lifecycle-archive-reason').value = 'other';
      document.getElementById('resident-lifecycle-modal-submit').click();
      await vi.waitFor(() => expect(document.getElementById('resident-lifecycle-modal-error').hidden).toBe(false));
      expect(document.getElementById('resident-lifecycle-modal').hidden).toBe(false);
      expect(document.getElementById('resident-lifecycle-modal-error').textContent).toContain('Reload Settings');
    });

    it('applies the exact postcommit authority and closes when the server reports committed:true after a durability failure', async () => {
      const response = activeAuthority({ residents: [{ id: 'mango', name: 'Mango', species: 'S', active: false, archive_reason: 'other' }], primaryId: null });
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse(503, {
        code: 'LIFECYCLE_DURABLE_STATE_CORRUPT', error: 'repair required', committed: true, response, repair_status: 'required'
      })));
      await openArchiveDialog('mango');
      document.getElementById('lifecycle-archive-reason').value = 'other';
      document.getElementById('resident-lifecycle-modal-submit').click();
      await vi.waitFor(() => expect(document.getElementById('resident-lifecycle-modal').hidden).toBe(true));
      expect(appState.currentBaseline.context_epoch).toBe(response.context_epoch);
      expect(showToast).toHaveBeenCalledWith(expect.stringContaining('catching up'), 'info');
    });

    it('closes on Escape and restores focus without saving', async () => {
      const archiveButton = document.querySelector('.resident-archive[data-resident-lifecycle-id="mango"]');
      archiveButton.focus();
      archiveButton.click();
      await vi.waitFor(() => expect(document.getElementById('resident-lifecycle-modal').hidden).toBe(false));
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      expect(document.getElementById('resident-lifecycle-modal').hidden).toBe(true);
      expect(document.activeElement).toBe(archiveButton);
    });
  });

  describe('Reactivate dialog', () => {
    beforeEach(() => {
      appState.currentBaseline = {
        context_epoch: EPOCH,
        primary_resident_id: 'gaia',
        residents: [
          { id: 'gaia', name: 'Gaia', species: 'Abronia graminea', active: true },
          { id: 'mango', name: 'Mango', species: 'Correlophus ciliatus', active: false, archive_reason: 'deceased' },
          { id: 'nova', name: 'Nova', species: 'Correlophus ciliatus', active: false, archive_reason: 'rehomed' }
        ]
      };
      renderResidentRoster(appState.currentBaseline);
      setupResidentRosterControls();
    });

    it('requires the explicit correction checkbox before reactivating a resident recorded as deceased', async () => {
      await openReactivateDialog('mango');
      expect(document.getElementById('resident-lifecycle-modal-title').textContent).toBe('Reactivate Mango');
      expect(document.querySelector('.lifecycle-modal-warning')).not.toBeNull();
      document.getElementById('resident-lifecycle-modal-submit').click();
      await Promise.resolve();
      expect(document.getElementById('resident-lifecycle-modal-error').textContent).toContain('recorded in error');
    });

    it('does not show the deceased warning for a non-deceased archive reason', async () => {
      await openReactivateDialog('nova');
      expect(document.querySelector('.lifecycle-modal-warning')).toBeNull();
    });

    it('submits the exact reactivate request once confirmed', async () => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse(200, activeAuthority({
        residents: [{ id: 'gaia', name: 'Gaia', species: 'S', active: true }, { id: 'mango', name: 'Mango', species: 'S', active: true }],
        primaryId: 'gaia'
      }))));
      await openReactivateDialog('mango');
      document.getElementById('lifecycle-reactivate-correction').checked = true;
      document.getElementById('resident-lifecycle-modal-submit').click();
      await vi.waitFor(() => expect(showToast).toHaveBeenCalled());
      const [url, options] = global.fetch.mock.calls[0];
      expect(url).toBe('/api/residents/mango/reactivate?terrarium=gaia');
      expect(JSON.parse(options.body)).toMatchObject({ arrival_date: null, correction_confirmation: true });
      expect(showToast).toHaveBeenCalledWith('Resident reactivated.', 'success');
    });
  });

  describe('Create resident dialog', () => {
    it('refuses to open at the five-active cap and shows an info toast instead', () => {
      appState.currentBaseline = {
        context_epoch: EPOCH,
        primary_resident_id: 'resident-1',
        residents: [1, 2, 3, 4, 5].map(n => ({ id: `resident-${n}`, name: `R${n}`, species: 'S', active: true }))
      };
      openCreateResidentDialog();
      expect(document.getElementById('resident-lifecycle-modal').hidden).toBe(true);
      expect(showToast).toHaveBeenCalledWith(expect.stringContaining('up to 5'), 'info');
    });

    it('requires species and submits the exact create request for the first (only) resident', async () => {
      appState.currentBaseline = { context_epoch: EPOCH, primary_resident_id: null, residents: [] };
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse(200, activeAuthority({
        residents: [{ id: 'gaia', name: 'Gaia', species: 'Abronia graminea', active: true }],
        primaryId: 'gaia'
      }))));
      await openCreateResidentDialog();
      expect(document.querySelector('.section-desc')?.textContent).toContain('primary resident');
      document.getElementById('resident-lifecycle-modal-submit').click();
      await Promise.resolve();
      expect(document.getElementById('resident-lifecycle-modal-error').textContent).toContain('Species');

      document.getElementById('lifecycle-create-name').value = 'Gaia';
      document.getElementById('lifecycle-create-species').value = 'Abronia graminea';
      document.getElementById('resident-lifecycle-modal-submit').click();
      await vi.waitFor(() => expect(showToast).toHaveBeenCalled());
      const [url, options] = global.fetch.mock.calls[0];
      expect(url).toBe('/api/residents?terrarium=gaia');
      const body = JSON.parse(options.body);
      expect(body).toMatchObject({ resident: { id: 'gaia', name: 'Gaia', species: 'Abronia graminea' }, arrival_date: null });
      expect(showToast).toHaveBeenCalledWith('Gaia added to the roster.', 'success');
    });

    it('offers a "make primary" checkbox only when a current primary already exists', async () => {
      appState.currentBaseline = { context_epoch: EPOCH, primary_resident_id: 'gaia', residents: [{ id: 'gaia', name: 'Gaia', species: 'S', active: true }] };
      await openCreateResidentDialog();
      expect(document.getElementById('lifecycle-create-primary')).not.toBeNull();
    });
  });

  describe('Succession dialog', () => {
    it('does nothing when there is no current primary to succeed', () => {
      appState.currentBaseline = { context_epoch: EPOCH, primary_resident_id: null, residents: [] };
      openSuccessionDialog();
      expect(document.getElementById('resident-lifecycle-modal').hidden).toBe(true);
    });

    it('submits the exact succession request archiving the outgoing primary and installing the new resident', async () => {
      appState.currentBaseline = {
        context_epoch: EPOCH,
        primary_resident_id: 'gaia',
        residents: [{ id: 'gaia', name: 'Gaia', species: 'Abronia graminea', active: true }]
      };
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse(200, activeAuthority({
        residents: [
          { id: 'gaia', name: 'Gaia', species: 'S', active: false, archive_reason: 'deceased' },
          { id: 'nova', name: 'Nova', species: 'Abronia graminea', active: true }
        ],
        primaryId: 'nova'
      }))));
      await openSuccessionDialog();
      expect(document.getElementById('resident-lifecycle-modal-title').textContent).toBe('Replace Gaia');
      document.getElementById('resident-lifecycle-modal-submit').click();
      await Promise.resolve();
      expect(document.getElementById('resident-lifecycle-modal-error').textContent).toContain('reason');

      document.getElementById('lifecycle-succession-reason').value = 'deceased';
      document.getElementById('lifecycle-succession-name').value = 'Nova';
      document.getElementById('lifecycle-succession-species').value = 'Abronia graminea';
      document.getElementById('resident-lifecycle-modal-submit').click();
      await vi.waitFor(() => expect(showToast).toHaveBeenCalled());

      const [url, options] = global.fetch.mock.calls[0];
      expect(url).toBe('/api/residents/succession?terrarium=gaia');
      const body = JSON.parse(options.body);
      expect(body).toMatchObject({
        outgoing_resident_id: 'gaia',
        resident: { id: 'nova', name: 'Nova', species: 'Abronia graminea' },
        reason: 'deceased',
        departure_date: null,
        arrival_date: null
      });
      expect(showToast).toHaveBeenCalledWith('Succession complete.', 'success');
      expect(appState.currentBaseline.primary_resident_id).toBe('nova');
    });
  });

  describe('Modal chrome', () => {
    it('closeLifecycleModal() is a no-op when the modal is already hidden', () => {
      expect(() => closeLifecycleModal()).not.toThrow();
    });

    it('Cancel and the close (\u00d7) button both close the modal via setupResidentRosterControls() wiring', async () => {
      appState.currentBaseline = { context_epoch: EPOCH, primary_resident_id: null, residents: [] };
      setupResidentRosterControls();
      await openCreateResidentDialog();
      expect(document.getElementById('resident-lifecycle-modal').hidden).toBe(false);
      document.getElementById('resident-lifecycle-modal-cancel').click();
      expect(document.getElementById('resident-lifecycle-modal').hidden).toBe(true);

      await openCreateResidentDialog();
      document.getElementById('resident-lifecycle-modal-close').click();
      expect(document.getElementById('resident-lifecycle-modal').hidden).toBe(true);
    });

    it('releases only an explicitly dismissed lifecycle draft and starts clean when reopened', async () => {
      const stopIdleReturn = bindIdleReturn({ state: {}, deps: {} }, {
        reload: vi.fn(),
        rendered: field => !field.closest('[hidden]')
      });
      try {
        appState.currentBaseline = { context_epoch: EPOCH, primary_resident_id: null, residents: [] };
        setupResidentRosterControls();
        const unrelated = document.createElement('input');
        unrelated.value = 'saved outside dialog';
        unrelated.dataset.draftPolicy = 'fields';
        unrelated.dataset.draftOwner = 'settings';
        unrelated.dataset.draftSurface = 'settings';
        document.body.append(unrelated);

        await openCreateResidentDialog();
        const species = document.getElementById('lifecycle-create-species');
        species.focus();
        species.value = 'Unsubmitted lifecycle draft';
        species.dispatchEvent(new Event('input', { bubbles: true }));
        expect(hasUnsavedDrafts()).toBe(true);
        expect(blockingReasons()).toContain('unsaved-field-draft');

        unrelated.focus();
        unrelated.value = 'Independent unfinished work';
        unrelated.dispatchEvent(new Event('input', { bubbles: true }));
        closeLifecycleModal();

        expect(document.getElementById('resident-lifecycle-modal').hidden).toBe(true);
        expect(hasUnsavedDrafts()).toBe(true);
        expect(blockingReasons()).toContain('unsaved-field-draft');

        unrelated.value = 'saved outside dialog';
        unrelated.dispatchEvent(new Event('input', { bubbles: true }));
        expect(hasUnsavedDrafts()).toBe(false);
        expect(blockingReasons()).not.toContain('unsaved-field-draft');

        await openCreateResidentDialog();
        expect(document.getElementById('resident-lifecycle-modal').hidden).toBe(false);
        expect(hasUnsavedDrafts()).toBe(false);
      } finally {
        stopIdleReturn();
      }
    });

    it('retains genuine lifecycle dirty drafts when hidden and releases on admitted clean open', async () => {
      const stopIdleReturn = bindIdleReturn({ state: {}, deps: {} }, {
        reload: vi.fn(),
        rendered: field => !field.closest('[hidden]')
      });
      try {
        appState.currentBaseline = { context_epoch: EPOCH, primary_resident_id: null, residents: [] };
        setupResidentRosterControls();

        await openCreateResidentDialog();
        const species = document.getElementById('lifecycle-create-species');
        species.focus();
        species.value = 'Genuine New Species';
        species.dispatchEvent(new Event('input', { bubbles: true }));
        expect(hasUnsavedDrafts()).toBe(true);

        // Hiding without admitted release retains genuine draft
        const modal = document.getElementById('resident-lifecycle-modal');
        modal.hidden = true;
        expect(hasUnsavedDrafts()).toBe(true);
        expect(blockingReasons()).toContain('unsaved-field-draft');

        // Admitted clean reopening explicitly releases the baseline for residents
        await openCreateResidentDialog();
        expect(modal.hidden).toBe(false);
        expect(hasUnsavedDrafts()).toBe(false);
      } finally {
        stopIdleReturn();
      }
    });

    it('keeps the lifecycle dialog open while a submission is in flight', async () => {
      appState.currentBaseline = { context_epoch: EPOCH, primary_resident_id: null, residents: [] };
      let resolveFetch;
      vi.stubGlobal('fetch', vi.fn(() => new Promise(resolve => { resolveFetch = resolve; })));
      await openCreateResidentDialog();
      document.getElementById('lifecycle-create-species').value = 'Test species';
      document.getElementById('resident-lifecycle-modal-submit').click();
      await vi.waitFor(() => expect(resolveFetch).toBeTypeOf('function'));

      const modal = document.getElementById('resident-lifecycle-modal');
      expect(document.getElementById('resident-lifecycle-modal-close').disabled).toBe(true);
      expect(document.getElementById('resident-lifecycle-modal-cancel').disabled).toBe(true);
      closeLifecycleModal();
      expect(modal.hidden).toBe(false);

      resolveFetch(await jsonResponse(409, { code: 'LIFECYCLE_EPOCH_CONFLICT', error: 'stale' }));
      await vi.waitFor(() => expect(document.getElementById('resident-lifecycle-modal-error').hidden).toBe(false));
      expect(modal.hidden).toBe(false);
      expect(document.getElementById('resident-lifecycle-modal-close').disabled).toBe(false);
    });
  });

  // Finding 7: a successful lifecycle mutation re-renders #resident-roster from the server's
  // fresh authority and re-snapshots the *whole* Enclosure Baseline Settings dirty tracker
  // (#baseline-form) as clean -- because that tracker also covers a resident's own health/care/
  // profile fields, care profiles, and unrelated Environmental Setup / Bioactive Inventory
  // sections, an unsaved edit there must never be silently discarded or silently marked "saved".
  // This block wires the *real* `settings/state.js` dirty tracker (not a stub) so these
  // assertions exercise the exact production mechanism, matching how `renderResidentRoster` is
  // already wired to its real implementation above.
  describe('Unsaved Settings baseline safety before a lifecycle request (finding 7)', () => {
    let showToast;
    let showConfirmDialog;

    function seedRoster(residents, primaryId) {
      appState.currentBaseline = { context_epoch: EPOCH, primary_resident_id: primaryId, residents };
      renderResidentRoster(appState.currentBaseline);
      setupResidentRosterControls();
      // Mirrors production's `loadBaseline()`: mark clean immediately after populating the DOM,
      // before the keeper has touched anything.
      realMarkSettingsFormClean('enclosureBaseline');
    }

    beforeEach(() => {
      fixtureHtml();
      showToast = vi.fn();
      showConfirmDialog = vi.fn().mockResolvedValue(true);
      appState.activeTerrarium = 'gaia';
      initSettingsState({ deps: { showConfirmDialog } });
      initResidents({
        deps: {
          escapeHtml: value => String(value == null ? '' : value).replace(/[&<>'"]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[ch])),
          escapeAttr: value => String(value == null ? '' : value).replace(/[&<>'"]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[ch])),
          showToast,
          showConfirmDialog,
          confirmDiscardSettingsChanges: realConfirmDiscardSettingsChanges,
          markSettingsFormClean: realMarkSettingsFormClean,
          renderEmptyState,
          renderErrorState,
          apiPathForTerrarium: (path, terrarium) => `${path}?terrarium=${terrarium || appState.activeTerrarium}`,
          scheduleCareReconciliationRefresh: vi.fn(),
          updateCareSheetLabels: vi.fn(),
          lockBodyScroll: vi.fn(),
          unlockBodyScroll: vi.fn(),
          getActiveTerrarium: () => ({ has_camera: true }),
          getTerrariumName: () => 'Gaia',
          renderResidentRoster: (...args) => renderResidentRoster(...args)
        },
        actions: {}
      });
      seedRoster(
        [
          { id: 'gaia', name: 'Gaia', species: 'Abronia graminea', active: true },
          { id: 'mango', name: 'Mango', species: 'Correlophus ciliatus', active: false, archive_reason: 'rehomed' }
        ],
        'gaia'
      );
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it('opens immediately with no confirmation prompt when nothing in Enclosure Baseline Settings is unsaved', async () => {
      await openArchiveDialog('gaia');
      expect(showConfirmDialog).not.toHaveBeenCalled();
      expect(document.getElementById('resident-lifecycle-modal').hidden).toBe(false);
    });

    it('blocks the archive request and preserves both the unsaved health/care note and the dirty warning when the keeper declines to discard it', async () => {
      const notes = document.querySelector('[data-resident-field="override_health_notes"]');
      notes.value = 'Started limping on the left front foot; monitoring closely.';
      expect(isSettingsFormDirty('enclosureBaseline')).toBe(true);

      showConfirmDialog.mockResolvedValueOnce(false);
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);

      await openArchiveDialog('gaia');

      expect(showConfirmDialog).toHaveBeenCalledWith(expect.objectContaining({
        message: expect.stringContaining('Enclosure Baseline Settings')
      }));
      expect(fetchMock).not.toHaveBeenCalled();
      expect(document.getElementById('resident-lifecycle-modal').hidden).toBe(true);
      // The unsaved note and the dirty warning are both still exactly as the keeper left them --
      // this is never silently discarded or silently marked clean.
      expect(document.querySelector('[data-resident-field="override_health_notes"]').value)
        .toBe('Started limping on the left front foot; monitoring closely.');
      expect(isSettingsFormDirty('enclosureBaseline')).toBe(true);
    });

    it('proceeds once the keeper explicitly confirms discarding an unsaved profile edit, applying the lifecycle change normally', async () => {
      document.querySelector('[data-resident-field="origin"]').value = 'Wild-caught, unverified locality';
      expect(isSettingsFormDirty('enclosureBaseline')).toBe(true);

      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse(200, activeAuthority({
        residents: [
          { id: 'gaia', name: 'Gaia', species: 'Abronia graminea', active: false, archive_reason: 'rehomed' },
          { id: 'mango', name: 'Mango', species: 'Correlophus ciliatus', active: false, archive_reason: 'rehomed' }
        ],
        primaryId: null
      }))));

      await openArchiveDialog('gaia');
      expect(showConfirmDialog).toHaveBeenCalled();
      // ora-35 finding 6: agreeing to proceed is not itself a save -- nothing has happened yet,
      // so the tracker must still read dirty right up until the request actually succeeds.
      expect(isSettingsFormDirty('enclosureBaseline')).toBe(true);
      document.getElementById('lifecycle-archive-reason').value = 'rehomed';
      document.getElementById('resident-lifecycle-modal-submit').click();
      await vi.waitFor(() => expect(document.getElementById('resident-lifecycle-modal').hidden).toBe(true));
      expect(showToast).toHaveBeenCalledWith('Resident archived.', 'success');
      expect(isSettingsFormDirty('enclosureBaseline')).toBe(false);
    });

    it('never checks or resets an unrelated Settings tracker (Dashboard Configuration) while gating a clean lifecycle request', async () => {
      realMarkSettingsFormClean('dashboardConfig');
      document.getElementById('unrelated-branding-field').value = 'edited tagline';
      expect(isSettingsFormDirty('dashboardConfig')).toBe(true);

      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse(200, activeAuthority({
        residents: [
          { id: 'gaia', name: 'Gaia', species: 'Abronia graminea', active: false, archive_reason: 'rehomed' },
          { id: 'mango', name: 'Mango', species: 'Correlophus ciliatus', active: false, archive_reason: 'rehomed' }
        ],
        primaryId: null
      }))));

      await openArchiveDialog('gaia');
      // Enclosure Baseline Settings itself was clean, so the confirm prompt never fires at all --
      // and even so, Dashboard Configuration's own dirty tracker is never inspected or reset.
      expect(showConfirmDialog).not.toHaveBeenCalled();
      document.getElementById('lifecycle-archive-reason').value = 'rehomed';
      document.getElementById('resident-lifecycle-modal-submit').click();
      await vi.waitFor(() => expect(document.getElementById('resident-lifecycle-modal').hidden).toBe(true));

      expect(isSettingsFormDirty('dashboardConfig')).toBe(true);
    });

    it.each([
      ['create a resident', () => openCreateResidentDialog()],
      ['archive a resident', () => openArchiveDialog('gaia')],
      ['reactivate a resident', () => openReactivateDialog('mango')],
      ['start a succession', () => openSuccessionDialog()]
    ])('%s: is blocked while Enclosure Baseline Settings is unsaved and the keeper declines to discard it', async (_label, invoke) => {
      document.querySelector('[data-resident-field="override_health_notes"]').value = 'unsaved note';
      showConfirmDialog.mockResolvedValueOnce(false);
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);

      await invoke();

      expect(fetchMock).not.toHaveBeenCalled();
      expect(document.getElementById('resident-lifecycle-modal').hidden).toBe(true);
    });

    // ora-35 finding 6: `confirmDiscardSettingsChanges()` used to reset the dirty tracker the
    // instant the keeper confirmed, before the lifecycle request was even sent. Confirming only
    // means "I accept the roster may be replaced" -- it is not a save, so the tracker must keep
    // reporting the true, still-unsaved DOM state through cancellation or a failed request, and
    // only actually clear once the mutation genuinely succeeds (`applyLifecycleSuccess`).
    describe('confirmed-but-not-yet-applied dirty state stays tracked until real success (ora-35 finding 6)', () => {
      it.each([
        ['create a resident', () => openCreateResidentDialog()],
        ['archive a resident', () => openArchiveDialog('gaia')],
        ['reactivate a resident', () => openReactivateDialog('mango')],
        ['start a succession', () => openSuccessionDialog()]
      ])('%s: stays dirty right after confirming, and after cancelling without submitting', async (_label, invoke) => {
        const notes = document.querySelector('[data-resident-field="override_health_notes"]');
        notes.value = 'unsaved note';
        expect(isSettingsFormDirty('enclosureBaseline')).toBe(true);

        await invoke();
        expect(showConfirmDialog).toHaveBeenCalled();
        expect(document.getElementById('resident-lifecycle-modal').hidden).toBe(false);
        // Confirming to proceed must not itself clear the tracker -- nothing has happened yet.
        expect(isSettingsFormDirty('enclosureBaseline')).toBe(true);

        closeLifecycleModal();
        expect(document.getElementById('resident-lifecycle-modal').hidden).toBe(true);
        // Cancelling leaves the roster DOM (and the edit) completely untouched -- it must still
        // read as dirty, and the note itself must still be exactly what the keeper typed.
        expect(document.querySelector('[data-resident-field="override_health_notes"]').value).toBe('unsaved note');
        expect(isSettingsFormDirty('enclosureBaseline')).toBe(true);
      });

      it('stays dirty when a confirmed archive request fails (stale epoch conflict), keeping the dialog open for retry', async () => {
        document.querySelector('[data-resident-field="override_health_notes"]').value = 'unsaved note';
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse(409, { code: 'LIFECYCLE_EPOCH_CONFLICT', error: 'stale' })));

        await openArchiveDialog('gaia');
        expect(isSettingsFormDirty('enclosureBaseline')).toBe(true);
        document.getElementById('lifecycle-archive-reason').value = 'rehomed';
        document.getElementById('resident-lifecycle-modal-submit').click();
        await vi.waitFor(() => expect(document.getElementById('resident-lifecycle-modal-error').hidden).toBe(false));

        expect(document.getElementById('resident-lifecycle-modal').hidden).toBe(false);
        expect(document.querySelector('[data-resident-field="override_health_notes"]').value).toBe('unsaved note');
        expect(isSettingsFormDirty('enclosureBaseline')).toBe(true);
      });

      it('marks enclosureBaseline clean only once the mutation genuinely succeeds, while an unrelated Dashboard Configuration edit stays dirty throughout', async () => {
        realMarkSettingsFormClean('dashboardConfig');
        document.getElementById('unrelated-branding-field').value = 'edited tagline';
        expect(isSettingsFormDirty('dashboardConfig')).toBe(true);

        document.querySelector('[data-resident-field="override_health_notes"]').value = 'unsaved note';
        expect(isSettingsFormDirty('enclosureBaseline')).toBe(true);

        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse(200, activeAuthority({
          residents: [
            { id: 'gaia', name: 'Gaia', species: 'Abronia graminea', active: false, archive_reason: 'rehomed' },
            { id: 'mango', name: 'Mango', species: 'Correlophus ciliatus', active: false, archive_reason: 'rehomed' }
          ],
          primaryId: null
        }))));

        await openArchiveDialog('gaia');
        expect(isSettingsFormDirty('enclosureBaseline')).toBe(true);
        expect(isSettingsFormDirty('dashboardConfig')).toBe(true);
        document.getElementById('lifecycle-archive-reason').value = 'rehomed';
        document.getElementById('resident-lifecycle-modal-submit').click();
        await vi.waitFor(() => expect(document.getElementById('resident-lifecycle-modal').hidden).toBe(true));

        expect(isSettingsFormDirty('enclosureBaseline')).toBe(false);
        expect(isSettingsFormDirty('dashboardConfig')).toBe(true);
      });
    });
  });
});
