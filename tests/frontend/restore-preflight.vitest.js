import { describe, expect, it } from 'vitest';
import {
  acceptsAbortStatus, acceptsRestoreMode, confirmedNoWrites, recoveryChecks, restorePointer,
  restoreStatusFields, reviewedMode
} from '../../public/app/features/backup-restore/restore-session.js';

const archive = { id: 'staged', sha256: 'a'.repeat(64) };
const applying = { ...archive, status: 'applying', mode: 'overwrite', files_written_count: 0 };
const reviewed = { ...applying, status: 'previewed', error: null };
const continuity = { ...applying, restore_scope: 'keeper_continuity', recovery_required: false, mode: null };
const failure = { ...continuity, status: 'failed', error: { code: 'KEEPER_CONTINUITY_CONFLICT' } };
const interrupted = { ...applying, status: 'interrupted' };
const boundary = { ...continuity, status: 'interrupted', mode: 'additive', recovery_required: true,
  checkpoint_phase: 'roll_forward_boundary' };
const finish = { ...applying, status: 'applied', completion_pending: true };
const adopt = (job, status) => ({ ...status, ...restoreStatusFields(job, status) });
const accepts = (job, status) => acceptsAbortStatus(job, status) && acceptsRestoreMode(job, status);

for (const rebound of [false, true]) describe(rebound ? 'reconnected preflight' : 'observed preflight', () => {
  const observer = job => rebound ? { ...restorePointer(job), ...recoveryChecks(job) } : job;

  it.each(['overwrite', 'additive'])('keeps the server mode on skipped failure: %s', mode => {
    const job = observer({ ...applying, mode, restore_scope: 'selective' });
    const status = { ...reviewed, mode, restore_scope: 'selective', recovery_required: false };
    expect(accepts(job, status)).toBe(true);
    expect(confirmedNoWrites(status)).toBe(false);
    expect(reviewedMode(adopt(job, status))).toBe(mode);
  });

  it.each([
    { mode: 'additive' }, { mode: null }, { mode: undefined }, { files_written_count: undefined },
    { error: { code: 'RESTORE_CONFLICT' } }, { restore_scope: 'keeper_continuity' }, { live_writes_performed: true }
  ])('rejects a contradictory peer review %j', override => {
    expect(accepts(observer(applying), { ...reviewed, ...override })).toBe(false);
  });

  it.each([
    { mode: 'additive' }, { mode: 'overwrite' }, { mode: undefined }, { restore_scope: undefined },
    { restore_scope: 'selective' }, { recovery_required: undefined }, { error: null },
    { error: { code: 'RESTORE_CONFLICT' } }, { live_writes_performed: false }, { live_writes_performed: true }
  ])('rejects ambiguous continuity failure %j', override => {
    expect(accepts(observer(continuity), { ...failure, ...override })).toBe(false);
  });

  it.each([
    { id: 'other' }, { sha256: 'b'.repeat(64) }, { files_written_count: 1 }, { files_written_count: '0' },
    { files_written: ['file'] }, { protected_scope: 'protected_resident_profile' }, { checkpoint_phase: 'publication' },
    { recovery_required: true }, { cleanup_warning: {} }, { cancel_required: true }, { recovery_guidance: 'verify_evidence' },
    { completion_pending: true }, { completion_pending: 'false' }, { persistence_warning: {} }
  ])('rejects contrary evidence in either scope %j', override => {
    expect(accepts(observer(applying), { ...reviewed, ...override })).toBe(false);
    expect(accepts(observer(continuity), { ...failure, ...override })).toBe(false);
  });

  it.each([interrupted, adopt(interrupted, applying), { ...applying, files_written_count: 1 },
    boundary, finish, { ...applying, checkAbort: 'aborted' }, { ...applying, checkAbort: 'applied' }])(
    'retains a stronger prior obligation %#', prior => {
      expect(accepts(observer(prior), reviewed)).toBe(false);
      expect(accepts(observer(prior), failure)).toBe(false);
    });

  it('keeps a failed continuity job cancellable after a lost Abort without granting no-write credit', () => {
    const job = observer({ ...failure, checkAbort: 'sent' });
    expect(accepts(job, failure)).toBe(true);
    expect(confirmedNoWrites(failure)).toBe(false);
    expect(restorePointer(adopt(job, failure))).toEqual(archive);
    expect(accepts(job, { ...failure, checkpoint_phase: 'roll_forward_boundary' })).toBe(false);
    expect(accepts(job, { ...failure, status: 'aborted', error: null })).toBe(true);
  });
});
