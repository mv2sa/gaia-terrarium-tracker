import { describe, expect, it } from 'vitest';
import {
  MAX_ACTIVE_RESIDENTS,
  normalizeResidentReferenceScoreForClient,
  normalizedCareProfilesForClient,
  normalizedResidentRosterForClient,
  residentReferenceScoreStatus,
  slugifyResidentId,
  uniqueResidentId
} from '../../public/app/features/residents/model.js';

describe('resident feature model helpers', () => {
  it('creates stable resident ids and avoids inactive-id reuse collisions', () => {
    expect(slugifyResidentId(' Niño Gecko! ')).toBe('nino-gecko');
    expect(slugifyResidentId('!!!', 'resident')).toBe('resident');
    expect(uniqueResidentId('Resident', new Set(['resident', 'resident-2']))).toBe('resident-3');
  });

  it('normalizes reference photo scores into bounded status labels', () => {
    expect(residentReferenceScoreStatus(80)).toBe('green');
    expect(residentReferenceScoreStatus(60)).toBe('yellow');
    expect(residentReferenceScoreStatus(20)).toBe('red');
    expect(normalizeResidentReferenceScoreForClient({ overall: 120, suggestions: ['a', '', 'b', 'c', 'd', 'e'] })).toMatchObject({
      overall: 100,
      status: 'green',
      suggestions: ['a', 'b', 'c', 'd']
    });
    expect(normalizeResidentReferenceScoreForClient({ score: 'bad' })).toBeNull();
  });

  it('preserves generation provenance for the shared provenance pill while ignoring absent fields', () => {
    const withProvenance = normalizeResidentReferenceScoreForClient({
      overall: 82,
      generation_source: 'llm',
      oracle_provider: { id: 'gemini', label: 'Gemini', model: 'gemini-2.0-flash', task: 'reference_score', generated_at: '2026-01-15T12:00:00.000Z' },
      safety_outcome: 'partial_safety_fallback',
      cached: true
    });
    expect(withProvenance.generation_source).toBe('llm');
    expect(withProvenance.oracle_provider.model).toBe('gemini-2.0-flash');
    expect(withProvenance.safety_outcome).toBe('partial_safety_fallback');
    expect(withProvenance.cached).toBe(true);
    // Legacy scores without provenance stay untagged (no invented fields).
    const legacy = normalizeResidentReferenceScoreForClient({ overall: 50 });
    expect(legacy).not.toHaveProperty('generation_source');
    expect(legacy).not.toHaveProperty('oracle_provider');
  });

  it('normalizes roster and care profile data for arbitrary active residents', () => {
    const roster = normalizedResidentRosterForClient({
      primary_resident_id: 'mango',
      residents: Array.from({ length: MAX_ACTIVE_RESIDENTS + 1 }, (_, index) => ({
        id: index === 1 ? 'mango' : `resident-${index + 1}`,
        name: `Resident ${index + 1}`,
        species: 'Correlophus ciliatus',
        active: true
      }))
    });
    expect(roster.active).toHaveLength(MAX_ACTIVE_RESIDENTS);
    expect(roster.primaryId).toBe('mango');
    expect(roster.active[0].id).toBe('mango');

    expect(normalizedCareProfilesForClient({ resident: { species: 'Phelsuma grandis' }, care_sheet: 'Care' })[0]).toMatchObject({
      id: 'primary-care',
      species: 'Phelsuma grandis',
      source: 'keeper'
    });
  });

  it('does not invent a care profile when profile authority or meaningful legacy profile data is absent', () => {
    expect(normalizedCareProfilesForClient({ resident: null, residents: [] })).toEqual([]);
    expect(normalizedCareProfilesForClient({ resident: { species: 'Legacy gecko' }, care_sheet: 'Legacy sheet', care_profiles: [] })).toEqual([]);
    expect(normalizedCareProfilesForClient({ residents: [
      { id: 'one', species: 'First species', active: true },
      { id: 'two', species: 'Second species', active: true }
    ] })).toEqual([]);

    const savedBlank = normalizedCareProfilesForClient({ care_profiles: [{
      id: 'saved-blank', species: '', common_name: '', care_sheet: 'Saved legacy text', source: 'missing'
    }] });
    expect(savedBlank).toHaveLength(1);
    expect(savedBlank[0]).toMatchObject({ id: 'saved-blank', species: '', common_name: '', care_sheet: 'Saved legacy text' });
  });
});
