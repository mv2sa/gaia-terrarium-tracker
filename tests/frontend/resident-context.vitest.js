import { describe, expect, it } from 'vitest';
import {
  RESIDENT_CONTEXT_OUTCOMES,
  RESIDENT_EMPTY_ICON,
  RESIDENT_EMPTY_TITLE,
  classifyResidentContext,
  isResidentContextEnvelope,
  residentContextErrorCopy,
  residentContextIsError
} from '../../public/app/domain/resident-context.js';

describe('resident-context envelope classifier', () => {
  it('exposes the frozen four-outcome vocabulary and canonical empty copy', () => {
    expect(RESIDENT_CONTEXT_OUTCOMES).toEqual(['active', 'not_applicable', 'unavailable', 'ambiguous']);
    expect(RESIDENT_EMPTY_ICON).toBe('🌱');
    expect(RESIDENT_EMPTY_TITLE).toBe('No active residents');
  });

  it('returns null for legacy raw baseline/last-sighting/unconfirmed-sightings shapes (gate off)', () => {
    expect(classifyResidentContext({ resident: { id: 'gaia', name: 'Gaia' }, residents: [] })).toBeNull();
    expect(classifyResidentContext(null)).toBeNull();
    expect(classifyResidentContext(undefined)).toBeNull();
    expect(classifyResidentContext({ image: '/photo.jpg', image_time: '2026-01-01T00:00:00.000Z' })).toBeNull();
    expect(classifyResidentContext([])).toBeNull();
    expect(classifyResidentContext([{ image: '/a.jpg' }])).toBeNull();
    expect(classifyResidentContext('not an object')).toBeNull();
    expect(classifyResidentContext(42)).toBeNull();
  });

  it('does not false-positive on a legacy object that merely has an outcome-like key without data', () => {
    expect(classifyResidentContext({ outcome: 'active' })).toBeNull();
    expect(classifyResidentContext({ outcome: 'unsupported_value', data: null })).toBeNull();
  });

  it('unwraps an active authority envelope', () => {
    const classified = classifyResidentContext({
      outcome: 'active',
      data: { resident: { id: 'gaia' } },
      context: { resident_id: 'gaia', context_epoch: 'abc' }
    });
    expect(classified).toEqual({
      outcome: 'active',
      data: { resident: { id: 'gaia' } },
      context: { resident_id: 'gaia', context_epoch: 'abc' },
      code: null,
      reason: null
    });
  });

  it('unwraps a not_applicable envelope for baseline (object data), last-sighting (null data), and queues (array data)', () => {
    expect(classifyResidentContext({ outcome: 'not_applicable', data: { primary_resident_id: null, resident: null }, context: { context_epoch: 'e1' } }).data).toEqual({ primary_resident_id: null, resident: null });
    expect(classifyResidentContext({ outcome: 'not_applicable', data: null, context: {} })).toMatchObject({ outcome: 'not_applicable', data: null });
    expect(classifyResidentContext({ outcome: 'not_applicable', data: [], context: {} })).toMatchObject({ outcome: 'not_applicable', data: [] });
  });

  it('normalizes a missing/invalid context to null rather than propagating garbage', () => {
    expect(classifyResidentContext({ outcome: 'active', data: {} }).context).toBeNull();
    expect(classifyResidentContext({ outcome: 'active', data: {}, context: 'not-an-object' }).context).toBeNull();
    expect(classifyResidentContext({ outcome: 'active', data: {}, context: ['array'] }).context).toBeNull();
  });

  it('unwraps unavailable/ambiguous fail-closed error envelopes with code and reason', () => {
    const unavailable = classifyResidentContext({ outcome: 'unavailable', data: null, code: 'RESIDENT_CONTEXT_UNAVAILABLE', reason: 'authority_unavailable' });
    expect(unavailable).toEqual({ outcome: 'unavailable', data: null, context: null, code: 'RESIDENT_CONTEXT_UNAVAILABLE', reason: 'authority_unavailable' });

    const ambiguous = classifyResidentContext({ outcome: 'ambiguous', data: null, code: 'RESIDENT_CONTEXT_AMBIGUOUS', reason: 'overlapping_occupancy' });
    expect(ambiguous).toEqual({ outcome: 'ambiguous', data: null, context: null, code: 'RESIDENT_CONTEXT_AMBIGUOUS', reason: 'overlapping_occupancy' });
  });

  it('ignores non-string code/reason rather than propagating unexpected types', () => {
    const classified = classifyResidentContext({ outcome: 'unavailable', data: null, code: 42, reason: { nested: true } });
    expect(classified.code).toBeNull();
    expect(classified.reason).toBeNull();
  });

  it('reports isResidentContextEnvelope directly for callers that only need the boolean', () => {
    expect(isResidentContextEnvelope({ outcome: 'active', data: {} })).toBe(true);
    expect(isResidentContextEnvelope({ resident: {} })).toBe(false);
    expect(isResidentContextEnvelope(null)).toBe(false);
    expect(isResidentContextEnvelope([])).toBe(false);
  });

  it('classifies exactly the two fail-closed outcomes as errors', () => {
    expect(residentContextIsError('unavailable')).toBe(true);
    expect(residentContextIsError('ambiguous')).toBe(true);
    expect(residentContextIsError('active')).toBe(false);
    expect(residentContextIsError('not_applicable')).toBe(false);
    expect(residentContextIsError(undefined)).toBe(false);
  });

  it('gives ambiguous a Settings-pointing message distinct from the generic unavailable retry copy', () => {
    const ambiguousCopy = residentContextErrorCopy({ outcome: 'ambiguous' });
    expect(ambiguousCopy.title).toBe('Resident status is ambiguous');
    expect(ambiguousCopy.message).toContain('Settings');
    expect(ambiguousCopy.message).toContain('Overlapping');

    const unavailableCopy = residentContextErrorCopy({ outcome: 'unavailable' });
    expect(unavailableCopy.title).toContain('can\u2019t be determined');
    expect(unavailableCopy.message).toContain('Try again');
    expect(unavailableCopy).not.toEqual(ambiguousCopy);
  });

  it('defaults to the unavailable copy when called without a classified outcome', () => {
    expect(residentContextErrorCopy().title).toContain('can\u2019t be determined');
    expect(residentContextErrorCopy(undefined).title).toContain('can\u2019t be determined');
  });
});
