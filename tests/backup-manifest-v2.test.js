'use strict';

const {
  BACKUP_FORMAT_VERSION_V2,
  BACKUP_SCOPE_SELECTIVE,
  BACKUP_MANIFEST_ENTRY,
  DEFAULT_V2_EXCLUSIONS,
  MAX_TOTAL_ENTRIES,
  MAX_FILE_ENTRIES,
  MAX_TOTAL_BYTES,
  MAX_FILE_BYTES,
  ALLOWED_TOP_LEVEL_KEYS,
  ALLOWED_FILE_KEYS,
  buildSelectiveManifest,
  validateSelectiveManifest,
  parseSelectiveManifestBytes,
  getAuthorityManifestInventory
} = require('../lib/backup-manifest-v2');
const { TABLES, DESCRIPTORS, COMPANION_PATH, CLASSES } =
  require('../lib/sensor-authority-dla/archive-contract');
const { hashTable, hashOverallRoot, sha256 } = require('../lib/sensor-authority-dla/evidence');

describe('backup-manifest-v2 and validation', () => {
  const samplePlan = {
    selection: {
      terrariums: ['desert-01'],
      categories: ['core', 'observations']
    },
    terrariums: [
      { id: 'desert-01', name: 'Desert Vivarium', has_camera: true, has_sensors: true, role: 'animal' }
    ],
    defaultTerrarium: 'desert-01',
    categories: [
      { id: 'core', status: 'included' },
      { id: 'observations', status: 'included' },
      { id: 'reports', status: 'excluded', reason: 'category-not-selected' },
      { id: 'uploads', status: 'excluded', reason: 'category-not-selected' },
      { id: 'sensor_cache', status: 'excluded', reason: 'category-not-selected' },
      { id: 'sensor_authority', status: 'unavailable', reason: 'not-available-in-v2-pr-a' }
    ],
    excludedRoots: [{ root: 'staging_photos/', reason: 'staging-photos' }],
    exclusionsSummary: [{ reason: 'staging-photos', count: 1 }, { reason: 'terrarium-not-selected', count: 1 }],
    omissions: [{ category: 'reports', terrarium_id: 'desert-01', reason: 'category-not-selected' }],
    files: [
      { path: 'notes/terrariums.json', category: 'core', terrariumId: null, size: 250, sha256: 'a'.repeat(64), transform: 'registry-subset-v2' },
      { path: 'notes/desert-01/enclosure_baseline.json', category: 'core', terrariumId: 'desert-01', size: 1024, sha256: 'b'.repeat(64), transform: 'verbatim' },
      { path: 'notes/desert-01/observations/2026-10-01-observations.jsonl', category: 'observations', terrariumId: 'desert-01', size: 500, sha256: 'c'.repeat(64), transform: 'candidate-filter-v2', source_size: 600, source_sha256: 'd'.repeat(64), candidate_filter: { dropped_rows: 2, unclassified: { oversize: 0, invalid_utf8: 0, unparseable: 0 } } },
      { path: 'notes/desert-01/custom.txt', category: 'core', terrariumId: 'desert-01', size: 120, sha256: 'e'.repeat(64), transform: 'verbatim', class: 'unclassified' }
    ]
  };

  const sampleStaged = [
    { path: 'notes/terrariums.json', size: 250, sha256: 'a'.repeat(64), transform: 'registry-subset-v2' },
    { path: 'notes/desert-01/enclosure_baseline.json', size: 1024, sha256: 'b'.repeat(64), transform: 'verbatim' },
    {
      path: 'notes/desert-01/observations/2026-10-01-observations.jsonl',
      size: 500,
      sha256: 'c'.repeat(64),
      transform: 'candidate-filter-v2',
      source_size: 600,
      source_sha256: 'd'.repeat(64),
      candidate_filter: { dropped_rows: 2, unclassified: { oversize: 0, invalid_utf8: 0, unparseable: 0 } }
    },
    { path: 'notes/desert-01/custom.txt', size: 120, sha256: 'e'.repeat(64), transform: 'verbatim' }
  ];

  describe('constants', () => {
    test('exports expected constants', () => {
      expect(BACKUP_FORMAT_VERSION_V2).toBe(2);
      expect(BACKUP_SCOPE_SELECTIVE).toBe('selective');
      expect(BACKUP_MANIFEST_ENTRY).toBe('backup-manifest.json');
      expect(DEFAULT_V2_EXCLUSIONS).toEqual([
        'auth-protected-paths',
        'unselected-terrarium-trees',
        'unselected-categories',
        'operational-data',
        'environment-secrets'
      ]);
      expect(MAX_TOTAL_ENTRIES).toBe(5000);
      expect(MAX_FILE_ENTRIES).toBe(4999);
      expect(MAX_TOTAL_BYTES).toBe(512 * 1024 * 1024);
      expect(MAX_FILE_BYTES).toBe(50 * 1024 * 1024);
      expect(ALLOWED_TOP_LEVEL_KEYS).toHaveLength(14);
      expect(ALLOWED_FILE_KEYS.has('path')).toBe(true);
    });
  });

  describe('buildSelectiveManifest', () => {
    test('builds valid v2 selective manifest from plan and staged records', () => {
      const manifest = buildSelectiveManifest(samplePlan, sampleStaged, '2026-10-03T12:00:00.000Z');
      expect(manifest.format).toBe('terrarium-tracker-backup');
      expect(manifest.version).toBe(2);
      expect(manifest.archive_scope).toBe('selective');
      expect(manifest.generated_at).toBe('2026-10-03T12:00:00.000Z');
      expect(manifest.sensor_authority).toBeNull();
      expect(manifest.files).toHaveLength(4);

      const validation = validateSelectiveManifest(manifest);
      expect(validation.valid).toBe(true);
      expect(validation.value).toEqual(manifest);
    });

    test('accepts staged records as Map or Object', () => {
      const stagedMap = new Map(sampleStaged.map(s => [s.path, s]));
      const m1 = buildSelectiveManifest(samplePlan, stagedMap, '2026-10-03T12:00:00.000Z');
      expect(m1.files).toHaveLength(4);

      const stagedObj = Object.fromEntries(sampleStaged.map(s => [s.path, s]));
      const m2 = buildSelectiveManifest(samplePlan, stagedObj, '2026-10-03T12:00:00.000Z');
      expect(m2.files).toHaveLength(4);
    });

    test('strictly validates plan, closureErrors, timestamp, and staged metadata completeness', () => {
      expect(() => buildSelectiveManifest(null, sampleStaged)).toThrow();
      expect(() => buildSelectiveManifest({ files: null }, sampleStaged)).toThrow();
      expect(() => buildSelectiveManifest({ ...samplePlan, closureErrors: [{ reason: 'missing-baseline' }] }, sampleStaged)).toThrow('closure errors');
      expect(() => buildSelectiveManifest(samplePlan, sampleStaged, 'invalid-date')).toThrow('Invalid generatedAt timestamp');
      expect(() => buildSelectiveManifest(samplePlan, null, '2026-10-03T12:00:00.000Z')).toThrow('Staged metadata is required');

      // Invalid staged record (missing path)
      expect(() => buildSelectiveManifest(samplePlan, [{ size: 100 }], '2026-10-03T12:00:00.000Z')).toThrow('missing path');

      // Duplicate staged record
      const dupStaged = [...sampleStaged, sampleStaged[0]];
      expect(() => buildSelectiveManifest(samplePlan, dupStaged, '2026-10-03T12:00:00.000Z')).toThrow('Duplicate staged record');

      // Missing staged record for file in plan
      const missingStaged = sampleStaged.slice(0, 3);
      expect(() => buildSelectiveManifest(samplePlan, missingStaged, '2026-10-03T12:00:00.000Z')).toThrow('Missing staged metadata');

      // Extra staged record not in plan
      const extraStaged = [...sampleStaged, { path: 'notes/extra.txt', size: 10, sha256: 'a'.repeat(64) }];
      expect(() => buildSelectiveManifest(samplePlan, extraStaged, '2026-10-03T12:00:00.000Z')).toThrow('Extra staged record');

      // Invalid staged size / sha256
      const badSize = sampleStaged.map((s, i) => i === 0 ? { ...s, size: -1 } : s);
      expect(() => buildSelectiveManifest(samplePlan, badSize, '2026-10-03T12:00:00.000Z')).toThrow('Invalid staged size');

      const badSha = sampleStaged.map((s, i) => i === 0 ? { ...s, sha256: 'bad' } : s);
      expect(() => buildSelectiveManifest(samplePlan, badSha, '2026-10-03T12:00:00.000Z')).toThrow('Invalid staged sha256');

      // candidate-filter staged validation: source_size < size, bad source_sha, missing candidate_filter
      const badCandSize = sampleStaged.map((s, i) => i === 2 ? { ...s, source_size: 100, size: 500 } : s);
      expect(() => buildSelectiveManifest(samplePlan, badCandSize, '2026-10-03T12:00:00.000Z')).toThrow('source_size >= archived size');

      const badCandSha = sampleStaged.map((s, i) => i === 2 ? { ...s, source_sha256: 'bad' } : s);
      expect(() => buildSelectiveManifest(samplePlan, badCandSha, '2026-10-03T12:00:00.000Z')).toThrow('valid 64-hex source_sha256');

      const planNoFilter = {
        ...samplePlan,
        files: samplePlan.files.map((f, i) => i === 2 ? { ...f, candidate_filter: undefined } : f)
      };
      const badCandFilter = sampleStaged.map((s, i) => i === 2 ? { ...s, candidate_filter: undefined } : s);
      expect(() => buildSelectiveManifest(planNoFilter, badCandFilter, '2026-10-03T12:00:00.000Z')).toThrow('explicit candidate_filter stats');

      // Planned metadata cannot substitute for the actually staged source and filter result.
      const planWithCandFilter = {
        ...samplePlan,
        files: [
          {
            path: 'notes/desert-01/observations/2026-10-01-observations.jsonl',
            category: 'observations',
            terrariumId: 'desert-01',
            size: 500,
            sha256: 'c'.repeat(64),
            transform: 'candidate-filter-v2',
            source_size: 600,
            source_sha256: 'd'.repeat(64),
            candidate_filter: { dropped_rows: 2, unclassified: { oversize: 1, invalid_utf8: 0, unparseable: 0 } }
          },
          {
            path: 'notes/desert-01/no-tid.txt',
            category: 'core'
          }
        ]
      };
      const stagedWithoutCandProps = [
        {
          path: 'notes/desert-01/observations/2026-10-01-observations.jsonl',
          size: 500,
          sha256: 'c'.repeat(64),
          transform: 'candidate-filter-v2'
        },
        {
          path: 'notes/desert-01/no-tid.txt',
          size: 10,
          sha256: 'e'.repeat(64)
        }
      ];
      expect(() => buildSelectiveManifest(planWithCandFilter, stagedWithoutCandProps, '2026-10-03T12:00:00.000Z')).toThrow('source_size >= archived size');
      const measuredStaged = stagedWithoutCandProps.map((record, index) => index === 0 ? {
        ...record, source_size: 600, source_sha256: 'd'.repeat(64),
        candidate_filter: { dropped_rows: 2, unclassified: { oversize: 1, invalid_utf8: 0, unparseable: 0 } }
      } : record);
      const manifestCandFromPlan = buildSelectiveManifest(planWithCandFilter, measuredStaged, '2026-10-03T12:00:00.000Z');
      expect(manifestCandFromPlan.files[0].source_size).toBe(600);
      expect(manifestCandFromPlan.files[0].source_sha256).toBe('d'.repeat(64));
      expect(manifestCandFromPlan.files[0].candidate_filter.dropped_rows).toBe(2);
      expect(manifestCandFromPlan.files[1].terrarium_id).toBeNull();
      expect(manifestCandFromPlan.files[1].transform).toBe('verbatim');
      for (const key of ['oversize', 'invalid_utf8', 'unparseable']) {
        for (const value of [undefined, false, -1]) {
          const invalidStats = structuredClone(measuredStaged);
          invalidStats[0].candidate_filter.unclassified[key] = value;
          expect(() => buildSelectiveManifest(planWithCandFilter, invalidStats, '2026-10-03T12:00:00.000Z')).toThrow('explicit candidate_filter stats');
        }
      }
      const negativeDropped = structuredClone(measuredStaged);
      negativeDropped[0].candidate_filter.dropped_rows = -1;
      expect(() => buildSelectiveManifest(planWithCandFilter, negativeDropped, '2026-10-03T12:00:00.000Z')).toThrow('explicit candidate_filter stats');

      // Plan file missing path
      const badPlanFile = { ...samplePlan, files: [{ size: 100 }] };
      expect(() => buildSelectiveManifest(badPlanFile, [], '2026-10-03T12:00:00.000Z')).toThrow('missing path');
    });

    test('handles default fallbacks when plan selection is missing', () => {
      const planNoSelection = {
        terrariums: [{ id: 'desert-01' }],
        categories: [{ id: 'core', status: 'included' }],
        files: []
      };
      const manifest = buildSelectiveManifest(planNoSelection, [], '2026-10-03T12:00:00.000Z');
      expect(manifest.selection.terrariums).toEqual(['desert-01']);
      expect(manifest.selection.categories).toEqual(['core']);
      expect(manifest.default_terrarium).toBeNull();

      const planEmpty = { files: [] };
      const mEmpty = buildSelectiveManifest(planEmpty, [], '2026-10-03T12:00:00.000Z');
      expect(mEmpty.selection.terrariums).toEqual([]);
      expect(mEmpty.selection.categories).toEqual([]);
    });
  });

  describe('parseSelectiveManifestBytes', () => {
    test('parses valid JSON Buffer or Uint8Array', () => {
      const obj = { format: 'terrarium-tracker-backup', version: 2 };
      const parsedBuf = parseSelectiveManifestBytes(Buffer.from(JSON.stringify(obj)));
      expect(parsedBuf).toEqual(obj);

      const uintArr = new Uint8Array(Buffer.from(JSON.stringify(obj)));
      const parsedUint = parseSelectiveManifestBytes(uintArr);
      expect(parsedUint).toEqual(obj);
    });

    test('strictly rejects non Buffer/Uint8Array inputs and invalid UTF-8 bytes', () => {
      expect(() => parseSelectiveManifestBytes('string')).toThrow();
      try {
        parseSelectiveManifestBytes('string');
      } catch (err) {
        expect(err.code).toBe('BACKUP_MANIFEST_INVALID_INPUT');
      }

      const invalidUtf8 = Buffer.from([0xff, 0xfe, 0xfd]);
      expect(() => parseSelectiveManifestBytes(invalidUtf8)).toThrow();
      try {
        parseSelectiveManifestBytes(invalidUtf8);
      } catch (err) {
        expect(err.code).toBe('BACKUP_MANIFEST_INVALID_UTF8');
      }
    });

    test('rejects empty or whitespace manifest bytes', () => {
      expect(() => parseSelectiveManifestBytes(Buffer.from(''))).toThrow('Empty manifest JSON');
      expect(() => parseSelectiveManifestBytes(Buffer.from('   \n'))).toThrow('Empty manifest JSON');
    });

    test('rejects duplicate JSON keys including empty string key', () => {
      const dupJson = '{"format": "terrarium-tracker-backup", "format": "other"}';
      expect(() => parseSelectiveManifestBytes(Buffer.from(dupJson))).toThrow('Duplicate JSON key');

      const dupEmptyKey = '{"": 1, "": 2}';
      expect(() => parseSelectiveManifestBytes(Buffer.from(dupEmptyKey))).toThrow('Duplicate JSON key');
      try {
        parseSelectiveManifestBytes(Buffer.from(dupEmptyKey));
      } catch (err) {
        expect(err.code).toBe('BACKUP_MANIFEST_DUPLICATE_KEY');
        expect(err.key).toBe('');
      }
    });

    test('rejects comments and trailing commas', () => {
      const commentJson = '{"format": "terrarium-tracker-backup" /* comment */, "version": 2}';
      expect(() => parseSelectiveManifestBytes(Buffer.from(commentJson))).toThrow('Comments are forbidden');

      const trailingCommaJson = '{"format": "terrarium-tracker-backup", "version": 2,}';
      expect(() => parseSelectiveManifestBytes(Buffer.from(trailingCommaJson))).toThrow('Trailing commas are forbidden');
    });

    test('rejects syntax errors', () => {
      expect(() => parseSelectiveManifestBytes(Buffer.from('{invalid:json}'))).toThrow('Malformed manifest JSON');
    });
  });

  describe('validateSelectiveManifest', () => {
    let validManifest;

    beforeEach(() => {
      validManifest = buildSelectiveManifest(samplePlan, sampleStaged, '2026-10-03T12:00:00.000Z');
    });

    test('accepts valid manifest and returns { valid: true, value }', () => {
      const res = validateSelectiveManifest(validManifest);
      expect(res.valid).toBe(true);
      expect(res.value).toEqual(validManifest);
    });

    test('rejects non-object manifests and unknown top-level keys', () => {
      expect(validateSelectiveManifest(null).valid).toBe(false);
      expect(validateSelectiveManifest('string').valid).toBe(false);
      expect(validateSelectiveManifest([]).valid).toBe(false);

      const bad = { ...validManifest, extra_key: 123 };
      const res = validateSelectiveManifest(bad);
      expect(res.valid).toBe(false);
      expect(res.error).toContain('Unknown top-level manifest key: extra_key');

      const missing = { ...validManifest };
      delete missing.version;
      expect(validateSelectiveManifest(missing).valid).toBe(false);
    });

    test('validates format, version, archive_scope, generated_at, sensor_authority', () => {
      expect(validateSelectiveManifest({ ...validManifest, format: 'wrong' }).valid).toBe(false);
      expect(validateSelectiveManifest({ ...validManifest, version: 1 }).valid).toBe(false);
      expect(validateSelectiveManifest({ ...validManifest, archive_scope: 'full' }).valid).toBe(false);
      expect(validateSelectiveManifest({ ...validManifest, generated_at: 'invalid-date' }).valid).toBe(false);
      expect(validateSelectiveManifest({ ...validManifest, sensor_authority: {} }).valid).toBe(false);
    });

    test('validates selection object structure, unknown keys, and canonical sort orders', () => {
      expect(validateSelectiveManifest({ ...validManifest, selection: 'bad' }).valid).toBe(false);
      expect(validateSelectiveManifest({ ...validManifest, selection: { terrariums: ['desert-01'], categories: ['core'], extra: 1 } }).valid).toBe(false);
      expect(validateSelectiveManifest({ ...validManifest, selection: { terrariums: 'bad', categories: ['core'] } }).valid).toBe(false);
      expect(validateSelectiveManifest({ ...validManifest, selection: { terrariums: [''], categories: ['core'] } }).valid).toBe(false);
      expect(validateSelectiveManifest({ ...validManifest, selection: { terrariums: ['desert-01', 'desert-01'], categories: ['core'] } }).valid).toBe(false);
      // Code-point sort order: 'z' < 'a' is false
      expect(validateSelectiveManifest({ ...validManifest, selection: { terrariums: ['z-enclosure', 'a-enclosure'], categories: ['core'] } }).valid).toBe(false);

      expect(validateSelectiveManifest({ ...validManifest, selection: { terrariums: ['desert-01'], categories: 'core' } }).valid).toBe(false);
      expect(validateSelectiveManifest({ ...validManifest, selection: { terrariums: ['desert-01'], categories: ['unknown_cat'] } }).valid).toBe(false);
      expect(validateSelectiveManifest({ ...validManifest, selection: { terrariums: ['desert-01'], categories: ['core', 'core'] } }).valid).toBe(false);
      expect(validateSelectiveManifest({ ...validManifest, selection: { terrariums: ['desert-01'], categories: ['sensor_authority', 'core'] } }).valid).toBe(false);
      expect(validateSelectiveManifest({ ...validManifest, selection: { terrariums: ['desert-01'], categories: ['observations'] } }).valid).toBe(false); // missing mandatory core

      // Categories not in canonical CATEGORY_IDS order
      expect(validateSelectiveManifest({ ...validManifest, selection: { terrariums: ['desert-01'], categories: ['observations', 'core'] } }).valid).toBe(false);
    });

    test('validates terrariums entries and preserves documented extra metadata', () => {
      expect(validateSelectiveManifest({ ...validManifest, terrariums: 'bad' }).valid).toBe(false);
      expect(validateSelectiveManifest({ ...validManifest, terrariums: [null] }).valid).toBe(false);
      expect(validateSelectiveManifest({ ...validManifest, terrariums: [{ id: '' }] }).valid).toBe(false);
      expect(validateSelectiveManifest({ ...validManifest, terrariums: [{ id: 'd1', name: 123 }] }).valid).toBe(false);
      expect(validateSelectiveManifest({ ...validManifest, terrariums: [{ id: 'd1', name: 'D1', role: 'animal' }] }).valid).toBe(false);
      expect(validateSelectiveManifest({ ...validManifest, terrariums: [{ id: 'd1', name: 'D1', has_camera: true, has_sensors: true, role: 123 }] }).valid).toBe(false);

      // Duplicate terrarium entry
      const dupTerrariums = [
        { id: 'desert-01', name: 'D1', has_camera: true, has_sensors: true, role: 'animal' },
        { id: 'desert-01', name: 'D1', has_camera: true, has_sensors: true, role: 'animal' }
      ];
      expect(validateSelectiveManifest({ ...validManifest, terrariums: dupTerrariums }).valid).toBe(false);

      // Terrariums entry does not match selection
      const mismatch = [{ id: 'other-99', name: 'Other', has_camera: true, has_sensors: true, role: 'animal' }];
      expect(validateSelectiveManifest({ ...validManifest, terrariums: mismatch }).valid).toBe(false);
    });

    test('validates default_terrarium', () => {
      expect(validateSelectiveManifest({ ...validManifest, default_terrarium: 'unselected-99' }).valid).toBe(false);
      expect(validateSelectiveManifest({ ...validManifest, default_terrarium: 123 }).valid).toBe(false);
      expect(validateSelectiveManifest({ ...validManifest, default_terrarium: null }).valid).toBe(true);
    });

    test('validates categories entries, unknown keys, and order', () => {
      expect(validateSelectiveManifest({ ...validManifest, categories: 'bad' }).valid).toBe(false);
      expect(validateSelectiveManifest({ ...validManifest, categories: [null] }).valid).toBe(false);

      const badCatObj = validManifest.categories.map((c, i) => i === 0 ? null : c);
      expect(validateSelectiveManifest({ ...validManifest, categories: badCatObj }).valid).toBe(false);

      const badCatExtra = validManifest.categories.map(c => c.id === 'core' ? { ...c, extra: 1 } : c);
      expect(validateSelectiveManifest({ ...validManifest, categories: badCatExtra }).valid).toBe(false);

      const badCatStatus = validManifest.categories.map(c => c.id === 'core' ? { ...c, status: 'bad-status' } : c);
      expect(validateSelectiveManifest({ ...validManifest, categories: badCatStatus }).valid).toBe(false);

      // Not following declared order
      const wrongOrder = [...validManifest.categories].reverse();
      expect(validateSelectiveManifest({ ...validManifest, categories: wrongOrder }).valid).toBe(false);

      // sensor_authority must be unavailable
      const badSensorAuth = validManifest.categories.map(c => c.id === 'sensor_authority' ? { id: c.id, status: 'included' } : c);
      expect(validateSelectiveManifest({ ...validManifest, categories: badSensorAuth }).valid).toBe(false);

      // Included but not in selection
      const badIncluded = validManifest.categories.map(c => c.id === 'reports' ? { id: c.id, status: 'included' } : c);
      expect(validateSelectiveManifest({ ...validManifest, categories: badIncluded }).valid).toBe(false);

      // Excluded but in selection
      const badExcluded = validManifest.categories.map(c => c.id === 'observations' ? { id: c.id, status: 'excluded', reason: 'test' } : c);
      expect(validateSelectiveManifest({ ...validManifest, categories: badExcluded }).valid).toBe(false);

      // Excluded missing reason
      const noReason = validManifest.categories.map(c => c.id === 'reports' ? { id: c.id, status: 'excluded' } : c);
      expect(validateSelectiveManifest({ ...validManifest, categories: noReason }).valid).toBe(false);

      // Unavailable cannot masquerade as core or another category
      const badUnavailableCat = validManifest.categories.map(c =>
        c.id === 'reports' ? { id: c.id, status: 'unavailable' } : c
      );
      expect(validateSelectiveManifest({ ...validManifest, categories: badUnavailableCat }).valid).toBe(false);

      // Missing entries
      expect(validateSelectiveManifest({ ...validManifest, categories: validManifest.categories.slice(0, 3) }).valid).toBe(false);
    });

    test('validates exclusions, excluded_roots, exclusions_summary, omissions and their unknown keys', () => {
      expect(validateSelectiveManifest({ ...validManifest, exclusions: 'bad' }).valid).toBe(false);
      expect(validateSelectiveManifest({ ...validManifest, exclusions: [123] }).valid).toBe(false);

      expect(validateSelectiveManifest({ ...validManifest, excluded_roots: 'bad' }).valid).toBe(false);
      expect(validateSelectiveManifest({ ...validManifest, excluded_roots: [null] }).valid).toBe(false);
      expect(validateSelectiveManifest({ ...validManifest, excluded_roots: [{ root: 'test/', reason: 'r', extra: 1 }] }).valid).toBe(false);
      expect(validateSelectiveManifest({ ...validManifest, excluded_roots: [{ root: 123, reason: 'r' }] }).valid).toBe(false);

      // Privacy breach: itemizing unselected registered terrarium in excluded_roots
      const leakRoots = [{ root: 'rainforest-02/', reason: 'terrarium-not-selected' }];
      expect(validateSelectiveManifest({ ...validManifest, excluded_roots: leakRoots }).valid).toBe(false);

      expect(validateSelectiveManifest({ ...validManifest, exclusions_summary: 'bad' }).valid).toBe(false);
      expect(validateSelectiveManifest({ ...validManifest, exclusions_summary: [null] }).valid).toBe(false);
      expect(validateSelectiveManifest({ ...validManifest, exclusions_summary: [{ reason: 'test', count: 1, extra: 1 }] }).valid).toBe(false);
      expect(validateSelectiveManifest({ ...validManifest, exclusions_summary: [{ reason: 'test', count: 0 }] }).valid).toBe(false);

      expect(validateSelectiveManifest({ ...validManifest, omissions: 'bad' }).valid).toBe(false);
      expect(validateSelectiveManifest({ ...validManifest, omissions: [null] }).valid).toBe(false);
      expect(validateSelectiveManifest({ ...validManifest, omissions: [{ category: 'core', reason: 'r', extra: 1 }] }).valid).toBe(false);
      expect(validateSelectiveManifest({ ...validManifest, omissions: [{ category: 123, reason: 'r' }] }).valid).toBe(false);
      expect(validateSelectiveManifest({ ...validManifest, omissions: [{ category: 'core', reason: 'r', terrarium_id: 123 }] }).valid).toBe(false);
    });

    test('validates files against real classifyNotesPath and rejects mislabeled categories/auth files', () => {
      // Daily observation mislabeled as core
      const mislabeledObs = validManifest.files.map(f =>
        f.path.includes('observations') ? { ...f, category: 'core', transform: 'verbatim' } : f
      );
      expect(validateSelectiveManifest({ ...validManifest, files: mislabeledObs }).valid).toBe(false);

      // Auth protected file included in manifest
      const authFileInManifest = [
        ...validManifest.files,
        { path: 'notes/setup-token.txt', category: 'core', terrarium_id: null, size: 50, sha256: 'a'.repeat(64), transform: 'verbatim' }
      ];
      expect(validateSelectiveManifest({ ...validManifest, files: authFileInManifest }).valid).toBe(false);

      // Operational payload in manifest
      const opFileInManifest = [
        ...validManifest.files,
        { path: 'notes/scripts/run.py', category: 'core', terrarium_id: null, size: 50, sha256: 'a'.repeat(64), transform: 'verbatim' }
      ];
      expect(validateSelectiveManifest({ ...validManifest, files: opFileInManifest }).valid).toBe(false);

      // Derived keeper report file in manifest
      const derivedReportInManifest = [
        ...validManifest.files,
        { path: 'notes/desert-01/.keeper-reports/latest.json', category: 'core', terrarium_id: 'desert-01', size: 50, sha256: 'b'.repeat(64), transform: 'verbatim' }
      ];
      expect(validateSelectiveManifest({ ...validManifest, files: derivedReportInManifest }).valid).toBe(false);

      // Control without derived report file is valid
      expect(validateSelectiveManifest(validManifest).valid).toBe(true);

      // Class unclassified on known baseline file
      const mislabeledClass = validManifest.files.map(f =>
        f.path.includes('enclosure_baseline.json') ? { ...f, class: 'unclassified' } : f
      );
      expect(validateSelectiveManifest({ ...validManifest, files: mislabeledClass }).valid).toBe(false);

      // Class unclassified omitted on unclassified file
      const missingClass = validManifest.files.map(f =>
        f.path.includes('custom.txt') ? { ...f, class: undefined } : f
      );
      expect(validateSelectiveManifest({ ...validManifest, files: missingClass }).valid).toBe(false);
    });

    test('validates file unknown keys, transforms, and quotas including manifest entry size', () => {
      expect(validateSelectiveManifest({ ...validManifest, files: 'bad' }).valid).toBe(false);
      expect(validateSelectiveManifest({ ...validManifest, files: [null] }).valid).toBe(false);

      // Unknown file key
      const unknownFileKey = [{ ...validManifest.files[0], unexpected_key: true }];
      expect(validateSelectiveManifest({ ...validManifest, files: unknownFileKey }).valid).toBe(false);

      // Invalid path
      expect(validateSelectiveManifest({ ...validManifest, files: [{ ...validManifest.files[0], path: 'invalid/path' }] }).valid).toBe(false);

      // Duplicate path
      expect(validateSelectiveManifest({ ...validManifest, files: [validManifest.files[0], validManifest.files[0]] }).valid).toBe(false);

      // Global terrariums.json non-null terrarium_id
      expect(validateSelectiveManifest({ ...validManifest, files: [{ ...validManifest.files[0], terrarium_id: 'desert-01' }] }).valid).toBe(false);

      // Root file non-null terrarium_id
      expect(validateSelectiveManifest({
        ...validManifest,
        files: [{ path: 'notes/icon.png', category: 'core', terrarium_id: 'desert-01', size: 10, sha256: 'a'.repeat(64), transform: 'verbatim' }]
      }).valid).toBe(false);

      // File with terrarium_id mismatch
      expect(validateSelectiveManifest({ ...validManifest, files: [{ ...validManifest.files[1], terrarium_id: 'other-enclosure' }] }).valid).toBe(false);

      // File size validation and per-file quota
      expect(validateSelectiveManifest({ ...validManifest, files: [{ ...validManifest.files[0], size: -1 }] }).valid).toBe(false);
      expect(validateSelectiveManifest({ ...validManifest, files: [{ ...validManifest.files[0], size: 55 * 1024 * 1024 }] }).valid).toBe(false); // > 50 MiB

      // sha256 validation
      expect(validateSelectiveManifest({ ...validManifest, files: [{ ...validManifest.files[0], sha256: 'BAD' }] }).valid).toBe(false);

      // Transform validation
      expect(validateSelectiveManifest({ ...validManifest, files: [{ ...validManifest.files[0], transform: 'bad-transform' }] }).valid).toBe(false);

      // candidate-filter-v2: source_size < size, bad path, derived_from present, unknown keys in candidate_filter
      const badCandSize = [{ ...validManifest.files[2], source_size: 100, size: 500 }];
      expect(validateSelectiveManifest({ ...validManifest, files: badCandSize }).valid).toBe(false);

      const badCandSizeNeg = [{ ...validManifest.files[2], source_size: -1 }];
      expect(validateSelectiveManifest({ ...validManifest, files: badCandSizeNeg }).valid).toBe(false);

      const badCandSha = [{ ...validManifest.files[2], source_sha256: 'not-hex' }];
      expect(validateSelectiveManifest({ ...validManifest, files: badCandSha }).valid).toBe(false);

      const badCandFilterObj = [{ ...validManifest.files[2], candidate_filter: 'not-object' }];
      expect(validateSelectiveManifest({ ...validManifest, files: badCandFilterObj }).valid).toBe(false);

      const badCandDroppedNeg = [{
        ...validManifest.files[2],
        candidate_filter: { dropped_rows: -1, unclassified: { oversize: 0, invalid_utf8: 0, unparseable: 0 } }
      }];
      expect(validateSelectiveManifest({ ...validManifest, files: badCandDroppedNeg }).valid).toBe(false);

      const badCandUncObj = [{
        ...validManifest.files[2],
        candidate_filter: { dropped_rows: 0, unclassified: 'not-object' }
      }];
      expect(validateSelectiveManifest({ ...validManifest, files: badCandUncObj }).valid).toBe(false);

      const badCandUncNeg = [{
        ...validManifest.files[2],
        candidate_filter: { dropped_rows: 0, unclassified: { oversize: -1, invalid_utf8: 0, unparseable: 0 } }
      }];
      expect(validateSelectiveManifest({ ...validManifest, files: badCandUncNeg }).valid).toBe(false);

      const badCandFilterKeys = [{
        ...validManifest.files[2],
        candidate_filter: { dropped_rows: 1, unclassified: { oversize: 0, invalid_utf8: 0, unparseable: 0 }, extra: 1 }
      }];
      expect(validateSelectiveManifest({ ...validManifest, files: badCandFilterKeys }).valid).toBe(false);

      const badCandUncKeys = [{
        ...validManifest.files[2],
        candidate_filter: { dropped_rows: 1, unclassified: { oversize: 0, invalid_utf8: 0, unparseable: 0, extra: 1 } }
      }];
      expect(validateSelectiveManifest({ ...validManifest, files: badCandUncKeys }).valid).toBe(false);

      const badCandDerived = [{ ...validManifest.files[2], derived_from: 'registry' }];
      expect(validateSelectiveManifest({ ...validManifest, files: badCandDerived }).valid).toBe(false);

      // candidate-filter-v2 on non-daily observation path
      const badCandNonDaily = [{
        ...validManifest.files[1],
        transform: 'candidate-filter-v2',
        source_size: 1024,
        source_sha256: 'a'.repeat(64),
        candidate_filter: { dropped_rows: 0, unclassified: { oversize: 0, invalid_utf8: 0, unparseable: 0 } }
      }];
      expect(validateSelectiveManifest({ ...validManifest, files: badCandNonDaily }).valid).toBe(false);

      // registry-subset-v2: source_size, source_sha256, candidate_filter present, bad derived_from, bad path
      const badRegSubset = [{ ...validManifest.files[0], source_size: 500 }];
      expect(validateSelectiveManifest({ ...validManifest, files: badRegSubset }).valid).toBe(false);

      const badRegSha = [{ ...validManifest.files[0], source_sha256: 'a'.repeat(64) }];
      expect(validateSelectiveManifest({ ...validManifest, files: badRegSha }).valid).toBe(false);

      const badRegCand = [{ ...validManifest.files[0], candidate_filter: {} }];
      expect(validateSelectiveManifest({ ...validManifest, files: badRegCand }).valid).toBe(false);

      const badRegDerived = [{ ...validManifest.files[0], derived_from: 'other' }];
      expect(validateSelectiveManifest({ ...validManifest, files: badRegDerived }).valid).toBe(false);

      const badRegPath = [{
        ...validManifest.files[1],
        transform: 'registry-subset-v2',
        derived_from: 'registry'
      }];
      expect(validateSelectiveManifest({ ...validManifest, files: badRegPath }).valid).toBe(false);

      // verbatim: source_size, source_sha256, candidate_filter, derived_from present
      const badVerbatim = [{ ...validManifest.files[1], source_size: 500 }];
      expect(validateSelectiveManifest({ ...validManifest, files: badVerbatim }).valid).toBe(false);

      const badVerbatimSha = [{ ...validManifest.files[1], source_sha256: 'a'.repeat(64) }];
      expect(validateSelectiveManifest({ ...validManifest, files: badVerbatimSha }).valid).toBe(false);

      const badVerbatimCand = [{ ...validManifest.files[1], candidate_filter: {} }];
      expect(validateSelectiveManifest({ ...validManifest, files: badVerbatimCand }).valid).toBe(false);

      const badVerbatimDerived = [{ ...validManifest.files[1], derived_from: 'registry' }];
      expect(validateSelectiveManifest({ ...validManifest, files: badVerbatimDerived }).valid).toBe(false);

      // Class unclassified check
      const badClass = [{ ...validManifest.files[3], class: 'other_class' }];
      expect(validateSelectiveManifest({ ...validManifest, files: badClass }).valid).toBe(false);

      // Files count exceeds quota
      const tooManyFiles = Array.from({ length: 5000 }, (_, i) => ({
        path: `notes/desert-01/file-${i}.txt`,
        category: 'core',
        terrarium_id: 'desert-01',
        size: 1,
        sha256: 'a'.repeat(64),
        transform: 'verbatim'
      }));
      expect(validateSelectiveManifest({ ...validManifest, files: tooManyFiles }).valid).toBe(false);

      // Unselected category on file
      const unselectedCatFile = [{
        path: 'notes/desert-01/photos/photo.jpg',
        category: 'uploads', // uploads not in selection.categories
        terrarium_id: 'desert-01',
        size: 100,
        sha256: 'a'.repeat(64),
        transform: 'verbatim'
      }];
      expect(validateSelectiveManifest({ ...validManifest, files: unselectedCatFile }).valid).toBe(false);

      // Quota: manifest entry size > 50 MiB
      expect(validateSelectiveManifest(validManifest, null, 51 * 1024 * 1024).valid).toBe(false);

      // Quota: total uncompressed bytes > 512 MiB (registry + files 506 MiB + manifest 10 MiB).
      // The required registry entry is included so this fixture still reaches (and proves) the
      // total-quota invariant instead of being short-circuited by the registry-closure check.
      const nearLimitFiles = [
        { path: 'notes/terrariums.json', category: 'core', terrarium_id: null, size: 10, sha256: 'a'.repeat(64), transform: 'verbatim' },
        ...Array.from({ length: 11 }, (_, i) => ({
          path: `notes/desert-01/large-${i}.bin`,
          category: 'core',
          class: 'unclassified',
          terrarium_id: 'desert-01',
          size: 46 * 1024 * 1024,
          sha256: 'a'.repeat(64),
          transform: 'verbatim'
        }))
      ];
      // Missing notes/terrariums.json registry entry
      const noRegistryFiles = validManifest.files.filter(f => f.path !== 'notes/terrariums.json');
      const noRegRes = validateSelectiveManifest({ ...validManifest, files: noRegistryFiles });
      expect(noRegRes.valid).toBe(false);
      expect(noRegRes.error).toContain('missing the required notes/terrariums.json');

      const totalQuota = validateSelectiveManifest({ ...validManifest, files: nearLimitFiles }, null, 10 * 1024 * 1024);
      expect(totalQuota.valid).toBe(false);
      expect(totalQuota.error).toContain('exceeds quota');
    });

    test('validates archive entryNames closure and rejects directory aliases', () => {
      const validEntries = [
        'backup-manifest.json',
        'notes/terrariums.json',
        'notes/desert-01/enclosure_baseline.json',
        'notes/desert-01/observations/2026-10-01-observations.jsonl',
        'notes/desert-01/custom.txt'
      ];
      expect(validateSelectiveManifest(validManifest, validEntries).valid).toBe(true);

      // Directory alias (ends with /)
      expect(validateSelectiveManifest(validManifest, [...validEntries, 'notes/desert-01/']).valid).toBe(false);

      // Non-array entryNames
      expect(validateSelectiveManifest(validManifest, 'bad').valid).toBe(false);

      // Duplicate entries
      expect(validateSelectiveManifest(validManifest, ['backup-manifest.json', 'backup-manifest.json']).valid).toBe(false);

      // Missing backup-manifest.json
      expect(validateSelectiveManifest(validManifest, validEntries.slice(1)).valid).toBe(false);

      // Manifested file missing from archive
      expect(validateSelectiveManifest(validManifest, ['backup-manifest.json', 'notes/terrariums.json']).valid).toBe(false);

      // Archive has unmanifested entry
      expect(validateSelectiveManifest(validManifest, [...validEntries, 'notes/unmanifested.txt']).valid).toBe(false);

      // Total archive entry count exceeds quota
      const tooManyEntries = Array.from({ length: 5001 }, (_, i) => `notes/entry-${i}.txt`);
      expect(validateSelectiveManifest(validManifest, tooManyEntries).valid).toBe(false);
    });

    test('validates sensor_authority when sensorAuthorityArchiveEnabled is true', () => {
      const authContext = {
        source_fingerprint: sha256('synthetic snapshot'),
        snapshot_time: '2030-01-01T00:00:00.000Z',
        export_operation_id: '00000000-0000-4000-8000-000000000090',
        app_version: '1.2.3',
        terrariums: ['desert-01'],
        physical_counts: Object.fromEntries(TABLES.map(table => [table, 0])),
        unresolved: 0
      };

      const zeroTables = TABLES.map(source => ({
        source,
        dla_table: DESCRIPTORS[source].dlaTable,
        root: hashTable(source, []),
        rows: 0,
        chunks: []
      }));

      const validAuthoritySubdoc = {
        format: 'gaia-sensor-authority-logical',
        version: 1,
        context: authContext,
        tables: zeroTables,
        companion: { path: COMPANION_PATH, sha256: sha256('companion-bytes') },
        digest_classes: [...CLASSES],
        dla_root: hashOverallRoot(zeroTables.map(t => ({
          tableName: t.source,
          rowCount: t.rows,
          tableRoot: t.root
        })))
      };

      const manifestWithAuth = {
        ...validManifest,
        selection: {
          terrariums: ['desert-01'],
          categories: ['core', 'observations', 'sensor_authority']
        },
        categories: validManifest.categories.map(c =>
          c.id === 'sensor_authority' ? { id: c.id, status: 'included' } : c
        ),
        sensor_authority: validAuthoritySubdoc
      };

      const options = { sensorAuthorityArchiveEnabled: true };

      // 1. Happy path validation
      const validRes = validateSelectiveManifest(manifestWithAuth, null, null, options);
      expect(validRes.valid).toBe(true);

      // 2. Archive entries closure happy path
      const validEntriesWithAuth = [
        'backup-manifest.json',
        'notes/terrariums.json',
        'notes/desert-01/enclosure_baseline.json',
        'notes/desert-01/observations/2026-10-01-observations.jsonl',
        'notes/desert-01/custom.txt',
        'sensor-authority/manifest.json',
        'sensor-authority/companion-v2.json'
      ];
      expect(validateSelectiveManifest(manifestWithAuth, validEntriesWithAuth, null, options).valid).toBe(true);

      // 3. Manifest envelope rejects non-object sensor_authority
      expect(validateSelectiveManifest({ ...manifestWithAuth, sensor_authority: 'not-object' }, null, null, options).valid).toBe(false);
      expect(validateSelectiveManifest({ ...manifestWithAuth, sensor_authority: [] }, null, null, options).valid).toBe(false);

      // 4. Selection category requires all registered terrariums
      const twoTerrariumsManifest = {
        ...manifestWithAuth,
        terrariums: [
          { id: 'desert-01', name: 'Desert Vivarium', has_camera: true, has_sensors: true, role: 'animal' },
          { id: 'rainforest-02', name: 'Rainforest', has_camera: true, has_sensors: true, role: 'animal' }
        ],
        selection: {
          terrariums: ['desert-01'], // subset!
          categories: ['core', 'sensor_authority']
        }
      };
      const subsetRes = validateSelectiveManifest(twoTerrariumsManifest, null, null, options);
      expect(subsetRes.valid).toBe(false);
      expect(subsetRes.error).toContain('requires all registered terrariums to be selected');

      // 5. Selection category requires core
      const noCoreSelection = {
        ...manifestWithAuth,
        selection: {
          terrariums: ['desert-01'],
          categories: ['sensor_authority'] // missing core
        }
      };
      const noCoreRes = validateSelectiveManifest(noCoreSelection, null, null, options);
      expect(noCoreRes.valid).toBe(false);

      // 6. Categories status: included but not in selection.categories
      const catIncludedNotSelected = {
        ...validManifest, // selection has no sensor_authority
        categories: validManifest.categories.map(c =>
          c.id === 'sensor_authority' ? { id: c.id, status: 'included' } : c
        )
      };
      expect(validateSelectiveManifest(catIncludedNotSelected, null, null, options).valid).toBe(false);

      // 7. Categories status: excluded but in selection.categories
      const catExcludedInSelection = {
        ...manifestWithAuth,
        categories: manifestWithAuth.categories.map(c =>
          c.id === 'sensor_authority' ? { id: c.id, status: 'excluded', reason: 'unselected' } : c
        )
      };
      expect(validateSelectiveManifest(catExcludedInSelection, null, null, options).valid).toBe(false);

      // 8. Categories status: excluded missing reason
      const catExcludedNoReason = {
        ...validManifest,
        categories: validManifest.categories.map(c =>
          c.id === 'sensor_authority' ? { id: c.id, status: 'excluded' } : c
        )
      };
      expect(validateSelectiveManifest(catExcludedNoReason, null, null, options).valid).toBe(false);

      // 9. Categories status: unavailable but in selection.categories
      const catUnavailableInSelection = {
        ...manifestWithAuth,
        categories: manifestWithAuth.categories.map(c =>
          c.id === 'sensor_authority' ? { id: c.id, status: 'unavailable', reason: 'not available' } : c
        )
      };
      expect(validateSelectiveManifest(catUnavailableInSelection, null, null, options).valid).toBe(false);

      // 10. Categories status: unavailable missing reason
      const catUnavailableNoReason = {
        ...validManifest,
        categories: validManifest.categories.map(c =>
          c.id === 'sensor_authority' ? { id: c.id, status: 'unavailable' } : c
        )
      };
      expect(validateSelectiveManifest(catUnavailableNoReason, null, null, options).valid).toBe(false);

      // 11. Categories status: invalid status string
      const catInvalidStatus = {
        ...validManifest,
        categories: validManifest.categories.map(c =>
          c.id === 'sensor_authority' ? { id: c.id, status: 'pending' } : c
        )
      };
      expect(validateSelectiveManifest(catInvalidStatus, null, null, options).valid).toBe(false);

      // 12. Categories status: sensor_authority excluded with reason when not in selection
      const catExcludedOk = {
        ...validManifest,
        categories: validManifest.categories.map(c =>
          c.id === 'sensor_authority' ? { id: c.id, status: 'excluded', reason: 'not-selected' } : c
        )
      };
      expect(validateSelectiveManifest(catExcludedOk, null, null, options).valid).toBe(true);

      // 13. Subdocument missing when category included
      const missingSubdoc = {
        ...manifestWithAuth,
        sensor_authority: null
      };
      expect(validateSelectiveManifest(missingSubdoc, null, null, options).valid).toBe(false);

      // 14. Subdocument present when category not included
      const extraSubdoc = {
        ...validManifest,
        sensor_authority: validAuthoritySubdoc
      };
      expect(validateSelectiveManifest(extraSubdoc, null, null, options).valid).toBe(false);

      // 15. Subdocument present but category status not included
      const subdocCategoryNotIncluded = {
        ...manifestWithAuth,
        categories: manifestWithAuth.categories.map(c =>
          c.id === 'sensor_authority' ? { id: c.id, status: 'excluded', reason: 'test' } : c
        )
      };
      expect(validateSelectiveManifest(subdocCategoryNotIncluded, null, null, options).valid).toBe(false);

      // 16. Context terrariums mismatch selection
      const contextMismatch = {
        ...manifestWithAuth,
        sensor_authority: {
          ...validAuthoritySubdoc,
          context: { ...authContext, terrariums: ['different-terrarium'] }
        }
      };
      expect(validateSelectiveManifest(contextMismatch, null, null, options).valid).toBe(false);

      const contextNotArray = {
        ...manifestWithAuth,
        sensor_authority: {
          ...validAuthoritySubdoc,
          context: { ...authContext, terrariums: 'desert-01' }
        }
      };
      expect(validateSelectiveManifest(contextNotArray, null, null, options).valid).toBe(false);

      // 17. validateDlaManifest throws on invalid subdocument
      const invalidDlaSubdoc = {
        ...manifestWithAuth,
        sensor_authority: {
          ...validAuthoritySubdoc,
          version: 99
        }
      };
      expect(validateSelectiveManifest(invalidDlaSubdoc, null, null, options).valid).toBe(false);

      // 18. Archive closure with authority: missing manifested authority entry
      const missingAuthorityEntry = validEntriesWithAuth.filter(e => e !== 'sensor-authority/manifest.json');
      const missingAuthRes = validateSelectiveManifest(manifestWithAuth, missingAuthorityEntry, null, options);
      expect(missingAuthRes.valid).toBe(false);
      expect(missingAuthRes.error).toContain('Manifested sensor_authority entry missing from archive entries');

      // 19. Archive closure with authority: unmanifested entry under sensor-authority/
      expect(validateSelectiveManifest(manifestWithAuth, [
        ...validEntriesWithAuth,
        'sensor-authority/unmanifested.bin'
      ], null, options).valid).toBe(false);

      // 20. Total bytes with authority exceeding quota
      const nearLimitFiles = [
        { path: 'notes/terrariums.json', category: 'core', terrarium_id: null, size: 10, sha256: 'a'.repeat(64), transform: 'verbatim' },
        ...Array.from({ length: 11 }, (_, i) => ({
          path: `notes/desert-01/large-${i}.bin`,
          category: 'core',
          class: 'unclassified',
          terrarium_id: 'desert-01',
          size: 46 * 1024 * 1024,
          sha256: 'a'.repeat(64),
          transform: 'verbatim'
        }))
      ];
      expect(validateSelectiveManifest({ ...manifestWithAuth, files: nearLimitFiles }, null, 10 * 1024 * 1024, options).valid).toBe(false);

      // 21. getAuthorityManifestInventory helper with chunks and null input
      const emptyInventory = getAuthorityManifestInventory(null);
      expect(emptyInventory.paths.size).toBe(0);
      expect(emptyInventory.bytes).toBe(0);

      const subdocWithChunks = {
        ...validAuthoritySubdoc,
        tables: validAuthoritySubdoc.tables.map(t =>
          t.source === 'sensor_events' ? {
            ...t,
            rows: 1,
            chunks: [{ path: 'sensor-authority/sensor_events/0001.ndjson', size: 123, sha256: 'a'.repeat(64) }]
          } : t
        )
      };
      const chunkInventory = getAuthorityManifestInventory(subdocWithChunks);
      expect(chunkInventory.paths.has('sensor-authority/sensor_events/0001.ndjson')).toBe(true);
      expect(chunkInventory.bytes).toBeGreaterThan(123);

      const minimalAuthority = {
        tables: [{ chunks: [null, {}] }]
      };
      const minInventory = getAuthorityManifestInventory(minimalAuthority);
      expect(minInventory.paths.size).toBe(1); // sensor-authority/manifest.json
    });
  });
});
