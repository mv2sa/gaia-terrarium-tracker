'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  MAX_DESTINATIONS, MAX_REGISTRY_BYTES, parseMountInfo, destinationSnapshot,
  createBackupDestinationConfig, openDestinationRoot, parseRegistryJson, validExpectedRoot,
  exactObject, hasUnpairedSurrogate, canonicalDecimal, validAbsolutePath, validLabel, validMount,
  excludedPathValues, normalizeExcludedRoots, directoryIdentity, sameDirectoryIdentity,
  trustedDirectory, sameStatDirectory, mountEscape, readMountInfo, assertMountedPlacement,
  comparisonPath, canonicalRegistry, validateRegistry, normalizeDestination, statNumber, sameMount
} = require('../lib/backup-destination-config');
const { createFixtureRoot, createDirectory, expectedRoot, createRegistry, removeFixtureRoot } =
  require('./helpers/backup-destinations-backend-fixture');

function configFor(root, destination, overrides = {}) {
  const registry = createRegistry(destination, overrides);
  const env = { BACKUP_DESTINATIONS_ENABLED: '1', BACKUP_DESTINATIONS_JSON: JSON.stringify(registry) };
  return createBackupDestinationConfig({ env, fs, path, excludedRoots: [path.join(root, 'notes'), path.join(root, 'source')],
    effectiveUid: () => process.getuid(), ...overrides.configOptions });
}

function envWith(value) {
  return { BACKUP_DESTINATIONS_ENABLED: '1', BACKUP_DESTINATIONS_JSON: value };
}

test('default-off and invalid registry states avoid destination filesystem probing', () => {
  const fsProbe = { openSync: jest.fn(() => { throw new Error('must not inspect destination'); }),
    lstatSync: jest.fn(() => { throw new Error('must not inspect destination'); }) };
  expect(destinationSnapshot({ env: {}, fs: fsProbe })).toMatchObject({ enabled: false, state: 'disabled', destinations: [] });
  expect(destinationSnapshot()).toMatchObject({ enabled: false, state: 'disabled' });
  expect(createBackupDestinationConfig().snapshot()).toMatchObject({ enabled: false, state: 'disabled' });
  expect(destinationSnapshot({ env: { BACKUP_DESTINATIONS_ENABLED: '0', BACKUP_DESTINATIONS_JSON: '{' }, fs: fsProbe }))
    .toMatchObject({ enabled: false, state: 'disabled' });
  for (const value of ['not-json', '{"version":1,"version":1,"destinations":[]}',
    '{"version":1,"destinations":[],"extra":true}',
    '{"version":1,"destinations":[{"id":"a","x":{"k":1,"k":2}}]}',
    '{"version":1,"destinations":[]} // comment', ' '.repeat(MAX_REGISTRY_BYTES + 1),
    '{"version":1,"destinations":["\\ud800"]}']) {
    expect(destinationSnapshot({ env: envWith(value), fs: fsProbe }).state).toBe('invalid-configuration');
  }
  expect(destinationSnapshot({ env: { BACKUP_DESTINATIONS_ENABLED: 'true' }, fs: fsProbe }).state).toBe('invalid-configuration');
  expect(destinationSnapshot({ env: { BACKUP_DESTINATIONS_ENABLED: '1' }, fs: fsProbe }).state).toBe('invalid-configuration');
  const accessorEnv = Object.defineProperty({}, 'BACKUP_DESTINATIONS_ENABLED', { enumerable: true, get() { throw new Error('not read'); } });
  expect(destinationSnapshot({ env: accessorEnv, fs: fsProbe }).state).toBe('invalid-configuration');
  expect(destinationSnapshot({ env: new Proxy({}, { ownKeys() { throw new Error('bad env'); } }), fs: fsProbe }).state)
    .toBe('invalid-configuration');
  expect(destinationSnapshot({ env: envWith(JSON.stringify({ version: 1, destinations: [] })), fs: fsProbe,
    excludedRoots: { bad: null } }).state).toBe('invalid-configuration');
  expect(destinationSnapshot({ env: envWith(JSON.stringify({ version: 1, destinations: [] })), fs: fsProbe,
    excludedRoots: new Proxy({}, { ownKeys() { throw new Error('invalid exclusions'); } }) }).state).toBe('invalid-configuration');
  expect(parseRegistryJson(`${'['.repeat(10_000)}0${']'.repeat(10_000)}`)).toBeNull();
  expect(fsProbe.openSync).not.toHaveBeenCalled();
  expect(fsProbe.lstatSync).not.toHaveBeenCalled();
  expect(parseRegistryJson('{"version":1,"destinations":[]}')).toEqual({ version: 1, destinations: [] });
  expect(parseRegistryJson('{"version":1,"destinations":[]}\uD800')).toBeNull();
  expect(parseRegistryJson(`{"version":1,"destinations":[{"id":"${'x'.repeat(MAX_REGISTRY_BYTES)}"}]}`)).toBeNull();
  expect(validExpectedRoot({ dev: '0', ino: '2', uid: String(process.getuid()), mode: 448 })).toBe(true);
  expect(validExpectedRoot({ dev: '01', ino: '2', uid: String(process.getuid()), mode: 448 })).toBe(false);
  expect(validExpectedRoot({ dev: '1', ino: '2', uid: String(process.getuid()), mode: '448' })).toBe(false);
});

test('strict registry validation rejects limits, duplicate identifiers, malformed roots and mount shapes before probing', () => {
  const fsProbe = { openSync: jest.fn(() => { throw new Error('must not probe'); }) };
  const base = { version: 1, destinations: [] };
  const invalidRegistries = [
    { ...base, destinations: Array.from({ length: MAX_DESTINATIONS + 1 }, (_value, index) => ({ id: `d${index}` })) },
    { version: 1, destinations: [{ id: 'same', label: 'One', kind: 'local', root: '/tmp/a',
      expectedRoot: { dev: '1', ino: '2', uid: String(process.getuid()), mode: 448 }, mount: null },
    { id: 'same', label: 'Two', kind: 'local', root: '/tmp/b',
      expectedRoot: { dev: '1', ino: '3', uid: String(process.getuid()), mode: 448 }, mount: null }] },
    { version: 1, destinations: [{ id: 'bad/id', label: 'Bad', kind: 'local', root: '/tmp/a',
      expectedRoot: { dev: '1', ino: '2', uid: String(process.getuid()), mode: 448 }, mount: null }] },
    { version: 1, destinations: [{ id: 'a', label: 'Bad\nlabel', kind: 'local', root: '/tmp/a',
      expectedRoot: { dev: '1', ino: '2', uid: String(process.getuid()), mode: 448 }, mount: null }] },
    { version: 1, destinations: [{ id: 'a', label: 'Bad', kind: 'mounted', root: '/tmp/a',
      expectedRoot: { dev: '1', ino: '2', uid: String(process.getuid()), mode: 448 }, mount: null }] },
    { version: 1, destinations: [{ id: 'a', label: 'Bad', kind: 'local', root: 'relative/path',
      expectedRoot: { dev: '1', ino: '2', uid: String(process.getuid()), mode: 448 }, mount: null }] },
    { version: 1, destinations: [{ id: 'a', label: 'Bad', kind: 'local', root: '/tmp/a',
      expectedRoot: { dev: 1, ino: '2', uid: String(process.getuid()), mode: 448 }, mount: null }] }
  ];
  for (const registry of invalidRegistries) {
    expect(destinationSnapshot({ env: envWith(JSON.stringify(registry)), fs: fsProbe }).state).toBe('invalid-configuration');
  }
  expect(fsProbe.openSync).not.toHaveBeenCalled();
});

test('an already provisioned private destination is admitted and lexical overlap is refused', () => {
  const root = createFixtureRoot('config-admit');
  try {
    const destination = createDirectory(root, 'destination');
    createDirectory(root, 'notes');
    createDirectory(root, 'source');
    const config = configFor(root, destination);
    const first = config.snapshot(), second = config.snapshot();
    expect(first).toMatchObject({ enabled: true, state: 'available', destinations: [{ state: 'available', code: null }] });
    expect(first.revision).toMatch(/^[0-9a-f]{64}$/);
    expect(first.revision).toBe(second.revision);
    expect(first.destinations[0].identity).toEqual({ ...expectedRoot(destination), mode: 0o700 });
    expect(Object.keys(first.destinations[0])).toEqual(expect.arrayContaining(['root', 'expectedRoot', 'mountFingerprint']));

    const overlap = createBackupDestinationConfig({ env: { BACKUP_DESTINATIONS_ENABLED: '1',
      BACKUP_DESTINATIONS_JSON: JSON.stringify(createRegistry(destination)) }, fs, path,
    excludedRoots: [destination], effectiveUid: () => process.getuid() });
    expect(overlap.snapshot()).toMatchObject({ state: 'invalid-configuration', destinations: [] });

    const missingExcluded = createBackupDestinationConfig({ env: envWith(JSON.stringify(createRegistry(destination))),
      fs, path, excludedRoots: [path.join(root, 'absent', 'protected-root')], effectiveUid: () => process.getuid() });
    expect(missingExcluded.snapshot().destinations[0].state).toBe('available');
  } finally { removeFixtureRoot(root); }
});

test('root identity mismatch, unsafe root mode, symlink root and canonical exclusion alias are unavailable', () => {
  const root = createFixtureRoot('config-root-faults');
  try {
    const destination = createDirectory(root, 'destination');
    createDirectory(root, 'notes'); createDirectory(root, 'source');
    const wrongIdentity = { ...expectedRoot(destination), ino: String(Number(expectedRoot(destination).ino) + 1) };
    const wrong = createBackupDestinationConfig({ env: envWith(JSON.stringify({ version: 1, destinations: [
      { ...createRegistry(destination).destinations[0], expectedRoot: wrongIdentity }] })), fs, path,
    excludedRoots: [path.join(root, 'notes')], effectiveUid: () => process.getuid() });
    expect(wrong.snapshot().destinations[0]).toMatchObject({ state: 'unavailable', code: 'root_unavailable' });

    fs.chmodSync(destination, 0o755);
    const unsafe = configFor(root, destination);
    expect(unsafe.snapshot().destinations[0]).toMatchObject({ state: 'unavailable', code: 'root_unavailable' });
    fs.chmodSync(destination, 0o700);

    const alias = path.join(root, 'destination-alias');
    fs.symlinkSync(destination, alias);
    const symlinkConfig = createBackupDestinationConfig({ env: envWith(JSON.stringify(createRegistry(alias))), fs, path,
      excludedRoots: [path.join(root, 'notes')], effectiveUid: () => process.getuid() });
    expect(symlinkConfig.snapshot().destinations[0].state).toBe('unavailable');

    const aliasExcluded = path.join(root, 'notes-alias');
    fs.symlinkSync(destination, aliasExcluded);
    const excluded = createBackupDestinationConfig({ env: envWith(JSON.stringify(createRegistry(destination))), fs, path,
      excludedRoots: [aliasExcluded], effectiveUid: () => process.getuid() });
    expect(excluded.snapshot().destinations[0]).toMatchObject({ state: 'unavailable', code: 'root_not_disjoint' });
  } finally { removeFixtureRoot(root); }
});

test('mountinfo parsing decodes only Linux escapes and mounted roots are revalidated at each boundary', () => {
  const parsed = parseMountInfo('36 25 8:1 / /tmp/blue\\040whale rw,relatime - ext4 /dev/test rw\n');
  expect(parsed).toEqual([{ mountPoint: '/tmp/blue whale', root: '/', fsType: 'ext4', source: '/dev/test', majorMinor: '8:1' }]);
  expect(parseMountInfo('36 25 8:1 / /tmp\\999 rw - ext4 /dev/test rw\n')).toBeNull();
  expect(parseMountInfo('not mount info')).toBeNull();
  expect(parseMountInfo()).toBeNull();
  expect(parseMountInfo('')).toBeNull();
  expect(parseMountInfo('x'.repeat(2 * 1024 * 1024 + 1))).toBeNull();
  expect(parseMountInfo('36 25 8:1 / /tmp\\011tab\\012line\\134slash rw - ext4 /dev/test rw\n')[0])
    .toMatchObject({ mountPoint: '/tmp\ttab\nline\\slash' });

  const root = createFixtureRoot('config-mounted');
  try {
    const destination = createDirectory(root, 'destination');
    const notes = createDirectory(root, 'notes'); createDirectory(root, 'source');
    const mount = { mountPoint: '/tmp', root: '/', fsType: 'ext4', source: '/dev/test', majorMinor: '8:1' };
    const makeEntry = () => ({ id: 'mounted-1', label: 'Generated mounted target', kind: 'mounted', root: destination,
      expectedRoot: expectedRoot(destination), mount });
    let mountInfo = `35 25 8:1 / / rw,relatime - ext4 /dev/root rw\n` +
      '36 25 8:1 / /tmp rw,relatime - ext4 /dev/test rw\n';
    const config = createBackupDestinationConfig({ env: envWith(JSON.stringify({ version: 1, destinations: [makeEntry()] })),
      fs, path, excludedRoots: [notes], effectiveUid: () => process.getuid(), readMountInfo: () => mountInfo });
    const current = config.snapshot();
    expect(current.destinations[0]).toMatchObject({ state: 'available', mountFingerprint: expect.any(String) });
    const session = config.openDestination(current.destinations[0]);
    mountInfo = '35 25 8:1 / / rw,relatime - ext4 /dev/root rw\n' +
      '36 25 8:1 / /tmp rw,relatime - ext4 /dev/changed rw\n';
    expect(() => session.assertPlacement()).toThrow(expect.objectContaining({ code: 'mount_unavailable' }));
    session.close();
    expect(() => session.assertPlacement()).toThrow(expect.objectContaining({ code: 'root_unavailable' }));

    mountInfo = '35 25 8:1 / / rw,relatime - ext4 /dev/root rw\n' +
      '36 25 8:1 / /tmp rw,relatime - ext4 /dev/test rw\n';
    const revalidationConfig = createBackupDestinationConfig({
      env: envWith(JSON.stringify({ version: 1, destinations: [makeEntry()] })),
      fs, path, excludedRoots: [notes], effectiveUid: () => process.getuid(), readMountInfo: () => mountInfo
    });
    const revalidationSession = revalidationConfig.openDestination(revalidationConfig.snapshot().destinations[0]);
    mountInfo = '36 25 8:1 / /tmp rw - ext4 /dev/test rw\n' +
      '37 25 8:2 / /tmp rw - ext4 /dev/conflicting rw\n';
    expect(() => revalidationSession.assertPlacement()).toThrow(expect.objectContaining({ code: 'mount_unavailable' }));
    revalidationSession.close();

    const deepestMount = { mountPoint: root, root: '/', fsType: 'ext4', source: '/dev/nested', majorMinor: '8:2' };
    const lessSpecific = `35 25 8:1 / / rw - ext4 /dev/root rw\n` +
      '36 25 8:3 / /tmp rw - ext4 /dev/unrelated rw\n' +
      `37 25 8:2 / ${root} rw - ext4 /dev/nested rw\n`;
    expect(assertMountedPlacement({ kind: 'mounted', root: destination, mount: deepestMount }, fs, path,
      () => lessSpecific)).toEqual(deepestMount);
    const matchingTie = `37 25 8:2 / ${root} rw - ext4 /dev/nested rw\n`;
    const conflictingTie = `38 25 8:3 / ${root} rw - ext4 /dev/other rw\n`;
    for (const ambiguous of [matchingTie + conflictingTie, conflictingTie + matchingTie]) {
      expect(() => assertMountedPlacement({ kind: 'mounted', root: destination, mount: deepestMount }, fs, path,
        () => ambiguous)).toThrow(expect.objectContaining({ code: 'mount_unavailable' }));
    }

    const wrong = createBackupDestinationConfig({ env: envWith(JSON.stringify({ version: 1, destinations: [makeEntry()] })),
      fs, path, excludedRoots: [notes], effectiveUid: () => process.getuid(),
      readMountInfo: () => '35 25 8:1 / / rw - ext4 /dev/root rw\n' +
        '36 25 8:1 / /tmp rw - ext4 /dev/wrong rw\n' });
    expect(wrong.snapshot().destinations[0]).toMatchObject({ state: 'unavailable', code: 'mount_unavailable' });
    const readerFailure = createBackupDestinationConfig({ env: envWith(JSON.stringify({ version: 1, destinations: [makeEntry()] })),
      fs, path, excludedRoots: [notes], effectiveUid: () => process.getuid(), readMountInfo() { throw new Error('mount unavailable'); } });
    expect(readerFailure.snapshot().destinations[0]).toMatchObject({ state: 'unavailable', code: 'mount_unavailable' });
  } finally { removeFixtureRoot(root); }
});

test('pure registry and directory helpers validate exact types, Unicode, canonical identity, and aliases', () => {
  const root = createFixtureRoot('config-pure-helpers');
  try {
    const destination = createDirectory(root, 'destination');
    const nested = createDirectory(root, 'nested');
    const stat = fs.lstatSync(destination, { bigint: true });
    const identity = directoryIdentity(stat);
    expect(identity).toMatchObject({ dev: expect.any(String), ino: expect.any(String), uid: String(process.getuid()), mode: 0o700 });
    expect(directoryIdentity({ ...stat, dev: -1n })).toBeNull();
    expect(directoryIdentity({ dev: Number.MAX_SAFE_INTEGER + 1, ino: 1, uid: process.getuid(), mode: 0o700 })).toBeNull();
    expect(statNumber(3)).toBe('3');
    expect(statNumber(3n)).toBe('3');
    expect(statNumber(-1)).toBeNull();
    expect(sameDirectoryIdentity(identity, { ...identity })).toBe(true);
    expect(sameDirectoryIdentity(identity, { ...identity, ino: String(BigInt(identity.ino) + 1n) })).toBe(false);
    expect(sameStatDirectory(stat, stat)).toBe(true);
    expect(sameStatDirectory(stat, fs.lstatSync(nested, { bigint: true }))).toBe(false);
    expect(trustedDirectory(stat, process.getuid(), true)).toBe(true);
    expect(trustedDirectory(fs.lstatSync('/tmp', { bigint: true }), process.getuid(), true)).toBe(false);
    const privateParent = fs.lstatSync(root, { bigint: true });
    expect(trustedDirectory(privateParent, process.getuid(), false)).toBe(true); // generated home-shaped parent is private 0700.
    expect(trustedDirectory(fs.lstatSync('/tmp', { bigint: true }), process.getuid(), false)).toBe(true);
    const directoryStat = ({ uid, mode }) => ({ uid, mode, isDirectory: () => true });
    expect(trustedDirectory(directoryStat({ uid: 0, mode: 0o40755 }), 0, false)).toBe(true);
    expect(trustedDirectory(directoryStat({ uid: 0, mode: 0o41777 }), 0, false)).toBe(true);
    expect(trustedDirectory(directoryStat({ uid: 0, mode: 0o40755 }), process.getuid(), false)).toBe(true);
    expect(trustedDirectory(directoryStat({ uid: process.getuid(), mode: 0o40700 }), process.getuid(), false)).toBe(true);
    expect(trustedDirectory(directoryStat({ uid: process.getuid(), mode: 0o41777 }), process.getuid(), false)).toBe(false);
    expect(trustedDirectory(directoryStat({ uid: 0, mode: 0o40777 }), process.getuid(), false)).toBe(false);
    expect(trustedDirectory(directoryStat({ uid: 0, mode: 0o40700 }), process.getuid(), true)).toBe(false);
    expect(trustedDirectory(directoryStat({ uid: 0, mode: 0o40700 }), 0, true)).toBe(true);

    expect(exactObject({ a: 1 }, ['a'])).toBe(true);
    expect(exactObject({ get a() { return 1; } }, ['a'])).toBe(false);
    expect(exactObject(new Proxy({}, {}), [])).toBe(false);
    expect(hasUnpairedSurrogate('valid \ud83d\ude00')).toBe(false);
    expect(hasUnpairedSurrogate('\ud800')).toBe(true);
    expect(hasUnpairedSurrogate('\udc00')).toBe(true);
    expect(canonicalDecimal('0')).toBe('0');
    expect(canonicalDecimal('01')).toBeNull();
    expect(canonicalDecimal('x')).toBeNull();
    expect(validAbsolutePath(destination, path)).toBe(true);
    expect(validAbsolutePath('relative', path)).toBe(false);
    expect(validAbsolutePath(`${destination}/..`, path)).toBe(false);
    expect(validAbsolutePath(`${destination}\0x`, path)).toBe(false);
    expect(validLabel('Generated target')).toBe(true);
    expect(validLabel(' control\n')).toBe(false);
    expect(validLabel('\ud800')).toBe(false);
    const validMounted = { mountPoint: '/tmp', root: '/', fsType: 'ext4', source: '/dev/test', majorMinor: '8:1' };
    expect(validMount(validMounted, path)).toBe(true);
    expect(validMount({ ...validMounted, majorMinor: '08:1' }, path)).toBe(false);
    expect(validMount({ ...validMounted, source: 'bad\nsource' }, path)).toBe(false);
    expect(normalizeDestination({ id: 'target', label: 'local', kind: 'local', root: destination,
      expectedRoot: expectedRoot(destination), mount: validMounted }, path)).toBeNull();
    expect(excludedPathValues(undefined)).toEqual([]);
    expect(excludedPathValues(['/a', { path: '/b' }])).toEqual(['/a', '/b']);
    expect(excludedPathValues('bad')).toBeNull();
    expect(excludedPathValues({ item: '/a' })).toEqual(['/a']);
    expect(excludedPathValues({ item: { get path() { return '/a'; } } })).toEqual([null]);
    expect(excludedPathValues({ [Symbol('bad')]: '/a' })).toBeNull();
    expect(excludedPathValues(Object.defineProperty({}, 'item', { enumerable: true, get() { return '/a'; } }))).toBeNull();
    expect(normalizeExcludedRoots(['/a', '/a'], path)).toEqual(['/a']);
    expect(normalizeExcludedRoots([null], path)).toBeNull();
    expect(normalizeExcludedRoots([`${destination}\0`], path)).toBeNull();
    expect(normalizeExcludedRoots({ item: '/a' }, path)).toEqual(['/a']);
    expect(normalizeExcludedRoots(['/a'], Object.assign(Object.create(path), {
      resolve() { throw new Error('generated path resolution fault'); }
    }))).toBeNull();
    expect(mountEscape('space\\040tab\\011newline\\012slash\\134')).toBe('space tab\tnewline\nslash\\');
    expect(readMountInfo(fs, '/nonexistent/generated-mountinfo', () => { throw new Error('read fault'); })).toBeNull();
    expect(readMountInfo({ readFileSync: () => '36 25 8:1 / /tmp rw - ext4 /dev/test rw\n' }, '/proc/self/mountinfo'))
      .toEqual(expect.any(Array));
    expect(readMountInfo({ readFileSync() { throw new Error('denied'); } }, '/proc/self/mountinfo')).toBeNull();
    expect(comparisonPath(path.join(root, 'missing', 'future'), fs, path).path)
      .toBe(path.join(root, 'missing', 'future'));
    expect(comparisonPath('/private/root', { lstatSync() { throw Object.assign(new Error('denied'), { code: 'EACCES' }); } }, path))
      .toBeNull();
    const alias = path.join(root, 'alias'); fs.symlinkSync(destination, alias);
    expect(comparisonPath(alias, fs, path).path).toBe(destination);
    const registry = createRegistry(destination);
    expect(validateRegistry(registry, path)).toHaveLength(1);
    expect(validateRegistry({ version: 1, destinations: [{ ...registry.destinations[0], unexpected: true }] }, path)).toBeNull();
    expect(canonicalRegistry(validateRegistry(registry, path))).toContain('"version":1');
    expect(assertMountedPlacement({ kind: 'local', root: destination }, fs, path)).toBeNull();
    expect(sameMount(null, null)).toBe(false);
    expect(trustedDirectory({ isDirectory: () => false, uid: process.getuid(), mode: 0o700 }, process.getuid(), false)).toBe(false);
    expect(trustedDirectory({ isDirectory: () => true, uid: process.getuid(), mode: 0o700 }, process.getuid(), false)).toBe(true);
    expect(statNumber(Number.MAX_SAFE_INTEGER + 1)).toBeNull();
    expect(() => openDestinationRoot({ destination: { root: destination,
      expectedRoot: { dev: '1', ino: '2', uid: String(process.getuid()), mode: 448 }, kind: 'local' },
      fs: { openSync() { throw Object.assign(new Error('unsupported'), { code: 'ENOTSUP' }); }, constants: fs.constants },
      path, effectiveUid: () => process.getuid() })).toThrow(expect.objectContaining({ code: 'root_unavailable' }));
  } finally { removeFixtureRoot(root); }
});

test('multiple roots are checked together; placement, effective UID and descriptor-close faults fail closed', () => {
  const root = createFixtureRoot('config-multiple-roots');
  try {
    const first = createDirectory(root, 'first');
    const second = createDirectory(root, 'second');
    const notes = createDirectory(root, 'notes'); createDirectory(root, 'source');
    const destinations = createRegistry(first).destinations;
    destinations.push({ ...createRegistry(second).destinations[0], id: 'local-secondary' });
    const config = createBackupDestinationConfig({ env: envWith(JSON.stringify({ version: 1, destinations })),
      fs, path, excludedRoots: [notes], effectiveUid: () => process.getuid() });
    expect(config.snapshot().destinations.map(item => item.state)).toEqual(['available', 'available']);

    const firstEntry = config.snapshot().destinations[0];
    const session = config.openDestination(firstEntry);
    const moved = `${first}.moved`;
    fs.renameSync(first, moved);
    fs.mkdirSync(first, { mode: 0o700 });
    expect(() => session.assertPlacement()).toThrow(expect.objectContaining({ code: 'root_unavailable' }));
    fs.rmdirSync(first);
    fs.renameSync(moved, first);
    session.close();
    session.close();

    const pinnedEntry = { ...config.snapshot().destinations[0], expectedRoot: { ...expectedRoot(first) } };
    const pinned = openDestinationRoot({ destination: pinnedEntry, fs, path, effectiveUid: () => process.getuid() });
    pinnedEntry.expectedRoot.ino = String(BigInt(pinnedEntry.expectedRoot.ino) + 1n);
    expect(() => pinned.assertPlacement()).toThrow(expect.objectContaining({ code: 'root_unavailable' }));
    pinned.close();

    const uidFailure = createBackupDestinationConfig({ env: envWith(JSON.stringify(createRegistry(second))),
      fs, path, excludedRoots: [notes], effectiveUid() { throw new Error('uid unavailable'); } });
    expect(uidFailure.snapshot().destinations[0]).toMatchObject({ state: 'unavailable', code: 'filesystem_unsupported' });

    const realClose = fs.closeSync.bind(fs);
    const closeFaultFs = new Proxy(fs, { get(target, key) {
      if (key === 'closeSync') return fd => { realClose(fd); throw new Error('generated close fault'); };
      const value = target[key];
      return typeof value === 'function' ? value.bind(target) : value;
    } });
    const closeFailure = createBackupDestinationConfig({ env: envWith(JSON.stringify(createRegistry(second))),
      fs: closeFaultFs, path, excludedRoots: [notes], effectiveUid: () => process.getuid() });
    expect(closeFailure.snapshot().destinations[0]).toMatchObject({ state: 'unavailable', code: 'filesystem_unsupported' });

    expect(() => openDestinationRoot({ destination: null, fs, path })).toThrow(expect.objectContaining({ code: 'root_unavailable' }));
    expect(() => openDestinationRoot()).toThrow(expect.objectContaining({ code: 'root_unavailable' }));
    expect(() => openDestinationRoot({ destination: { root: second, expectedRoot: expectedRoot(second), kind: 'local', mount: null },
      fs: {}, path, effectiveUid: () => process.getuid() }))
      .toThrow(expect.objectContaining({ code: 'filesystem_unsupported' }));
  } finally { removeFixtureRoot(root); }
});
