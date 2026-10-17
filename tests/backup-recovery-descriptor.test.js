'use strict';

const {
  STRATEGY,
  APP_DATA_FORMAT_VERSION,
  POINT_KEYS,
  COMPATIBILITY_KEYS,
  NATIVE_IDS_KEYS,
  UUID_REGEX,
  SHA256_HEX_REGEX,
  UTC_INSTANT_REGEX,
  MAX_POINT_BYTES,
  descriptorError,
  isValidUtc,
  exactKeys,
  validatePointIndex,
  createPointIndex,
  parsePointIndex,
  formatPointIndexJson,
  formatPointTag,
  parsePointTag,
  validatePointRecord,
  createPointRecord,
  parsePointRecord,
  validateInventoryPath
} = require('../lib/backup-recovery/descriptor');

describe('Point Index and Tag Binding Specification Suite', () => {
  function validPointIndex(overrides = {}) {
    return {
      pointId: '11111111-1111-4111-8111-111111111111',
      sourceCutoff: '2026-10-16T12:00:00.000Z',
      nativeIds: {
        app: 'a'.repeat(64),
        media: 'b'.repeat(64)
      },
      manifestSha256: 'c'.repeat(64),
      compatibility: {
        strategy: 'B',
        appDataFormatVersion: 2
      },
      ...overrides
    };
  }

  describe('validatePointIndex and exact 5-field schema', () => {
    test('accepts valid 5-field point index and returns frozen object', () => {
      const valid = validPointIndex();
      const point = validatePointIndex(valid);

      expect(point.pointId).toBe(valid.pointId);
      expect(point.sourceCutoff).toBe(valid.sourceCutoff);
      expect(point.nativeIds.app).toBe(valid.nativeIds.app);
      expect(point.nativeIds.media).toBe(valid.nativeIds.media);
      expect(point.manifestSha256).toBe(valid.manifestSha256);
      expect(point.compatibility.strategy).toBe('B');
      expect(point.compatibility.appDataFormatVersion).toBe(2);

      expect(Object.keys(point).sort()).toEqual([...POINT_KEYS].sort());
      expect(Object.isFrozen(point)).toBe(true);
      expect(Object.isFrozen(point.nativeIds)).toBe(true);
      expect(Object.isFrozen(point.compatibility)).toBe(true);

      // Compatibility alias
      expect(validatePointRecord(valid)).toEqual(point);
    });

    test('rejects non-object or null point index', () => {
      expect(() => validatePointIndex(null)).toThrow('Point index must be an object');
      expect(() => validatePointIndex(undefined)).toThrow('Point index must be an object');
      expect(() => validatePointIndex('invalid')).toThrow('Point index must be an object');
      expect(() => validatePointIndex([1, 2, 3])).toThrow('Point index must be an object');
    });

    test('rejects missing or unknown extra fields', () => {
      const valid = validPointIndex();

      // Unknown extra field
      expect(() => validatePointIndex({ ...valid, extraField: 'bad' }))
        .toThrow('Point index must contain exactly');

      // Missing field
      const missing = { ...valid };
      delete missing.manifestSha256;
      expect(() => validatePointIndex(missing))
        .toThrow('Point index must contain exactly');
    });

    test('validates pointId as a canonical UUID', () => {
      const valid = validPointIndex();
      expect(() => validatePointIndex({ ...valid, pointId: 'bad-uuid' })).toThrow('canonical lowercase UUID');
      expect(() => validatePointIndex({ ...valid, pointId: 12345 })).toThrow('canonical lowercase UUID');
      expect(() => validatePointIndex({ ...valid, pointId: '11111111-1111-4111-8111-11111111111G' })).toThrow('canonical lowercase UUID');
      expect(() => validatePointIndex({ ...valid, pointId: '11111111-1111-4111-8111-11111111111A' })).toThrow('canonical lowercase UUID');
    });

    test('validates sourceCutoff as a calendar-accurate canonical UTC ISO instant', () => {
      const valid = validPointIndex();
      expect(() => validatePointIndex({ ...valid, sourceCutoff: 'not-a-date' })).toThrow('valid canonical UTC ISO instant');
      expect(() => validatePointIndex({ ...valid, sourceCutoff: '2026-02-30T12:00:00.000Z' })).toThrow('valid canonical UTC ISO instant');
      expect(() => validatePointIndex({ ...valid, sourceCutoff: '2026-10-16T12:00:00Z' })).toThrow('valid canonical UTC ISO instant');
      expect(() => validatePointIndex({ ...valid, sourceCutoff: 1700000000000 })).toThrow('valid canonical UTC ISO instant');
    });

    test('validates nativeIds schema and 64-hex requirements', () => {
      const valid = validPointIndex();
      expect(() => validatePointIndex({ ...valid, nativeIds: null })).toThrow('nativeIds must be an object');
      expect(() => validatePointIndex({ ...valid, nativeIds: [1, 2] })).toThrow('nativeIds must be an object');
      expect(() => validatePointIndex({ ...valid, nativeIds: { app: 123, media: 'b'.repeat(64) } }))
        .toThrow('nativeIds.app must be 64 lowercase hex characters');
      expect(() => validatePointIndex({ ...valid, nativeIds: { app: 'a'.repeat(64), media: 123 } }))
        .toThrow('nativeIds.media must be 64 lowercase hex characters');
      expect(() => validatePointIndex({ ...valid, nativeIds: { app: 'a'.repeat(64) } })).toThrow('nativeIds must contain exactly');
      expect(() => validatePointIndex({ ...valid, nativeIds: { app: 'a'.repeat(64), media: 'b'.repeat(64), extra: 'c' } }))
        .toThrow('nativeIds must contain exactly');
      expect(() => validatePointIndex({ ...valid, nativeIds: { app: 'short', media: 'b'.repeat(64) } }))
        .toThrow('nativeIds.app must be 64 lowercase hex characters');
      expect(() => validatePointIndex({ ...valid, nativeIds: { app: 'a'.repeat(64), media: 'short' } }))
        .toThrow('nativeIds.media must be 64 lowercase hex characters');
      expect(() => validatePointIndex({ ...valid, nativeIds: { app: 'A'.repeat(64), media: 'b'.repeat(64) } }))
        .toThrow('nativeIds.app must be 64 lowercase hex characters');
    });

    test('validates manifestSha256 as 64 lowercase hex', () => {
      const valid = validPointIndex();
      expect(() => validatePointIndex({ ...valid, manifestSha256: 'short' })).toThrow('manifestSha256 must be 64 lowercase hex');
      expect(() => validatePointIndex({ ...valid, manifestSha256: 'C'.repeat(64) })).toThrow('manifestSha256 must be 64 lowercase hex');
      expect(() => validatePointIndex({ ...valid, manifestSha256: null })).toThrow('manifestSha256 must be 64 lowercase hex');
    });

    test('validates compatibility object with strategy B and appDataFormatVersion 2', () => {
      const valid = validPointIndex();
      expect(() => validatePointIndex({ ...valid, compatibility: null })).toThrow('compatibility must be an object');
      expect(() => validatePointIndex({ ...valid, compatibility: { strategy: 'A', appDataFormatVersion: 2 } }))
        .toThrow("compatibility.strategy must be 'B'");
      expect(() => validatePointIndex({ ...valid, compatibility: { strategy: 'B', appDataFormatVersion: 1 } }))
        .toThrow('compatibility.appDataFormatVersion must be 2');
      expect(() => validatePointIndex({ ...valid, compatibility: { strategy: 'B' } }))
        .toThrow('compatibility must contain exactly');
    });
  });

  describe('createPointIndex and formatPointIndexJson', () => {
    test('creates point index from components and formats JSON', () => {
      const created = createPointIndex({
        pointId: '11111111-1111-4111-8111-111111111111',
        sourceCutoff: '2026-10-16T12:00:00.000Z',
        nativeIds: {
          app: '1'.repeat(64),
          media: '2'.repeat(64)
        },
        manifestSha256: '3'.repeat(64)
      });

      expect(created.compatibility.strategy).toBe(STRATEGY);
      expect(created.compatibility.appDataFormatVersion).toBe(APP_DATA_FORMAT_VERSION);

      const jsonText = formatPointIndexJson(created);
      expect(jsonText.endsWith('\n')).toBe(true);
      expect(JSON.parse(jsonText)).toEqual(created);

      // Alias
      expect(createPointRecord({
        pointId: '11111111-1111-4111-8111-111111111111',
        sourceCutoff: '2026-10-16T12:00:00.000Z',
        nativeIds: { app: '1'.repeat(64), media: '2'.repeat(64) },
        manifestSha256: '3'.repeat(64)
      })).toEqual(created);
    });
  });

  describe('parsePointIndex strict parsing and duplicate key rejection', () => {
    test('parses valid point index JSON string', () => {
      const valid = validPointIndex();
      const text = JSON.stringify(valid, null, 2);
      const parsed = parsePointIndex(text);
      expect(parsed).toEqual(valid);

      // Alias
      expect(parsePointRecord(text)).toEqual(valid);
    });

    test('rejects empty or non-string input', () => {
      expect(() => parsePointIndex('')).toThrow('Point JSON must be a non-empty string');
      expect(() => parsePointIndex(null)).toThrow('Point JSON must be a non-empty string');
    });

    test('rejects text exceeding 64 KiB', () => {
      const hugeText = ' '.repeat(MAX_POINT_BYTES + 1);
      expect(() => parsePointIndex(hugeText)).toThrow('Point JSON exceeds maximum size limit of 64 KiB');
    });

    test('rejects non-object JSON values', () => {
      expect(() => parsePointIndex('"just a string"')).toThrow('Point JSON must represent an object');
      expect(() => parsePointIndex('[1, 2, 3]')).toThrow('Point JSON must represent an object');
      expect(() => parsePointIndex('not-json{')).toThrow('Point JSON is malformed');
    });

    test('exactKeys validates object types strictly', () => {
      expect(() => exactKeys(null, ['a'], 'label')).toThrow('label must be a non-null object');
      expect(() => exactKeys([1, 2], ['a'], 'label')).toThrow('label must be a non-null object');
    });

    test('rejects duplicate keys in JSON', () => {
      const duplicateTopKey = `{
        "pointId": "11111111-1111-4111-8111-111111111111",
        "pointId": "22222222-2222-4222-8222-222222222222",
        "sourceCutoff": "2026-10-16T12:00:00.000Z",
        "nativeIds": { "app": "${'a'.repeat(64)}", "media": "${'b'.repeat(64)}" },
        "manifestSha256": "${'c'.repeat(64)}",
        "compatibility": { "strategy": "B", "appDataFormatVersion": 2 }
      }`;
      expect(() => parsePointIndex(duplicateTopKey)).toThrow('Duplicate key in point JSON: pointId');

      const duplicateNestedKey = `{
        "pointId": "11111111-1111-4111-8111-111111111111",
        "sourceCutoff": "2026-10-16T12:00:00.000Z",
        "nativeIds": { "app": "${'a'.repeat(64)}", "app": "${'b'.repeat(64)}" },
        "manifestSha256": "${'c'.repeat(64)}",
        "compatibility": { "strategy": "B", "appDataFormatVersion": 2 }
      }`;
      expect(() => parsePointIndex(duplicateNestedKey)).toThrow('Duplicate key in point JSON: app');
    });

    test('assertNoDuplicateKeys handles empty or array nodes', () => {
      expect(() => parsePointIndex('{}')).toThrow('Point index must contain exactly');
      const jsonWithArray = '{"pointId": "uuid", "list": [{"dup": 1, "dup": 2}]}';
      expect(() => parsePointIndex(jsonWithArray)).toThrow('Duplicate key in point JSON: dup');
    });
  });

  describe('formatPointTag and parsePointTag binding', () => {
    test('formats and parses valid point tag with pointId and cutoffEpochMs', () => {
      const pointId = '11111111-1111-4111-8111-111111111111';
      const cutoffEpochMs = 1700000000000;

      const tag = formatPointTag({ pointId, cutoffEpochMs });
      expect(tag).toBe(`gaia-b-${pointId}-${cutoffEpochMs}`);

      const parsed = parsePointTag(tag);
      expect(parsed).toEqual({ pointId, cutoffEpochMs });
    });

    test('rejects invalid inputs to formatPointTag', () => {
      expect(() => formatPointTag({ pointId: 'bad', cutoffEpochMs: 1000 })).toThrow('pointId must be a canonical UUID');
      expect(() => formatPointTag({ pointId: '11111111-1111-4111-8111-111111111111', cutoffEpochMs: -5 }))
        .toThrow('cutoffEpochMs must be a positive integer');
      expect(() => formatPointTag({ pointId: '11111111-1111-4111-8111-111111111111', cutoffEpochMs: 'bad' }))
        .toThrow('cutoffEpochMs must be a positive integer');
    });

    test('parsePointTag returns null on malformed or non-string tags', () => {
      expect(parsePointTag(null)).toBeNull();
      expect(parsePointTag('')).toBeNull();
      expect(parsePointTag('gaia-a-12345')).toBeNull();
      expect(parsePointTag('gaia-b-11111111-1111-4111-8111-111111111111-bad')).toBeNull();
      expect(parsePointTag('gaia-b-11111111-1111-4111-8111-111111111111-0')).toBeNull();
    });
  });

  describe('validateInventoryPath', () => {
    test('accepts valid relative canonical paths', () => {
      expect(validateInventoryPath('notes/test.txt')).toBe('notes/test.txt');
      expect(validateInventoryPath('backup-manifest.json')).toBe('backup-manifest.json');
      expect(validateInventoryPath('sensor-authority/manifest.json')).toBe('sensor-authority/manifest.json');
    });

    test('rejects non-canonical or unsafe relative paths', () => {
      expect(() => validateInventoryPath('')).toThrow('Inventory path is not canonical and relative');
      expect(() => validateInventoryPath(null)).toThrow('Inventory path is not canonical and relative');
      expect(() => validateInventoryPath(123)).toThrow('Inventory path is not canonical and relative');
      expect(() => validateInventoryPath('a'.repeat(4097))).toThrow('Inventory path is not canonical and relative');
      expect(() => validateInventoryPath('/absolute/path')).toThrow('Inventory path is not canonical and relative');
      expect(() => validateInventoryPath('win\\path')).toThrow('Inventory path is not canonical and relative');
      expect(() => validateInventoryPath('null\0byte')).toThrow('Inventory path is not canonical and relative');
      expect(() => validateInventoryPath('ctrl\x01byte')).toThrow('Inventory path is not canonical and relative');
      expect(() => validateInventoryPath('../traversal')).toThrow('Inventory path is not canonical and relative');
      expect(() => validateInventoryPath('notes/./current')).toThrow('Inventory path is not canonical and relative');
      expect(() => validateInventoryPath('notes//empty')).toThrow('Inventory path is not canonical and relative');
    });
  });

  describe('descriptorError', () => {
    test('creates error with default or custom code', () => {
      const err = descriptorError('error msg');
      expect(err.message).toBe('error msg');
      expect(err.code).toBe('DESCRIPTOR_INVALID');

      const custom = descriptorError('custom msg', 'CUSTOM_CODE');
      expect(custom.code).toBe('CUSTOM_CODE');
    });
  });
});
