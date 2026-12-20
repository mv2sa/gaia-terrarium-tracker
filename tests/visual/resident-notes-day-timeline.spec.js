const { test, expect } = require('@playwright/test');
const fs = require('fs');
const path = require('path');
const { preserveCaptureOrigin, captureOriginEvidence } = require('./style-guide-capture');
const { expectVisualComparison } = require('../visual-comparison-helper');

// Retain each unchanged clip's baseline phase, including the 867ab98e 390px origin.
for (const [name, width, height, phase] of [['desktop', 1280, 900, 6 / 64], ['390', 390, 844, 42 / 64], ['320', 320, 760, 51 / 64]]) {
  test(`caretaker target dropdown and Timeline examples ${name}`, async ({ page }, info) => {
    await page.setViewportSize({ width, height }); await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
    await page.route('https://fonts.gstatic.com/**', route => route.fulfill({ body: '' }));
    await page.route('**/app/**/*.js', route => route.fulfill({ contentType: 'text/javascript', body: fs.readFileSync(path.join(__dirname, '../../public', new URL(route.request().url()).pathname)) }));
    await page.goto('/style-guide', { waitUntil: 'networkidle' });
    const section = page.locator('[aria-labelledby="sg-day-notes-title"]');
    const capture = await preserveCaptureOrigin(section, phase);
    await expectVisualComparison(section, 'visual:resident-notes-day-timeline:section', `day-notes-examples-${name}.png`, { animations: 'disabled' });
    await captureOriginEvidence(section, `day-notes-examples-${name}`, info, capture.geometry);
    await capture.restore();
    for (const state of ['general', 'resident', 'error', 'unavailable-history', 'retry']) {
      await page.evaluate(async state => {
        window.dayNotesReview?.invalidate(); document.getElementById('caretaker-modal')?.remove();
        const modal = document.createElement('div'); modal.id = 'caretaker-modal'; modal.className = 'caretaker-modal'; modal.setAttribute('role', 'dialog'); modal.setAttribute('aria-labelledby', 'caretaker-modal-title');
        modal.innerHTML = '<div class="glass-card caretaker-modal-card"><div class="caretaker-modal-header"><h3 id="caretaker-modal-title" class="caretaker-modal-title" tabindex="-1"><span class="icon ph ph-notepad" aria-hidden="true"></span> Daily Caretaker Log</h3><button id="btn-caretaker-cancel" class="btn-close" type="button" aria-label="Close caretaker log"><span class="icon ph ph-x" aria-hidden="true"></span></button></div><div class="form-group"><label for="caretaker-note-target" class="form-label">Note for</label><select id="caretaker-note-target" class="custom-select"><option value="">Enclosure</option></select></div><label for="txt-caretaker-note" class="form-label">Caretaker note for the selected date</label><textarea id="txt-caretaker-note" class="caretaker-note-input" rows="4">General keeper note for the date.</textarea><div id="caretaker-resident-status" class="caretaker-note-status" aria-live="polite" hidden></div><div class="caretaker-modal-actions"><button id="btn-save-note" class="btn primary" type="button">Save Note</button><button class="btn secondary" type="button">Close</button></div></div>';
        document.body.append(modal); document.body.classList.add('theme-wetlands');
        const { createCaretakerResidentTarget } = await import(new URL('/app/features/observations/caretaker-resident-target.js', location.origin).href);
        const root = '11111111-1111-4111-8111-111111111111';
        const item = { resident_id: 'fern', note_id: root, revision_id: root, date: '2026-01-03', note: 'Moved the cork perch.\nRecorded its new position.', source: null, created_at: '2026-01-03T12:00:00Z', updated_at: '2026-01-03T13:00:00Z', actor: { label: 'Keeper' }, revisions: [{ revision_id: root, note: 'Moved the cork perch.', entered_at: '2026-01-03T12:00:00Z', actor: { label: 'Keeper' } }] };
        const data = { terrarium_id: 'example', date: '2026-01-03', context_epoch: 'a'.repeat(64), installation_timezone: 'UTC', items: [item], unavailable: [], skipped_lines: 0 };
        const ctx = { state: { activeTerrarium: 'example', selectedDate: data.date, caretakerNoteReady: true, currentCaretakerNote: { note: 'General keeper note for the date.' }, baselineFormTerrarium: 'example', currentBaseline: { context_epoch: data.context_epoch, residents: [{ id: 'fern', name: 'Fern' }, { id: 'moss', name: 'Moss', active: false }] } }, actions: {}, deps: { document, showConfirmDialog: async () => true, fetch: async (_url, options = {}) => {
          if (state === 'error') return { ok: false, status: 503, json: async () => ({ error: 'Notes could not be loaded.' }) };
          if (options.method === 'POST') {
            if (state === 'retry') throw new Error('The connection was interrupted.');
            return { ok: false, status: 409, json: async () => ({ code: 'NOTE_REVISION_CONFLICT', error: 'History unavailable' }) };
          }
          return { ok: true, status: 200, json: async () => data };
        } } };
        window.dayNotesReview = createCaretakerResidentTarget(ctx, () => {}); window.dayNotesReview.setScope({ terrarium: 'example', date: data.date });
        ctx.state.currentCaretakerNote = { note: 'General keeper note for the date.' };
        document.getElementById('txt-caretaker-note').value = ctx.state.currentCaretakerNote.note;
        await window.dayNotesReview.load();
        if (['resident', 'unavailable-history', 'retry'].includes(state)) { const select = document.getElementById('caretaker-note-target'); select.value = 'fern'; select.dispatchEvent(new Event('change')); }
        if (['unavailable-history', 'retry'].includes(state)) { const input = document.getElementById('txt-caretaker-note'); input.value = 'My draft: moved the cork perch.\nRecorded its new position.'; input.dispatchEvent(new Event('input')); await window.dayNotesReview.submit(() => {}); }
      }, state);
      await page.mouse.move(0, 0); const modal = page.locator('#caretaker-modal');
      expect(await modal.evaluate(node => [node, node.querySelector('.caretaker-modal-card')].every(el => el.scrollWidth <= el.clientWidth))).toBe(true);
      expect((await modal.locator('#caretaker-note-target').boundingBox()).height).toBeGreaterThanOrEqual(44);
      expect((await modal.locator('#txt-caretaker-note').boundingBox()).height).toBeGreaterThanOrEqual(44);
      await expect(modal.locator('#caretaker-current-note, [data-caretaker-resident-action="review"]')).toHaveCount(0);
      if (['unavailable-history', 'retry'].includes(state)) { await expect(modal.locator('#txt-caretaker-note')).toHaveValue('My draft: moved the cork perch.\nRecorded its new position.'); await expect(modal.locator('#txt-caretaker-note')).toHaveAttribute('readonly', ''); }
      if (state === 'unavailable-history') { await expect(modal.locator('#btn-save-note')).toBeDisabled(); await expect(modal.getByRole('button', { name: 'Reload', exact: true })).toBeVisible(); }
      if (state === 'retry') {
        await expect(modal.locator('#btn-save-note')).toBeEnabled();
        await expect(modal.locator('#btn-save-note')).toHaveText('Retry same note');
        await expect(modal.getByRole('button', { name: 'Discard draft', exact: true })).toBeInViewport();
      } else {
        await expect(modal.getByRole('button', { name: 'Discard draft', exact: true })).toHaveCount(0);
      }
      await expect(modal.locator('.caretaker-modal-actions')).toBeInViewport();
      await expectVisualComparison(modal, 'visual:resident-notes-day-timeline:dialog-modal', `caretaker-${state}-${name}.png`, { animations: 'disabled' });
      if (state === 'resident') await page.screenshot({ path: info.outputPath(`polish-notes-caretaker-${name}.png`), animations: 'disabled' });
    }
  });
}
