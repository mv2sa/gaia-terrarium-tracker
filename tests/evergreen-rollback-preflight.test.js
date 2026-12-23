'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { parseArgs, scan, main } = require('../scripts/evergreen-rollback-preflight');
const { contextEpoch } = require('../lib/occupancy-authority');

const roots = [];
afterAll(() => { roots.splice(0).forEach(root => fs.rmSync(root, { recursive: true, force: true })); });
function rootWith(registry, baselines = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rollback-preflight-')); roots.push(root);
  fs.writeFileSync(path.join(root, 'terrariums.json'), registry === undefined ? '' : JSON.stringify(registry));
  for (const [id, value] of Object.entries(baselines)) { fs.mkdirSync(path.join(root, id), { recursive: true }); if (value !== null) fs.writeFileSync(path.join(root, id, 'enclosure_baseline.json'), value); }
  return root;
}
const valid = value => {
  const authority = { schema_version: value, installation_timezone: 'UTC', residents: [], periods: [], primary_resident_id: null, provenance: { source: 'test' } };
  authority.context_epoch = contextEpoch(authority);
  return JSON.stringify(authority);
};

test('accepts arbitrary strict IDs and skips reference zones without writing', () => {
  const root = rootWith({ terrariums: [{ id: 'moss-house_7', role: 'animal' }, { id: 'reference-2', role: 'reference' }] }, { 'moss-house_7': valid(2) });
  const before = fs.readFileSync(path.join(root, 'terrariums.json')); expect(scan({ notesDir: root, maxSchema: 2 })).toEqual({ checked: 1, errors: [] }); expect(fs.readFileSync(path.join(root, 'terrariums.json'))).toEqual(before);
});

test.each([
  ['null registry', null, {}, 'registry: terrariums must be an array'],
  ['duplicate', { terrariums: [{ id: 'a' }, { id: 'a' }] }, { a: valid(1) }, 'a: duplicate ID'],
  ['unsafe id', { terrariums: [{ id: '../outside' }] }, {}, 'registry: invalid terrarium entry'],
  ['bad camera', { terrariums: [{ id: 'a', camera: null }] }, { a: valid(1) }, 'a: invalid camera configuration'],
  ['missing baseline', { terrariums: [{ id: 'a' }] }, {}, 'a: unreadable/malformed baseline'],
  ['malformed baseline', { terrariums: [{ id: 'a' }] }, { a: '{bad' }, 'a: unreadable/malformed baseline'],
  ['higher schema', { terrariums: [{ id: 'a' }] }, { a: valid(3) }, 'a: invalid/higher schema 3']
])('rejects %s', (_name, registry, baselines, message) => { const root = rootWith(registry, baselines); expect(scan({ notesDir: root, maxSchema: 2 }).errors).toEqual(expect.arrayContaining([expect.stringContaining(message)])); });

test('strict argument parsing rejects unknown, missing, duplicate, apply, and malformed values', () => {
  for (const args of [[], ['--unknown', '2'], ['--max-schema'], ['--max-schema', '2', '--max-schema', '2'], ['--max-schema', '2', '--apply'], ['--max-schema', '-1']]) expect(() => parseArgs(args)).toThrow('Usage:');
});

test.each(['camera-review', 'camera-disposals'])('preflight holds only unresolved %s entries without changing storage', suffix => {
  const notesDir = rootWith({ terrariums: [{ id: 'a' }] }, { a: valid(1) });
  const marker = path.join(notesDir, `terrariums.json.${suffix}`);
  fs.writeFileSync(marker, '["pending"]');
  expect(scan({ notesDir, maxSchema: 1 }).errors).toEqual(['registry: camera recovery pending; resolve before rollback']);
  expect(fs.readFileSync(marker, 'utf8')).toBe('["pending"]');
  fs.writeFileSync(marker, '[]');
  expect(scan({ notesDir, maxSchema: 1 })).toEqual({ checked: 1, errors: [] });
});

test('completed recovery adds no new schema floor and unsafe evidence cannot clear a hold', () => {
  const notesDir = rootWith({ terrariums: [{ id: 'a' }] }, { a: valid(2) });
  const marker = path.join(notesDir, 'terrariums.json.camera-restore');
  const value = { target: 'a'.repeat(64), receipt: null, repairs: [] };
  const digest = require('node:crypto').createHash('sha256').update(JSON.stringify(value)).digest('hex');
  fs.writeFileSync(marker, JSON.stringify({ value, digest }));
  expect(scan({ notesDir, maxSchema: 2 })).toEqual({ checked: 1, errors: [] });
  expect(scan({ notesDir, maxSchema: 1 }).errors).toEqual(['a: invalid/higher schema 2']);
  fs.writeFileSync(marker, JSON.stringify({ value, digest: 'invalid' }));
  expect(scan({ notesDir, maxSchema: 2 }).errors).toEqual(['registry: cannot verify camera recovery state']);
  fs.unlinkSync(marker);
  fs.symlinkSync('missing', marker);
  expect(scan({ notesDir, maxSchema: 2 }).errors).toEqual(['registry: cannot verify camera recovery state']);
});

test('CLI output and exit status are isolated and do not mutate process state', () => {
  const root = rootWith({ terrariums: [{ id: 'a' }] }, { a: valid(1) }); const out = { stdout: '', stderr: '', write(value) { this[this === out ? 'stdout' : 'stderr'] += value; } };
  const io = { stdout: { write: value => { out.stdout += value; } }, stderr: { write: value => { out.stderr += value; } } }; const previous = process.exitCode;
  expect(main(['--max-schema', '1'], { NOTES_DIR: root }, io)).toBe(0); expect(out.stdout).toContain('checked 1'); expect(process.exitCode).toBe(previous);
  expect(main(['--max-schema', '0'], { NOTES_DIR: root }, io)).toBe(1); expect(out.stderr).toContain('failed'); expect(process.exitCode).toBe(previous);
});
