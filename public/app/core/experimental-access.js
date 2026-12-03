import { currentRole } from '../features/auth/role.js';

export const EXPERIMENTAL_STATE_KEY = 'experimentalFeatures';
const PROTECTED_RESTORE_POINTER_KEY = 'terrarium_protected_restore_job_v1';
const SELECTIVE_RESTORE_POINTER_KEY = 'terrarium_selective_restore_job_v2';

const READABLE_ROLES = new Set(['owner', 'keeper']);

function state(ctx) {
  return ctx?.state?.[EXPERIMENTAL_STATE_KEY] || null;
}

function isDemo(ctx) {
  return ctx?.state?.demoModeActive === true || currentRole() === 'demo';
}

export function experimentalFeatureEnabled(ctx, feature) {
  const decision = state(ctx);
  return (feature === 'keeper_ai' || feature === 'blue_whale' || feature === 'timelapse_buffer'
    || (feature === 'monitoring_incidents' && experimentalSignedIn(ctx) && experimentalRecoveryAuthorityVerified(ctx))
    || (feature === 'smart_plug_sync' && experimentalLocalOwner(ctx) && experimentalRecoveryAuthorityVerified(ctx)))
    && decision?.features?.[feature] === true && experimentalIdentityEligible(ctx)
    && !decision.suspended && !decision.needsRefresh && decision.request?.feature !== feature
    && (decision.identity === undefined || decision.identity === experimentalIdentityKey(ctx));
}

export function experimentalIdentityEligible(ctx) {
  const auth = ctx?.state?.auth;
  return !state(ctx)?.scopeChanged && !isDemo(ctx) && (auth?.enabled !== true || auth.authenticated === true)
    && READABLE_ROLES.has(auth ? auth.role : currentRole());
}

export function experimentalIdentityKey(ctx) {
  const auth = ctx?.state?.auth;
  return JSON.stringify([auth?.enabled, auth?.authenticated, auth?.role, auth?.userId, isDemo(ctx)]);
}

function experimentalSignedIn(ctx) {
  const auth = ctx?.state?.auth;
  return auth?.enabled === true && auth.authenticated === true &&
    typeof auth.userId === 'string' && Boolean(auth.userId.trim()) && experimentalIdentityEligible(ctx);
}

export function experimentalLocalOwner(ctx) {
  return experimentalSignedIn(ctx) && ctx.state.auth.role === 'owner';
}

// New hardware admission and Backup recovery use this proof. Existing jobs keep their own settlement rules.
export function experimentalRecoveryAuthorityVerified(ctx) {
  const decision = state(ctx);
  return decision?.authorityVerified === true && !decision.suspended
    && decision.identity === experimentalIdentityKey(ctx) && experimentalIdentityEligible(ctx);
}

function hasPointer(windowObj, key, idKey) {
  try {
    const raw = windowObj?.localStorage?.getItem(key);
    if (!raw) return false;
    const parsed = JSON.parse(raw);
    return typeof parsed?.[idKey] === 'string' && parsed[idKey].length > 0
      && typeof parsed?.sha256 === 'string' && parsed.sha256.length > 0;
  } catch {
    return false;
  }
}

export function hasProtectedRecoveryPointer(ctx) {
  return hasPointer(ctx?.deps?.window || globalThis, PROTECTED_RESTORE_POINTER_KEY, 'jobId');
}

export function hasSelectiveRestoreRecoveryPointer(ctx) {
  return hasPointer(ctx?.deps?.window || globalThis, SELECTIVE_RESTORE_POINTER_KEY, 'id');
}
