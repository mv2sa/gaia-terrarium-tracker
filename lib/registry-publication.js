'use strict';

function createRegistryPublication({ fs, path, registryFile, notesDir, terrariumIdPattern, durableWrite, directorySync }) {
  const journalFile = `${registryFile}.publication-journal`;
  const notesRoot = path.resolve(notesDir);
  const inside = target => {
    const root = notesRoot; const candidate = path.resolve(target);
    return candidate === root || candidate.startsWith(`${root}${path.sep}`);
  };
  const pending = (message, cause) => Object.assign(new Error(message), { code: 'REGISTRY_PUBLICATION_PENDING', retryable: true, cause });
  function readJournal() {
    let value;
    try { value = JSON.parse(fs.readFileSync(journalFile, 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return null; throw pending('Registry publication journal is corrupt.', error); }
    if (!value || value.version !== 1 || typeof value.registry !== 'string' || !Array.isArray(value.manifests) ||
      value.manifests.some(item => !item || typeof item.path !== 'string' || typeof item.bytes !== 'string' || !inside(item.path))) {
      throw pending('Registry publication journal is invalid.');
    }
    const seen = new Set();
    for (const item of value.manifests) {
      const relative = path.relative(notesRoot, path.resolve(item.path));
      const parts = relative.split(path.sep);
      if (parts.length !== 2 || parts[1] !== 'terrarium.json' || !terrariumIdPattern.test(parts[0]) || seen.has(item.path)) throw pending('Registry publication journal is invalid.');
      seen.add(item.path);
      try {
        const manifest = JSON.parse(Buffer.from(item.bytes, 'base64').toString('utf8'));
        if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest) || manifest.id !== parts[0]) throw new Error('manifest identity');
      } catch (error) { throw pending('Registry publication journal is invalid.', error); }
    }
    try {
      const registry = JSON.parse(Buffer.from(value.registry, 'base64').toString('utf8'));
      if (!registry || typeof registry !== 'object' || Array.isArray(registry) || !Array.isArray(registry.terrariums) ||
        registry.terrariums.some(item => !item || typeof item !== 'object' || typeof item.id !== 'string' || !terrariumIdPattern.test(item.id)) ||
        new Set(registry.terrariums.map(item => item.id)).size !== registry.terrariums.length) throw new Error('registry');
    } catch (error) { throw pending('Registry publication journal is invalid.', error); }
    return value;
  }
  function applyJournal(journal) {
    try {
      for (const item of [...journal.manifests].sort((a, b) => a.path.localeCompare(b.path))) {
        fs.mkdirSync(path.dirname(item.path), { recursive: true });
        durableWrite(fs, item.path, Buffer.from(item.bytes, 'base64'));
      }
      durableWrite(fs, registryFile, Buffer.from(journal.registry, 'base64'));
      directorySync(fs, path.dirname(registryFile));
      fs.rmSync(journalFile, { force: true }); directorySync(fs, path.dirname(journalFile));
    } catch (error) { throw pending('Registry publication remains pending.', error); }
  }
  function recoverPendingPublication() { const journal = readJournal(); if (journal) applyJournal(journal); return Boolean(journal); }
  function collect(publish, registry) {
    const manifests = new Map();
    const add = terrarium => {
      if (!terrarium || typeof terrarium.id !== 'string' || !terrariumIdPattern.test(terrarium.id)) throw new Error('Invalid registry manifest target.');
      const target = path.join(notesDir, terrarium.id, 'terrarium.json');
      manifests.set(target, Buffer.from(JSON.stringify(terrarium, null, 2), 'utf8'));
    };
    if (typeof publish === 'function') publish(registry, add);
    return [...manifests].map(([target, bytes]) => ({ path: target, bytes: bytes.toString('base64') })).sort((a, b) => a.path.localeCompare(b.path));
  }
  function publishSync(registry, publish) {
    if (!registry || typeof registry !== 'object' || Array.isArray(registry) || !Array.isArray(registry.terrariums) ||
      registry.terrariums.some(item => !item || typeof item !== 'object' || Array.isArray(item) ||
        typeof item.id !== 'string' || !terrariumIdPattern.test(item.id)) ||
      new Set(registry.terrariums.map(item => item.id)).size !== registry.terrariums.length) {
      throw new Error('Invalid registry snapshot.');
    }
    const journal = { version: 1, registry: Buffer.from(JSON.stringify(registry, null, 2), 'utf8').toString('base64'), manifests: collect(publish, registry) };
    let journalDurable = false;
    try {
      durableWrite(fs, journalFile, JSON.stringify(journal)); directorySync(fs, path.dirname(journalFile));
      journalDurable = true; applyJournal(journal);
    } catch (error) {
      if (!journalDurable) throw error;
      throw error;
    }
  }
  return { journalFile, recoverPendingPublication, publishSync, publish: async (...args) => publishSync(...args) };
}

module.exports = { createRegistryPublication };
