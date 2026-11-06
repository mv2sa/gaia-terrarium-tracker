'use strict';

const { readRestoreEntryBuffer: readZipEntryBuffer } = require('./restore-archive-source');
const { parseExactRegistryBytes } = require('./json-number-exactness');

function registryConflict() {
  return Object.assign(new Error('Archived registry does not match the selected enclosure metadata.'), {
    code: 'RESTORE_REGISTRY_CONFLICT', status: 409
  });
}

function validateSelectiveRegistry(registry, manifest) {
  if (!registry || typeof registry !== 'object' || Array.isArray(registry) || !Array.isArray(registry.terrariums)) throw registryConflict();
  if ((registry.default_terrarium ?? null) !== manifest.default_terrarium) throw registryConflict();
  const summaries = new Map(manifest.terrariums.map(item => [item.id, item]));
  const seen = new Set();
  for (const entry of registry.terrariums) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) || seen.has(entry.id) || !summaries.has(entry.id)) throw registryConflict();
    seen.add(entry.id);
    const expected = {
      id: entry.id, name: entry.name || entry.id, role: entry.role || 'animal',
      has_camera: entry.has_camera !== false, has_sensors: entry.has_sensors !== false
    };
    const summary = summaries.get(entry.id);
    if (Object.keys(expected).some(key => summary[key] !== expected[key])) throw registryConflict();
  }
  if (seen.size !== summaries.size) throw registryConflict();
  return registry;
}

async function readSelectiveArchivedRegistry(source, manifest, options = {}) {
  if (!manifest.files.some(file => file.path === 'notes/terrariums.json')) throw registryConflict();
  const bytes = await readZipEntryBuffer(source, 'notes/terrariums.json', options);
  return validateSelectiveRegistry(parseExactRegistryBytes(bytes), manifest);
}

module.exports = { readSelectiveArchivedRegistry };
