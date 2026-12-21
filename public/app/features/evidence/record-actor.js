import { experimentalIdentityKey } from '../../core/experimental-access.js';

// A foreground check can confirm a different account without installing that
// account in this tab. Neither its drafts nor its pending requests can transfer.
export function recordAccessChanged(ctx) {
  return ctx?.state?.experimentalFeatures?.scopeChanged === true;
}

export function recordWriteReady(ctx) {
  if (recordAccessChanged(ctx) || ctx.state?.demoRecoveryRequired) return false;
  if (ctx.state?.demoModeActive && !ctx.state.demoWorkspaceGeneration) {
    (ctx.actions?.showToast || ctx.deps?.showToast)?.('Reload Demo Mode to verify this workspace before saving.', 'error');
    return false;
  }
  const check = ctx?.state?.experimentalFeatures;
  if (!check?.recordCheckRequired) return true;
  if (check.recordProbe || check.suspended || ctx.deps?.document?.visibilityState === 'hidden') {
    (ctx.actions?.showToast || ctx.deps?.showToast)?.('Checking your account. Please wait before saving.', 'info');
  } else if (ctx.actions?.recheckRecordAccount) {
    // Verification must never resume the attempted write. The keeper saves separately.
    void ctx.actions.recheckRecordAccount();
  } else (ctx.actions?.showToast || ctx.deps?.showToast)?.('Account check incomplete. Return to this tab to recheck before saving.', 'error');
  return false;
}

export function captureRecordActor(ctx) {
  const identity = experimentalIdentityKey(ctx);
  const demo = ctx?.state?.demoTerrariumId;
  const generation = ctx?.state?.demoWorkspaceGeneration;
  return () => !recordAccessChanged(ctx) && identity === experimentalIdentityKey(ctx) && demo === ctx?.state?.demoTerrariumId &&
    generation === ctx?.state?.demoWorkspaceGeneration;
}
