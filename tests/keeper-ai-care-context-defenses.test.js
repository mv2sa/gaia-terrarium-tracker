'use strict';

const { createCareContextReader } = require('../lib/route-wiring/keeper-ai-care-context');

describe('Keeper AI Care Context Defenses Suite', () => {
  const validTerrariumId = 'terrarium-alpha';
  const validWorkspaceKey = 'alpha-workspace';
  const baselineFilePath = '/fake/notes/terrarium-alpha/baseline.json';

  function createValidScope(overrides = {}) {
    return {
      canonicalTerrariumId: validTerrariumId,
      workspaceKey: validWorkspaceKey,
      isDemo: false,
      tPaths: {
        baselineJsonFile: baselineFilePath,
        terrariumId: validTerrariumId
      },
      ...overrides
    };
  }

  function createValidReq(query = { terrarium: validTerrariumId }) {
    return { query };
  }

  describe('Request and Scope Validation Defenses', () => {
    const reader = createCareContextReader({
      baselineService: null,
      capabilities: {},
      fs: { existsSync: () => false, readFileSync: () => '{}' },
      helpers: {
        canonicalizeBaselineSchedules: x => x,
        normalizeBaselineResidents: x => x
      }
    });

    test('rejects missing or non-object request', async () => {
      expect.assertions(3);
      const scope = createValidScope();
      await expect(reader(null, scope)).rejects.toMatchObject({
        message: 'CARE_CONTEXT_UNAVAILABLE',
        code: 'CARE_CONTEXT_UNAVAILABLE',
        status: 409
      });
      await expect(reader(undefined, scope)).rejects.toMatchObject({
        code: 'CARE_CONTEXT_UNAVAILABLE',
        status: 409
      });
      await expect(reader({ query: undefined }, scope)).rejects.toMatchObject({
        code: 'CARE_CONTEXT_UNAVAILABLE',
        status: 409
      });
    });

    test('rejects non-string or whitespace terrarium query parameter', async () => {
      expect.assertions(4);
      const scope = createValidScope();
      await expect(reader({ query: { terrarium: 123 } }, scope)).rejects.toMatchObject({
        code: 'CARE_CONTEXT_UNAVAILABLE',
        status: 409
      });
      await expect(reader({ query: { terrarium: '' } }, scope)).rejects.toMatchObject({
        code: 'CARE_CONTEXT_UNAVAILABLE',
        status: 409
      });
      await expect(reader({ query: { terrarium: '   ' } }, scope)).rejects.toMatchObject({
        code: 'CARE_CONTEXT_UNAVAILABLE',
        status: 409
      });
      await expect(reader({ query: { terrarium: null } }, scope)).rejects.toMatchObject({
        code: 'CARE_CONTEXT_UNAVAILABLE',
        status: 409
      });
    });

    test('rejects missing, demo, or unanchored scope', async () => {
      expect.assertions(6);
      const req = createValidReq();
      await expect(reader(req, null)).rejects.toMatchObject({
        code: 'CARE_CONTEXT_UNAVAILABLE',
        status: 409
      });
      await expect(reader(req, createValidScope({ isDemo: true }))).rejects.toMatchObject({
        code: 'CARE_CONTEXT_UNAVAILABLE',
        status: 409
      });
      await expect(reader(req, createValidScope({ tPaths: null }))).rejects.toMatchObject({
        code: 'CARE_CONTEXT_UNAVAILABLE',
        status: 409
      });
      await expect(reader(req, createValidScope({ workspaceKey: null }))).rejects.toMatchObject({
        code: 'CARE_CONTEXT_UNAVAILABLE',
        status: 409
      });
      await expect(reader(req, createValidScope({ workspaceKey: '' }))).rejects.toMatchObject({
        code: 'CARE_CONTEXT_UNAVAILABLE',
        status: 409
      });
      await expect(reader(req, createValidScope({ canonicalTerrariumId: 'mismatched-terrarium' }))).rejects.toMatchObject({
        code: 'CARE_CONTEXT_UNAVAILABLE',
        status: 409
      });
    });

    test('rejects missing baselineJsonFile in tPaths', async () => {
      expect.assertions(2);
      const req = createValidReq();
      const scopeNoBaseline = createValidScope({ tPaths: { terrariumId: validTerrariumId } });
      await expect(reader(req, scopeNoBaseline)).rejects.toMatchObject({
        code: 'CARE_CONTEXT_UNAVAILABLE',
        status: 409
      });
      const scopeEmptyBaseline = createValidScope({ tPaths: { baselineJsonFile: '' } });
      await expect(reader(req, scopeEmptyBaseline)).rejects.toMatchObject({
        code: 'CARE_CONTEXT_UNAVAILABLE',
        status: 409
      });
    });
  });

  describe('Repair Clear Preflight Defenses', () => {
    test('rejects when assertRepairClear rejects and ensures no bytes read', async () => {
      expect.assertions(3);
      const readFileSync = jest.fn();
      const existsSync = jest.fn();
      const assertRepairClear = jest.fn().mockRejectedValue(new Error('REPAIR_PENDING'));
      const reader = createCareContextReader({
        baselineService: { assertRepairClear },
        capabilities: {},
        fs: { existsSync, readFileSync },
        helpers: {
          canonicalizeBaselineSchedules: x => x,
          normalizeBaselineResidents: x => x
        }
      });

      const req = createValidReq();
      const scope = createValidScope();

      await expect(reader(req, scope)).rejects.toMatchObject({
        code: 'CARE_CONTEXT_UNAVAILABLE',
        status: 409
      });
      expect(assertRepairClear).toHaveBeenCalledWith(scope.tPaths);
      expect(readFileSync).not.toHaveBeenCalled();
    });

    test('continues past assertRepairClear when it resolves', async () => {
      expect.assertions(2);
      const assertRepairClear = jest.fn().mockResolvedValue();
      const authorityRead = jest.fn().mockReturnValue({ data: { context_epoch: 'alpha' } });
      const reader = createCareContextReader({
        baselineService: { assertRepairClear, authorityRead },
        capabilities: { nullable_wire_contract: true },
        fs: {},
        helpers: {}
      });

      const req = createValidReq();
      const scope = createValidScope();
      const result = await reader(req, scope);

      expect(assertRepairClear).toHaveBeenCalledWith(scope.tPaths);
      expect(result).toEqual({ context_epoch: 'alpha' });
    });
  });

  describe('Nullable Wire Contract Authority Read Defenses', () => {
    test('rejects when authorityRead function is missing or non-function', async () => {
      expect.assertions(2);
      const readerNoAuthRead = createCareContextReader({
        baselineService: {},
        capabilities: { nullable_wire_contract: true },
        fs: {},
        helpers: {}
      });
      const req = createValidReq();
      const scope = createValidScope();

      await expect(readerNoAuthRead(req, scope)).rejects.toMatchObject({
        code: 'CARE_CONTEXT_UNAVAILABLE',
        status: 409
      });

      const readerAuthNotFn = createCareContextReader({
        baselineService: { authorityRead: 'not-a-function' },
        capabilities: { nullable_wire_contract: true },
        fs: {},
        helpers: {}
      });
      await expect(readerAuthNotFn(req, scope)).rejects.toMatchObject({
        code: 'CARE_CONTEXT_UNAVAILABLE',
        status: 409
      });
    });

    test('rejects when authorityRead throws', async () => {
      expect.assertions(1);
      const authorityRead = jest.fn().mockImplementation(() => {
        throw new Error('CORRUPT_AUTHORITY');
      });
      const reader = createCareContextReader({
        baselineService: { authorityRead },
        capabilities: { nullable_wire_contract: true },
        fs: {},
        helpers: {}
      });

      await expect(reader(createValidReq(), createValidScope())).rejects.toMatchObject({
        code: 'CARE_CONTEXT_UNAVAILABLE',
        status: 409
      });
    });

    test('rejects when authorityRead returns null, missing data, non-object data, or array data', async () => {
      expect.assertions(4);
      const authorityRead = jest.fn();
      const reader = createCareContextReader({
        baselineService: { authorityRead },
        capabilities: { nullable_wire_contract: true },
        fs: {},
        helpers: {}
      });
      const req = createValidReq();
      const scope = createValidScope();

      authorityRead.mockReturnValueOnce(null);
      await expect(reader(req, scope)).rejects.toMatchObject({
        code: 'CARE_CONTEXT_UNAVAILABLE',
        status: 409
      });

      authorityRead.mockReturnValueOnce({});
      await expect(reader(req, scope)).rejects.toMatchObject({
        code: 'CARE_CONTEXT_UNAVAILABLE',
        status: 409
      });

      authorityRead.mockReturnValueOnce({ data: 'not-an-object' });
      await expect(reader(req, scope)).rejects.toMatchObject({
        code: 'CARE_CONTEXT_UNAVAILABLE',
        status: 409
      });

      authorityRead.mockReturnValueOnce({ data: ['array', 'not', 'allowed'] });
      await expect(reader(req, scope)).rejects.toMatchObject({
        code: 'CARE_CONTEXT_UNAVAILABLE',
        status: 409
      });
    });

    test('returns result data on valid authority read', async () => {
      expect.assertions(1);
      const expectedData = { context_epoch: 'hex123', residents: [] };
      const authorityRead = jest.fn().mockReturnValue({ data: expectedData });
      const reader = createCareContextReader({
        baselineService: { authorityRead },
        capabilities: { nullable_wire_contract: true },
        fs: { marker: 'fake-fs' },
        helpers: {}
      });

      const req = createValidReq();
      const scope = createValidScope();
      const actual = await reader(req, scope);
      expect(actual).toBe(expectedData);
    });
  });

  describe('Legacy Baseline File Parsing and Validation Defenses', () => {
    test('rejects when required helpers are missing or non-functions', async () => {
      expect.assertions(3);
      const req = createValidReq();
      const scope = createValidScope();

      const readerNoHelpers = createCareContextReader({
        baselineService: null,
        capabilities: { nullable_wire_contract: false },
        fs: {},
        helpers: null
      });
      await expect(readerNoHelpers(req, scope)).rejects.toMatchObject({
        code: 'CARE_CONTEXT_UNAVAILABLE',
        status: 409
      });

      const readerMissingResidents = createCareContextReader({
        baselineService: null,
        capabilities: {},
        fs: {},
        helpers: { canonicalizeBaselineSchedules: x => x }
      });
      await expect(readerMissingResidents(req, scope)).rejects.toMatchObject({
        code: 'CARE_CONTEXT_UNAVAILABLE',
        status: 409
      });

      const readerMissingSchedules = createCareContextReader({
        baselineService: null,
        capabilities: {},
        fs: {},
        helpers: { normalizeBaselineResidents: x => x }
      });
      await expect(readerMissingSchedules(req, scope)).rejects.toMatchObject({
        code: 'CARE_CONTEXT_UNAVAILABLE',
        status: 409
      });
    });

    test('rejects when baselineJsonFile does not exist', async () => {
      expect.assertions(1);
      const existsSync = jest.fn().mockReturnValue(false);
      const readFileSync = jest.fn();
      const reader = createCareContextReader({
        baselineService: null,
        capabilities: {},
        fs: { existsSync, readFileSync },
        helpers: {
          canonicalizeBaselineSchedules: x => x,
          normalizeBaselineResidents: x => x
        }
      });

      await expect(reader(createValidReq(), createValidScope())).rejects.toMatchObject({
        code: 'CARE_CONTEXT_UNAVAILABLE',
        status: 409
      });
    });

    test('rejects when readFileSync throws or returns invalid JSON', async () => {
      expect.assertions(2);
      const existsSync = jest.fn().mockReturnValue(true);
      const readFileSync = jest.fn();
      const reader = createCareContextReader({
        baselineService: null,
        capabilities: {},
        fs: { existsSync, readFileSync },
        helpers: {
          canonicalizeBaselineSchedules: x => x,
          normalizeBaselineResidents: x => x
        }
      });

      readFileSync.mockImplementationOnce(() => {
        throw new Error('EACCES');
      });
      await expect(reader(createValidReq(), createValidScope())).rejects.toMatchObject({
        code: 'CARE_CONTEXT_UNAVAILABLE',
        status: 409
      });

      readFileSync.mockReturnValueOnce('{ invalid json content');
      await expect(reader(createValidReq(), createValidScope())).rejects.toMatchObject({
        code: 'CARE_CONTEXT_UNAVAILABLE',
        status: 409
      });
    });

    test('rejects when parsed baseline is not a plain object (null, array, string)', async () => {
      expect.assertions(3);
      const existsSync = jest.fn().mockReturnValue(true);
      const readFileSync = jest.fn();
      const reader = createCareContextReader({
        baselineService: null,
        capabilities: {},
        fs: { existsSync, readFileSync },
        helpers: {
          canonicalizeBaselineSchedules: x => x,
          normalizeBaselineResidents: x => x
        }
      });

      readFileSync.mockReturnValueOnce('null');
      await expect(reader(createValidReq(), createValidScope())).rejects.toMatchObject({
        code: 'CARE_CONTEXT_UNAVAILABLE',
        status: 409
      });

      readFileSync.mockReturnValueOnce('["array", "root"]');
      await expect(reader(createValidReq(), createValidScope())).rejects.toMatchObject({
        code: 'CARE_CONTEXT_UNAVAILABLE',
        status: 409
      });

      readFileSync.mockReturnValueOnce('"plain string"');
      await expect(reader(createValidReq(), createValidScope())).rejects.toMatchObject({
        code: 'CARE_CONTEXT_UNAVAILABLE',
        status: 409
      });
    });

    test('rejects when bioactive is invalid non-boolean', async () => {
      expect.assertions(1);
      const existsSync = jest.fn().mockReturnValue(true);
      const readFileSync = jest.fn().mockReturnValue(JSON.stringify({
        bioactive: 'invalid-string',
        residents: [{ id: 'res_1' }]
      }));
      const reader = createCareContextReader({
        baselineService: null,
        capabilities: {},
        fs: { existsSync, readFileSync },
        helpers: {
          canonicalizeBaselineSchedules: x => x,
          normalizeBaselineResidents: x => x
        }
      });

      await expect(reader(createValidReq(), createValidScope())).rejects.toMatchObject({
        code: 'CARE_CONTEXT_UNAVAILABLE',
        status: 409
      });
    });

    test('rejects when neither residents nor resident key is present', async () => {
      expect.assertions(1);
      const existsSync = jest.fn().mockReturnValue(true);
      const readFileSync = jest.fn().mockReturnValue(JSON.stringify({
        bioactive: false
      }));
      const reader = createCareContextReader({
        baselineService: null,
        capabilities: {},
        fs: { existsSync, readFileSync },
        helpers: {
          canonicalizeBaselineSchedules: x => x,
          normalizeBaselineResidents: x => x
        }
      });

      await expect(reader(createValidReq(), createValidScope())).rejects.toMatchObject({
        code: 'CARE_CONTEXT_UNAVAILABLE',
        status: 409
      });
    });

    test('rejects when residents is non-array or contains non-plain elements', async () => {
      expect.assertions(3);
      const existsSync = jest.fn().mockReturnValue(true);
      const readFileSync = jest.fn();
      const reader = createCareContextReader({
        baselineService: null,
        capabilities: {},
        fs: { existsSync, readFileSync },
        helpers: {
          canonicalizeBaselineSchedules: x => x,
          normalizeBaselineResidents: x => x
        }
      });

      readFileSync.mockReturnValueOnce(JSON.stringify({ residents: 'not-array' }));
      await expect(reader(createValidReq(), createValidScope())).rejects.toMatchObject({
        code: 'CARE_CONTEXT_UNAVAILABLE',
        status: 409
      });

      readFileSync.mockReturnValueOnce(JSON.stringify({ residents: [null] }));
      await expect(reader(createValidReq(), createValidScope())).rejects.toMatchObject({
        code: 'CARE_CONTEXT_UNAVAILABLE',
        status: 409
      });

      readFileSync.mockReturnValueOnce(JSON.stringify({ residents: ['string-item'] }));
      await expect(reader(createValidReq(), createValidScope())).rejects.toMatchObject({
        code: 'CARE_CONTEXT_UNAVAILABLE',
        status: 409
      });
    });

    test('rejects when singular resident is non-null and non-plain', async () => {
      expect.assertions(2);
      const existsSync = jest.fn().mockReturnValue(true);
      const readFileSync = jest.fn();
      const reader = createCareContextReader({
        baselineService: null,
        capabilities: {},
        fs: { existsSync, readFileSync },
        helpers: {
          canonicalizeBaselineSchedules: x => x,
          normalizeBaselineResidents: x => x
        }
      });

      readFileSync.mockReturnValueOnce(JSON.stringify({ resident: 'string-resident' }));
      await expect(reader(createValidReq(), createValidScope())).rejects.toMatchObject({
        code: 'CARE_CONTEXT_UNAVAILABLE',
        status: 409
      });

      readFileSync.mockReturnValueOnce(JSON.stringify({ resident: [1, 2, 3] }));
      await expect(reader(createValidReq(), createValidScope())).rejects.toMatchObject({
        code: 'CARE_CONTEXT_UNAVAILABLE',
        status: 409
      });
    });

    test('rejects when care_profiles is non-array or contains non-plain elements', async () => {
      expect.assertions(3);
      const existsSync = jest.fn().mockReturnValue(true);
      const readFileSync = jest.fn();
      const reader = createCareContextReader({
        baselineService: null,
        capabilities: {},
        fs: { existsSync, readFileSync },
        helpers: {
          canonicalizeBaselineSchedules: x => x,
          normalizeBaselineResidents: x => x
        }
      });

      readFileSync.mockReturnValueOnce(JSON.stringify({ residents: [], care_profiles: 'not-array' }));
      await expect(reader(createValidReq(), createValidScope())).rejects.toMatchObject({
        code: 'CARE_CONTEXT_UNAVAILABLE',
        status: 409
      });

      readFileSync.mockReturnValueOnce(JSON.stringify({ residents: [], care_profiles: [null] }));
      await expect(reader(createValidReq(), createValidScope())).rejects.toMatchObject({
        code: 'CARE_CONTEXT_UNAVAILABLE',
        status: 409
      });

      readFileSync.mockReturnValueOnce(JSON.stringify({ residents: [], care_profiles: ['not-plain'] }));
      await expect(reader(createValidReq(), createValidScope())).rejects.toMatchObject({
        code: 'CARE_CONTEXT_UNAVAILABLE',
        status: 409
      });
    });

    test('rejects when schema_version is present but occupancy authority validation fails', async () => {
      expect.assertions(1);
      const existsSync = jest.fn().mockReturnValue(true);
      const readFileSync = jest.fn().mockReturnValue(JSON.stringify({
        schema_version: 999,
        residents: []
      }));
      const reader = createCareContextReader({
        baselineService: null,
        capabilities: {},
        fs: { existsSync, readFileSync },
        helpers: {
          canonicalizeBaselineSchedules: x => x,
          normalizeBaselineResidents: x => x
        }
      });

      await expect(reader(createValidReq(), createValidScope())).rejects.toMatchObject({
        code: 'CARE_CONTEXT_UNAVAILABLE',
        status: 409
      });
    });

    test('rejects when normalizeBaselineResidents returns null, non-object, or array', async () => {
      expect.assertions(3);
      const existsSync = jest.fn().mockReturnValue(true);
      const readFileSync = jest.fn().mockReturnValue(JSON.stringify({
        residents: [{ id: 'res_1' }]
      }));
      const normalizeBaselineResidents = jest.fn();
      const reader = createCareContextReader({
        baselineService: null,
        capabilities: {},
        fs: { existsSync, readFileSync },
        helpers: {
          canonicalizeBaselineSchedules: x => x,
          normalizeBaselineResidents
        }
      });

      normalizeBaselineResidents.mockReturnValueOnce(null);
      await expect(reader(createValidReq(), createValidScope())).rejects.toMatchObject({
        code: 'CARE_CONTEXT_UNAVAILABLE',
        status: 409
      });

      normalizeBaselineResidents.mockReturnValueOnce('not-an-object');
      await expect(reader(createValidReq(), createValidScope())).rejects.toMatchObject({
        code: 'CARE_CONTEXT_UNAVAILABLE',
        status: 409
      });

      normalizeBaselineResidents.mockReturnValueOnce(['array', 'result']);
      await expect(reader(createValidReq(), createValidScope())).rejects.toMatchObject({
        code: 'CARE_CONTEXT_UNAVAILABLE',
        status: 409
      });
    });

    test('succeeds and returns normalized residents on valid legacy baseline with resident: null', async () => {
      expect.assertions(1);
      const existsSync = jest.fn().mockReturnValue(true);
      const rawJson = JSON.stringify({
        bioactive: false,
        resident: null,
        care_profiles: [{ id: 'prof_1', species: 'test' }]
      });
      const readFileSync = jest.fn().mockReturnValue(rawJson);
      const expectedNormalized = { residents: [], care_profiles: [{ id: 'prof_1', species: 'test' }] };
      const reader = createCareContextReader({
        baselineService: null,
        capabilities: {},
        fs: { existsSync, readFileSync },
        helpers: {
          canonicalizeBaselineSchedules: parsed => parsed,
          normalizeBaselineResidents: schedules => expectedNormalized
        }
      });

      const actual = await reader(createValidReq(), createValidScope());
      expect(actual).toEqual(expectedNormalized);
    });

    test('succeeds and returns normalized residents on valid legacy baseline with singular resident object', async () => {
      expect.assertions(1);
      const existsSync = jest.fn().mockReturnValue(true);
      const rawJson = JSON.stringify({
        bioactive: true,
        resident: { id: 'res_singular', species: 'pogona' }
      });
      const readFileSync = jest.fn().mockReturnValue(rawJson);
      const expectedNormalized = { residents: [{ id: 'res_singular', species: 'pogona' }] };
      const reader = createCareContextReader({
        baselineService: null,
        capabilities: {},
        fs: { existsSync, readFileSync },
        helpers: {
          canonicalizeBaselineSchedules: parsed => parsed,
          normalizeBaselineResidents: schedules => expectedNormalized
        }
      });

      const actual = await reader(createValidReq(), createValidScope());
      expect(actual).toEqual(expectedNormalized);
    });
  });
});
