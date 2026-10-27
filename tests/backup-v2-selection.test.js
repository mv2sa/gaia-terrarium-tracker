'use strict';

const {
  TERRARIUM_ID_REGEX,
  parseSelectionRequest,
  buildSelectionPlan
} = require('../lib/backup-v2-selection');

describe('backup-v2-selection', () => {
  const sampleRegistry = {
    default_terrarium: 'desert-01',
    terrariums: [
      { id: 'desert-01', name: 'Desert Vivarium', has_camera: true, has_sensors: true, role: 'animal', custom_meta: 'keeper-1' },
      { id: 'rainforest-02', name: 'Rainforest Habitat', has_camera: false, has_sensors: false, role: 'animal' },
      { id: 'room-ref', name: 'Room Reference', has_camera: false, has_sensors: true, role: 'reference' }
    ]
  };

  describe('TERRARIUM_ID_REGEX', () => {
    test('validates terrarium IDs', () => {
      expect(TERRARIUM_ID_REGEX.test('desert-01')).toBe(true);
      expect(TERRARIUM_ID_REGEX.test('Alpha_1')).toBe(true);
      expect(TERRARIUM_ID_REGEX.test('bad/id')).toBe(false);
      expect(TERRARIUM_ID_REGEX.test('bad.id')).toBe(false);
      expect(TERRARIUM_ID_REGEX.test('')).toBe(false);
    });
  });

  describe('parseSelectionRequest', () => {
    test('empty plain object, null, or undefined resolve the same full V2 selection', () => {
      const full = { ok: true, selection: { terrariums: ['desert-01', 'rainforest-02', 'room-ref'], categories: ['core', 'observations', 'reports', 'uploads', 'sensor_cache'] } };
      expect(parseSelectionRequest(undefined, sampleRegistry)).toEqual(full);
      expect(parseSelectionRequest(null, sampleRegistry)).toEqual(full);
      expect(parseSelectionRequest({}, sampleRegistry)).toEqual(full);
    });

    test('strictly rejects primitives (false, 0, empty string) and arrays', () => {
      expect(parseSelectionRequest(false, sampleRegistry)).toEqual({ ok: false, code: 'BACKUP_SELECTION_INVALID_BODY' });
      expect(parseSelectionRequest(0, sampleRegistry)).toEqual({ ok: false, code: 'BACKUP_SELECTION_INVALID_BODY' });
      expect(parseSelectionRequest('', sampleRegistry)).toEqual({ ok: false, code: 'BACKUP_SELECTION_INVALID_BODY' });
      expect(parseSelectionRequest(123, sampleRegistry)).toEqual({ ok: false, code: 'BACKUP_SELECTION_INVALID_BODY' });
      expect(parseSelectionRequest([], sampleRegistry)).toEqual({ ok: false, code: 'BACKUP_SELECTION_INVALID_BODY' });
    });

    test('rejects unknown top-level fields', () => {
      expect(parseSelectionRequest({ format_version: 2, unknown_field: true }, sampleRegistry)).toEqual({
        ok: false,
        code: 'BACKUP_SELECTION_UNKNOWN_FIELD'
      });
    });

    test('validates format_version', () => {
      expect(parseSelectionRequest({ terrariums: ['desert-01'] }, sampleRegistry)).toEqual({
        ok: false,
        code: 'BACKUP_SELECTION_VERSION_REQUIRED'
      });
      expect(parseSelectionRequest({ format_version: 1 }, sampleRegistry)).toEqual({
        ok: false,
        code: 'BACKUP_SELECTION_VERSION_UNSUPPORTED'
      });
      expect(parseSelectionRequest({ format_version: 3 }, sampleRegistry)).toEqual({
        ok: false,
        code: 'BACKUP_SELECTION_VERSION_UNSUPPORTED'
      });
    });

    test('rejects explicit v2 request when registry has no terrariums or invalid IDs', () => {
      expect(parseSelectionRequest({ format_version: 2 }, {})).toEqual({
        ok: false,
        code: 'BACKUP_SELECTION_EMPTY_REGISTRY'
      });
      expect(parseSelectionRequest({ format_version: 2 }, { terrariums: [] })).toEqual({
        ok: false,
        code: 'BACKUP_SELECTION_EMPTY_REGISTRY'
      });
      expect(parseSelectionRequest({ format_version: 2 }, { terrariums: [{ id: 'bad/id' }] })).toEqual({
        ok: false,
        code: 'BACKUP_SELECTION_MALFORMED_TERRARIUM_ID'
      });
      expect(parseSelectionRequest({ format_version: 2 }, { terrariums: [{ id: 'd1' }, { id: 'd1' }] })).toEqual({
        ok: false,
        code: 'BACKUP_SELECTION_DUPLICATE_REGISTRY_TERRARIUM'
      });
    });

    test('format_version 2 alone selects all registered terrariums and all available categories', () => {
      const res = parseSelectionRequest({ format_version: 2 }, sampleRegistry);
      expect(res.ok).toBe(true);
      expect(res.selection.terrariums).toEqual(['desert-01', 'rainforest-02', 'room-ref']);
      expect(res.selection.categories).toEqual(['core', 'observations', 'reports', 'uploads', 'sensor_cache']);
    });

    test('canonical code-point sort consistency without localeCompare', () => {
      const mixedRegistry = {
        terrariums: [
          { id: 'alpha-1' },
          { id: 'Alpha_1' },
          { id: 'a' },
          { id: 'A' }
        ]
      };
      const res = parseSelectionRequest({ format_version: 2 }, mixedRegistry);
      expect(res.ok).toBe(true);
      // UTF-16 code units: 'A' (65) < 'Alpha_1' (65,108) < 'a' (97) < 'alpha-1' (97,108)
      expect(res.selection.terrariums).toEqual(['A', 'Alpha_1', 'a', 'alpha-1']);
    });

    test('validates terrariums parameter', () => {
      expect(parseSelectionRequest({ format_version: 2, terrariums: 'desert-01' }, sampleRegistry)).toEqual({
        ok: false,
        code: 'BACKUP_SELECTION_INVALID_TERRARIUMS'
      });
      expect(parseSelectionRequest({ format_version: 2, terrariums: [] }, sampleRegistry)).toEqual({
        ok: false,
        code: 'BACKUP_SELECTION_EMPTY_TERRARIUMS'
      });
      expect(parseSelectionRequest({ format_version: 2, terrariums: [123] }, sampleRegistry)).toEqual({
        ok: false,
        code: 'BACKUP_SELECTION_MALFORMED_TERRARIUM_ID'
      });
      expect(parseSelectionRequest({ format_version: 2, terrariums: ['bad.id'] }, sampleRegistry)).toEqual({
        ok: false,
        code: 'BACKUP_SELECTION_MALFORMED_TERRARIUM_ID'
      });
      expect(parseSelectionRequest({ format_version: 2, terrariums: ['desert-01', 'desert-01'] }, sampleRegistry)).toEqual({
        ok: false,
        code: 'BACKUP_SELECTION_DUPLICATE_TERRARIUM'
      });
      expect(parseSelectionRequest({ format_version: 2, terrariums: ['unknown-99'] }, sampleRegistry)).toEqual({
        ok: false,
        code: 'BACKUP_SELECTION_UNKNOWN_TERRARIUM'
      });
    });

    test('validates categories parameter and enforces canonical CATEGORY_IDS ordering', () => {
      expect(parseSelectionRequest({ format_version: 2, categories: 'core' }, sampleRegistry)).toEqual({
        ok: false,
        code: 'BACKUP_SELECTION_INVALID_CATEGORIES'
      });
      expect(parseSelectionRequest({ format_version: 2, categories: [123] }, sampleRegistry)).toEqual({
        ok: false,
        code: 'BACKUP_SELECTION_INVALID_CATEGORIES'
      });
      expect(parseSelectionRequest({ format_version: 2, categories: ['core', 'core'] }, sampleRegistry)).toEqual({
        ok: false,
        code: 'BACKUP_SELECTION_DUPLICATE_CATEGORY'
      });
      expect(parseSelectionRequest({ format_version: 2, categories: ['sensor_authority'] }, sampleRegistry)).toEqual({
        ok: false,
        code: 'BACKUP_SELECTION_UNAVAILABLE_CATEGORY'
      });
      expect(parseSelectionRequest({ format_version: 2, categories: ['unknown_cat'] }, sampleRegistry)).toEqual({
        ok: false,
        code: 'BACKUP_SELECTION_UNKNOWN_CATEGORY'
      });

      // Categories reordered to canonical order: core, observations, uploads
      const res = parseSelectionRequest({ format_version: 2, categories: ['uploads', 'observations'] }, sampleRegistry);
      expect(res.ok).toBe(true);
      expect(res.selection.categories).toEqual(['core', 'observations', 'uploads']);
    });

    test('validates sensor_authority when sensorAuthorityArchiveEnabled is true', () => {
      const options = { sensorAuthorityArchiveEnabled: true };

      // Missing core rejection
      const noCoreRes = parseSelectionRequest({
        format_version: 2,
        categories: ['sensor_authority']
      }, sampleRegistry, options);
      expect(noCoreRes).toEqual({
        ok: false,
        code: 'BACKUP_SELECTION_SENSOR_AUTHORITY_REQUIRES_CORE'
      });

      // Subset terrariums rejection
      const subsetRes = parseSelectionRequest({
        format_version: 2,
        terrariums: ['desert-01'], // sampleRegistry has desert-01 and rainforest-02
        categories: ['core', 'sensor_authority']
      }, sampleRegistry, options);
      expect(subsetRes).toEqual({
        ok: false,
        code: 'BACKUP_SELECTION_SENSOR_AUTHORITY_FULL_REGISTRY_REQUIRED'
      });

      // Valid full registry selection
      const validRes = parseSelectionRequest({
        format_version: 2,
        terrariums: ['desert-01', 'rainforest-02', 'room-ref'],
        categories: ['sensor_authority', 'core']
      }, sampleRegistry, options);
      expect(validRes.ok).toBe(true);
      expect(validRes.selection.categories).toEqual(['core', 'sensor_authority']);
      expect(validRes.selection.terrariums).toEqual(['desert-01', 'rainforest-02', 'room-ref']);
    });

    test('does not mutate input parameters', () => {
      const body = { format_version: 2, terrariums: ['rainforest-02', 'desert-01'], categories: ['uploads'] };
      const originalBody = JSON.parse(JSON.stringify(body));
      const res = parseSelectionRequest(body, sampleRegistry);
      expect(res.ok).toBe(true);
      expect(body).toEqual(originalBody);
      expect(res.selection.terrariums).toEqual(['desert-01', 'rainforest-02']); // sorted copy
    });
  });

  describe('buildSelectionPlan', () => {
    test('builds plan for v1 legacy request (selection null)', () => {
      const scan = {
        files: [
          { relativePath: 'terrariums.json', size: 100 },
          { relativePath: 'desert-01/enclosure_baseline.json', size: 200 }
        ]
      };
      const plan = buildSelectionPlan({ scan, registry: sampleRegistry, selection: null });
      expect(plan.selection).toBeNull();
      expect(plan.defaultTerrarium).toBe('desert-01');
      expect(plan.terrariums).toHaveLength(3);
      expect(plan.terrariums[0].custom_meta).toBe('keeper-1'); // preserves extra business metadata
      expect(plan.files).toHaveLength(2);
      expect(plan.files[0].path).toBe('notes/terrariums.json');
      expect(plan.files[1].path).toBe('notes/desert-01/enclosure_baseline.json');
    });

    test('builds selective v2 plan with filtered terrariums and categories, preventing unselected root leakage', () => {
      const selection = {
        terrariums: ['desert-01'],
        categories: ['core', 'observations']
      };
      const scan = {
        files: [
          null, // invalid entry skipped
          { other: 123 }, // missing relativePath skipped
          { relativePath: 'terrariums.json', size: 100 },
          { relativePath: 'desert-01/enclosure_baseline.json', size: 200 },
          { relativePath: 'desert-01/observations/2026-10-01-observations.jsonl', size: 300 },
          { relativePath: 'desert-01/photos/day.jpg', size: 400 }, // uploads (not selected)
          { relativePath: 'desert-01/custom.txt', size: 50 }, // core unclassified
          { relativePath: 'rainforest-02/enclosure_baseline.json', size: 200 }, // unselected terrarium
          { relativePath: 'unknown-root/data.txt', size: 50 } // unregistered root (itemized exclusion)
        ],
        excludedRoots: [
          null, // invalid entry skipped
          { root: 123 }, // invalid root skipped
          { root: 'staging_photos/', reason: 'staging-photos' },
          { root: 'rainforest-02/photos/', reason: 'unselected-root' }, // must NOT leak
          { root: '/rainforest-02', reason: 'unselected-root' } // must NOT leak
        ]
      };

      const plan = buildSelectionPlan({ scan, registry: sampleRegistry, selection });
      expect(plan.selection).toEqual(selection);
      expect(plan.terrariums).toHaveLength(1);
      expect(plan.terrariums[0].id).toBe('desert-01');
      expect(plan.defaultTerrarium).toBe('desert-01');

      // Check included files
      const paths = plan.files.map(f => f.path);
      expect(paths).toContain('notes/terrariums.json');
      expect(paths).toContain('notes/desert-01/enclosure_baseline.json');
      expect(paths).toContain('notes/desert-01/observations/2026-10-01-observations.jsonl');
      expect(paths).toContain('notes/desert-01/custom.txt');
      expect(paths).not.toContain('notes/desert-01/photos/day.jpg');
      expect(paths).not.toContain('notes/rainforest-02/enclosure_baseline.json');

      // Check excludedRoots: rainforest-02 subpaths completely filtered out (structural privacy)
      expect(plan.excludedRoots).toEqual([
        { root: 'staging_photos/', reason: 'staging-photos' },
        { root: 'unknown-root/', reason: 'not-listed-in-terrariums-json' }
      ]);

      // Unselected terrarium count is counted ONCE per registered unselected root (2 unselected: rainforest-02, room-ref)
      const notSelectedSummary = plan.exclusionsSummary.find(s => s.reason === 'terrarium-not-selected');
      expect(notSelectedSummary).toEqual({ reason: 'terrarium-not-selected', count: 2 });
    });

    test('retains stored photos/sensor cache when capability flag is false and records omission note', () => {
      const selection = {
        terrariums: ['rainforest-02'], // has_camera: false, has_sensors: false
        categories: ['core', 'uploads', 'sensor_cache']
      };
      const scan = {
        files: [
          { relativePath: 'rainforest-02/enclosure_baseline.json', size: 100 },
          { relativePath: 'rainforest-02/photos/old-photo.jpg', size: 500 },
          { relativePath: 'rainforest-02/sensors/2026-10-01-sensors.jsonl', size: 600 }
        ]
      };
      const plan = buildSelectionPlan({ scan, registry: sampleRegistry, selection });
      const paths = plan.files.map(f => f.path);
      expect(paths).toContain('notes/rainforest-02/photos/old-photo.jpg');
      expect(paths).toContain('notes/rainforest-02/sensors/2026-10-01-sensors.jsonl');

      const photoOmission = plan.omissions.find(o => o.path === 'notes/rainforest-02/photos/old-photo.jpg');
      expect(photoOmission.reason).toBe('stored-photos-retained-camera-disabled');

      const sensorOmission = plan.omissions.find(o => o.path === 'notes/rainforest-02/sensors/2026-10-01-sensors.jsonl');
      expect(sensorOmission.reason).toBe('stored-sensor-cache-retained-sensors-disabled');
    });

    test('detects path closure errors when care files exist without enclosure_baseline.json', () => {
      const selection = {
        terrariums: ['desert-01'],
        categories: ['core']
      };
      const scan = {
        files: [
          { relativePath: 'desert-01/care/resident-weights.jsonl', size: 200 }
        ]
      };
      const plan = buildSelectionPlan({ scan, registry: sampleRegistry, selection });
      expect(plan.closureErrors).toEqual([
        { terrariumId: 'desert-01', reason: 'missing-enclosure-baseline' }
      ]);
    });

    test('handles default empty parameters gracefully and terrarium field defaults', () => {
      expect(parseSelectionRequest(undefined)).toEqual({ ok: false, code: 'BACKUP_SELECTION_EMPTY_REGISTRY' });

      const minimalRegistry = {
        terrariums: [
          { id: 'bare-1' },
          { id: 'bare-2', name: 'Bare 2', has_camera: false, has_sensors: false, role: 'custom' }
        ]
      };
      const planMinimal = buildSelectionPlan({
        scan: {},
        registry: minimalRegistry,
        selection: { terrariums: ['bare-1', 'bare-2'], categories: ['core'] }
      });
      expect(planMinimal.terrariums[0]).toEqual({
        id: 'bare-1',
        name: 'bare-1',
        has_camera: true,
        has_sensors: true,
        role: 'animal'
      });
      expect(planMinimal.terrariums[1]).toEqual({
        id: 'bare-2',
        name: 'Bare 2',
        has_camera: false,
        has_sensors: false,
        role: 'custom'
      });

      const plan = buildSelectionPlan();
      expect(plan.selection).toBeNull();
      expect(plan.terrariums).toEqual([]);
      expect(plan.files).toEqual([]);
      expect(plan.closureErrors).toEqual([]);

      // sensorAuthorityArchiveEnabled plan categories status
      const planAuthIncluded = buildSelectionPlan({
        scan: {},
        registry: sampleRegistry,
        selection: {
          terrariums: ['desert-01', 'rainforest-02'],
          categories: ['core', 'sensor_authority']
        },
        options: { sensorAuthorityArchiveEnabled: true }
      });
      const catIncluded = planAuthIncluded.categories.find(c => c.id === 'sensor_authority');
      expect(catIncluded).toEqual({ id: 'sensor_authority', status: 'included' });

      const planAuthExcluded = buildSelectionPlan({
        scan: {},
        registry: sampleRegistry,
        selection: {
          terrariums: ['desert-01', 'rainforest-02'],
          categories: ['core']
        },
        options: { sensorAuthorityArchiveEnabled: true }
      });
      const catExcluded = planAuthExcluded.categories.find(c => c.id === 'sensor_authority');
      expect(catExcluded).toEqual({ id: 'sensor_authority', status: 'excluded', reason: 'category-not-selected' });
    });
  });
});
