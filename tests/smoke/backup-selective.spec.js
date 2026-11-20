const fs = require('fs');
const path = require('path');
const { expect, test, getSmokeNotesDir } = require('./smoke-server-fixture');
const { createSmokePage } = require('./trends-loading-helpers');
const { readZipEntryBuffer, listZipEntries } = require('../../lib/archive-helper');
const { migrateLegacyOccupancy } = require('../../lib/occupancy-authority');

function seed() {
  const notes = getSmokeNotesDir();
  // Reset only this fixture's notes, never the live server's data root: staging siblings belong to the
  // already-running real server and must survive between the viewport journeys.
  fs.mkdirSync(notes, { recursive: true });
  // This smoke journey exercises the experimental Backup & Restore surface;
  // opt in at fixture scope rather than changing the production default.
  fs.mkdirSync(path.join(notes, 'auth'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(notes, 'auth', 'experimental-features.json'), '{"features":{"keeper_ai":false,"blue_whale":true}}\n', { mode: 0o600 });
  for (const id of ['smoke-enclosure', 'unselected-zone', 'room-reference']) {
    const dir = path.join(notes, id);
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  fs.mkdirSync(path.join(notes, 'smoke-enclosure', 'observations'), { recursive: true });
  const resident = { id: 'synthetic-resident', name: 'Fern', species: 'Synthetic species', gender: 'unknown_unsexed', gender_confirmed: false, active: true };
  const baseline = migrateLegacyOccupancy({ baseline: { resident, residents: [resident], primary_resident_id: resident.id, care_profiles: [], care_sheet: '', general_instructions: '', enclosure: {}, soil: {}, environment_targets: {}, schedules: {}, cleanup_crew: {}, plants: {} }, installationTimezone: 'Etc/UTC', migrationInstant: '2020-01-01T00:00:00.000Z' });
  fs.writeFileSync(path.join(notes, 'smoke-enclosure', 'enclosure_baseline.json'), JSON.stringify(baseline));
  fs.writeFileSync(path.join(notes, 'smoke-enclosure', 'config.json'), JSON.stringify({ temperatureUnit: 'c' }));
  const registry = { default_terrarium: 'smoke-enclosure', terrariums: [
    { id: 'smoke-enclosure', name: 'Fern enclosure', theme: 'tropical', has_camera: false, has_sensors: false, role: 'animal' },
    { id: 'unselected-zone', name: 'Unselected enclosure', theme: 'tropical', has_camera: false, has_sensors: false, role: 'animal' },
    { id: 'room-reference', name: 'Room Reference', theme: 'tropical', has_camera: false, has_sensors: false, role: 'reference' }
  ] };
  fs.writeFileSync(path.join(notes, 'terrariums.json'), JSON.stringify(registry));
  for (const id of ['unselected-zone', 'room-reference']) {
    fs.mkdirSync(path.join(notes, id), { recursive: true });
    fs.writeFileSync(path.join(notes, id, 'keeper-record.md'), `Synthetic ${id} sentinel`);
  }
  const core = path.join(notes, 'smoke-enclosure', 'keeper-record.md');
  fs.writeFileSync(core, 'Synthetic retained keeper note');
  fs.writeFileSync(path.join(notes, 'smoke-enclosure', 'observations', '2026-01-01-report.json'), JSON.stringify({ note: 'Synthetic omitted report sentinel' }));
  const observation = path.join(notes, 'smoke-enclosure', 'observations', '2026-01-01-observations.jsonl');
  const raw = Buffer.from('{"timestamp":"2026-01-01T12:00:00Z","resident_sighted":false}\r\n\r\n{unclassified synthetic row}\r\n');
  fs.writeFileSync(observation, raw);
  return { notes, core, observation, raw };
}

for (const [name, width, height] of [['desktop', 1280, 900], ['390', 390, 844], ['320', 320, 760]]) {
  test(`real selective export, staged preview and confirmed restore at ${name}`, async ({ smokeServer }, info) => {
    const fixture = seed();
    const { page, consoleErrors, cleanup } = await createSmokePage(test, info, { viewport: { width, height }, reducedMotion: 'reduce' });
    const backupCalls = [];
    let serverLog = '';
    const recordLog = chunk => { serverLog = (serverLog + chunk).slice(-16000); };
    smokeServer.child.stdout.on('data', recordLog); smokeServer.child.stderr.on('data', recordLog);
    page.on('request', request => { if (new URL(request.url()).pathname.startsWith('/api/backup/')) backupCalls.push(request); });
    try {
      await page.goto('/?tab=tab-settings&settings=data-support&section=data-protection-section', { waitUntil: 'domcontentloaded' });
      await expect(page.locator('#app-loading-splash')).toBeHidden();
      const root = page.locator('#backup-selective');
      await expect(page.locator('[data-backup-terrarium]')).toHaveCount(3);
      await expect(page.locator('#backup-category-core')).toBeChecked();
      await expect(page.locator('#backup-category-core')).toBeDisabled();
      await expect(page.locator('#backup-category-sensor_authority')).toBeDisabled();
      await expect(root).toContainText('Unavailable in this version');
      const unselected = page.locator('[data-backup-terrarium="unselected-zone"]');
      await unselected.focus(); await unselected.press('Space'); await expect(unselected).not.toBeChecked();
      await page.locator('[data-backup-terrarium="room-reference"]').uncheck();
      await page.locator('[data-backup-terrarium="smoke-enclosure"]').uncheck();
      await expect(page.locator('#btn-download-backup')).toBeDisabled();
      await expect(page.locator('#backup-selection-summary')).toContainText('Select at least one');
      await page.locator('[data-backup-terrarium="smoke-enclosure"]').check();
      await page.locator('#backup-category-reports').uncheck();
      await expect(page.locator('#backup-selection-summary')).toContainText('Historical reports');
      await root.scrollIntoViewIfNeeded(); await page.mouse.move(0, 0);
      await page.screenshot({ path: info.outputPath(`backup-selective-selection-${name}.png`), animations: 'disabled', fullPage: true });
      expect(await root.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      const [download] = await Promise.all([page.waitForEvent('download', { timeout: 15000 }), page.locator('#btn-download-backup').click()]);
      const zip = fs.readFileSync(await download.path());
      const manifest = JSON.parse((await readZipEntryBuffer(zip, 'backup-manifest.json')).toString());
      expect(manifest.version).toBe(2); expect(manifest.archive_scope).toBe('selective');
      expect(manifest.selection.terrariums).toEqual(['smoke-enclosure']);
      expect(manifest.selection.categories).not.toContain('reports'); expect(manifest.selection.categories).toContain('core');
      const entries = await listZipEntries(zip);
      expect(entries.some(entry => entry.name.includes('unselected-zone'))).toBe(false);
      expect(entries.some(entry => entry.name.includes('room-reference'))).toBe(false);
      expect(entries.some(entry => entry.name.endsWith('2026-01-01-report.json'))).toBe(false);
      expect((await readZipEntryBuffer(zip, 'notes/smoke-enclosure/keeper-record.md')).toString()).toBe('Synthetic retained keeper note');
      expect(fs.readFileSync(fixture.observation)).toEqual(fixture.raw);
      const body = backupCalls.find(request => request.method() === 'POST' && new URL(request.url()).pathname === '/api/backup/export/jobs').postDataJSON();
      expect(body.format_version).toBe(2); expect(body.terrariums).toEqual(['smoke-enclosure']);
      await expect(page.locator('#backup-export-progress')).toContainText('Download started');
      await expect(page.locator('#backup-export-progress')).toContainText('Canonical sensor history: unavailable');
      const unclassified = manifest.files.reduce((total, file) => total + ['oversize', 'invalid_utf8', 'unparseable'].reduce((sum, key) => sum + (file.candidate_filter?.unclassified?.[key] || 0), 0), 0);
      expect(unclassified).toBeGreaterThan(0);
      const keptWarning = `${unclassified} rows could not be classified and were kept as-is; they may include pending candidates.`;
      await expect(page.locator('#backup-export-progress')).toContainText(keptWarning);
      fs.writeFileSync(fixture.core, 'Synthetic local change before restore');
      await page.locator('#restore-archive-file').setInputFiles({ name: 'synthetic-selective.zip', mimeType: 'application/zip', buffer: zip });
      await page.locator('#btn-restore-dry-run').click();
      await expect(page.locator('#restore-preview-output')).toContainText('Selective backup · format 2');
      await expect(page.locator('#restore-preview-output')).toContainText('Checksum verification: passed');
      await expect(page.locator('#restore-preview-output')).toContainText('Historical reports: excluded');
      await expect(page.locator('#restore-preview-output')).toContainText('no whole-restore rollback');
      await expect(page.locator('#restore-preview-output')).toContainText(keptWarning);
      expect(backupCalls.filter(request => request.method() === 'POST' && new URL(request.url()).pathname === '/api/backup/restore/jobs')).toHaveLength(1);
      await page.locator('#restore-mode').selectOption('overwrite');
      await page.locator('#btn-restore-apply').click();
      await expect(page.locator('#system-dialog-modal')).toBeVisible();
      await page.locator('#system-dialog-cancel').click();
      expect(backupCalls.some(request => new URL(request.url()).pathname.endsWith('/apply'))).toBe(false);
      const restoreApplied = page.waitForResponse(response => response.request().method() === 'POST' &&
        /^\/api\/backup\/restore\/jobs\/[^/]+\/apply$/.test(new URL(response.url()).pathname));
      await page.locator('#btn-restore-apply').click(); await page.locator('#system-dialog-confirm').click();
      const applyResponse = await restoreApplied;
      expect(applyResponse.ok()).toBe(true);
      await applyResponse.finished();
      await expect(page.locator('#restore-preview-output')).toContainText('Restore applied:');
      expect(fs.readFileSync(fixture.core, 'utf8')).toBe('Synthetic retained keeper note');
      expect(fs.readFileSync(path.join(fixture.notes, 'unselected-zone', 'keeper-record.md'), 'utf8')).toBe('Synthetic unselected-zone sentinel');
      const applied = backupCalls.find(request => new URL(request.url()).pathname.endsWith('/apply')).postDataJSON();
      expect(applied.mode).toBe('overwrite'); expect(applied.sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(backupCalls.filter(request => request.method() === 'POST' && new URL(request.url()).pathname === '/api/backup/restore/jobs')).toHaveLength(1);
      await page.screenshot({ path: info.outputPath(`backup-selective-restored-${name}.png`), animations: 'disabled', fullPage: true });
      expect(consoleErrors).toEqual([]);
    } catch (error) {
      await info.attach('synthetic-server-log', { body: serverLog, contentType: 'text/plain' });
      throw error;
    } finally {
      smokeServer.child.stdout.off('data', recordLog); smokeServer.child.stderr.off('data', recordLog);
      await cleanup();
    }
  });
}

for (const [name, width, height] of [['desktop', 1280, 900], ['390', 390, 844], ['320', 320, 760]]) {
  test(`synthetic completion warning, reload and same-job Finish restore at ${name}`, async ({ smokeServer }, info) => {
    seed();
    const { page, consoleErrors, cleanup } = await createSmokePage(test, info, { viewport: { width, height }, reducedMotion: 'reduce' });
    const hash = 'a'.repeat(64), id = 'synthetic-completion-recovery';
    const preview = { archive_scope: 'selective', checksum_verified: true, files: [{ path: 'notes/smoke-enclosure/keeper-record.md', action: 'write' }],
      terrariums: [{ id: 'smoke-enclosure', name: 'Fern enclosure', action: 'merge' }], selection: { terrariums: ['smoke-enclosure'], categories: ['core'] }, categories: [{ id: 'core', status: 'included' }] };
    const calls = [];
    let status = 'uploaded', applyCount = 0;
    // Presentation-response simulation only. Backend ENOSPC/journal/lock semantics
    // are covered by real route tests; no live restore or private records are used.
    await page.route('**/api/backup/restore/jobs**', async route => {
      const request = route.request(), pathname = new URL(request.url()).pathname;
      calls.push({ path: pathname, method: request.method(), body: pathname.endsWith('/apply') ? request.postDataJSON() : null });
      const job = { id, sha256: hash, status, ...(status === 'applied' ? { completion_pending: true, mode: 'overwrite' } : {}) };
      if (pathname === '/api/backup/restore/jobs') return route.fulfill({ json: job });
      if (pathname.endsWith('/preview')) {
        if (status !== 'applied') status = 'previewed';
        return route.fulfill({ json: { ...job, status, preview } });
      }
      if (pathname.endsWith('/apply')) {
        applyCount++; status = 'applied';
        return route.fulfill({ json: { files_written: ['notes/smoke-enclosure/keeper-record.md'], preview,
          ...(applyCount < 3 ? { persistence_warning: { code: 'RESTORE_APPLY_PERSIST_FAILED', message: 'ENOSPC /private/synthetic-host-path' } } : {}) } });
      }
      return route.fulfill({ json: job });
    });
    try {
      console.log(`Synthetic restore-completion presentation journey ${name}: ${smokeServer.baseURL}`);
      await page.goto('/?tab=tab-settings&settings=data-support&section=data-protection-section', { waitUntil: 'domcontentloaded' });
      await expect(page.locator('#app-loading-splash')).toBeHidden();
      await expect(page.locator('[data-backup-terrarium]')).toHaveCount(3);
      await page.locator('#restore-archive-file').setInputFiles({ name: 'synthetic.zip', mimeType: 'application/zip', buffer: Buffer.from('synthetic response fixture') });
      await page.locator('#btn-restore-dry-run').click();
      await expect(page.locator('#restore-preview-output')).toContainText('Checksum verification: passed');
      expect(calls.filter(call => call.path.endsWith('/preview'))).toEqual([
        { path: `/api/backup/restore/jobs/${id}/preview`, method: 'POST', body: null }
      ]);
      await page.locator('#restore-mode').selectOption('overwrite');
      await page.locator('#btn-restore-apply').click(); await page.locator('#system-dialog-confirm').click();
      const output = page.locator('#restore-preview-output'), finish = page.getByRole('button', { name: 'Finish restore', exact: true });
      await expect(output).toContainText('Restore files are applied, but completion is not recorded. Care entries remain paused. Finish this same restore to record completion.');
      await expect(finish).toBeEnabled(); await expect(page.locator('#restore-mode')).toBeDisabled();
      await expect(page.locator('#restore-archive-file')).toBeDisabled(); await expect(page.locator('#btn-staged-restore-cancel')).toBeHidden();
      await expect(page.locator('#btn-download-backup')).toBeDisabled(); await expect(page.locator('body')).not.toContainText('/private/');
      await page.getByRole('button', { name: 'Refresh restore status' }).click();
      await expect(finish).toBeEnabled(); await expect(output).toContainText('Care entries remain paused');
      const section = page.locator('#data-protection-section');
      expect(await section.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.reload({ waitUntil: 'domcontentloaded' }); await expect(page.locator('#app-loading-splash')).toBeHidden();
      await expect(finish).toBeEnabled(); await expect(page.locator('#restore-mode')).toHaveValue('overwrite');
      expect(await page.locator('#restore-archive-file').evaluate(node => node.files.length)).toBe(0);
      expect(await page.evaluate(() => JSON.parse(localStorage.getItem('terrarium_selective_restore_job_v2')))).toEqual({ id, sha256: hash, mode: 'overwrite', completion_pending: true });
      // A known top scroll prevents the sticky header from bisecting a tall
      // element capture. Reload also removes the earlier preview-ready toast.
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.screenshot({ path: info.outputPath(`backup-completion-pending-${name}.png`), animations: 'disabled', fullPage: true });
      // Files are already applied. Finish retries only terminal-record persistence,
      // not archive preview/decryption or another dataset apply (selective backup contract).
      expect(calls.filter(call => call.path.endsWith('/preview'))).toHaveLength(1);
      const firstFinishStart = calls.length;
      await finish.focus(); await finish.press('Enter');
      await expect(page.getByRole('dialog', { name: 'Finish this restore?' })).toBeVisible();
      await expect(page.locator('#system-dialog-modal')).toContainText(`Archive confirmation: ${hash}`);
      await expect(page.locator('#system-dialog-modal')).toContainText('original overwrite mode');
      await page.locator('#system-dialog-confirm').click(); await expect(output).toContainText('Care entries remain paused');
      await expect(finish).toBeEnabled();
      expect(calls.slice(firstFinishStart).filter(call => call.path.endsWith('/preview'))).toHaveLength(0);
      expect(calls.slice(firstFinishStart).filter(call => call.path.endsWith('/apply'))).toEqual([
        { path: `/api/backup/restore/jobs/${id}/apply`, method: 'POST', body: { sha256: hash, mode: 'overwrite' } }
      ]);
      const secondFinishStart = calls.length;
      await finish.click(); await page.locator('#system-dialog-confirm').click();
      await expect(output).toContainText('Restore completion recorded: 1 file(s) written.'); await expect(page.locator('#btn-restore-apply')).toBeDisabled();
      expect(calls.slice(secondFinishStart).filter(call => call.path.endsWith('/preview'))).toHaveLength(0);
      expect(calls.slice(secondFinishStart).filter(call => call.path.endsWith('/apply'))).toEqual([
        { path: `/api/backup/restore/jobs/${id}/apply`, method: 'POST', body: { sha256: hash, mode: 'overwrite' } }
      ]);
      expect(await page.evaluate(() => localStorage.getItem('terrarium_selective_restore_job_v2'))).toBeNull();
      expect(calls.filter(call => call.path === '/api/backup/restore/jobs')).toHaveLength(1);
      const applied = calls.filter(call => call.path.endsWith('/apply'));
      expect(applied).toHaveLength(3);
      for (const call of applied) expect(call).toEqual({ path: `/api/backup/restore/jobs/${id}/apply`, method: 'POST', body: { sha256: hash, mode: 'overwrite' } });
      expect(calls.filter(call => call.path.endsWith('/preview'))).toHaveLength(1);
      expect(calls.filter(call => call.path.endsWith('/abort'))).toHaveLength(0);
      expect(consoleErrors).toEqual([]);
    } finally { await cleanup(); }
  });
}
