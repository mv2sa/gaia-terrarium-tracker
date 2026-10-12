'use strict';
const crypto = require('crypto');

const { validateOccupancyAuthority, migrateLegacyOccupancy } = require('./occupancy-authority');
const { bioactiveState } = require('./bioactive');

function object(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }

function isLegacyBaseline(value) {
  if (!object(value) || Object.prototype.hasOwnProperty.call(value, 'schema_version')) return false;
  if (!bioactiveState(value).valid) return false;
  const hasResidents = Object.prototype.hasOwnProperty.call(value, 'residents');
  const hasResident = Object.prototype.hasOwnProperty.call(value, 'resident');
  const residents = hasResidents ? value.residents : undefined;
  const resident = hasResident ? value.resident : undefined;
  if (residents === undefined && resident === undefined) return false;
  if (residents !== undefined && (!Array.isArray(residents) || residents.some(r => !object(r) || typeof r.id !== 'string' || !r.id.trim() || (r.active !== undefined && typeof r.active !== 'boolean')))) return false;
  if (resident !== undefined && (!object(resident) || typeof resident.id !== 'string' || !resident.id.trim() || (resident.active !== undefined && typeof resident.active !== 'boolean'))) return false;
  if (value.primary_resident_id !== undefined && value.primary_resident_id !== null && typeof value.primary_resident_id !== 'string') return false;
  if (value.primary_resident_id && residents !== undefined && !residents.some(r => r.id === value.primary_resident_id)) return false;
  if (residents === undefined) return true;
  if (new Set(residents.map(r => r.id)).size !== residents.length) return false;
  if (!hasResident) return true;
  if (!residents.length) return false;
  const primaryId = typeof value.primary_resident_id === 'string'
    ? value.primary_resident_id
    : (residents.find(r => r.active !== false) || residents[0]).id;
  const canonical = residents.find(r => r.id === primaryId);
  if (!canonical || resident.id !== primaryId) return false;
  return ['name', 'species', 'gender', 'origin', 'dob'].every(key =>
    resident[key] === undefined || resident[key] === canonical[key]) &&
    (resident.active === undefined || resident.active === canonical.active ||
      (canonical.active === false && resident.active === true));
}

function classifyBaseline(value) {
  if (object(value) && value.schema_version !== undefined) {
    if (value.schema_version !== 1 && value.schema_version !== 2) return { kind: 'unsupported', value };
    const validation = validateOccupancyAuthority(value);
    return validation.valid ? { kind: value.schema_version === 1 ? 'schema_v1' : 'schema_v2', value } : { kind: 'malformed', value, errors: validation.errors };
  }
  return isLegacyBaseline(value) ? { kind: 'legacy', value } : { kind: 'malformed', value };
}

function canonicalizeBaseline(value, options) {
  const result = classifyBaseline(value);
  if (result.kind === 'schema_v2') return value;
  if (result.kind === 'schema_v1') {
    if (options?.targetSchemaVersion !== 2) return value;
    return require('./occupancy-authority').migrateOccupancyAuthorityV1ToV2({ baseline: value, ...options });
  }
  if (result.kind !== 'legacy') throw Object.assign(new Error('Baseline is malformed or unsupported.'), { code: result.kind === 'unsupported' ? 'BASELINE_UNSUPPORTED' : 'BASELINE_MALFORMED' });
  return migrateLegacyOccupancy({ baseline: value, ...options });
}

function sha256(value) { return crypto.createHash('sha256').update(value).digest('hex'); }
function canonicalBytes(value) { return Buffer.from(JSON.stringify(value, null, 2), 'utf8'); }
function migrationEntry({ terrariumId, value, sourceBytes, installationTimezone, migrationInstant }) {
  const classification = classifyBaseline(value);
  if (classification.kind === 'malformed' || classification.kind === 'unsupported') {
    const error = new Error(`Baseline ${terrariumId} is ${classification.kind}.`); error.code = classification.kind === 'unsupported' ? 'BASELINE_UNSUPPORTED' : 'BASELINE_MALFORMED'; throw error;
  }
  const output = canonicalizeBaseline(value, { installationTimezone, migrationInstant, targetSchemaVersion: 2 });
  const outputBytes = canonicalBytes(output);
  return {
    terrarium_id: terrariumId,
    source_kind: classification.kind,
    source_sha256: sha256(sourceBytes),
    output_sha256: sha256(outputBytes),
    migration_required: classification.kind !== 'schema_v2',
    output,
    output_bytes: outputBytes
  };
}
function fileRecord(pathName, sourceBytes, outputBytes) {
  return { path: pathName, source_exists: sourceBytes !== null, source_sha256: sourceBytes === null ? null : sha256(sourceBytes), output_sha256: sha256(outputBytes) };
}
function aliasEntry(item, authority) {
  const next = { ...item }; const primary = authority.primary_resident_id && authority.residents.find(resident => resident.id === authority.primary_resident_id);
  if (primary) { next.resident = primary.name || primary.id; next.species = primary.species || ''; }
  else { delete next.resident; delete next.species; }
  return next;
}
function canonicalInstant(value) {
  if (typeof value !== 'string') return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString() === value;
}
function buildMigrationPlan({ registry, registryBytes, sources, installationTimezone, migrationInstant, renderMarkdown }) {
  if (!registry || !Array.isArray(registry.terrariums)) throw new Error('Migration registry is invalid.');
  if (typeof renderMarkdown !== 'function') throw new Error('Migration Markdown renderer is required.');
  if (typeof installationTimezone !== 'string' || !canonicalInstant(migrationInstant)) throw new Error('Migration plan inputs are invalid.');
  const entries = registry.terrariums.filter(item => item && item.role !== 'reference').map(item => {
    const source = sources.get(item.id); if (!source) throw new Error(`Migration source is missing for ${item.id}.`);
    const entry = migrationEntry({ terrariumId: item.id, value: source.value, sourceBytes: source.bytes, installationTimezone, migrationInstant });
    const nextItem = aliasEntry(item, entry.output);
    const markdown = Buffer.from(renderMarkdown(entry.output, item), 'utf8');
    entry.files = [
      fileRecord(`${item.id}/enclosure_baseline.json`, source.bytes, entry.output_bytes),
      fileRecord(`${item.id}/enclosure_baseline.txt`, source.markdownBytes ?? null, markdown),
      fileRecord(`${item.id}/terrarium.json`, source.manifestBytes ?? null, Buffer.from(JSON.stringify(nextItem, null, 2)))
    ];
    entry.next_registry_item = nextItem;
    return entry;
  }).sort((a,b)=>Buffer.from(a.terrarium_id).compare(Buffer.from(b.terrarium_id)));
  const nextItems = new Map(entries.map(entry => [entry.terrarium_id, entry.next_registry_item]));
  const nextRegistry = { ...registry, terrariums: registry.terrariums.map(item => nextItems.get(item.id) || item) };
  const registryOutput = Buffer.from(JSON.stringify(nextRegistry, null, 2));
  if (!Buffer.isBuffer(registryBytes)) throw new Error('Migration registry bytes are required.');
  const registrySource = registryBytes;
  const publicEntries = entries.map(({ output, output_bytes, next_registry_item, ...entry }) => entry);
  const files = [fileRecord('terrariums.json', registrySource, registryOutput), ...publicEntries.flatMap(entry => entry.files)].sort((a,b)=>Buffer.from(a.path).compare(Buffer.from(b.path)));
  const outputSha256 = sha256(Buffer.concat(files.map(file => Buffer.from(`${file.path}\0${file.output_sha256}\n`))));
  const preimageSha256 = sha256(Buffer.concat(files.map(file => Buffer.from(`${file.path}\0${file.source_exists ? file.source_sha256 : 'absent'}\n`))));
  const document = { schema_version: 1, source_data_format: 1, target_data_format: 2, migration_kind: 'occupancy_schema_v2', installation_timezone: installationTimezone, migration_instant: migrationInstant, registry_sha256: sha256(registrySource), preimage_sha256: preimageSha256, output_sha256: outputSha256, files, entries: publicEntries };
  return { ...document, migration_required: entries.some(entry => entry.migration_required), migration_plan_sha256: sha256(canonicalBytes(document)), entries };
}

module.exports = { isLegacyBaseline, classifyBaseline, canonicalizeBaseline, buildMigrationPlan };
