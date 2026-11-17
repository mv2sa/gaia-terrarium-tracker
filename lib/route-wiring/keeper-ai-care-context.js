'use strict';

const { validateOccupancyAuthority } = require('../occupancy-authority');
const { bioactiveState } = require('../bioactive');

const fail = (code, status) => Object.assign(new Error(code), { code, status });

function createCareContextReader({ baselineService, capabilities, fs, helpers }) {
  const nullableEnabled = capabilities?.nullable_wire_contract === true;

  return async function careContextReader(req, scope) {
    const explicit = req?.query?.terrarium;
    if (typeof explicit !== 'string' || !explicit.trim()) {
      throw fail('CARE_CONTEXT_UNAVAILABLE', 409);
    }
    const cleanId = explicit.trim();

    if (!scope || scope.isDemo || !scope.tPaths || typeof scope.workspaceKey !== 'string' || !scope.workspaceKey || scope.canonicalTerrariumId !== cleanId) {
      throw fail('CARE_CONTEXT_UNAVAILABLE', 409);
    }

    const tPaths = scope.tPaths;
    if (!tPaths || !tPaths.baselineJsonFile) {
      throw fail('CARE_CONTEXT_UNAVAILABLE', 409);
    }

    if (typeof baselineService?.assertRepairClear === 'function') {
      try {
        await baselineService.assertRepairClear(tPaths);
      } catch (_) {
        throw fail('CARE_CONTEXT_UNAVAILABLE', 409);
      }
    }

    if (nullableEnabled) {
      if (typeof baselineService?.authorityRead !== 'function') {
        throw fail('CARE_CONTEXT_UNAVAILABLE', 409);
      }
      try {
        const result = baselineService.authorityRead(tPaths, fs);
        if (!result || !result.data || typeof result.data !== 'object' || Array.isArray(result.data)) {
          throw fail('CARE_CONTEXT_UNAVAILABLE', 409);
        }
        return result.data;
      } catch (_) {
        throw fail('CARE_CONTEXT_UNAVAILABLE', 409);
      }
    }

    // Legacy mode: must have BOTH normalizeBaselineResidents and canonicalizeBaselineSchedules
    if (typeof helpers?.canonicalizeBaselineSchedules !== 'function' || typeof helpers?.normalizeBaselineResidents !== 'function') {
      throw fail('CARE_CONTEXT_UNAVAILABLE', 409);
    }

    try {
      if (!fs.existsSync(tPaths.baselineJsonFile)) {
        throw fail('CARE_CONTEXT_UNAVAILABLE', 409);
      }
      const raw = fs.readFileSync(tPaths.baselineJsonFile, 'utf8');
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw fail('CARE_CONTEXT_UNAVAILABLE', 409);
      }
      const plain = value => value && typeof value === 'object' && !Array.isArray(value);
      if (!bioactiveState(parsed).valid || (!Object.hasOwn(parsed, 'residents') && !Object.hasOwn(parsed, 'resident'))
        || (Object.hasOwn(parsed, 'residents') && (!Array.isArray(parsed.residents) || !parsed.residents.every(plain)))
        || (Object.hasOwn(parsed, 'resident') && parsed.resident !== null && !plain(parsed.resident))
        || (Object.hasOwn(parsed, 'care_profiles') && (!Array.isArray(parsed.care_profiles) || !parsed.care_profiles.every(plain)))
        || (parsed.schema_version !== undefined && !validateOccupancyAuthority(parsed).valid)) {
        throw fail('CARE_CONTEXT_UNAVAILABLE', 409);
      }
      const normalizedSchedules = helpers.canonicalizeBaselineSchedules(parsed);
      const normalizedResidents = helpers.normalizeBaselineResidents(normalizedSchedules);
      if (!normalizedResidents || typeof normalizedResidents !== 'object' || Array.isArray(normalizedResidents)) {
        throw fail('CARE_CONTEXT_UNAVAILABLE', 409);
      }
      return normalizedResidents;
    } catch (_) {
      throw fail('CARE_CONTEXT_UNAVAILABLE', 409);
    }
  };
}

module.exports = { createCareContextReader };
