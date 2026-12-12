'use strict';

const {
  parseRegisteredTerrariumSet,
  parseSelectedTerrariums,
  parseSelectedCategories
} = require('../lib/backup-v2-selection-parse');
const { AVAILABLE_CATEGORY_IDS } = require('../lib/backup-v2-categories');

describe('backup selection parsing helpers', () => {
  describe('parseRegisteredTerrariumSet', () => {
    test.each([null, {}, { terrariums: null }, { terrariums: [] }])('rejects empty registry %p', registry => {
      expect(parseRegisteredTerrariumSet(registry)).toEqual({ ok: false, code: 'BACKUP_SELECTION_EMPTY_REGISTRY' });
    });
    test.each([null, {}, { id: 2 }, { id: 'bad/id' }])('rejects malformed entry %p', entry => {
      expect(parseRegisteredTerrariumSet({ terrariums: [entry] })).toEqual({
        ok: false, code: 'BACKUP_SELECTION_MALFORMED_TERRARIUM_ID'
      });
    });
    test('rejects duplicates and returns valid registered IDs', () => {
      expect(parseRegisteredTerrariumSet({ terrariums: [{ id: 'a' }, { id: 'a' }] })).toEqual({
        ok: false, code: 'BACKUP_SELECTION_DUPLICATE_REGISTRY_TERRARIUM'
      });
      expect(parseRegisteredTerrariumSet({ terrariums: [{ id: 'b' }, { id: 'A' }] })).toEqual({
        ok: true, registeredSet: new Set(['b', 'A'])
      });
    });
  });

  describe('parseSelectedTerrariums', () => {
    const registered = new Set(['b', 'A']);
    test('selects and sorts all or explicit IDs without mutation', () => {
      const input = ['b', 'A'];
      expect(parseSelectedTerrariums(undefined, registered)).toEqual({ ok: true, selectedTerrariums: ['A', 'b'] });
      expect(parseSelectedTerrariums(input, registered)).toEqual({ ok: true, selectedTerrariums: ['A', 'b'] });
      expect(input).toEqual(['b', 'A']);
    });
    test.each([
      [null, 'BACKUP_SELECTION_INVALID_TERRARIUMS'],
      [[], 'BACKUP_SELECTION_EMPTY_TERRARIUMS'],
      [[1], 'BACKUP_SELECTION_MALFORMED_TERRARIUM_ID'],
      [['bad/id'], 'BACKUP_SELECTION_MALFORMED_TERRARIUM_ID'],
      [['b', 'b'], 'BACKUP_SELECTION_DUPLICATE_TERRARIUM'],
      [['unknown'], 'BACKUP_SELECTION_UNKNOWN_TERRARIUM']
    ])('rejects %p with %s', (input, code) => {
      expect(parseSelectedTerrariums(input, registered)).toEqual({ ok: false, code });
    });
  });

  describe('parseSelectedCategories', () => {
    const full = { sensorAuthorityArchiveEnabled: true, selectedTerrariumCount: 2, registeredCount: 2 };
    test('defaults to available categories and canonicalizes explicit selection', () => {
      expect(parseSelectedCategories(undefined, full)).toEqual({ ok: true, selectedCategories: [...AVAILABLE_CATEGORY_IDS] });
      const input = ['uploads', 'observations'];
      expect(parseSelectedCategories(input, full)).toEqual({ ok: true, selectedCategories: ['core', 'observations', 'uploads'] });
      expect(input).toEqual(['uploads', 'observations']);
      expect(parseSelectedCategories([], full)).toEqual({ ok: true, selectedCategories: ['core'] });
      expect(parseSelectedCategories(['sensor_authority', 'core'], full)).toEqual({
        ok: true, selectedCategories: ['core', 'sensor_authority']
      });
    });
    test.each([
      [null, full, 'BACKUP_SELECTION_INVALID_CATEGORIES'],
      [[1], full, 'BACKUP_SELECTION_INVALID_CATEGORIES'],
      [['core', 'core'], full, 'BACKUP_SELECTION_DUPLICATE_CATEGORY'],
      [['sensor_authority'], { ...full, sensorAuthorityArchiveEnabled: false }, 'BACKUP_SELECTION_UNAVAILABLE_CATEGORY'],
      [['unknown'], full, 'BACKUP_SELECTION_UNKNOWN_CATEGORY'],
      [['sensor_authority'], full, 'BACKUP_SELECTION_SENSOR_AUTHORITY_REQUIRES_CORE'],
      [['core', 'sensor_authority'], { ...full, selectedTerrariumCount: 1 }, 'BACKUP_SELECTION_SENSOR_AUTHORITY_FULL_REGISTRY_REQUIRED']
    ])('rejects %p with %s', (input, options, code) => {
      expect(parseSelectedCategories(input, options)).toEqual({ ok: false, code });
    });
  });
});
