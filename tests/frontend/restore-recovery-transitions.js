import fs from 'node:fs';
import { expect, it, vi } from 'vitest';

export function registerRecoveryTransitions({
  fixture, reconnect, settingsRoute, interruptRelease, saved, response, job, interrupted, failed, posts,
  reviewButton, resumeButton, cancelButton
}) {
  async function failCleanPreflight(s, action) {
    const { lstatSync } = fs;
    let failed = false;
    const read = vi.spyOn(fs, 'lstatSync').mockImplementation((file, ...args) => {
      if (!failed && String(file).endsWith('/keeper-continuity/events.json') && fs.existsSync(s.lock)) {
        failed = true;
        throw Object.assign(new Error('synthetic preflight failure'), { code: 'EIO' });
      }
      return lstatSync(file, ...args);
    });
    try { await action(); } finally { read.mockRestore(); }
    expect(failed).toBe(true);
  }

  it.each(['delivered', 'lost'])('rebind after %s settlement, fail Resume, rebind again and explicitly finish', async phase => {
    let lose = false;
    const s = await settingsRoute('review', (body, status, route) => {
      if (lose && route.endsWith('/preview')) throw new Error('lost');
      return response(body, status);
    });
    const { t, pointer, peer, url, payload } = s;
    await failCleanPreflight(s, () => interruptRelease(s, false, () => peer.post(`${url}/apply`).send(payload)));
    await t.controller.refresh();
    lose = phase === 'lost';
    await t.controller.preview();
    lose = false;
    expect(s.requests.at(-1).reply).toMatchObject({ status: 'previewed', mode: null, continuity_abort_allowed: true });
    for (const [index, status] of ['previewed', 'failed'].entries()) {
      const before = fs.readFileSync(s.recordPath);
      await reconnect(t);
      expect(s.requests.at(-1)).toMatchObject({ route: url, reply: { status, mode: null, continuity_abort_allowed: true } });
      await t.controller.refresh();
      expect(t.controller.model.job).toMatchObject({ status: 'interrupted', mode: null, continuity_abort_allowed: false });
      expect([t.held(), reviewButton().disabled, resumeButton().disabled, cancelButton().hidden]).toEqual([true, false, true, true]);
      await t.controller.apply();
      await t.controller.cancel();
      expect([s.applied().length, t.ports.showConfirmDialog.mock.calls.length, saved(), fs.readFileSync(s.recordPath)])
        .toEqual([index, index, pointer, before]);
      await t.controller.preview();
      expect([resumeButton().textContent, resumeButton().disabled]).toEqual(['Resume restore', false]);
      if (!index) await failCleanPreflight(s, () => t.controller.apply());
      else await t.controller.apply();
      expect(t.ports.showConfirmDialog).toHaveBeenLastCalledWith(expect.objectContaining({ confirmLabel: 'Resume restore' }));
    }
    expect(s.applied().map(r => [r.body, r.status])).toEqual([[payload, 409], [payload, 200]]);
    await s.settled();
  });

  it.each([{ mode: undefined }, { continuity_abort_allowed: false }, { checkpoint_phase: 'publication' },
    { persistence_warning: {} }, { files_written_count: 1 }, { error: { code: 'KEEPER_CONTINUITY_APPLY_INTERRUPTED' } }])(
    'a rebound interrupted job rejects a contradictory failed status: %j', async change => {
      const t = fixture();
      t.status.mockResolvedValueOnce(response(interrupted)).mockResolvedValueOnce(response({ ...failed, ...change }));
      await t.controller.recover();
      await reconnect(t);
      await t.controller.preview();
      await t.controller.apply();
      await t.controller.cancel();
      expect([t.held(), saved(), ...posts(t), t.ports.onApplied.mock.calls.length]).toEqual([true, job, 0, 0, 0, 0]);
    });

  const ordinary = { ...job, status: 'previewed', mode: null };
  it.each(['lost', 'unreadable', 'mismatch', 'unsafe', 'refused'])('reports ordinary Apply evidence precisely: %s', async phase => {
    const t = fixture();
    t.status.mockResolvedValueOnce(response(ordinary));
    await t.controller.recover();
    t.preview.mockResolvedValueOnce(response({ ...ordinary, preview: { archive_scope: 'selective', checksum_verified: true,
      selection: { terrariums: ['fern'], categories: ['core'] }, categories: [{ id: 'core', status: 'included' }],
      files: [{ path: 'notes/fern/config.json', action: 'write' }], terrariums: [{ id: 'fern', name: 'Fern', action: 'create' }] } }));
    await t.controller.preview();
    t.apply.mockImplementationOnce(async () => {
      if (phase === 'lost') throw new Error('offline');
      if (phase === 'unreadable') return { status: 200, ok: true, json: async () => { throw new Error('bad JSON'); } };
      if (phase === 'mismatch') return response({ success: true, job_id: 'other' });
      if (phase === 'unsafe') return response({ error: 'untrusted' }, 502);
      return response({ code: 'RESTORE_AUTHENTICATION_FAILED' }, 400);
    });
    await t.controller.apply();
    const unknown = phase !== 'refused';
    const feedback = () => ['staged-restore-error-banner', 'restore-preview-output', 'staged-restore-recovery']
      .map(id => document.getElementById(id).textContent).join(' ');
    const copy = feedback();
    expect(copy).toMatch(unknown ? /outcome unknown.*Earlier files may already be written/s : /Decryption failed.*Nothing was applied/s);
    expect(copy).not.toMatch(unknown ? /did not complete|could not be completed|untrusted|review the staged archive again/i : /outcome unknown/);
    expect([resumeButton().disabled, t.held(), saved()]).toEqual([true, true, { ...job, mode: 'additive' }]);
    expect((copy.match(/Refresh (?:restore )?status/gi) ?? []).length).toBe(Number(unknown));
    t.state.retentionWriteBusy = true;
    t.controller.sync();
    expect(feedback()).not.toMatch(/Refresh (?:restore )?status/i);
    t.state.retentionWriteBusy = false;
    t.controller.sync();
    expect(feedback()).toBe(copy);
    t.status.mockResolvedValueOnce(response({ ...job, status: 'applied', mode: 'additive', files_written_count: 1 }));
    await t.controller.refresh();
    expect([t.apply.mock.calls.length, t.ports.onApplied.mock.calls.length, t.held(), saved()]).toEqual([1, 1, false, null]);
  });

  it('Setup waits for ordinary cancellation without promising release on refusal', async () => {
    const t = fixture(true);
    t.status.mockResolvedValueOnce(response(ordinary));
    await t.controller.recover();
    t.abort.mockResolvedValueOnce(response({ code: 'RESTORE_JOB_ALREADY_APPLIED' }, 409));
    document.getElementById('ob-restore-cancel').click();
    await vi.waitFor(() => expect(t.abort).toHaveBeenCalledOnce());
    expect(t.ports.showConfirmDialog).toHaveBeenCalledWith(expect.objectContaining({
      message: 'Cancelling does not undo files already restored. Wait for cancellation to finish before starting another restore.',
      confirmLabel: 'Cancel restore', cancelLabel: 'Keep staged restore'
    }));
    expect([saved(), t.ports.onComplete.mock.calls.length, t.apply.mock.calls.length]).toEqual([job, 0, 0]);
  });
}
