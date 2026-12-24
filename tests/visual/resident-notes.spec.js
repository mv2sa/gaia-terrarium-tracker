const { test, expect } = require('@playwright/test');
const fs = require('fs');
const path = require('path');
const { preserveCaptureOrigin, captureOriginEvidence } = require('./style-guide-capture');
const { expectVisualComparison } = require('../visual-comparison-helper');
const { expectResidentClose } = require('../helpers/resident-dialog-close');

async function showRecordedNotes(page) {
  await page.evaluate(() => { document.querySelector('.weight-dialog-body').scrollTop = 0; });
  await expect(page.locator('#notes-editor')).toBeHidden();
  await expect(page.locator('#notes-add')).toBeVisible();
}

async function showLoadedNotes(page) {
  await expect(page.locator('#notes-add')).toBeEnabled();
  await showRecordedNotes(page);
}

async function writeDraft(page, opener, text) {
  await expect(page.locator('#notes-add')).toBeEnabled();
  await page.locator(opener).click();
  await page.locator('#notes-text').fill(text);
}

const editDraft = page => writeDraft(page, '[data-notes-edit]', 'Adjusted the cork perch.\nAdded the new position.');

async function showEditor(page) {
  const editor = page.locator('#notes-editor');
  await editor.scrollIntoViewIfNeeded();
  await expect(page.locator('#notes-add')).toBeHidden();
  const order = await editor.evaluate(node => !!(node.compareDocumentPosition(document.getElementById('notes-history-title')) & Node.DOCUMENT_POSITION_FOLLOWING));
  expect(order).toBe(true);
}

async function showRejectedEdit(page, message) {
  await editDraft(page);
  await page.locator('#notes-save').click();
  await expect(page.locator('#notes-save-status')).toContainText(message);
  await expect(page.locator('#notes-text')).toHaveAttribute('readonly', '');
  await showEditor(page);
}

const scenarios = {
  'list-with-edit': async page => {
    await showLoadedNotes(page);
    const controls = page.locator('#notes-filters').locator('input, button');
    await expect(controls).toHaveCount(3);
    expect(await controls.evaluateAll(nodes => nodes.every(node => node.getBoundingClientRect().height >= 44))).toBe(true);
  },
  'no-match': async page => {
    await showLoadedNotes(page);
    const dialog = page.getByRole('dialog', { name: 'Notes: Fern' });
    await dialog.getByRole('searchbox', { name: 'Find in current notes' }).fill('moss log');
    await expect(dialog.locator('#notes-filter-status')).toHaveText('No matching notes');
    await expect(dialog.locator('.notes-record')).toBeHidden();
  },
  incomplete: async page => {
    await showLoadedNotes(page);
    const dialog = page.getByRole('dialog', { name: 'Notes: Fern' });
    await dialog.getByLabel('On date', { exact: true }).fill('2026-01-03');
    await expect(dialog.locator('#notes-filter-status')).toHaveText('1 matching note. Results are incomplete.');
    await expect(dialog.getByText('Some note records could not be read.')).toBeVisible();
    await expect(dialog.getByText("This note's history could not be read.")).toBeVisible();
  },
  empty: showLoadedNotes,
  add: async page => {
    await writeDraft(page, '#notes-add', 'Recorded a new keeper note.');
    await showEditor(page);
  },
  editor: async page => {
    await editDraft(page);
    await showEditor(page);
  },
  error: async page => {
    await expect(page.locator('[data-notes-reload]')).toBeVisible();
    await showRecordedNotes(page);
  },
  'unavailable-history': async page => {
    await showRejectedEdit(page, "This note's history can't be read right now");
    await expect(page.locator('[data-notes-edit]')).toHaveCount(0);
    await expect(page.locator('#notes-save')).toBeDisabled();
    await expect(page.locator('#notes-save-status [data-notes-reload-draft]')).toBeVisible();
  },
  retry: async page => {
    await showRejectedEdit(page, 'Retry sends the exact same note');
    await expect(page.locator('#notes-save')).toHaveText('Retry same note');
    await expect(page.locator('#notes-save')).toBeEnabled();
  }
};

// Keep the existing backdrop phases independent of the style-guide section's height.
for (const [name, width, height, phase] of [['desktop', 1280, 900, 17 / 64], ['390', 390, 844, 4 / 64], ['320', 320, 760, 30 / 64]]) {
  test(`resident notes dialog and style-guide states ${name}`, async ({ page }, info) => {
    await page.setViewportSize({ width, height }); await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.clock.setFixedTime(new Date('2026-10-01T12:00:00Z'));
    await page.route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
    await page.route('https://fonts.gstatic.com/**', route => route.fulfill({ contentType: 'font/woff2', body: '' }));
    // Synthetic presentation DTOs only. Real API acceptance lives in smoke.
    await page.route('**/app/**/*.js', route => route.fulfill({ contentType: 'text/javascript', body: fs.readFileSync(path.join(__dirname, '../../public', new URL(route.request().url()).pathname)) }));
    await page.goto('/style-guide', { waitUntil: 'networkidle' });
    const section = page.locator('[aria-labelledby="sg-notes-title"]');
    await expect(section.getByRole('button', { name: 'Close notes', exact: true })).toHaveText('×');
    const capture = await preserveCaptureOrigin(section, phase);
    await expectVisualComparison(section, 'visual:resident-notes:section', `notes-style-guide-${name}.png`, { animations: 'disabled' });
    await captureOriginEvidence(section, `notes-style-guide-${name}`, info, capture.geometry);
    await capture.restore();
    for (const [state, prepare] of Object.entries(scenarios)) {
      await page.evaluate(async state => {
        window.notesReview?.dispose();
        const { openResidentNotes } = await import(new URL('/app/features/resident-notes/controller.js', location.origin).href);
        const root = '11111111-1111-4111-8111-111111111111', leaf = '22222222-2222-4222-8222-222222222222';
        const item = { note_id: root, revision_id: leaf, date: '2026-01-03', note: 'Changed the cork perch.\nRecorded its new position beside the climbing branch.',
          created_at: '2026-01-03T12:00:00Z', updated_at: '2026-01-03T13:00:00Z', actor: { label: 'Keeper' }, source: { type: 'caretaker_note', date: '2026-01-03' },
          revisions: [{ revision_id: root, note: 'Changed the cork perch.', entered_at: '2026-01-03T12:00:00Z', actor: { label: 'Keeper' } },
            { revision_id: leaf, note: 'Changed the cork perch.\nRecorded its new position beside the climbing branch.', entered_at: '2026-01-03T13:00:00Z', actor: { label: 'Keeper' } }] };
        const data = { terrarium_id: 'example', resident_id: 'fern', context_epoch: 'a'.repeat(64), installation_timezone: 'UTC', items: state === 'empty' ? [] : [item],
          unavailable: state === 'incomplete' ? [{ note_id: '33333333-3333-4333-8333-333333333333', date: '2026-01-02' }] : [], skipped_lines: state === 'incomplete' ? 1 : 0 };
        window.notesReview = openResidentNotes({ state: { activeTerrarium: 'example' }, deps: {
          document, window, fetch: async (_url, options = {}) => {
            if (state === 'error') return { ok: false, status: 503, json: async () => ({ error: 'Notes could not be loaded.', code: 'NOTE_HISTORY_UNAVAILABLE' }) };
            if (options.method === 'POST') {
              if (state === 'retry') throw new Error('The connection was interrupted.');
              return { ok: false, status: 409, json: async () => ({ error: 'History unavailable', code: 'NOTE_REVISION_CONFLICT' }) };
            }
            return { ok: true, status: 200, json: async () => data };
          }, openModal: modal => { modal.hidden = false; }, closeModal: modal => { modal.hidden = true; },
          lockBodyScroll() {}, unlockBodyScroll() {}, showConfirmDialog: async () => true,
          formatWeightTime: at => at.includes('T12:') ? 'Jan 3, 2026, 12:00 PM UTC' : 'Jan 3, 2026, 1:00 PM UTC'
        } }, { terrarium: 'example', resident: 'fern', name: 'Fern' });
        document.body.classList.add('theme-wetlands');
      }, state);
      await prepare(page);
      await expect(page.locator('[data-notes-review]')).toHaveCount(0);
      await page.mouse.move(0, 0);
      const modal = page.locator('#resident-notes-modal');
      expect(await modal.evaluate(node => [node, node.querySelector('.weight-dialog-card'), node.querySelector('.weight-dialog-body')].every(element => element.scrollWidth <= element.clientWidth))).toBe(true);
      await expectResidentClose(modal);
      await expectVisualComparison(modal, 'visual:resident-notes:dialog-modal', `notes-${state}-${name}.png`, { animations: 'disabled' });
      const filename = `lb05-${state}-${name}.png`;
      await page.screenshot({ path: process.env.LB05_REVIEW_DIR ? path.join(process.env.LB05_REVIEW_DIR, filename) : info.outputPath(filename), animations: 'disabled' });
      if (state === 'list-with-edit') await page.screenshot({ path: process.env.LB05_REVIEW_DIR ? path.join(process.env.LB05_REVIEW_DIR, `polish-notes-dialog-${name}.png`) : info.outputPath(`polish-notes-dialog-${name}.png`), animations: 'disabled' });
    }
  });
}
