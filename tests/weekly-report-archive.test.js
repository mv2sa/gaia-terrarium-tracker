'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { createReportLatestStore } = require('../lib/report-latest-store');

const scope = { id: 'meadow', kind: 'enclosure' };
const issued = Date.parse('2026-10-10T05:00Z');
const file = `weekly-enclosure-2026-10-10-${issued}.json`;
let root, directory;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'weekly-private-'));
  directory = path.join(root, scope.id, '.keeper-reports');
  fs.mkdirSync(directory, { mode: 0o700, recursive: true });
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function expiredStore(io = fs) {
  return createReportLatestStore({ fs: io, path, notesDir: root, nowMs: () => issued + 85 * 86400000 });
}

test('archive access checks the directory and file before expiration cleanup', () => {
  const store = expiredStore();
  const source = path.join(root, 'observations.jsonl');
  fs.writeFileSync(source, 'original\n', { mode: 0o600 });
  const derived = path.join(directory, file);
  fs.chmodSync(directory, 0o755);
  expect(() => store.listWeekly(scope)).toThrow();
  fs.chmodSync(directory, 0o700);
  fs.symlinkSync(source, derived);
  expect(() => store.listWeekly(scope, { prune: true })).toThrow();
  fs.unlinkSync(derived);
  fs.linkSync(source, derived);
  expect(() => store.listWeekly(scope, { prune: true })).toThrow();
  fs.unlinkSync(derived);
  fs.writeFileSync(derived, 'untrusted', { mode: 0o644 });
  fs.chmodSync(derived, 0o644);
  expect(() => store.listWeekly(scope, { prune: true })).toThrow();
  expect(fs.readFileSync(source, 'utf8')).toBe('original\n');
});

test('overlapping cleanup tolerates a vanished revision and surfaces storage failures', () => {
  const derived = path.join(directory, file);
  fs.writeFileSync(derived, 'expired', { mode: 0o600 });
  const io = Object.create(fs);
  io.lstatSync = (pathname, options) => pathname.endsWith('/' + file) ? undefined : fs.lstatSync(pathname, options);
  expect(expiredStore(io).listWeekly(scope, { prune: true })).toEqual([]);
  delete io.lstatSync;
  io.unlinkSync = () => { throw Object.assign(new Error('Removed concurrently'), { code: 'ENOENT' }); };
  expect(expiredStore(io).listWeekly(scope, { prune: true })).toEqual([]);
  io.unlinkSync = () => { throw Object.assign(new Error('Read-only volume'), { code: 'EROFS' }); };
  expect(() => expiredStore(io).listWeekly(scope, { prune: true })).toThrow('Read-only volume');
  expect(fs.existsSync(derived)).toBe(true);
});

test('a prune can collect an orphan while the due revision already exists, and rejects unsafe staging paths', () => {
  const store = createReportLatestStore({ fs, path, notesDir: root, nowMs: () => issued });
  const complete = path.join(directory, file);
  const stage = path.join(directory, '.weekly-publication.tmp');
  fs.writeFileSync(complete, 'saved week', { mode: 0o600 });
  fs.writeFileSync(stage, 'interrupted copy', { mode: 0o600 });
  expect(store.listWeekly(scope)).toHaveLength(1);
  expect(fs.existsSync(stage)).toBe(true);
  expect(store.listWeekly(scope, { prune: true })).toHaveLength(1);
  expect(fs.existsSync(stage)).toBe(false);
  fs.symlinkSync(complete, stage);
  expect(() => store.listWeekly(scope, { prune: true })).toThrow('Unsafe weekly staging file.');
  fs.unlinkSync(stage);
  fs.linkSync(complete, stage);
  expect(() => store.listWeekly(scope, { prune: true })).toThrow('Unsafe weekly staging file.');
  expect(fs.readFileSync(complete, 'utf8')).toBe('saved week');
});
