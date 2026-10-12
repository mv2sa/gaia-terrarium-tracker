'use strict';

const fs = require('fs');
const path = require('path');
const { assertNotSecretPath } = require('./file-admission');

async function seedFileInventory({ publisher, roots, registry }) {
  const publications = [];
  const walk = directory => fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
    .flatMap(entry => entry.isDirectory() ? walk(path.join(directory, entry.name)) : [path.join(directory, entry.name)]);
  for (const root of ['N', 'R', 'T']) {
    for (const file of walk(roots[root])) {
      const relative = path.relative(roots[root], file).split(path.sep).join('/');
      if (relative.startsWith('.') || relative === 'keeper-continuity/reservations.json') continue;
      try { assertNotSecretPath(relative); } catch (error) { if (error.code === 'SECRET_EXCLUDED') continue; throw error; }
      const owner = root === 'T' ? registry.mediaOwners?.[relative] : relative.split('/')[0];
      if (root === 'T' && !registry.terrariums.some(terrarium => terrarium.id === owner)) throw new Error('Generated media has no explicit registered ownership');
      const global = root === 'N' && ['terrariums.json', 'keeper-continuity/events.json'].includes(relative);
      const category = root === 'T' ? 'media' : root === 'R' ? 'profile' : relative === 'terrariums.json' ? 'registry'
        : relative === 'keeper-continuity/events.json' ? 'continuity' : /-observations\.jsonl$/.test(relative) ? 'obs'
          : /care\/resident-(weights|lengths)\.jsonl$/.test(relative) ? 'care' : /preferences\.json$/.test(relative) ? 'prefs'
            : /enclosure_baseline\.(json|txt)$/.test(relative) ? 'baseline' : /config\.json$/.test(relative) ? 'config' : 'safe-unclassified';
      const operationId = `seed-entity-${publications.length + 1}`;
      const bytes = fs.readFileSync(file);
      const intent = { operationId, writerId: 'enhanced-seed', root, path: relative, category, operation: 'replace',
        seed: true, beforeVersion: '0', afterVersion: '1', expectedBytes: bytes,
        basis: global ? { scope: 'installation', registryVersion: registry.version } :
          { scope: 'terrarium', terrariumId: owner, registryVersion: registry.version, contextEpoch: registry.contexts[owner] },
        ...(category === 'media' ? { media: { ownerTerrarium: owner, mtimeMs: fs.statSync(file).mtimeMs, provenance: 'generated-publisher' } } : {}) };
      publisher.prepare(intent);
      publications.push(await publisher.commit(operationId, () => {}));
    }
  }
  return publications;
}

module.exports = { seedFileInventory };
