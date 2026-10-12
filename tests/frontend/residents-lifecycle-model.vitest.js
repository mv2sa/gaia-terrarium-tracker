import { describe, expect, it, vi } from 'vitest';
import {
  LIFECYCLE_ARCHIVE_REASONS,
  archiveReasonLabel,
  generateLifecycleOperationId,
  hasLifecycleAuthority,
  normalizedResidentRosterForClient
} from '../../public/app/features/residents/model.js';

describe('resident lifecycle model helpers (Evergreen EV-01B)', () => {
  it('derives an archived subset sorted most-recently-departed first, alongside the active roster', () => {
    const roster = normalizedResidentRosterForClient({
      primary_resident_id: 'gaia',
      residents: [
        { id: 'gaia', name: 'Gaia', species: 'Abronia graminea', active: true },
        { id: 'mango', name: 'Mango', species: 'Correlophus ciliatus', active: false, departure_date: '2026-01-10', arrival_date: '2025-06-01', archive_reason: 'rehomed' },
        { id: 'picasso', name: 'Picasso', species: 'Correlophus ciliatus', active: false, departure_date: '2026-03-01', arrival_date: '2025-01-01', archive_reason: 'deceased' },
        { id: 'unknown-date', name: 'Unknown Date', species: 'Correlophus ciliatus', active: false }
      ]
    });
    expect(roster.active).toHaveLength(1);
    expect(roster.archived.map(r => r.id)).toEqual(['picasso', 'mango', 'unknown-date']);
    expect(roster.archived[0]).toMatchObject({ arrival_date: '2025-01-01', departure_date: '2026-03-01', archive_reason: 'deceased' });
    // Missing/unrecorded lifecycle dates round-trip as exactly `null`, never fabricated.
    expect(roster.archived[2]).toMatchObject({ arrival_date: null, departure_date: null, archive_reason: null });
  });

  it('exposes the exact three archive reasons and grounds anything else as "Reason not recorded"', () => {
    expect(LIFECYCLE_ARCHIVE_REASONS.map(r => r.value)).toEqual(['deceased', 'rehomed', 'other']);
    expect(archiveReasonLabel('deceased')).toBe('Deceased');
    expect(archiveReasonLabel('rehomed')).toBe('Rehomed');
    expect(archiveReasonLabel('other')).toBe('Other');
    // A legacy v1 resident archived before EV-01B has no reason on file at all -- this must never
    // silently become "Other".
    expect(archiveReasonLabel(null)).toBe('Reason not recorded');
    expect(archiveReasonLabel(undefined)).toBe('Reason not recorded');
    expect(archiveReasonLabel('unrecognized')).toBe('Reason not recorded');
  });

  it('normalizes an archived resident\u2019s raw archive_reason to null when it is not one of the three exact values', () => {
    const roster = normalizedResidentRosterForClient({
      residents: [{ id: 'a', name: 'A', species: 'S', active: false, archive_reason: 'invented' }]
    });
    expect(roster.archived[0].archive_reason).toBeNull();
  });

  it('gates lifecycle authority on a real 64-hex context_epoch, never a truthy-but-malformed value', () => {
    expect(hasLifecycleAuthority({ context_epoch: 'a'.repeat(64) })).toBe(true);
    expect(hasLifecycleAuthority({})).toBe(false);
    expect(hasLifecycleAuthority({ context_epoch: null })).toBe(false);
    expect(hasLifecycleAuthority({ context_epoch: 'too-short' })).toBe(false);
    expect(hasLifecycleAuthority({ context_epoch: 123 })).toBe(false);
  });

  it('generates a lowercase UUID v4 via crypto.randomUUID', () => {
    expect(typeof crypto.randomUUID).toBe('function');
    const id = generateLifecycleOperationId();
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it('falls back to crypto.getRandomValues when crypto.randomUUID is unavailable with deterministic RFC 4122 v4 formatting', () => {
    const mathRandomSpy = vi.spyOn(Math, 'random');
    try {
      const fixedBytes = new Uint8Array([
        0x01, 0x23, 0x45, 0x67, 0x89, 0xab, 0xcd, 0xef,
        0xfe, 0xdc, 0xba, 0x98, 0x76, 0x54, 0x32, 0x10
      ]);
      const getRandomValues = vi.fn((buf) => {
        expect(buf).toBeInstanceOf(Uint8Array);
        expect(buf.length).toBe(16);
        buf.set(fixedBytes);
        return buf;
      });
      vi.stubGlobal('crypto', { getRandomValues });

      const id = generateLifecycleOperationId();
      expect(getRandomValues).toHaveBeenCalledTimes(1);
      expect(mathRandomSpy).not.toHaveBeenCalled();
      // Byte 6 (0xcd) masked with version 4 -> (0xcd & 0x0f) | 0x40 = 0x4d
      // Byte 8 (0xfe) masked with variant 10xx -> (0xfe & 0x3f) | 0x80 = 0xbe
      expect(id).toBe('01234567-89ab-4def-bedc-ba9876543210');
      expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);

      // Boundary test: all zeroes
      getRandomValues.mockImplementationOnce((buf) => {
        buf.fill(0x00);
        return buf;
      });
      expect(generateLifecycleOperationId()).toBe('00000000-0000-4000-8000-000000000000');

      // Boundary test: all 0xff
      getRandomValues.mockImplementationOnce((buf) => {
        buf.fill(0xff);
        return buf;
      });
      expect(generateLifecycleOperationId()).toBe('ffffffff-ffff-4fff-bfff-ffffffffffff');
    } finally {
      mathRandomSpy.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('fails closed with an actionable, typed error when neither crypto.randomUUID nor crypto.getRandomValues is available -- never a weak Math.random fallback', () => {
    const mathRandomSpy = vi.spyOn(Math, 'random');
    try {
      // Test when crypto is undefined
      vi.stubGlobal('crypto', undefined);
      expect(() => generateLifecycleOperationId()).toThrowError(
        expect.objectContaining({ code: 'LIFECYCLE_NO_SECURE_RANDOM' })
      );
      expect(mathRandomSpy).not.toHaveBeenCalled();

      // Test when crypto exists but neither random function exists
      vi.stubGlobal('crypto', {});
      expect(() => generateLifecycleOperationId()).toThrowError(
        expect.objectContaining({ code: 'LIFECYCLE_NO_SECURE_RANDOM' })
      );
      expect(mathRandomSpy).not.toHaveBeenCalled();
    } finally {
      mathRandomSpy.mockRestore();
      vi.unstubAllGlobals();
    }
  });
});
