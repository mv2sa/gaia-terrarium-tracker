'use strict';

const { buildRegistrySubsetBytes } = require('../lib/backup-registry-subset');

describe('backup-registry-subset pure domain', () => {
  const sampleRegistry = {
    default_terrarium: 'forest-1',
    terrariums: [
      {
        id: 'forest-1',
        name: 'Forest Canopy',
        species: 'Corucia zebrata',
        theme: 'tropical',
        custom_notes: 'Transferred one juvenile to desert-2 last month',
        camera: true
      },
      {
        id: 'desert-2',
        name: 'Arid Outpost',
        species: 'Pogona vitticeps',
        theme: 'arid',
        camera: false
      },
      {
        id: 'room_ref-3',
        name: 'Ambient Room Sensor',
        role: 'reference',
        camera: false
      }
    ]
  };

  const sampleRegistryBytes = Buffer.from(JSON.stringify(sampleRegistry, null, 2), 'utf8');

  describe('input validation for registryBytes', () => {
    test('rejects non-Buffer and non-Uint8Array inputs with BACKUP_SELECTION_INVALID_REGISTRY', () => {
      for (const invalid of ['string', 123, null, undefined, {}, []]) {
        expect(() => buildRegistrySubsetBytes(invalid, ['forest-1'])).toThrow(
          expect.objectContaining({ code: 'BACKUP_SELECTION_INVALID_REGISTRY' })
        );
      }
    });

    test('rejects unparseable JSON with BACKUP_SELECTION_INVALID_REGISTRY', () => {
      const badJson = Buffer.from('{ invalid json syntax', 'utf8');
      expect(() => buildRegistrySubsetBytes(badJson, ['forest-1'])).toThrow(
        expect.objectContaining({ code: 'BACKUP_SELECTION_INVALID_REGISTRY' })
      );
    });

    test('rejects invalid UTF-8 bytes with BACKUP_SELECTION_INVALID_REGISTRY', () => {
      const invalidUtf8 = Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d]);
      expect(() => buildRegistrySubsetBytes(invalidUtf8, ['forest-1'])).toThrow(
        expect.objectContaining({ code: 'BACKUP_SELECTION_INVALID_REGISTRY' })
      );
    });

    test('rejects comments in registry JSON with BACKUP_SELECTION_INVALID_REGISTRY', () => {
      const jsonWithComment = Buffer.from('{\n  // line comment\n  "terrariums": [{"id": "forest-1"}]\n}', 'utf8');
      expect(() => buildRegistrySubsetBytes(jsonWithComment, ['forest-1'])).toThrow(
        expect.objectContaining({ code: 'BACKUP_SELECTION_INVALID_REGISTRY' })
      );
    });

    test('rejects trailing commas in registry JSON with BACKUP_SELECTION_INVALID_REGISTRY', () => {
      const trailingComma = Buffer.from('{\n  "terrariums": [{"id": "forest-1"},]\n}', 'utf8');
      expect(() => buildRegistrySubsetBytes(trailingComma, ['forest-1'])).toThrow(
        expect.objectContaining({ code: 'BACKUP_SELECTION_INVALID_REGISTRY' })
      );
    });

    test('rejects duplicate root keys with BACKUP_SELECTION_INVALID_REGISTRY', () => {
      const dupRoot = Buffer.from('{\n  "terrariums": [{"id": "forest-1"}],\n  "terrariums": [{"id": "desert-2"}]\n}', 'utf8');
      expect(() => buildRegistrySubsetBytes(dupRoot, ['forest-1'])).toThrow(
        expect.objectContaining({ code: 'BACKUP_SELECTION_INVALID_REGISTRY' })
      );
    });

    test('rejects duplicate keys inside entry object with BACKUP_SELECTION_INVALID_REGISTRY', () => {
      const dupEntryKeys = Buffer.from('{\n  "terrariums": [{\n    "id": "forest-1",\n    "name": "First",\n    "name": "Second"\n  }]\n}', 'utf8');
      expect(() => buildRegistrySubsetBytes(dupEntryKeys, ['forest-1'])).toThrow(
        expect.objectContaining({ code: 'BACKUP_SELECTION_INVALID_REGISTRY' })
      );
    });

    test('rejects invalid default_terrarium type with BACKUP_SELECTION_INVALID_REGISTRY', () => {
      const badDefaultType = Buffer.from('{\n  "default_terrarium": 123,\n  "terrariums": [{"id": "forest-1"}]\n}', 'utf8');
      expect(() => buildRegistrySubsetBytes(badDefaultType, ['forest-1'])).toThrow(
        expect.objectContaining({ code: 'BACKUP_SELECTION_INVALID_REGISTRY' })
      );
    });

    test('rejects JSON roots that are not plain objects with BACKUP_SELECTION_INVALID_REGISTRY', () => {
      for (const val of ['[1, 2, 3]', '"string"', '123', 'null', 'true']) {
        const buf = Buffer.from(val, 'utf8');
        expect(() => buildRegistrySubsetBytes(buf, ['forest-1'])).toThrow(
          expect.objectContaining({ code: 'BACKUP_SELECTION_INVALID_REGISTRY' })
        );
      }
    });

    test('rejects registry missing terrariums array with BACKUP_SELECTION_INVALID_REGISTRY', () => {
      const noTerrariums = Buffer.from(JSON.stringify({ default_terrarium: 'alpha' }), 'utf8');
      expect(() => buildRegistrySubsetBytes(noTerrariums, ['alpha'])).toThrow(
        expect.objectContaining({ code: 'BACKUP_SELECTION_INVALID_REGISTRY' })
      );

      const notAnArray = Buffer.from(JSON.stringify({ terrariums: 'not an array' }), 'utf8');
      expect(() => buildRegistrySubsetBytes(notAnArray, ['alpha'])).toThrow(
        expect.objectContaining({ code: 'BACKUP_SELECTION_INVALID_REGISTRY' })
      );
    });

    test('rejects terrariums array with non-object elements with BACKUP_SELECTION_INVALID_REGISTRY', () => {
      const badEntries = Buffer.from(JSON.stringify({ terrariums: ['forest-1', null] }), 'utf8');
      expect(() => buildRegistrySubsetBytes(badEntries, ['forest-1'])).toThrow(
        expect.objectContaining({ code: 'BACKUP_SELECTION_INVALID_REGISTRY' })
      );
    });

    test('rejects terrariums array with missing or invalid IDs with BACKUP_SELECTION_INVALID_REGISTRY', () => {
      const missingId = Buffer.from(JSON.stringify({ terrariums: [{ name: 'no id' }] }), 'utf8');
      expect(() => buildRegistrySubsetBytes(missingId, ['any'])).toThrow(
        expect.objectContaining({ code: 'BACKUP_SELECTION_INVALID_REGISTRY' })
      );

      const numericId = Buffer.from(JSON.stringify({ terrariums: [{ id: 123 }] }), 'utf8');
      expect(() => buildRegistrySubsetBytes(numericId, ['123'])).toThrow(
        expect.objectContaining({ code: 'BACKUP_SELECTION_INVALID_REGISTRY' })
      );

      const nullId = Buffer.from(JSON.stringify({ terrariums: [{ id: null }] }), 'utf8');
      expect(() => buildRegistrySubsetBytes(nullId, ['null'])).toThrow(
        expect.objectContaining({ code: 'BACKUP_SELECTION_INVALID_REGISTRY' })
      );

      const badIdPattern = Buffer.from(JSON.stringify({ terrariums: [{ id: '-bad-leading-dash' }] }), 'utf8');
      expect(() => buildRegistrySubsetBytes(badIdPattern, ['-bad-leading-dash'])).toThrow(
        expect.objectContaining({ code: 'BACKUP_SELECTION_INVALID_REGISTRY' })
      );

      const spaceInId = Buffer.from(JSON.stringify({ terrariums: [{ id: 'has space' }] }), 'utf8');
      expect(() => buildRegistrySubsetBytes(spaceInId, ['has space'])).toThrow(
        expect.objectContaining({ code: 'BACKUP_SELECTION_INVALID_REGISTRY' })
      );
    });

    test('rejects registry containing duplicate terrarium IDs with BACKUP_SELECTION_INVALID_REGISTRY', () => {
      const dupRegistry = Buffer.from(JSON.stringify({
        terrariums: [
          { id: 'alpha', name: 'Alpha 1' },
          { id: 'alpha', name: 'Alpha 2' }
        ]
      }), 'utf8');
      expect(() => buildRegistrySubsetBytes(dupRegistry, ['alpha'])).toThrow(
        expect.objectContaining({ code: 'BACKUP_SELECTION_INVALID_REGISTRY' })
      );
    });
  });

  describe('input validation for selectedIds', () => {
    test('rejects non-array and non-Set selectedIds with BACKUP_SELECTION_INVALID_TERRARIUMS', () => {
      for (const invalid of ['forest-1', 123, null, undefined, { id: 'forest-1' }]) {
        expect(() => buildRegistrySubsetBytes(sampleRegistryBytes, invalid)).toThrow(
          expect.objectContaining({ code: 'BACKUP_SELECTION_INVALID_TERRARIUMS' })
        );
      }
    });

    test('rejects empty array or empty Set with BACKUP_SELECTION_EMPTY_TERRARIUMS', () => {
      expect(() => buildRegistrySubsetBytes(sampleRegistryBytes, [])).toThrow(
        expect.objectContaining({ code: 'BACKUP_SELECTION_EMPTY_TERRARIUMS' })
      );
      expect(() => buildRegistrySubsetBytes(sampleRegistryBytes, new Set())).toThrow(
        expect.objectContaining({ code: 'BACKUP_SELECTION_EMPTY_TERRARIUMS' })
      );
    });

    test('rejects invalid terrarium ID strings in selectedIds with BACKUP_SELECTION_INVALID_TERRARIUM_ID', () => {
      for (const badId of ['', '   ', 'bad@id', '-leading-hyphen', 123]) {
        expect(() => buildRegistrySubsetBytes(sampleRegistryBytes, [badId])).toThrow(
          expect.objectContaining({ code: 'BACKUP_SELECTION_INVALID_TERRARIUM_ID' })
        );
      }
    });

    test('rejects duplicate selected IDs with BACKUP_SELECTION_DUPLICATE_TERRARIUM_ID', () => {
      expect(() => buildRegistrySubsetBytes(sampleRegistryBytes, ['forest-1', 'forest-1'])).toThrow(
        expect.objectContaining({ code: 'BACKUP_SELECTION_DUPLICATE_TERRARIUM_ID' })
      );
    });

    test('rejects unknown terrarium IDs with BACKUP_SELECTION_UNKNOWN_TERRARIUM_ID', () => {
      expect(() => buildRegistrySubsetBytes(sampleRegistryBytes, ['nonexistent'])).toThrow(
        expect.objectContaining({ code: 'BACKUP_SELECTION_UNKNOWN_TERRARIUM_ID' })
      );
    });

    test('enforces exact case matching without lowercase fallback', () => {
      expect(() => buildRegistrySubsetBytes(sampleRegistryBytes, ['Forest-1'])).toThrow(
        expect.objectContaining({ code: 'BACKUP_SELECTION_UNKNOWN_TERRARIUM_ID' })
      );
      expect(() => buildRegistrySubsetBytes(sampleRegistryBytes, ['DESERT-2'])).toThrow(
        expect.objectContaining({ code: 'BACKUP_SELECTION_UNKNOWN_TERRARIUM_ID' })
      );
    });
  });

  describe('ALL terrariums selected behavior', () => {
    test('returns byte-identical Buffer when all terrariums are selected', () => {
      const allIds = ['forest-1', 'desert-2', 'room_ref-3'];
      const result = buildRegistrySubsetBytes(sampleRegistryBytes, allIds);
      expect(Buffer.isBuffer(result)).toBe(true);
      expect(result.equals(sampleRegistryBytes)).toBe(true);
    });

    test('accepts a Set of selected IDs when all are selected', () => {
      const allIds = new Set(['forest-1', 'desert-2', 'room_ref-3']);
      const result = buildRegistrySubsetBytes(sampleRegistryBytes, allIds);
      expect(result.equals(sampleRegistryBytes)).toBe(true);
    });

    test('accepts Uint8Array as registryBytes when all are selected', () => {
      const uint8 = new Uint8Array(sampleRegistryBytes);
      const allIds = ['forest-1', 'desert-2', 'room_ref-3'];
      const result = buildRegistrySubsetBytes(uint8, allIds);
      expect(result.equals(sampleRegistryBytes)).toBe(true);
    });

    test('preserves unknown top-level keys verbatim when all terrariums are selected', () => {
      const customRegistry = {
        version: 2,
        metadata: { organization: 'Bio Reserve' },
        default_terrarium: 'forest-1',
        terrariums: sampleRegistry.terrariums,
        unsupported_future_key: [1, 2, 3]
      };
      const customBytes = Buffer.from(JSON.stringify(customRegistry, null, 2), 'utf8');
      const allIds = ['forest-1', 'desert-2', 'room_ref-3'];
      const result = buildRegistrySubsetBytes(customBytes, allIds);
      expect(result.equals(customBytes)).toBe(true);
    });
  });

  describe('PARTIAL selection behavior', () => {
    test('rejects unknown top-level registry keys with REGISTRY_SUBSET_UNKNOWN_FIELD on partial selection', () => {
      const customRegistry = {
        version: 2,
        default_terrarium: 'forest-1',
        terrariums: sampleRegistry.terrariums
      };
      const customBytes = Buffer.from(JSON.stringify(customRegistry, null, 2), 'utf8');
      expect(() => buildRegistrySubsetBytes(customBytes, ['forest-1'])).toThrow(
        expect.objectContaining({ code: 'REGISTRY_SUBSET_UNKNOWN_FIELD' })
      );
    });

    test('extracts selected terrariums verbatim and preserves default_terrarium if selected', () => {
      const subsetBytes = buildRegistrySubsetBytes(sampleRegistryBytes, ['forest-1']);
      const parsed = JSON.parse(subsetBytes.toString('utf8'));
      expect(parsed.default_terrarium).toBe('forest-1');
      expect(parsed.terrariums).toHaveLength(1);
      expect(parsed.terrariums[0]).toEqual(sampleRegistry.terrariums[0]);
      // Verify custom_notes mentioning unselected 'desert-2' was not scrubbed
      expect(parsed.terrariums[0].custom_notes).toBe('Transferred one juvenile to desert-2 last month');
    });

    test('omits default_terrarium when the default is NOT among the selected terrariums', () => {
      const subsetBytes = buildRegistrySubsetBytes(sampleRegistryBytes, ['desert-2']);
      const parsed = JSON.parse(subsetBytes.toString('utf8'));
      expect(Object.prototype.hasOwnProperty.call(parsed, 'default_terrarium')).toBe(false);
      expect(parsed.terrariums).toHaveLength(1);
      expect(parsed.terrariums[0]).toEqual(sampleRegistry.terrariums[1]);
    });

    test('handles registry with null or missing default_terrarium', () => {
      const noDefaultRegistry = {
        default_terrarium: null,
        terrariums: sampleRegistry.terrariums
      };
      const noDefaultBytes = Buffer.from(JSON.stringify(noDefaultRegistry, null, 2), 'utf8');
      const subsetBytes = buildRegistrySubsetBytes(noDefaultBytes, ['desert-2']);
      const parsed = JSON.parse(subsetBytes.toString('utf8'));
      expect(Object.prototype.hasOwnProperty.call(parsed, 'default_terrarium')).toBe(false);
      expect(parsed.terrariums).toHaveLength(1);

      const omittedDefaultRegistry = {
        terrariums: sampleRegistry.terrariums
      };
      const omittedBytes = Buffer.from(JSON.stringify(omittedDefaultRegistry, null, 2), 'utf8');
      const subsetOmitted = buildRegistrySubsetBytes(omittedBytes, ['desert-2']);
      const parsedOmitted = JSON.parse(subsetOmitted.toString('utf8'));
      expect(Object.prototype.hasOwnProperty.call(parsedOmitted, 'default_terrarium')).toBe(false);
      expect(parsedOmitted.terrariums).toHaveLength(1);
    });

    test('preserves large integers and decimal formatting verbatim without numerical normalization', () => {
      const precisionRegistryText = [
        '{',
        '  "default_terrarium": "forest-1",',
        '  "terrariums": [',
        '    {',
        '      "id": "forest-1",',
        '      "large_int": 9007199254740993,',
        '      "source_decimal": 1.2300,',
        '      "exponent": 1.50e-4,',
        '      "escaped_title": "\\u0041\\u006cpha — \\uD83E\\uDD8E Canopy",',
        '      "multibyte_prose": "🦎 Forest Canopy — αβγ — 蛇 mentions desert-2 verbatim"',
        '    },',
        '    {',
        '      "id": "desert-2",',
        '      "name": "Desert"',
        '    }',
        '  ]',
        '}'
      ].join('\n');
      const precisionBytes = Buffer.from(precisionRegistryText, 'utf8');

      const subsetBytes = buildRegistrySubsetBytes(precisionBytes, ['forest-1']);
      const subsetStr = subsetBytes.toString('utf8');

      // Assert that exact number lexemes and strings are preserved without JavaScript number precision loss or lexical normalization
      expect(subsetStr.includes('9007199254740993')).toBe(true);
      expect(subsetStr.includes('9007199254740992')).toBe(false);
      expect(subsetStr.includes('1.2300')).toBe(true);
      expect(subsetStr.includes('1.50e-4')).toBe(true);
      expect(subsetStr.includes('\\u0041\\u006cpha')).toBe(true);
      expect(subsetStr.includes('🦎 Forest Canopy — αβγ — 蛇 mentions desert-2 verbatim')).toBe(true);

      // Verify the generated subset is valid JSON
      const parsed = JSON.parse(subsetStr);
      expect(parsed.default_terrarium).toBe('forest-1');
      expect(parsed.terrariums).toHaveLength(1);
      expect(parsed.terrariums[0].id).toBe('forest-1');
    });

    test('does not mutate input parameters', () => {
      const ids = ['forest-1', 'desert-2'];
      const copyOfBytes = Buffer.from(sampleRegistryBytes);
      buildRegistrySubsetBytes(sampleRegistryBytes, ids);
      expect(sampleRegistryBytes.equals(copyOfBytes)).toBe(true);
      expect(ids).toEqual(['forest-1', 'desert-2']);
    });
  });
});
