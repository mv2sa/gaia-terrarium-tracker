'use strict';

const path = require('path');
const { validateOccupancyAuthority } = require('./occupancy-authority');
const { classifyBaseline, canonicalizeBaseline, buildMigrationPlan } = require('./legacy-baseline-classifier');
const { withFileMutationLock } = require('./fs-mutation-lock');
const { createEvergreenRollbackGuard } = require('./evergreen-rollback-guard');

class BaselineActivationError extends Error {
  constructor(code, message, cause) {
    super(message);
    this.name = 'BaselineActivationError';
    this.code = code;
    if (cause) this.cause = cause;
  }
}

function validTimezone(timezone) {
  try { new Intl.DateTimeFormat('en-US', { timeZone: timezone }).format(); return true; } catch (_) { return false; }
}

function createBaselineActivationService(deps) {
  const {
    capabilities = {}, fs, pathImpl = path, notesDir, registryFile, loadRegistry,
    getTerrariumPaths, persistBaseline, generateBaselineMarkdown, mutateRegistryDurably,
    now = () => new Date(), timezone = process.env.TZ || 'Etc/UTC',
    logger = console, requireFormatMarker
  } = deps;
  const rollbackGuard = createEvergreenRollbackGuard({ fs, loadRegistry, getTerrariumPaths, logger });

  function failure(code, message, cause) { return new BaselineActivationError(code, message, cause); }

  function readBaseline(file) {
    let bytes;
    try { bytes = fs.readFileSync(file); }
    catch (error) { throw failure(error.code === 'ENOENT' ? 'BASELINE_MISSING' : 'BASELINE_UNREADABLE', `Cannot read baseline ${file}.`, error); }
    let value;
    try { value = JSON.parse(bytes.toString('utf8')); }
    catch (error) { throw failure('BASELINE_MALFORMED', `Baseline ${file} is not valid JSON.`, error); }
    return { bytes, value };
  }

  async function repairAliases(item, authority) {
    if (typeof mutateRegistryDurably !== 'function') throw failure('REGISTRY_MUTATOR_UNAVAILABLE', 'Durable registry mutation is required.');
    const primary = authority.primary_resident_id && authority.residents.find(r => r.id === authority.primary_resident_id);
    const next = { ...item };
    if (primary) { next.resident = primary.name || primary.id; next.species = primary.species || ''; }
    else { delete next.resident; delete next.species; }
    // Reload immediately before publishing: activation processes the fleet
    // sequentially, so a snapshot captured before the first item would erase
    // that item's alias repair when the second item is written.
    await mutateRegistryDurably(currentRegistry => {
      const current = currentRegistry.terrariums.find(entry => entry.id === item.id);
      if (!current) throw failure('REGISTRY_CHANGED', `Terrarium ${item.id} disappeared during activation.`);
      const currentNext = { ...current };
      if (primary) { currentNext.resident = next.resident; currentNext.species = next.species; }
      else { delete currentNext.resident; delete currentNext.species; }
      return {
        registry: { ...currentRegistry, terrariums: currentRegistry.terrariums.map(entry => entry.id === item.id ? currentNext : entry) },
        publish: (_registry, publishManifest) => publishManifest(currentNext)
      };
    });
  }

  async function migrateItem(registry, item, instant) {
    const tPaths = getTerrariumPaths(item.id);
    const expectedRoot = pathImpl.resolve(notesDir, item.id);
    const returnedId = tPaths?.terrariumId || tPaths?.id;
    if (returnedId !== undefined && returnedId !== item.id) throw failure('BASELINE_PATH_INVALID', `Terrarium path identity mismatch for ${item.id}.`);
    for (const file of [tPaths?.baselineJsonFile, tPaths?.baselineFile]) {
      if (file && !pathInside(file, expectedRoot)) throw failure('BASELINE_PATH_INVALID', `Terrarium path escaped ${expectedRoot}.`);
    }
    const jsonFile = tPaths.baselineJsonFile;
    const markdownFile = tPaths.baselineFile || pathImpl.join(pathImpl.dirname(jsonFile), 'enclosure_baseline.txt');
    const original = readBaseline(jsonFile);
    let authority;
    let versioned = false;
    if (original.value && Object.prototype.hasOwnProperty.call(original.value, 'schema_version') && original.value.schema_version !== 1 && original.value.schema_version !== 2) {
      throw failure('BASELINE_UNSUPPORTED', `Baseline ${jsonFile} uses an unsupported occupancy schema.`);
    }
    if (original.value?.schema_version === 2) {
      const validation = validateOccupancyAuthority(original.value);
      if (!validation.valid) throw failure('BASELINE_UNSUPPORTED', `Baseline ${jsonFile} has invalid occupancy authority.`);
      authority = original.value;
      versioned = true;
    } else {
      if (!['legacy', 'schema_v1'].includes(classifyBaseline(original.value).kind)) throw failure('BASELINE_UNSUPPORTED', `Baseline ${jsonFile} is not a supported migration source.`);
      try { authority = canonicalizeBaseline(original.value, { installationTimezone: timezone, migrationInstant: instant, targetSchemaVersion: 2 }); }
      catch (error) { throw failure('BASELINE_UNSUPPORTED', `Baseline ${jsonFile} cannot be migrated.`, error); }
    }
    const markdown = generateBaselineMarkdown(authority, item);
    const lockDir = `${jsonFile}.mutation-lock`;
    await withFileMutationLock(lockDir, async () => {
      try {
        persistBaseline({ jsonFile, markdownFile, baseline: authority, jsonContent: versioned ? original.bytes : JSON.stringify(authority, null, 2), markdown, expectedJson: original.bytes, lockHeld: true });
        await repairAliases(item, authority);
      } catch (error) {
        if (error.code === 'BASELINE_EPOCH_CONFLICT') throw failure('BASELINE_CHANGED', `Baseline ${jsonFile} changed during activation.`, error);
        throw error;
      }
    }, { fsImpl: fs });
  }

  function loadFleet() {
    if (!validTimezone(timezone)) throw failure('ACTIVATION_TIMEZONE_INVALID', 'Installation timezone is invalid.');
    let registry;
    try { registry = loadRegistry({ strict: true }); }
    catch (error) { throw failure('REGISTRY_UNAVAILABLE', 'Strict registry enumeration failed.', error); }
    return registry;
  }
  function migrationPlan(migrationInstant) {
    const registry = loadFleet();
    const sources = new Map();
    for (const item of registry.terrariums) {
      if (item.role === 'reference') continue;
      const paths = getTerrariumPaths(item.id); const source = readBaseline(paths.baselineJsonFile);
      const optional = file => { try { return fs.readFileSync(file); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } };
      sources.set(item.id, { ...source, markdownBytes: optional(paths.baselineFile), manifestBytes: optional(pathImpl.join(notesDir, item.id, 'terrarium.json')) });
    }
    try { return buildMigrationPlan({ registry, registryBytes: fs.readFileSync(registryFile), sources, installationTimezone: timezone, migrationInstant, renderMarkdown: (authority, item) => generateBaselineMarkdown(authority, item) }); }
    catch (error) { throw failure(error.code || 'BASELINE_UNSUPPORTED', 'Baseline migration plan failed.', error); }
  }
  async function verify() {
    if (capabilities.baseline_migration !== true) {
      if (fs && registryFile &&
          typeof loadRegistry === 'function' && typeof getTerrariumPaths === 'function') {
        const registry = loadFleet();
        if (registry.terrariums.length && typeof requireFormatMarker === 'function') {
          const marker = requireFormatMarker();
          if (!marker || marker.app_data_format_version !== 2) throw failure('APP_DATA_FORMAT_MARKER_INVALID', 'Populated startup requires app-data format 2.');
        }
        rollbackGuard.assertNoVersionedAuthority();
      }
      return { enabled: false, migrated: 0 };
    }
    const registry = loadFleet();
    if (!registry.terrariums.length) return { enabled: true, migrated: 0 };
    if (typeof requireFormatMarker === 'function') {
      const marker = requireFormatMarker();
      if (!marker || marker.app_data_format_version !== 2) throw failure('APP_DATA_FORMAT_MARKER_INVALID', 'Populated startup requires app-data format 2.');
    }
    const instant = now();
    if (!(instant instanceof Date) || !Number.isFinite(instant.getTime())) throw failure('ACTIVATION_INSTANT_INVALID', 'Activation instant is invalid.');
    const plan = migrationPlan(instant.toISOString());
    if (plan.migration_required) {
      const error = failure('SUPERVISED_MIGRATION_REQUIRED', 'Baseline migration requires the supervised format-2 operation.');
      error.plan = plan; throw error;
    }
    return { enabled: true, migrated: 0, verified: plan.entries.length };
  }
  async function activate(options = {}) {
    if (capabilities.baseline_migration !== true) return verify();
    const registry = loadFleet();
    if (!registry.terrariums.length) return { enabled: true, migrated: 0 };
    const instant = options.migrationInstant ? new Date(options.migrationInstant) : now();
    if (!(instant instanceof Date) || !Number.isFinite(instant.getTime()) ||
        (options.migrationInstant && instant.toISOString() !== options.migrationInstant)) {
      throw failure('ACTIVATION_INSTANT_INVALID', 'Activation instant is invalid.');
    }
    let migrated = 0;
    for (const item of registry.terrariums) {
      if (item.role === 'reference') continue;
      try { await migrateItem(registry, item, instant.toISOString()); migrated += 1; }
      catch (error) {
        logger.error('[baseline-activation] failed:', error);
        throw error instanceof BaselineActivationError
          ? error
          : failure(error.code || 'BASELINE_ACTIVATION_FAILED', `Activation failed for ${item.id}.`, error);
      }
    }
    return { enabled: true, migrated };
  }
  return { activate, verify, migrationPlan };
}

function pathInside(candidate, root) {
  const resolved = path.resolve(candidate);
  const base = path.resolve(root);
  return resolved === base || resolved.startsWith(`${base}${path.sep}`);
}

module.exports = { createBaselineActivationService, BaselineActivationError, classifyLegacyBaseline: value => classifyBaseline(value).kind === 'legacy' };
