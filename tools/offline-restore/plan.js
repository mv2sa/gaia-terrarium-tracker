'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createResidentLifecycleService } = require('../../lib/services/resident-lifecycle');
const { createRegistryService } = require('../../lib/services/registry');
const { validateOccupancyAuthority } = require('../../lib/occupancy-authority');
const { REGENERATION_NOTICE } = require('../../lib/occupancy-persistence');
const { validateMarker } = require('../../lib/app-data-format-marker-core');
const { validateRestoreTerrariumIds } = require('../../lib/restore-preview');
const { check, same, keys, validHash, validId, read, parse, digest, fingerprint, inventory, MiB, fileAt } = require('./files');
const { readStage, reconstruct } = require('./staging');

const registry = 'notes/terrariums.json';
const review = `${registry}.camera-review`;
const journal = id => `notes/${id}/enclosure_baseline.json.restore-repair-journals/${id}.json`;
const descriptor = data => Object.hasOwn(data, 'default_terrarium')
  ? { exists: true, value: data.default_terrarium } : { exists: false };
const decode = part => parse(Buffer.from(part.bytes, 'base64'));

function validateStore({ roots, config, files, json }) {
  const marker = 'state/app-data-format.json';
  const markerData = validateMarker(json(marker, 65536));
  // A verified isolated restore requires its own recovery-evidence and
  // completed-job chain. An orphaned marker cannot establish ordinary custody.
  check(files.get(marker).sha256 === config.marker && markerData.app_data_format_version === 2 &&
    ['supervised_occupancy_schema_v2', 'fresh_source_install'].includes(markerData.initialized_from));
  for (const [key, info] of files) {
    if (key.startsWith('state/')) check(key === marker);
    check(!key.includes('.mutation-lock') && !key.endsWith('.publication-journal') &&
      !key.includes('.lifecycle-journals/') && !key.endsWith('.camera-restore'));
    if (key.startsWith(`${registry}.`)) check([review, `${review}.bindings`, `${registry}.camera-disposals`].includes(key));
    if (key.includes('.restore-repair-journals')) {
      const id = key.split('/')[1];
      check(validId(id) && (key === journal(id) || key === path.dirname(journal(id)) && info.size === undefined));
      if (key === journal(id)) check(info.sha256 === config.repairs[id]);
    }
  }
  const data = json(registry, 16 * MiB);
  const service = createRegistryService({ fs, path, registryFile: fileAt(roots, registry), notesDir: roots.notes,
    logger: { error: () => check(false) } });
  same(service.loadRegistry({ strict: true, raw: true }), data);
  const visible = new Map(data.terrariums.map(item => [item.id, item]));
  check(visible.size > 0 && visible.has(data.default_terrarium));
  for (const id of config.enclosures) validateRestoreTerrariumIds({ terrariums: [{ id }] });
  return { visible, data };
}

function discover({ config, roots, files }) {
  const expected = Object.keys(config.repairs).sort();
  let remaining = 32 * MiB;
  for (const id of expected) {
    const info = files.get(journal(id));
    check(info.sha256 === config.repairs[id] && info.size <= 8 * MiB);
    remaining -= info.size;
  }
  check(remaining >= 0);
  // The journal's absolute Markdown target names the *server* path. Resolve
  // every discovery read through the actual mount; never follow that target.
  const notesDir = config.bindings.notes.destination;
  const map = file => {
    const relative = path.relative(notesDir, file);
    check(!relative.startsWith('..'));
    return path.join(roots.notes, relative);
  };
  const lifecycle = createResidentLifecycleService({ fs: {
    readdirSync: (file, opts) => fs.readdirSync(map(file), opts),
    lstatSync: file => fs.lstatSync(map(file)),
    readFileSync: file => read(map(file), 8 * MiB).bytes
  } });
  same(lifecycle.discoverRestoreRepairIds({ notesDir, terrariumIdPattern: /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/ }), expected);
}

// A Room Reference can have published baseline files but no lifecycle repair.
// Use the staged write set (not the archive roster) for both kinds of row.
function validateGeneration({ files, visible, direct }, id, job, { entries, plan, generateBaselineMarkdown }) {
  const name = `notes/${id}/enclosure_baseline.json`;
  const md = `notes/${id}/enclosure_baseline.txt`;
  const written = job ? job.filesWritten.includes(name)
    : visible.has(id) || (files.get(name)?.sha256 ?? null) !== direct.preimages[name];
  const marker = files.get(`${md}.regeneration-required`);
  if (marker) check(marker.sha256 === digest(REGENERATION_NOTICE));
  if (!written && !job?.filesWritten.includes(md)) return;
  if (entries[md]) {
    // The writer permits text alone only beside absent JSON or an archived,
    // retained companion already matched to the frozen review by verifySnapshots.
    if (!written) {
      check(!entries[name]);
      if (files.has(name)) check(validHash(files.get(name).sha256) && job.targetSnapshots[name] === files.get(name).sha256);
    }
    check(!marker && files.get(md)?.sha256 === digest(entries[md].buffer));
  } else if (!marker) {
    const authority = parse(entries[name].buffer);
    const generated = generateBaselineMarkdown(authority, plan.target[id], { authority: true });
    check(files.get(md)?.sha256 === digest(generated));
  }
}

function validateRepair(context, id, job, { entries, plan }) {
  const { files, json, visible, data } = context;
  const current = visible.get(id);
  const intent = json(journal(id), 8 * MiB);
  const authority = decode(intent.target_authority);
  const row = decode(intent.target_registry);
  const expected = job ? job.registryPlan.expected[id] : null;
  const before = job ? job.registryChange.registry : data;
  check(intent.version === 2 && intent.publication_completed === false && row.id === id &&
    (row.role === undefined || row.role === 'animal'));
  check(authority.schema_version === 2 && validateOccupancyAuthority(authority).valid &&
    intent.target_authority.epoch === authority.context_epoch);
  const primary = authority.residents.find(item => item.id === authority.primary_resident_id);
  same(intent.alias_intent, primary ? { name: primary.name, species: primary.species } : null);
  same(row.resident, primary && !job ? primary.name || primary.id : primary?.name);
  same(row.species, primary && !job ? primary.species || '' : primary?.species);
  if (expected) same(decode(intent.expected_registry), expected);
  else same(intent.expected_registry, { exists: false, bytes: null, hash: null });
  same(decode(intent.expected_registry_default), descriptor(before));
  same(decode(intent.target_registry_default), descriptor(data));
  if (current) same(row, current);
  else check(!expected);
  const name = `notes/${id}/enclosure_baseline.json`;
  const md = `notes/${id}/enclosure_baseline.txt`;
  const original = intent.expected_authority;
  check(typeof original.exists === 'boolean' && (original.exists ? validHash(original.hash) : original.hash === null));
  const landed = files.get(name)?.sha256 === intent.target_authority.hash;
  check(landed || (!current && (files.get(name)?.sha256 ?? null) === original.hash));
  if (!landed && original.exists) {
    const retained = json(name, 16 * MiB);
    check(retained.schema_version === 2 && validateOccupancyAuthority(retained).valid);
  }
  if (intent.markdown && landed && files.get(md)?.sha256 !== intent.markdown.hash) {
    // Identical JSON alone cannot tell whether an absent addition was written.
    // Retain only an authenticated, untouched Markdown preimage in that case.
    check(!current && original.hash === intent.target_authority.hash);
    if (job) check(!job.filesWritten.includes(name) && !job.filesWritten.includes(md));
    const preimages = job ? job.targetSnapshots : context.direct.preimages;
    check(Object.hasOwn(preimages, md) && (files.get(md)?.sha256 ?? null) === preimages[md]);
  }
  same(row, plan.target[id]);
  check(digest(entries[name].buffer) === intent.target_authority.hash);
  same(intent.markdown?.hash, entries[md] && digest(entries[md].buffer));
  if (job) {
    check(job.restoredEpochs[id] === authority.context_epoch);
    same(job.baselineJsonSnapshots[name], { exists: original.exists, sha256: original.hash });
  } else same(original.hash, context.direct.preimages[name]);
}

function cameraReviews({ files, json, config }) {
  const disposal = `${registry}.camera-disposals`;
  if (files.has(disposal)) same(json(disposal), []);
  const held = files.has(review) ? json(review) : [];
  check(Array.isArray(held) && held.every(validId) && held.length === new Set(held).size);
  const bindings = `${review}.bindings`;
  const known = new Map();
  const previous = files.has(bindings) && json(bindings);
  if (files.has(bindings)) {
    keys(previous, ['registry', 'entries']);
    check(typeof previous.registry === 'string' && /^\d+:\d+:\d+$/.test(previous.registry) && Array.isArray(previous.entries));
    for (const pair of previous.entries) {
      check(Array.isArray(pair) && pair.length === 2 && validId(pair[0]) && validHash(pair[1]) && !known.has(pair[0]));
      known.set(...pair);
    }
  }
  // Match the server's exact registration + file + repair identity tuple,
  // using the deployment's device number even on a different rescue kernel.
  const identity = (info, camera) => [config.runtimeDevice, info.inode,
    ...(camera ? [info.size] : []), info.changed].join(':');
  return (id, binding, registered) => {
    const root = 'notes/auth/camera-credentials';
    const active = files.get(`${root}/${id}.json`);
    const inactive = files.get(`${root}/.${id}.json.disconnecting`);
    check(!(active && inactive));
    if (held.includes(id)) return 'held';
    if (!active && !inactive) return 'vacant';
    check(config.runtimeDevice !== null && registered && active && !inactive && files.has(review) &&
      previous.registry === identity(files.get(registry)) && files.has(journal(id)));
    const stamp = fingerprint([identity(active, true), binding, identity(files.get(journal(id)))]);
    check(known.get(id) === stamp);
    return 'reviewed';
  };
}

function transitions(context, active, reconstruction) {
  const { config, data, visible, files } = context;
  const job = active?.job;
  if (job) {
    const { registryPlan: plan } = job;
    same(plan.topLevel.target.default_terrarium, descriptor(data));
    const before = job.registryChange.registry;
    check(new Set(before.terrariums.map(item => item.id)).size === before.terrariums.length);
    check(job.registryChange.created.some(id => visible.has(id) && Object.hasOwn(config.repairs, id)));
    for (const id of config.enclosures) {
      if (visible.has(id)) same(plan.target[id], visible.get(id));
      else check(plan.expected[id] === null);
    }
  } else {
    check(Object.keys(config.repairs).some(id => visible.has(id)));
  }
  const clearance = cameraReviews(context);
  const absent = [], present = [];
  const byEnclosure = new Map(config.enclosures.map(id => [id, []]));
  for (const [key, info] of files) {
    const [root, id, leaf] = key.split('/');
    if (root === 'notes' && leaf) byEnclosure.get(id)?.push([key, info]);
  }
  const reviewRows = config.enclosures.map(id => {
    const repair = Object.hasOwn(config.repairs, id);
    const registered = visible.has(id);
    const name = `notes/${id}/enclosure_baseline.json`;
    if (repair) {
      validateRepair(context, id, job, reconstruction);
      (registered ? present : absent).push(journal(id));
    } else if (job.registryPlan.target[id].role !== 'reference') {
      const baseline = context.json(name, 16 * MiB);
      check(baseline.schema_version === 2 && validateOccupancyAuthority(baseline).valid);
    }
    validateGeneration(context, id, job, reconstruction);
    const addition = job ? job.registryPlan.expected[id] === null : repair;
    const camera = addition ? clearance(id, active?.binding, registered) : 'unchanged';
    const contents = byEnclosure.get(id);
    return { id, registered, repair, camera, count: contents.filter(([, info]) => info.size !== undefined).length,
      registration: fingerprint(visible.get(id) ?? null),
      baseline: files.get(name)?.sha256 ?? null, files: fingerprint(contents) };
  });
  return { reviewRows, moves: [...absent, ...present, ...(active?.moves || [])] };
}

async function prepare(boundary) {
  const { roots, seal, config } = boundary;
  const files = inventory(roots);
  function json(key, max = MiB) {
    const { info, bytes } = read(fileAt(roots, key), max);
    same(info, files.get(key));
    return parse(bytes);
  }
  const context = { roots, config, json, files, direct: boundary.direct, archive: boundary.archive };
  Object.assign(context, validateStore(context));
  discover(context);
  const active = await readStage(context);
  const changes = transitions(context, active, await reconstruct(context, active));
  boundary.verify();
  same(inventory(roots), files);
  return { version: 1, seal, operation: config.operation, kind: config.origin.kind, ...changes, files: [...files] };
}

module.exports = { prepare };
