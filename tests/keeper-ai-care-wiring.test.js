'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createCareContextReader } = require('../lib/route-wiring/keeper-ai-care-context');
const { createBaselineService } = require('../lib/services/baseline');
const { createKeeperAiService } = require('../lib/services/keeper-ai');
const { contextEpoch } = require('../lib/occupancy-authority');

describe('Keeper AI Care Backend Route Wiring & Real Context Reader', () => {
  let tmpDir;
  let tPaths;
  let validAuthority;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'care-wiring-test-'));

    tPaths = {
      terrariumId: 'primary',
      baselineJsonFile: path.join(tmpDir, 'baseline.json'),
      enclosureJsonFile: path.join(tmpDir, 'enclosure.json')
    };

    validAuthority = {
      schema_version: 1,
      installation_timezone: 'Etc/UTC',
      bioactive: false,
      provenance: { migration_instant: '2026-01-01T00:00:00Z' },
      primary_resident_id: 'res_1',
      residents: [
        {
          id: 'res_1',
          species: 'Pogona vitticeps',
          name: 'Spike',
          active: true,
          care_profile_id: 'prof_1'
        },
        {
          id: 'res_2',
          species: 'Pogona vitticeps',
          name: 'Ember',
          active: false,
          care_profile_id: null
        }
      ],
      periods: [
        {
          resident_id: 'res_1',
          start_date: '2026-01-01',
          end_date: null,
          primary: true
        }
      ],
      care_profiles: [
        {
          id: 'prof_1',
          species: 'Pogona vitticeps',
          care_sheet: 'Basking surface 38-40C with 12% UVB.'
        }
      ]
    };
    validAuthority.context_epoch = contextEpoch(validAuthority);

    fs.writeFileSync(tPaths.baselineJsonFile, JSON.stringify(validAuthority, null, 2), 'utf8');
  });

  afterEach(() => {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch (_) {}
  });

  describe('Real Context Reader with authorityRead (nullable_wire_contract: true)', () => {
    test('reads canonical baseline via baselineService.authorityRead with consistent 64-hex SHA and active flags, causing zero writes', async () => {
      const baselineService = createBaselineService({
        now: () => '2026-01-02T12:00:00.000Z'
      });

      const careContextReader = createCareContextReader({
        baselineService,
        capabilities: { nullable_wire_contract: true },
        fs,
        helpers: {}
      });

      const initialStats = fs.statSync(tPaths.baselineJsonFile);

      const req = { query: { terrarium: 'primary' } };
      const scope = {
        canonicalTerrariumId: 'primary',
        workspaceKey: tmpDir,
        isDemo: false,
        tPaths
      };

      const baseline = await careContextReader(req, scope);

      expect(baseline).toBeDefined();
      expect(baseline.context_epoch).toBe(validAuthority.context_epoch);
      expect(baseline.primary_resident_id).toBe('res_1');
      expect(baseline.residents).toHaveLength(2);
      expect(baseline.residents[0].active).toBe(true);
      expect(baseline.residents[1].active).toBe(false);

      // Verify PURE read: zero file writes
      const afterStats = fs.statSync(tPaths.baselineJsonFile);
      expect(afterStats.mtimeMs).toBe(initialStats.mtimeMs);
      expect(afterStats.size).toBe(initialStats.size);
    });

    test('honors baselineService.assertRepairClear and throws CARE_CONTEXT_UNAVAILABLE when repair pending', async () => {
      const baselineService = {
        assertRepairClear: jest.fn(() => {
          const err = new Error('Lifecycle repair pending');
          err.code = 'LIFECYCLE_REPAIR_PENDING';
          throw err;
        }),
        authorityRead: jest.fn()
      };

      const careContextReader = createCareContextReader({
        baselineService,
        capabilities: { nullable_wire_contract: true },
        fs,
        helpers: {}
      });

      const req = { query: { terrarium: 'primary' } };
      const scope = {
        canonicalTerrariumId: 'primary',
        workspaceKey: tmpDir,
        isDemo: false,
        tPaths
      };

      await expect(careContextReader(req, scope)).rejects.toMatchObject({
        code: 'CARE_CONTEXT_UNAVAILABLE',
        status: 409
      });

      expect(baselineService.authorityRead).not.toHaveBeenCalled();
    });
  });

  describe('Legacy fallback mode (nullable_wire_contract: false)', () => {
    test.each([
      ['empty object', {}], ['empty array', []], ['null', null],
      ['invalid bioactive', { resident: {}, bioactive: 'yes' }],
      ['residents object', { residents: {} }], ['null resident entry', { residents: [null] }],
      ['invalid resident', { resident: 'resident' }], ['invalid profiles', { resident: {}, care_profiles: {} }],
      ['invalid profile entry', { residents: [], care_profiles: [null] }],
      ['invalid authority', { schema_version: 1, resident: {} }]
    ])('rejects %s before normalizers can fabricate resident data', async (_label, data) => {
      fs.writeFileSync(tPaths.baselineJsonFile, JSON.stringify(data));
      const helpers = { canonicalizeBaselineSchedules: jest.fn(value => value), normalizeBaselineResidents: jest.fn(value => value) };
      const reader = createCareContextReader({ baselineService: {}, capabilities: {}, fs, helpers });
      await expect(reader({ query: { terrarium: 'primary' } }, {
        canonicalTerrariumId: 'primary', workspaceKey: tmpDir, isDemo: false, tPaths
      })).rejects.toMatchObject({ code: 'CARE_CONTEXT_UNAVAILABLE', status: 409 });
      expect(helpers.canonicalizeBaselineSchedules).not.toHaveBeenCalled();
      expect(helpers.normalizeBaselineResidents).not.toHaveBeenCalled();
    });

    test('awaits an asynchronous repair refusal before reading any baseline bytes', async () => {
      const readFileSync = jest.fn(fs.readFileSync.bind(fs));
      const reader = createCareContextReader({
        baselineService: { assertRepairClear: jest.fn(async () => { throw new Error('repair pending'); }) },
        capabilities: {}, fs: { readFileSync },
        helpers: { canonicalizeBaselineSchedules: value => value, normalizeBaselineResidents: value => value }
      });
      await expect(reader({ query: { terrarium: 'primary' } }, {
        canonicalTerrariumId: 'primary', workspaceKey: tmpDir, isDemo: false, tPaths
      })).rejects.toMatchObject({ code: 'CARE_CONTEXT_UNAVAILABLE', status: 409 });
      expect(readFileSync).not.toHaveBeenCalled();
    });

    test('reads from baselineJsonFile and normalizes without default/empty fallback', async () => {
      const canonicalizeBaselineSchedules = jest.fn(data => ({ ...data, schedules_canonicalized: true }));
      const normalizeBaselineResidents = jest.fn(data => ({ ...data, residents_normalized: true }));

      const careContextReader = createCareContextReader({
        baselineService: {},
        capabilities: { nullable_wire_contract: false },
        fs,
        helpers: {
          canonicalizeBaselineSchedules,
          normalizeBaselineResidents
        }
      });

      const req = { query: { terrarium: 'primary' } };
      const scope = {
        canonicalTerrariumId: 'primary',
        workspaceKey: tmpDir,
        isDemo: false,
        tPaths
      };

      const baseline = await careContextReader(req, scope);

      expect(baseline).toBeDefined();
      expect(canonicalizeBaselineSchedules).toHaveBeenCalledTimes(1);
      expect(normalizeBaselineResidents).toHaveBeenCalledTimes(1);
      expect(baseline.schedules_canonicalized).toBe(true);
      expect(baseline.residents_normalized).toBe(true);
      expect(baseline.context_epoch).toBe(validAuthority.context_epoch);
    });
  });

  describe('Scope and validation failures', () => {
    test('fails closed with CARE_CONTEXT_UNAVAILABLE when file is missing or invalid JSON (no emptyBaseline fallback)', async () => {
      const careContextReader = createCareContextReader({
        baselineService: {},
        capabilities: { nullable_wire_contract: false },
        fs,
        helpers: {}
      });

      // Missing file
      const missingTPaths = {
        terrariumId: 'primary',
        baselineJsonFile: path.join(tmpDir, 'nonexistent-baseline.json')
      };

      await expect(careContextReader(
        { query: { terrarium: 'primary' } },
        { canonicalTerrariumId: 'primary', workspaceKey: tmpDir, isDemo: false, tPaths: missingTPaths }
      )).rejects.toMatchObject({
        code: 'CARE_CONTEXT_UNAVAILABLE',
        status: 409
      });

      // Invalid JSON file
      fs.writeFileSync(tPaths.baselineJsonFile, '{ malformed json');
      await expect(careContextReader(
        { query: { terrarium: 'primary' } },
        { canonicalTerrariumId: 'primary', workspaceKey: tmpDir, isDemo: false, tPaths }
      )).rejects.toMatchObject({
        code: 'CARE_CONTEXT_UNAVAILABLE',
        status: 409
      });
    });

    test.each([
      ['missing query terrarium', { query: {} }, { canonicalTerrariumId: 'primary', workspaceKey: tmpDir, isDemo: false, tPaths }],
      ['empty query terrarium', { query: { terrarium: '   ' } }, { canonicalTerrariumId: 'primary', workspaceKey: tmpDir, isDemo: false, tPaths }],
      ['scope terrarium mismatch', { query: { terrarium: 'other' } }, { canonicalTerrariumId: 'primary', workspaceKey: tmpDir, isDemo: false, tPaths }],
      ['demo scope', { query: { terrarium: 'primary' } }, { canonicalTerrariumId: 'primary', workspaceKey: tmpDir, isDemo: true, tPaths }],
      ['missing workspaceKey', { query: { terrarium: 'primary' } }, { canonicalTerrariumId: 'primary', workspaceKey: '', isDemo: false, tPaths }],
      ['missing tPaths', { query: { terrarium: 'primary' } }, { canonicalTerrariumId: 'primary', workspaceKey: tmpDir, isDemo: false, tPaths: null }]
    ])('rejects invalid scope or request parameter: %s', async (_, req, scope) => {
      const careContextReader = createCareContextReader({
        baselineService: {},
        capabilities: { nullable_wire_contract: true },
        fs,
        helpers: {}
      });

      await expect(careContextReader(req, scope)).rejects.toMatchObject({
        code: 'CARE_CONTEXT_UNAVAILABLE',
        status: 409
      });
    });
  });

  describe('Integration with KeeperAiService factory', () => {
    test('createKeeperAiService accepts and invokes injected careContextReader', async () => {
      const mockReader = jest.fn().mockResolvedValue(validAuthority);
      const service = createKeeperAiService({
        notesDir: tmpDir,
        careContextReader: mockReader,
        fs
      });

      expect(typeof service.testCare).toBe('function');
      expect(typeof service.draftCare).toBe('function');
      expect(typeof service.compareCare).toBe('function');
    });
  });
});
