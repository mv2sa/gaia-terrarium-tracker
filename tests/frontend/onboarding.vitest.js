import { describe, expect, it } from 'vitest';
import {
  ONBOARDING_FIELD_IDS,
  ONBOARDING_LAST_STEP,
  ONBOARDING_STEP_LABELS,
  isOnboardingDirty,
  clampOnboardingStep,
  validateOnboardingStepValues,
  onboardingStepStatusText
} from '../../public/app/features/core/onboarding.js';

describe('features/core/onboarding', () => {
  it('exposes the wizard field ids, last step, and step labels', () => {
    expect(ONBOARDING_FIELD_IDS).toContain('ob-name');
    expect(ONBOARDING_FIELD_IDS).toContain('ob-gender');
    expect(ONBOARDING_FIELD_IDS).toContain('ob-gender-confirmed');
    expect(ONBOARDING_FIELD_IDS).toContain('ob-dob-confirmed');
    expect(ONBOARDING_FIELD_IDS).toContain('ob-care-sheet');
    expect(ONBOARDING_LAST_STEP).toBe(3);
    expect(ONBOARDING_STEP_LABELS).toEqual({ 1: 'Basics', 2: 'Resident', 3: 'Care Sheet' });
  });

  it('detects dirty wizard fields, ignoring blank/whitespace-only values', () => {
    expect(isOnboardingDirty({})).toBe(false);
    expect(isOnboardingDirty({ 'ob-name': '   ' })).toBe(false);
    expect(isOnboardingDirty({ 'ob-gender': 'unknown_unsexed' })).toBe(false);
    expect(isOnboardingDirty({ 'ob-gender': 'female' })).toBe(true);
    expect(isOnboardingDirty({ 'ob-name': 'Gecko Grove' })).toBe(true);
    expect(isOnboardingDirty({ 'ob-gender-confirmed': 'true' })).toBe(true);
    expect(isOnboardingDirty({ 'ob-care-sheet': 'notes' })).toBe(true);
  });

  it('clamps the step within [1, lastStep]', () => {
    expect(clampOnboardingStep(0)).toBe(1);
    expect(clampOnboardingStep(2)).toBe(2);
    expect(clampOnboardingStep(99)).toBe(3);
    expect(clampOnboardingStep(5, 4)).toBe(4);
  });

  it('validates step 1 (name) and step 2 (species), and allows step 3 unconditionally', () => {
    expect(validateOnboardingStepValues(1, { name: '' })).toEqual({ valid: false, error: 'Terrarium name is required.' });
    expect(validateOnboardingStepValues(1, { name: 'Gecko Grove' })).toEqual({ valid: true, error: '' });
    expect(validateOnboardingStepValues(2, { species: '' })).toEqual({ valid: false, error: 'Resident species is required.' });
    expect(validateOnboardingStepValues(2, { species: 'Crested gecko' })).toEqual({ valid: true, error: '' });
    expect(validateOnboardingStepValues(3, {})).toEqual({ valid: true, error: '' });
  });

  it('skips the species requirement entirely for an explicit resident-less choice (EV-01A2), never inferring it from a blank field', () => {
    expect(validateOnboardingStepValues(2, { species: '', hasResident: false })).toEqual({ valid: true, error: '' });
    expect(validateOnboardingStepValues(2, { species: 'Crested gecko', hasResident: false })).toEqual({ valid: true, error: '' });
    // Default (no hasResident argument) stays the existing occupied-required behavior.
    expect(validateOnboardingStepValues(2, { species: '' })).toEqual({ valid: false, error: 'Resident species is required.' });
    // An explicit `hasResident: true` behaves identically to the default.
    expect(validateOnboardingStepValues(2, { species: '', hasResident: true })).toEqual({ valid: false, error: 'Resident species is required.' });
  });

  it('builds the assistive-tech step status announcement', () => {
    expect(onboardingStepStatusText(1)).toBe('Step 1 of 3: Basics');
    expect(onboardingStepStatusText(2)).toBe('Step 2 of 3: Resident');
    expect(onboardingStepStatusText(3)).toBe('Step 3 of 3: Care Sheet');
  });
});
