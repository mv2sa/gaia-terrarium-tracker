'use strict';

const path = require('path');
const { validateOccupancyAuthority } = require('../../../lib/occupancy-authority');
const { validateProfile } = require('../../../lib/resident-profile-schema');
const { canonicalJson, sha256Hex, DependencyClosureError } = require('./contracts');

const fail = message => { throw new DependencyClosureError(message); };
const identity = entry => `${entry.root}:${entry.entity || entry.path}`;

function resolveClosure({ candidate, authorityCursor, fileCursor, filePublisher, resolvedInventory, dependencyIndex }) {
  const binding = candidate.fixtureBinding;
  if (!binding.registry || !Array.isArray(binding.registry.terrariums) || !Array.isArray(resolvedInventory) || !Array.isArray(dependencyIndex)) {
    fail('Explicit source registry, resolved inventory and dependency index are required');
  }
  const catalog = filePublisher.catalog();
  const entities = new Map(catalog.map(pub => [identity(pub), { ...pub, entity: pub.path, version: pub.afterVersion,
    owner_terrarium: pub.basis.scope === 'installation' ? null : pub.basis.terrariumId }]));
  const registryPub = entities.get('N:terrariums.json');
  const continuityPub = entities.get('N:keeper-continuity/events.json');
  if (!registryPub || !continuityPub) fail('Registry or continuity publication is missing');
  const registry = JSON.parse(filePublisher.retainedPayload(registryPub).toString('utf8'));
  if (!Array.isArray(registry.terrariums) || canonicalJson(registry.terrariums) !== canonicalJson(binding.registry.terrariums)) fail('Registry source differs from pinned binding');
  const ids = new Set(registry.terrariums.map(terrarium => terrarium.id));
  if (!ids.size || ids.size !== registry.terrariums.length || [...ids].some(id => typeof id !== 'string' || !id)) fail('Registry identities are incomplete or duplicated');
  const authorityIds = typeof binding.authorityTerrariums === 'function' ? binding.authorityTerrariums() : binding.authorityTerrariums;
  if (!Array.isArray(authorityIds) || authorityIds.some(id => !ids.has(id))) fail('Authority terrarium is unknown to the sealed source registry');
  if (binding.incarnations.A !== authorityCursor.incarnation) fail('Authority incarnation differs from source binding');
  for (const root of ['N', 'T', 'R']) if (binding.incarnations[root] !== fileCursor.rootIncarnations[root]) fail('File root incarnation differs from source binding');
  const baselines = new Map();
  for (const id of ids) {
    const pub = entities.get(`N:${id}/enclosure_baseline.json`);
    if (!pub) fail('Required registered baseline is missing');
    const baseline = JSON.parse(filePublisher.retainedPayload(pub).toString('utf8'));
    if (!validateOccupancyAuthority(baseline).valid) fail('Baseline authority is invalid');
    baselines.set(id, baseline);
  }
  const checkDependency = dep => {
    const target = entities.get(identity(dep));
    const owner = dep.owner_terrarium ?? dep.ownerTerrarium ?? null;
    if (!target || String(dep.version) !== target.version || owner !== target.owner_terrarium) fail('Dependency has missing, drifting or wrong-owner source version');
  };
  for (const entity of entities.values()) {
    if (entity.basis.scope !== 'installation') {
      if (!ids.has(entity.owner_terrarium) || entity.basis.contextEpoch !== baselines.get(entity.owner_terrarium).context_epoch) fail('Entity basis is missing or belongs to a stale context');
    }
    if (String(entity.basis.registryVersion) !== registryPub.version) fail('Entity registry version is stale');
    if (entity.root === 'T' && (entity.media?.ownerTerrarium || entity.media?.owner) !== entity.owner_terrarium) fail('Media ownership differs from source basis');
    if (entity.root === 'R') {
      const profile = JSON.parse(filePublisher.retainedPayload(entity).toString('utf8'));
      if (!validateProfile(profile, { terrariumId: entity.owner_terrarium, residentId: entity.basis.residentId || path.basename(entity.path, '.json') }).valid) fail('Profile source identity or schema is invalid');
    }
    for (const dependency of entity.dependencies) checkDependency(dependency);
  }
  for (const dependency of dependencyIndex) checkDependency(dependency);
  const supplied = new Map(resolvedInventory.filter(entry => entry.root !== 'A').map(entry => [identity(entry), entry]));
  if (supplied.size !== entities.size) fail('Resolved inventory is incomplete or duplicated');
  for (const [key, entity] of entities) {
    const suppliedEntity = supplied.get(key);
    if (!suppliedEntity || String(suppliedEntity.version) !== entity.version ||
        (suppliedEntity.owner_terrarium ?? suppliedEntity.ownerTerrarium ?? null) !== entity.owner_terrarium) fail('Resolved inventory conflicts with committed source catalog');
  }
  const inventory = [...entities.values()].map(entity => ({ root: entity.root, entity: entity.entity, version: entity.version,
    owner_terrarium: entity.owner_terrarium, basis: entity.basis, media: entity.media, dependencies: entity.dependencies, publication_digest: entity.digest }));
  inventory.push({ root: 'A', entity: 'sensor-authority.db', version: authorityCursor.sequence, owner_terrarium: null, digest: authorityCursor.digest });
  inventory.sort((a, b) => Buffer.compare(Buffer.from(identity(a)), Buffer.from(identity(b))));
  return { inventory, registryVersion: registryPub.version, dependencyDigest: sha256Hex(canonicalJson({ inventory, dependencyIndex })) };
}

module.exports = { resolveClosure };
