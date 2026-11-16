import { currentRole } from '../features/auth/role.js';

export const EXPERIMENTAL_STATE_KEY = 'experimentalFeatures';
const PROTECTED_RESTORE_POINTER_KEY = 'terrarium_protected_restore_job_v1';
const SELECTIVE_RESTORE_POINTER_KEY = 'terrarium_selective_restore_job_v2';

const ON = 'on';
const READABLE_ROLES = new Set(['owner', 'keeper']);

function state(ctx) {
  return ctx?.state?.[EXPERIMENTAL_STATE_KEY] || null;
}

export function isDemo(ctx) {
  return ctx?.state?.demoModeActive === true || currentRole() === 'demo';
}

function role(ctx) {
  return ctx?.state?.auth?.role ?? currentRole();
}

export function experimentalFeaturesEnabled(ctx) {
  const value = state(ctx);
  return value?.status === ON && value.enabled === true && !isDemo(ctx);
}

export function experimentalIdentityEligible(ctx) {
  return !isDemo(ctx) && READABLE_ROLES.has(role(ctx));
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

export function experimentalRecoveryAvailable(ctx) {
  return hasProtectedRecoveryPointer(ctx) || hasSelectiveRestoreRecoveryPointer(ctx);
}
