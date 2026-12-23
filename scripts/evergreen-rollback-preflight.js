'use strict';
const fs = require('fs');
const path = require('path');
const { createHash } = require('node:crypto');
const { validateOccupancyAuthority } = require('../lib/occupancy-authority');
const { cameraFilesPresent } = require('../lib/camera-retirement-store');

function parseArgs(argv) {
  if (argv.length !== 2 || argv[0] !== '--max-schema' || !/^\d+$/.test(argv[1])) throw new Error('Usage: --max-schema <n>');
  return Number(argv[1]);
}
// A baseline-only pass cannot establish that an older reader may replay the
// installation. Inspect local coordination records without opening cameras.
function pendingPublication(fsImpl, registryFile) {
  const errors = [];
  for (const suffix of ['publication-journal', 'camera-review', 'camera-disposals', 'camera-restore']) {
    const file = `${registryFile}.${suffix}`;
    let stat;
    try { stat = fsImpl.lstatSync(file); }
    catch (error) {
      if (error.code !== 'ENOENT') errors.push('registry: cannot verify publication state');
      continue;
    }
    if (suffix === 'publication-journal') {
      errors.push('registry: publication pending; recover with a compatible build before rollback');
      continue;
    }
    try {
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 32 * 1024 * 1024) throw new Error();
      const record = JSON.parse(fsImpl.readFileSync(file, 'utf8'));
      if (suffix === 'camera-restore' && (!record?.value ||
          createHash('sha256').update(JSON.stringify(record.value)).digest('hex') !== record.digest)) throw new Error();
      const pending = suffix === 'camera-restore' ? record.value.repairs : record;
      if (!Array.isArray(pending) || pending.length) errors.push('registry: camera recovery pending; resolve before rollback');
    } catch { errors.push('registry: cannot verify camera recovery state'); }
  }
  return errors;
}
function scan({ fsImpl = fs, notesDir, maxSchema, loadRegistry }) {
  const root = path.resolve(notesDir);
  const registryFile = path.join(root, 'terrariums.json');
  let registry;
  try { registry = loadRegistry ? loadRegistry({ strict: true }) : JSON.parse(fsImpl.readFileSync(registryFile, 'utf8')); }
  catch (error) { return { checked: 0, errors: [`registry: unreadable or invalid (${error.message})`] }; }
  const items = registry && typeof registry === 'object' && !Array.isArray(registry) && Array.isArray(registry.terrariums) ? registry.terrariums : null;
  const errors = pendingPublication(fsImpl, registryFile);
  if (!items) return { checked: 0, errors: ['registry: terrariums must be an array'] };
  const seen = new Set();
  for (const item of items) {
    if (!item || typeof item !== 'object' || Array.isArray(item) || typeof item.id !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(item.id)) { errors.push('registry: invalid terrarium entry'); continue; }
    if (seen.has(item.id)) errors.push(`${item.id}: duplicate ID`); seen.add(item.id);
    try {
      if (cameraFilesPresent({ fs: fsImpl, path, authDir: path.join(root, 'auth'), terrariumId: item.id }, true)) {
        errors.push('registry: conflicting camera files; verify ownership before rollback');
      }
    } catch { errors.push('registry: cannot verify camera file ownership'); }
    if (!['animal', 'reference'].includes(item.role || 'animal')) errors.push(`${item.id}: invalid role`);
    if (item.camera !== undefined && (typeof item.camera !== 'object' || item.camera === null || Array.isArray(item.camera))) errors.push(`${item.id}: invalid camera configuration`);
    if (item.camera !== undefined && (typeof item.camera !== 'object' || item.camera === null || Array.isArray(item.camera))) continue;
    if (item.role === 'reference') continue;
    const baseline = path.resolve(root, item.id, 'enclosure_baseline.json');
    const relative = path.relative(root, baseline);
    if (relative.startsWith('..') || path.isAbsolute(relative)) { errors.push(`${item.id}: unsafe baseline path`); continue; }
    let value, stat;
    try {
      let cursor = root;
      for (const component of path.relative(root, baseline).split(path.sep)) {
        cursor = path.join(cursor, component);
        if (fsImpl.lstatSync(cursor).isSymbolicLink()) throw new Error('baseline path contains a symlink component');
      }
      stat = fsImpl.lstatSync(baseline);
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('baseline must be a regular non-symlink file');
      const realRoot = fsImpl.realpathSync(root);
      const realFile = fsImpl.realpathSync(baseline);
      const contained = path.relative(realRoot, realFile);
      if (contained.startsWith('..') || path.isAbsolute(contained)) throw new Error('baseline resolves outside notes directory');
      value = JSON.parse(fsImpl.readFileSync(baseline, 'utf8'));
    } catch (error) { errors.push(`${item.id}: unreadable/malformed baseline (${error.message})`); continue; }
    const schema = value && Number.isInteger(value.schema_version) ? value.schema_version : null;
    if (schema === null || schema < 1) { errors.push(`${item.id}: invalid schema ${String(schema)}`); continue; }
    if (schema > maxSchema) { errors.push(`${item.id}: invalid/higher schema ${String(schema)}`); continue; }
    if (!validateOccupancyAuthority(value).valid) errors.push(`${item.id}: invalid occupancy authority`);
  }
  return { checked: [...seen].filter(id => items.find(item => item?.id === id && item.role !== 'reference')).length, errors };
}
function main(argv = process.argv.slice(2), env = process.env, io = process) {
  let maxSchema; try { maxSchema = parseArgs(argv); } catch (error) { io.stderr.write(`${error.message}\n`); return 2; }
  const result = scan({ fsImpl: io.fs || fs, notesDir: env.NOTES_DIR || path.join(process.cwd(), 'notes'), maxSchema });
  if (result.errors.length) { io.stderr.write(`Rollback preflight failed:\n${result.errors.map(error => `- ${error}`).join('\n')}\n`); return 1; }
  io.stdout.write(`Rollback preflight passed; checked ${result.checked} terrarium baseline(s).\n`); return 0;
}
if (require.main === module) process.exitCode = main();
module.exports = { parseArgs, scan, main };
