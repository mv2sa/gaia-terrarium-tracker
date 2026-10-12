'use strict';

const { contextEpoch, validateOccupancyAuthority } = require('./occupancy-authority');
const { writeFileAtomicDurable, fsyncDirectory } = require('./atomic-write');

const PENDING_FILE = '.residentless-creation.json';
function emptyAuthority(timezone, provenance = { source: 'residentless-creation' }) {
  const authority = { bioactive: false, schema_version: 1, primary_resident_id: null, resident: null, residents: [], periods: [], installation_timezone: timezone, provenance: { ...provenance } };
  authority.context_epoch = contextEpoch(authority);
  if (!validateOccupancyAuthority(authority).valid) throw new Error('Invalid resident-less authority');
  return authority;
}

function createResidentlessPublication({ fs, path, notesDir, writeFileAtomic, saveRegistry, loadRegistry, mutateRegistryDurably }) {
  const durable = (file, value) => typeof fs.openSync === 'function' && typeof fs.fsyncSync === 'function'
    ? writeFileAtomicDurable(fs, file, value) : writeFileAtomic(file, value);
  const pendingPath = id => path.join(notesDir, id, PENDING_FILE);
  const validId = id => typeof id === 'string' && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id);
  const assertId = id => { if (!validId(id)) throw new Error('Invalid resident-less terrarium id'); };
  const write = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true }); durable(file, typeof value === 'string' ? value : JSON.stringify(value, null, 2)); };
  const assertManifest = (id, manifest) => {
    if (!manifest || manifest.id !== id || typeof manifest.name !== 'string' || !manifest.name.trim()) throw new Error('Invalid resident-less manifest');
    if (Object.prototype.hasOwnProperty.call(manifest, 'resident') || Object.prototype.hasOwnProperty.call(manifest, 'species')) throw new Error('Resident-less manifest contains identity');
  };
  const assertRegistry = (id, registry, manifest) => {
    if (!registry || !Array.isArray(registry.terrariums) || JSON.stringify(registry.terrariums.find(item => item?.id === id)) !== JSON.stringify(manifest)) throw new Error('Invalid resident-less registry');
  };
  const remove = file => { fs.rmSync(file, { force: true }); if (typeof fsyncDirectory === 'function' && fs.openSync) fsyncDirectory(fs, path.dirname(file)); };
  const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
  const artifact = (file, expected, label) => {
    if (fs.existsSync(file)) {
      let current;
      try { current = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (error) { throw new Error(`Invalid resident-less ${label}: ${error.message}`); }
      if (!same(current, expected)) throw new Error(`Resident-less ${label} conflict`);
    } else write(file, expected);
  };
  const registryNext = (current, marker) => {
    if (!current || !Array.isArray(current.terrariums)) throw new Error('Invalid current resident-less registry');
    const existing = current.terrariums.find(item => item?.id === marker.id);
    if (existing && !same(existing, marker.terrarium)) throw new Error(`Resident-less registry conflict: ${marker.id}`);
    if (existing) return current;
    const wantsDefault = marker.registry.default_terrarium === marker.id;
    return {
      ...current,
      default_terrarium: current.default_terrarium || (wantsDefault ? marker.id : null),
      terrariums: [...current.terrariums, marker.terrarium]
    };
  };
  const publishRegistry = marker => {
    if (typeof mutateRegistryDurably === 'function') {
      return mutateRegistryDurably(current => registryNext(current, marker));
    }
    const current = loadRegistry({ strict: true });
    const next = registryNext(current, marker);
    if (next !== current) saveRegistry(next);
    return next;
  };
  const complete = marker => {
    const dir = path.join(notesDir, marker.id);
    artifact(path.join(dir, 'enclosure_baseline.json'), marker.baseline, 'baseline');
    const markdownFile = path.join(dir, 'enclosure_baseline.txt');
    const markdown = '# Habitat baseline\n\nNo active residents.\n';
    if (fs.existsSync(markdownFile)) {
      if (fs.readFileSync(markdownFile, 'utf8') !== markdown) throw new Error('Resident-less Markdown conflict');
    } else write(markdownFile, markdown);
    artifact(path.join(dir, 'terrarium.json'), marker.terrarium, 'manifest');
    const result = publishRegistry(marker);
    if (result && typeof result.then === 'function') {
      return result.then(() => remove(pendingPath(marker.id)));
    }
    remove(pendingPath(marker.id));
    return undefined;
  };
  async function publish({ id, terrarium, registry, baseline }) {
    let createdDirectory = false;
    try {
      assertId(id); assertManifest(id, terrarium); assertRegistry(id, registry, terrarium);
      if (!validateOccupancyAuthority(baseline).valid) throw new Error('Invalid resident-less authority');
      const dir = path.join(notesDir, id);
      if (!fs.existsSync(dir)) { fs.mkdirSync(dir, { recursive: true }); createdDirectory = true; }
      else if (!fs.existsSync(pendingPath(id))) throw new Error('Resident-less target directory already exists');
      const marker = { version: 2, id, terrarium, baseline, registry };
      if (fs.existsSync(pendingPath(id))) {
        const existing = JSON.parse(fs.readFileSync(pendingPath(id), 'utf8'));
        if (!same(existing, marker)) throw new Error('Resident-less pending marker conflict');
      } else write(pendingPath(id), marker);
      await complete(marker);
    } catch (error) {
      if (createdDirectory && !fs.existsSync(pendingPath(id))) {
        try { fs.rmdirSync(path.join(notesDir, id)); } catch (_) {}
      }
      error.residentlessPending = fs.existsSync(pendingPath(id)); throw error;
    }
  }
  async function recover() {
    if (!fs.existsSync(notesDir)) return [];
    const recovered = [];
    for (const entry of fs.readdirSync(notesDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !fs.existsSync(pendingPath(entry.name))) continue;
      const marker = JSON.parse(fs.readFileSync(pendingPath(entry.name), 'utf8'));
      assertId(entry.name); assertManifest(entry.name, marker.terrarium); assertRegistry(entry.name, marker.registry, marker.terrarium);
      if (marker.id !== entry.name || !validateOccupancyAuthority(marker.baseline).valid) throw new Error(`Invalid pending resident-less creation: ${entry.name}`);
      await complete(marker);
      recovered.push(entry.name);
    }
    return recovered;
  }
  return { emptyAuthority, publish, recover, pendingPath };
}
module.exports = { createResidentlessPublication, emptyAuthority };
