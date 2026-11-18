'use strict';

const PROOF_VERSION = 3;
const SEMANTIC_DOMAIN = 'gaia-deployment-startup-semantic-proof-v3';

function createSemanticEvidence(result, marker, cryptoImpl = require('crypto')) {
  const fail = () => { throw new Error('Startup semantic proof is invalid.'); };
  const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
  const exactKeys = (value, names) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) fail();
    const actual = Object.keys(value).sort(), expected = [...names].sort();
    if (actual.length !== expected.length || actual.some((name, index) => name !== expected[index])) fail();
  };
  const clone = value => {
    if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (Array.isArray(value)) return value.map(clone);
    if (!value || typeof value !== 'object') fail();
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null && prototype?.constructor?.name !== 'Object') fail();
    const copy = Object.create(null);
    for (const key of Object.keys(value)) copy[key] = clone(value[key]);
    return copy;
  };
  const canonical = value => {
    if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
    if (value && typeof value === 'object') {
      return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
    }
    if (typeof value === 'number' && !Number.isFinite(value)) fail();
    const encoded = JSON.stringify(value);
    if (encoded === undefined) fail();
    return encoded;
  };
  const integer = value => Number.isSafeInteger(value) && value >= 0;
  const instant = value => {
    if (typeof value !== 'string') return false;
    const date = new Date(value);
    return Number.isFinite(date.getTime()) && date.toISOString() === value;
  };

  exactKeys(result, ['migration_required', 'source_data_format', 'target_data_format', 'migration_kind',
    'migration_plan_sha256', 'migration_preimage_sha256', 'migration_output_sha256', 'migration_files',
    'migration_instant', 'app_data_format_version', 'registry', 'auth', 'authority', 'roots']);
  if (!marker || typeof marker !== 'object' || Array.isArray(marker)) fail();
  if (marker.schema_version !== 1 || marker.app_data_format_version !== 2 || result.migration_required !== false ||
      result.source_data_format !== 1 || result.target_data_format !== 2 || result.app_data_format_version !== 2 ||
      result.migration_kind !== 'occupancy_schema_v2' || !digest(result.migration_plan_sha256) ||
      !digest(result.migration_preimage_sha256) || !digest(result.migration_output_sha256) || !instant(result.migration_instant)) fail();

  if (!Array.isArray(result.migration_files) || result.migration_files.length === 0) fail();
  const migrationPaths = new Set();
  for (const file of result.migration_files) {
    exactKeys(file, ['path', 'source_exists', 'source_sha256', 'output_sha256']);
    if (typeof file.path !== 'string' || !file.path || typeof file.source_exists !== 'boolean' ||
        migrationPaths.has(file.path) || (file.source_exists ? !digest(file.source_sha256) : file.source_sha256 !== null) ||
        !digest(file.output_sha256)) fail();
    migrationPaths.add(file.path);
  }
  exactKeys(result.registry, ['terrariums', 'default_terrarium']);
  if (!integer(result.registry.terrariums) ||
      !(result.registry.default_terrarium === null || typeof result.registry.default_terrarium === 'string')) fail();
  if (result.auth?.enabled === false) exactKeys(result.auth, ['enabled']);
  else {
    exactKeys(result.auth, ['enabled', 'user_version', 'page_count']);
    if (result.auth.enabled !== true || !integer(result.auth.user_version) || !integer(result.auth.page_count)) fail();
  }
  if (result.authority !== null) {
    exactKeys(result.authority, ['user_version', 'page_count']);
    if (!integer(result.authority.user_version) || !integer(result.authority.page_count)) fail();
  }
  if (!Array.isArray(result.roots)) fail();
  for (const root of result.roots) {
    exactKeys(root, ['name', 'path']);
    if (typeof root.name !== 'string' || !root.name || typeof root.path !== 'string' || !root.path) fail();
  }

  const startup = clone(result);
  if (startup.auth.enabled) delete startup.auth.page_count;
  if (startup.authority !== null) delete startup.authority.page_count;
  const statement = {
    domain: SEMANTIC_DOMAIN,
    proofVersion: PROOF_VERSION,
    outcomes: { baseline: 'compatible', compatible: true, dataFormat: 2, database: 'compatible',
      foreignKeyCheck: 'clear', integrity: 'ok', marker: 'compatible', migrationRequired: false,
      pending: false, readOnly: true },
    marker: clone(marker),
    startup
  };
  const semanticHash = cryptoImpl.createHash('sha256').update(canonical(statement), 'utf8').digest('hex');
  return { proofVersion: PROOF_VERSION, semanticHash };
}

module.exports = { PROOF_VERSION, createSemanticEvidence };
