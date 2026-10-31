'use strict';

const fs = require('fs');
const path = require('path');
const { createStorage } = require('../scripts/delivery/deploy-storage');
const { replaceImage, healthDeadline, request } = require('../scripts/delivery/deploy-policy');

const roots = [];
afterEach(() => roots.splice(0).forEach(root => fs.rmSync(root, { recursive: true, force: true })));
function fixture() {
  const root = fs.mkdtempSync('/tmp/delivery-deploy-storage-'); roots.push(root);
  fs.chmodSync(root, 0o700);
  return root;
}
const ref = `ghcr.io/mv2sa/gaia-terrarium-tracker@sha256:${'a'.repeat(64)}`;

test('exclusive and atomic writes drain short writes, fsync data and directories, and keep private modes', () => {
  const root = fixture(), file = path.join(root, 'record');
  const injected = Object.create(fs), syncs = [];
  injected.writeSync = (fd, bytes, offset, length, position) => fs.writeSync(fd, bytes, offset, Math.min(length, 3), position);
  injected.fsyncSync = fd => { syncs.push(fs.fstatSync(fd).isDirectory() ? 'directory' : 'file'); fs.fsyncSync(fd); };
  const storage = createStorage(injected, process.getuid());
  storage.exclusive(file, 'complete first record');
  expect(fs.readFileSync(file, 'utf8')).toBe('complete first record');
  storage.write(file, 'complete replacement record');
  expect(fs.readFileSync(file, 'utf8')).toBe('complete replacement record');
  expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  expect(syncs).toEqual(['file', 'directory', 'file', 'directory']);
});

test('zero/failed writes do not replace the current record, and symlinks are never followed', () => {
  const root = fixture(), file = path.join(root, 'record');
  fs.writeFileSync(file, 'original', { mode: 0o600 });
  const injected = Object.create(fs); injected.writeSync = () => 0;
  const storage = createStorage(injected, process.getuid());
  expect(() => storage.write(file, 'new')).toThrow();
  expect(fs.readFileSync(file, 'utf8')).toBe('original');
  const link = path.join(root, 'alias'); fs.symlinkSync(file, link);
  expect(() => storage.read(link)).toThrow();
  expect(() => storage.write(link, 'bad')).toThrow();
  expect(fs.readFileSync(file, 'utf8')).toBe('original');
});

test('concurrent locks fail closed and locks remain during action, including its asynchronous work', async () => {
  const root = fixture(), storage = createStorage(fs, process.getuid());
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const first = storage.lock(root, () => pending);
  expect(fs.existsSync(path.join(root, 'deployment.lock'))).toBe(true);
  await expect(storage.lock(root, async () => 'not allowed')).rejects.toMatchObject({ deployCode: 'DEPLOY_LOCKED' });
  release('complete');
  await expect(first).resolves.toBe('complete');
  expect(fs.existsSync(path.join(root, 'deployment.lock'))).toBe(false);
  fs.mkdirSync(path.join(root, 'deployment.lock'), { mode: 0o700 });
  await expect(storage.lock(root, async () => 'not allowed')).rejects.toMatchObject({ deployCode: 'DEPLOY_LOCKED' });
  expect(fs.existsSync(path.join(root, 'deployment.lock'))).toBe(true);
});

test('state roots cannot overlap care roots in either direction or have unsafe permissions', () => {
  const root = fixture(), storage = createStorage(fs, process.getuid());
  const care = path.join(root, 'care'), child = path.join(care, 'child');
  fs.mkdirSync(care, { mode: 0o700 }); fs.mkdirSync(child, { mode: 0o700 });
  expect(() => storage.outside(care, [care])).toThrow();
  expect(() => storage.outside(child, [care])).toThrow();
  expect(() => storage.outside(care, [child])).toThrow();
  fs.chmodSync(care, 0o770);
  expect(() => storage.root(care, true)).toThrow();
});

test('only the unique image value changes; all spacing, comments, newline and unrelated bytes survive', () => {
  const before = Buffer.from("# one\r\nexport TERRARIUM_IMAGE_REF = 'old'  # pinned\r\nOTHER=untouched\r\nNO_FINAL_NEWLINE=yes");
  const expected = Buffer.from(before.toString().replace("'old'", `'${ref}'`));
  expect(replaceImage(before, ref)).toEqual(expected);
  for (const bytes of [Buffer.from('OTHER=x'), Buffer.from('TERRARIUM_IMAGE_REF=old\nTERRARIUM_IMAGE_REF=again'), Buffer.from('TERRARIUM_IMAGE_REF="multiline\nvalue"'), Buffer.from([0xff])]) {
    expect(() => replaceImage(bytes, ref)).toThrow();
  }
  expect(() => replaceImage(before, 'repo:latest')).toThrow();
});

test('typed request and health policy reject arbitrary commands, extra profiles and unbounded deadlines', () => {
  expect(() => request({ installation: '/safe', stateDir: '/private', context: '--host', projectName: 'safe' })).toThrow();
  const make = healthcheck => ({ services: { app: { healthcheck } } });
  expect(healthDeadline(make({ retries: 3, interval: '30s', timeout: '5s', start_period: '20s' }))).toBe(170000);
  expect(() => healthDeadline(make({ retries: 3, interval: '1h', timeout: '5s', start_period: '20s' }))).toThrow();
  expect(() => healthDeadline(make({ retries: 3, interval: 'garbage', timeout: '5s', start_period: '20s' }))).toThrow();
});
