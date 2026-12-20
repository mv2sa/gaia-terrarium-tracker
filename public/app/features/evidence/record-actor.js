import { experimentalIdentityKey } from '../../core/experimental-access.js';

// A foreground check can confirm a different account without installing that
// account in this tab. Neither its drafts nor its pending requests can transfer.
export function recordAccessChanged(ctx) {
  return ctx?.state?.experimentalFeatures?.scopeChanged === true;
}

export function recordWriteReady(ctx) {
  if (recordAccessChanged(ctx)) return false;
  if (!ctx?.state?.experimentalFeatures?.recordCheckRequired) return true;
  (ctx.actions?.showToast || ctx.deps?.showToast)?.('Account check incomplete. Return to this tab to recheck before saving.', 'error');
  return false;
}

export function captureRecordActor(ctx) {
  const identity = experimentalIdentityKey(ctx);
  const demo = ctx?.state?.demoTerrariumId;
  return () => !recordAccessChanged(ctx) && identity === experimentalIdentityKey(ctx) && demo === ctx?.state?.demoTerrariumId;
}
