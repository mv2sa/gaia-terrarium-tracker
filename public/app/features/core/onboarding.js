// Pure onboarding-wizard helpers shared by the open/close/step-navigation
// logic in public/app.js. None of these touch the DOM or module-level
// state — everything the caller needs (field values, current step, etc.)
// is passed in explicitly — so they can be required directly from
// without changing runtime behavior in the browser.

const ONBOARDING_FIELD_IDS = ['ob-name', 'ob-species', 'ob-resident', 'ob-gender', 'ob-gender-confirmed', 'ob-origin', 'ob-dob',
  'ob-dob-confirmed', 'ob-diet', 'ob-care-sheet', 'ob-theme', 'ob-camera', 'ob-sensors', 'ob-has-resident'];
const ONBOARDING_LAST_STEP = 3;
const ONBOARDING_STEP_LABELS = { 1: 'Basics', 2: 'Resident', 3: 'Care Sheet' };

// Include choices whose untouched value is nonblank or checked by default.
function isOnboardingDirty(fieldValues) {
  return ONBOARDING_FIELD_IDS.some(id => {
    if (id === 'ob-has-resident') return fieldValues?.[id] === false;
    const value = String((fieldValues || {})[id] || '').trim();
    if (id === 'ob-theme') return value !== '' && value !== 'tropical';
    if (id === 'ob-gender') return value !== '' && value !== 'unknown_unsexed';
    return value !== '';
  });
}

function clampOnboardingStep(step, lastStep = ONBOARDING_LAST_STEP) {
  return Math.max(1, Math.min(lastStep, step));
}

// Mirrors validateOnboardingStep: step 1 requires a terrarium name, step 2 requires a resident
// species -- but only when the keeper has left the (default-on) "has an active resident" switch
// checked. Evergreen EV-01A2: an explicit, intentional resident-less choice must never be
// blocked on a blank species field, and blank species must never itself be silently interpreted
// as resident-less -- the switch is the only signal.
function validateOnboardingStepValues(step, { name, species, hasResident = true } = {}) {
  if (step === 1 && !String(name || '').trim()) {
    return { valid: false, error: 'Terrarium name is required.' };
  }
  if (step === 2 && hasResident !== false && !String(species || '').trim()) {
    return { valid: false, error: 'Resident species is required.' };
  }
  return { valid: true, error: '' };
}

// Mirrors the assistive-tech announcement text set on #onboarding-step-status.
function onboardingStepStatusText(step, lastStep = ONBOARDING_LAST_STEP, labels = ONBOARDING_STEP_LABELS) {
  return `Step ${step} of ${lastStep}: ${labels[step] || ''}`;
}

export {
  ONBOARDING_FIELD_IDS,
  ONBOARDING_LAST_STEP,
  ONBOARDING_STEP_LABELS,
  isOnboardingDirty,
  clampOnboardingStep,
  validateOnboardingStepValues,
  onboardingStepStatusText
};
