import { describe, expect, it } from 'vitest';
import {
  residentField,
  obsResidentNotes
} from '../../public/app/domain/resident-observation.js';

describe('domain/resident-observation', () => {
  it('prefers generic resident fields but preserves legacy resident fields', () => {
    expect(residentField({ resident_sighted: false, abronia_sighted: 'true' }, 'resident_sighted')).toBe(false);
    expect(residentField({ abronia_sighted: 'true' }, 'resident_sighted')).toBe('true');
    expect(residentField(null, 'resident_sighted')).toBeUndefined();
  });

  it('normalizes resident notes helper', () => {
    expect(obsResidentNotes({ abronia_notes: 'hidden' })).toBe('hidden');
    expect(obsResidentNotes({})).toBe('');
  });
});
