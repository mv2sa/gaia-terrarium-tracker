'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { resolveSensorAuthorityConfig, assertAuthorityDirSafe } = require('../lib/sensor-authority-config');
const { canonicalizeSensorPayload, hashSensorPayload, PAYLOAD_VERSION, COMBINING_RANGES } = require('../lib/sensor-authority-canonical');
const { credentialFile, writeNodeCredentialSecret, readNodeCredentialSecret, deleteNodeCredentialSecret } = require('../lib/sensor-authority-credentials');
const fixture = require('./fixtures/sensor-event-payload-v1.json');
const combiningRanges = require('./fixtures/sensor-event-payload-v1-combining-ranges.json');

let root;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'sensor-authority-')); });
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

test('resolves an inert safe sibling by default and exact enabled flag', () => {
  const notes = path.join(root, 'notes'); fs.mkdirSync(notes);
  expect(resolveSensorAuthorityConfig({ env: {}, notesDir: notes, fs })).toMatchObject({ enabled: false, authorityDir: path.join(root, 'sensor-authority') });
  expect(resolveSensorAuthorityConfig({ env: { SENSOR_AUTHORITY_ENABLED: '1', SENSOR_AUTHORITY_DIR: path.join(root, 'custom') }, notesDir: notes, fs })).toMatchObject({ enabled: true });
  expect(resolveSensorAuthorityConfig({ env: { SENSOR_AUTHORITY_HOST_DIR: path.join(root, 'host-authority') }, notesDir: notes, fs })).toMatchObject({ enabled: false });
});

test('runtime schema and independent flags default closed and validate exact selectors',()=>{const notes=path.join(root,'notes');fs.mkdirSync(notes);expect(resolveSensorAuthorityConfig({env:{},notesDir:notes,fs})).toMatchObject({runtimeSchema:'v7',assignmentControlsEnabled:false,assignmentPublishEnabled:false,purposeEditEnabled:false});expect(resolveSensorAuthorityConfig({env:{SENSOR_AUTHORITY_RUNTIME_SCHEMA:' V8 ',SENSOR_ASSIGNMENT_CONTROLS_ENABLED:'1',SENSOR_ASSIGNMENT_PUBLISH_ENABLED:'1'},notesDir:notes,fs})).toMatchObject({runtimeSchema:'v8',assignmentControlsEnabled:true,assignmentPublishEnabled:true,purposeEditEnabled:false});expect(resolveSensorAuthorityConfig({env:{SENSOR_AUTHORITY_RUNTIME_SCHEMA:' V9 ',SENSOR_ASSIGNMENT_CONTROLS_ENABLED:'1',SENSOR_ASSIGNMENT_PUBLISH_ENABLED:'1'},notesDir:notes,fs})).toMatchObject({runtimeSchema:'v9',assignmentControlsEnabled:true,assignmentPublishEnabled:true,purposeEditEnabled:false});expect(resolveSensorAuthorityConfig({env:{SENSOR_AUTHORITY_RUNTIME_SCHEMA:' V10 ',SENSOR_PURPOSE_EDIT_ENABLED:'1'},notesDir:notes,fs})).toMatchObject({runtimeSchema:'v10',purposeEditEnabled:true});expect(()=>resolveSensorAuthorityConfig({env:{SENSOR_AUTHORITY_RUNTIME_SCHEMA:'v11'},notesDir:notes,fs})).toThrow(expect.objectContaining({code:'SENSOR_AUTHORITY_RUNTIME_SCHEMA_INVALID'}));for(const value of ['yes','true',''])expect(()=>resolveSensorAuthorityConfig({env:{SENSOR_PURPOSE_EDIT_ENABLED:value},notesDir:notes,fs})).toThrow(expect.objectContaining({code:'SENSOR_PURPOSE_EDIT_FLAG_INVALID'}));});

test('configuration fails closed for missing notes, invalid flag/path, lexical and realpath containment', () => {
  expect(() => resolveSensorAuthorityConfig()).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_NOTES_DIR_REQUIRED' }));
  expect(() => resolveSensorAuthorityConfig({ env: {}, fs })).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_NOTES_DIR_REQUIRED' }));
  expect(() => resolveSensorAuthorityConfig({ env: { SENSOR_AUTHORITY_ENABLED: 'yes' }, notesDir: root, fs })).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_FLAG_INVALID' }));
  expect(() => resolveSensorAuthorityConfig({ env: { SENSOR_AUTHORITY_DIR: ' ' }, notesDir: root, fs })).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_DIR_INVALID' }));
  expect(() => assertAuthorityDirSafe({ authorityDir: path.join(root, 'inside'), notesDir: root, fs })).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_DIR_UNSAFE' }));
  const notes = path.join(root, 'notes'); const inside = path.join(notes, 'inside'); const link = path.join(root, 'link');
  fs.mkdirSync(inside, { recursive: true }); fs.symlinkSync(inside, link);
  expect(() => assertAuthorityDirSafe({ authorityDir: link, notesDir: notes, fs })).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_DIR_UNSAFE' }));
});

test.each(['NOTES_DIR', 'DEMO_NOTES_DIR', 'TIMELAPSE_DIR', 'PUBLIC_TIMELAPSE_DIR'])('authority container path refuses equality and containment in both directions with %s', variable => {
  const roots = {
    NOTES_DIR: path.join(root, 'notes'),
    DEMO_NOTES_DIR: path.join(root, 'demo-notes'),
    TIMELAPSE_DIR: path.join(root, 'timelapse'),
    PUBLIC_TIMELAPSE_DIR: path.join(root, 'public', 'timelapse')
  };
  const selected = roots[variable];
  for (const authority of [selected, path.join(selected, 'authority'), path.dirname(selected)]) {
    const env = { ...roots, PUBLIC_DIR: path.join(root, 'public'), SENSOR_AUTHORITY_DIR: authority, SENSOR_AUTHORITY_ENABLED: '1' };
    expect(() => resolveSensorAuthorityConfig({ env, notesDir: roots.NOTES_DIR, fs })).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_DIR_UNSAFE' }));
  }
});

test.each(['NOTES_HOST_DIR', 'DEMO_NOTES_HOST_DIR', 'TIMELAPSE_HOST_DIR', 'PUBLIC_TIMELAPSE_HOST_DIR'])('authority host path refuses equality and containment in both directions with %s', variable => {
  const roots = {
    NOTES_HOST_DIR: path.join(root, 'host-notes'),
    DEMO_NOTES_HOST_DIR: path.join(root, 'host-demo'),
    TIMELAPSE_HOST_DIR: path.join(root, 'host-timelapse'),
    PUBLIC_TIMELAPSE_HOST_DIR: path.join(root, 'host-public-timelapse')
  };
  const selected = roots[variable];
  for (const authority of [selected, path.join(selected, 'authority'), path.dirname(selected)]) {
    expect(() => resolveSensorAuthorityConfig({ env: { ...roots, SENSOR_AUTHORITY_HOST_BASE_DIR: root, SENSOR_AUTHORITY_HOST_DIR: authority, SENSOR_AUTHORITY_ENABLED: '1' }, notesDir: path.join(root, 'container-notes'), fs })).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_DIR_UNSAFE' }));
  }
});

test('host collision normalization catches absolute and relative spellings without rejecting a distinct path', () => {
  const relativeRoots = { NOTES_HOST_DIR: './data/notes', DEMO_NOTES_HOST_DIR: './data/demo', TIMELAPSE_HOST_DIR: './data/time', PUBLIC_TIMELAPSE_HOST_DIR: './data/public', SENSOR_AUTHORITY_ENABLED: '1' };
  expect(() => resolveSensorAuthorityConfig({ env: { ...relativeRoots, SENSOR_AUTHORITY_HOST_BASE_DIR: root, SENSOR_AUTHORITY_HOST_DIR: path.join(root, 'data/notes') }, notesDir: path.join(root, 'container-notes'), fs })).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_DIR_UNSAFE' }));
  expect(resolveSensorAuthorityConfig({ env: { ...relativeRoots, SENSOR_AUTHORITY_HOST_BASE_DIR: root, SENSOR_AUTHORITY_HOST_DIR: path.join(root, 'authority') }, notesDir: path.join(root, 'container-notes'), fs })).toMatchObject({ enabled: true });
});

test('host paths use the explicit Compose-file directory rather than the process working directory', () => {
  const composeDir = path.join(root, 'elsewhere', 'project');
  const env = { SENSOR_AUTHORITY_HOST_BASE_DIR: composeDir, NOTES_HOST_DIR: './data/notes', SENSOR_AUTHORITY_HOST_DIR: path.join(composeDir, 'data/notes'), SENSOR_AUTHORITY_ENABLED: '1' };
  expect(() => resolveSensorAuthorityConfig({ env, notesDir: path.join(root, 'container-notes'), fs })).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_DIR_UNSAFE' }));
  expect(resolveSensorAuthorityConfig({ env: { ...env, SENSOR_AUTHORITY_HOST_DIR: path.join(composeDir, 'data/authority') }, notesDir: path.join(root, 'container-notes'), fs })).toMatchObject({ enabled: true });
});

test('mixed absolute and relative host paths fail closed without the Compose-file directory', () => {
  const notesDir = path.join(root, 'container-notes');
  // All-relative host paths share one Compose-file base, so they compare correctly without it.
  // Requiring the base here would break every existing deployment, which uses relative defaults.
  const allRelative = { NOTES_HOST_DIR: './data/notes', SENSOR_AUTHORITY_HOST_DIR: './data/authority', SENSOR_AUTHORITY_ENABLED: '1' };
  expect(() => resolveSensorAuthorityConfig({ env: allRelative, notesDir, fs })).not.toThrow();
  // All-relative colliding paths are still caught without a base.
  expect(() => resolveSensorAuthorityConfig({ env: { NOTES_HOST_DIR: './data/shared', SENSOR_AUTHORITY_HOST_DIR: './data/shared', SENSOR_AUTHORITY_ENABLED: '1' }, notesDir, fs })).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_DIR_UNSAFE' }));
  // Mixing spellings is ambiguous: the absolute path cannot be compared to the relative one.
  const mixed = { NOTES_HOST_DIR: './data/notes', SENSOR_AUTHORITY_HOST_DIR: path.join(root, 'data', 'authority'), SENSOR_AUTHORITY_ENABLED: '1' };
  expect(() => resolveSensorAuthorityConfig({ env: mixed, notesDir, fs })).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_DIR_UNSAFE' }));
  expect(() => resolveSensorAuthorityConfig({ env: { ...mixed, SENSOR_AUTHORITY_HOST_BASE_DIR: '.' }, notesDir, fs })).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_DIR_UNSAFE' }));
  // With the base supplied, the mixed spellings resolve and a genuinely distinct path is accepted.
  expect(() => resolveSensorAuthorityConfig({ env: { ...mixed, SENSOR_AUTHORITY_HOST_BASE_DIR: root }, notesDir, fs })).not.toThrow();
  // ...and one naming the same directory as the notes mount is refused.
  expect(() => resolveSensorAuthorityConfig({ env: { NOTES_HOST_DIR: './data/notes', SENSOR_AUTHORITY_HOST_DIR: path.join(root, 'data', 'notes'), SENSOR_AUTHORITY_HOST_BASE_DIR: root, SENSOR_AUTHORITY_ENABLED: '1' }, notesDir, fs })).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_DIR_UNSAFE' }));
});

test('a disabled authority never refuses to start the app', () => {
  // A dormant authority opens no storage, so it cannot collide with anything. Validating bind-mount
  // layout while disabled let an unused feature block startup for an ordinary deployment shape -
  // an absolute NOTES_HOST_DIR alongside the relative host defaults Compose supplies.
  const notesDir = path.join(root, 'container-notes');
  const productionShape = { NOTES_HOST_DIR: '/srv/terrarium-notes', SENSOR_AUTHORITY_HOST_DIR: './data/sensor-authority' };
  expect(resolveSensorAuthorityConfig({ env: productionShape, notesDir, fs }).enabled).toBe(false);
  expect(resolveSensorAuthorityConfig({ env: { ...productionShape, SENSOR_AUTHORITY_DIR: notesDir }, notesDir, fs }).enabled).toBe(false);
  // Enabling it still fails closed on the same configuration, so the guarantee is not weakened.
  expect(() => resolveSensorAuthorityConfig({ env: { ...productionShape, SENSOR_AUTHORITY_ENABLED: '1' }, notesDir, fs })).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_DIR_UNSAFE' }));
  // An invalid flag is still rejected while disabled, since that is a configuration error.
  expect(() => resolveSensorAuthorityConfig({ env: { ...productionShape, SENSOR_AUTHORITY_ENABLED: 'yes' }, notesDir, fs })).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_FLAG_INVALID' }));
});

test('canonical payload has frozen order, exact strings, nulls, floats and digest', () => {
  expect(PAYLOAD_VERSION).toBe('sensor-event-payload-v1');
  const payload = { event_type: 'reading', producer_id: 'producer-1', generation_id: 'generation-1', sequence: 7, terrarium_id: 'terrarium-é', label: 'temp-é', config_revision_id: 'config-1', calibration_revision_id: 'calibration-1', observed_at_utc: '2026-01-02T03:04:05.678Z', original_timestamp: '2026-01-01 22:04:05.678', source_timezone: 'America/New_York', raw_value: 1.25, raw_unit: '°C', calibrated_value: 1.3, calibrated_unit: '°C', heater_state: null, heater_reason: null };
  const expected = '{"version":"sensor-event-payload-v1","event_type":"reading","producer_id":"producer-1","generation_id":"generation-1","sequence":7,"terrarium_id":"terrarium-é","label":"temp-é","config_revision_id":"config-1","calibration_revision_id":"calibration-1","observed_at_utc":"2026-01-02T03:04:05.678Z","original_timestamp":"2026-01-01 22:04:05.678","source_timezone":"America/New_York","raw_value":1.25,"raw_unit":"°C","calibrated_value":1.3,"calibrated_unit":"°C","heater_state":null,"heater_reason":null,"gap_range_end":null,"gap_reason":null}';
  const digest = '2d4c4092fb47424d8a477383893ba53100fd84779de1396bc02c35cf88dbe1e3';
  expect(canonicalizeSensorPayload(payload)).toBe(expected);
  expect(Buffer.from(canonicalizeSensorPayload(payload), 'utf8')).toEqual(Buffer.from(expected, 'utf8'));
  expect(hashSensorPayload(payload)).toBe(digest);
  const reordered = { calibrated_unit: '°C', calibrated_value: 1.3, raw_unit: '°C', raw_value: 1.25, source_timezone: 'America/New_York', original_timestamp: '2026-01-01 22:04:05.678', observed_at_utc: '2026-01-02T03:04:05.678Z', calibration_revision_id: 'calibration-1', config_revision_id: 'config-1', label: 'temp-é', terrarium_id: 'terrarium-é', sequence: 7, generation_id: 'generation-1', producer_id: 'producer-1', event_type: 'reading', heater_reason: null, heater_state: null };
  expect(canonicalizeSensorPayload(reordered)).toBe(expected);
  expect(hashSensorPayload(reordered)).toBe(digest);
  expect(canonicalizeSensorPayload({ heater_state: false })).toContain('"heater_state":false');
  expect(() => canonicalizeSensorPayload(null)).toThrow(expect.objectContaining({ code: 'SENSOR_EVENT_CANONICAL_INVALID' }));
  for (const bad of [undefined, NaN, Infinity, -Infinity, -0, {}, []]) expect(() => canonicalizeSensorPayload({ raw_value: bad })).toThrow(expect.objectContaining({ code: 'SENSOR_EVENT_CANONICAL_INVALID' }));
});

test('canonical payload reproduces the shared frozen fixture', () => {
  for (const testCase of fixture) {
    if (testCase.error) {
      expect(() => canonicalizeSensorPayload(testCase.payload)).toThrow(expect.objectContaining({ code: testCase.error }));
      expect(() => hashSensorPayload(testCase.payload)).toThrow(expect.objectContaining({ code: testCase.error }));
      continue;
    }
    expect(canonicalizeSensorPayload(testCase.payload)).toBe(testCase.canonical);
    expect(hashSensorPayload(testCase.payload)).toBe(testCase.sha256);
  }
});

test('canonical payload rejects every combining-mark category and lone-surrogate shape', () => {
  for (const label of ['a\u0301', 'a\u1ab1', 'a\u20d1', 'a\uFE00', '\uD800', '\uDC00', '\uD800x']) {
    expect(() => canonicalizeSensorPayload({ label })).toThrow(expect.objectContaining({ code: 'SENSOR_EVENT_CANONICAL_INVALID' }));
  }
  expect(canonicalizeSensorPayload({ label: '😀' })).toContain('"label":"😀"');
});

test('canonical combining ranges match the frozen protocol artifact', () => {
  expect(COMBINING_RANGES).toEqual(combiningRanges);
});

test('credential secrets use protected files and reject unsafe input and collisions', () => {
  const auth = path.join(root, 'notes', 'auth'); fs.mkdirSync(auth, { recursive: true });
  expect(() => credentialFile(auth, '../bad')).toThrow(expect.objectContaining({ code: 'SENSOR_CREDENTIAL_STORAGE_INSECURE' }));
  expect(() => writeNodeCredentialSecret({ authDir: auth, credentialId: 'c1', secret: Buffer.alloc(2), fs })).toThrow(expect.objectContaining({ code: 'SENSOR_CREDENTIAL_STORAGE_INSECURE' }));
  const result = writeNodeCredentialSecret({ authDir: auth, credentialId: 'c1', secret: Buffer.alloc(32, 7), fs });
  expect(fs.statSync(result.path).mode & 0o777).toBe(0o600);
  expect(fs.readFileSync(result.path, 'utf8')).not.toContain(Buffer.alloc(32, 7).toString('hex'));
  expect(readNodeCredentialSecret({ authDir: auth, credentialId: 'c1', fs })).toEqual(Buffer.alloc(32, 7));
  expect(() => writeNodeCredentialSecret({ authDir: auth, credentialId: 'too-long', secret: Buffer.alloc(33), fs })).toThrow(expect.objectContaining({ code: 'SENSOR_CREDENTIAL_STORAGE_INSECURE' }));
  expect(() => writeNodeCredentialSecret({ authDir: auth, credentialId: 'c1', secret: Buffer.alloc(32), fs })).toThrow(expect.objectContaining({ code: 'SENSOR_CREDENTIAL_STORAGE_INSECURE' }));
  const unsafeAuth = path.join(root, 'unsafe-auth'); fs.mkdirSync(unsafeAuth); fs.writeFileSync(path.join(unsafeAuth, 'sensor-node-credentials'), 'x');
  expect(() => writeNodeCredentialSecret({ authDir: unsafeAuth, credentialId: 'c2', secret: Buffer.alloc(32), fs })).toThrow(expect.objectContaining({ code: 'SENSOR_CREDENTIAL_STORAGE_INSECURE' }));
  const deniedFs = { ...fs, lstatSync() { throw Object.assign(new Error('denied'), { code: 'EACCES' }); } };
  expect(() => writeNodeCredentialSecret({ authDir: auth, credentialId: 'c3', secret: Buffer.alloc(32), fs: deniedFs })).toThrow('denied');
  const unsafeFs = { ...fs, lstatSync(target) { const value = fs.lstatSync(target); return target.endsWith('.secret') ? { ...value, isSymbolicLink: () => true, isFile: () => true } : value; } };
  expect(() => writeNodeCredentialSecret({ authDir: auth, credentialId: 'c4', secret: Buffer.alloc(32), fs: unsafeFs })).toThrow(expect.objectContaining({ code: 'SENSOR_CREDENTIAL_STORAGE_INSECURE' }));
});

test('credential reader fails closed for missing, linked, non-regular, wrong-mode and malformed secrets', () => {
  const auth = path.join(root, 'notes', 'auth'); const dir = path.join(auth, 'sensor-node-credentials'); fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); fs.chmodSync(dir, 0o700);
  expect(() => readNodeCredentialSecret({ authDir: auth, credentialId: 'missing', fs })).toThrow(expect.objectContaining({ code: 'SENSOR_CREDENTIAL_STORAGE_INSECURE' }));
  const target = path.join(dir, 'target'); fs.writeFileSync(target, Buffer.alloc(32).toString('base64url'), { mode: 0o600 });
  fs.symlinkSync(target, path.join(dir, 'linked.secret'));
  expect(() => readNodeCredentialSecret({ authDir: auth, credentialId: 'linked', fs })).toThrow(expect.objectContaining({ code: 'SENSOR_CREDENTIAL_STORAGE_INSECURE' }));
  fs.mkdirSync(path.join(dir, 'directory.secret'));
  expect(() => readNodeCredentialSecret({ authDir: auth, credentialId: 'directory', fs })).toThrow(expect.objectContaining({ code: 'SENSOR_CREDENTIAL_STORAGE_INSECURE' }));
  for (const [id, contents, mode] of [['mode', Buffer.alloc(32).toString('base64url'), 0o640], ['short', Buffer.alloc(31).toString('base64url'), 0o600], ['padding', `${Buffer.alloc(32).toString('base64url')}=`, 0o600], ['alphabet', '*'.repeat(43), 0o600]]) {
    fs.writeFileSync(path.join(dir, `${id}.secret`), contents, { mode });
    expect(() => readNodeCredentialSecret({ authDir: auth, credentialId: id, fs })).toThrow(expect.objectContaining({ code: 'SENSOR_CREDENTIAL_STORAGE_INSECURE' }));
  }
  const deniedFs = { ...fs, openSync() { throw Object.assign(new Error('denied'), { code: 'EACCES' }); } };
  expect(() => readNodeCredentialSecret({ authDir: auth, credentialId: 'mode', fs: deniedFs })).toThrow(expect.objectContaining({ code: 'SENSOR_CREDENTIAL_STORAGE_INSECURE', cause: expect.objectContaining({ code: 'EACCES' }) }));
});

test('credential reader classifies unsafe directory and close failures without exposing secret data', () => {
  const auth = path.join(root, 'notes', 'auth'); const dir = path.join(auth, 'sensor-node-credentials'); fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); fs.chmodSync(dir, 0o700);
  const secretPath = path.join(dir, 'c1.secret'); fs.writeFileSync(secretPath, Buffer.alloc(32, 8).toString('base64url'), { mode: 0o600 });
  const unsafeDirectoryFs = { ...fs, fstatSync: () => ({ isDirectory: () => false, mode: 0o700 }) };
  expect(() => readNodeCredentialSecret({ authDir: auth, credentialId: 'c1', fs: unsafeDirectoryFs })).toThrow(expect.objectContaining({ code: 'SENSOR_CREDENTIAL_STORAGE_INSECURE' }));
  const closeFailureFs = { ...fs, closeSync() { throw new Error('close denied'); } };
  expect(() => readNodeCredentialSecret({ authDir: auth, credentialId: 'c1', fs: closeFailureFs })).toThrow(expect.objectContaining({ code: 'SENSOR_CREDENTIAL_STORAGE_INSECURE', cause: expect.any(Error) }));
});

test('credential reader classifies bound file-open and descriptor-stat failures', () => {
  const auth = path.join(root, 'notes', 'auth'); const dir = path.join(auth, 'sensor-node-credentials'); fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); fs.chmodSync(dir, 0o700);
  fs.writeFileSync(path.join(dir, 'c1.secret'), Buffer.alloc(32, 8).toString('base64url'), { mode: 0o600 });
  const fileOpenFs = { ...fs, openSync(target, ...args) { if (String(target).startsWith('/proc/self/fd/')) throw Object.assign(new Error('file denied'), { code: 'EACCES' }); return fs.openSync(target, ...args); } };
  expect(() => readNodeCredentialSecret({ authDir: auth, credentialId: 'c1', fs: fileOpenFs })).toThrow(expect.objectContaining({ code: 'SENSOR_CREDENTIAL_STORAGE_INSECURE', cause: expect.objectContaining({ code: 'EACCES' }) }));
  const directoryStatFs = { ...fs, fstatSync() { throw Object.assign(new Error('directory stat denied'), { code: 'EIO' }); } };
  expect(() => readNodeCredentialSecret({ authDir: auth, credentialId: 'c1', fs: directoryStatFs })).toThrow(expect.objectContaining({ code: 'SENSOR_CREDENTIAL_STORAGE_INSECURE', cause: expect.objectContaining({ code: 'EIO' }) }));
  let stats = 0;
  const fileStatFs = { ...fs, fstatSync(fd) { stats += 1; if (stats === 2) throw Object.assign(new Error('file stat denied'), { code: 'EIO' }); return fs.fstatSync(fd); } };
  expect(() => readNodeCredentialSecret({ authDir: auth, credentialId: 'c1', fs: fileStatFs })).toThrow(expect.objectContaining({ code: 'SENSOR_CREDENTIAL_STORAGE_INSECURE', cause: expect.objectContaining({ code: 'EIO' }) }));
});

test('credential reader preserves the read error when descriptor cleanup also fails', () => {
  const auth = path.join(root, 'notes', 'auth'); const dir = path.join(auth, 'sensor-node-credentials'); fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); fs.chmodSync(dir, 0o700);
  fs.writeFileSync(path.join(dir, 'c1.secret'), Buffer.alloc(32, 8).toString('base64url'), { mode: 0o600 });
  let opened = 0;
  const failingFs = { ...fs, openSync(target, ...args) { opened += 1; return fs.openSync(target, ...args); }, readFileSync() { throw Object.assign(new Error('read denied'), { code: 'EIO' }); }, closeSync(fd) { if (opened > 0) throw new Error(`close denied ${fd}`); return fs.closeSync(fd); } };
  expect(() => readNodeCredentialSecret({ authDir: auth, credentialId: 'c1', fs: failingFs })).toThrow(expect.objectContaining({ code: 'SENSOR_CREDENTIAL_STORAGE_INSECURE', cause: expect.objectContaining({ code: 'EIO' }) }));
});

test('credential reader reports a directory descriptor close failure after closing the secret', () => {
  const auth = path.join(root, 'notes', 'auth'); const dir = path.join(auth, 'sensor-node-credentials'); fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); fs.chmodSync(dir, 0o700);
  fs.writeFileSync(path.join(dir, 'c1.secret'), Buffer.alloc(32, 8).toString('base64url'), { mode: 0o600 });
  let closes = 0;
  const closeDirectoryFs = { ...fs, closeSync(fd) { closes += 1; if (closes === 2) throw new Error('directory close denied'); return fs.closeSync(fd); } };
  expect(() => readNodeCredentialSecret({ authDir: auth, credentialId: 'c1', fs: closeDirectoryFs })).toThrow(expect.objectContaining({ code: 'SENSOR_CREDENTIAL_STORAGE_INSECURE', message: 'Credential directory close failed.', cause: expect.any(Error) }));
});

test('credential secret deletion removes regular files and accepts absent or concurrently removed files', () => {
  const auth = path.join(root, 'notes', 'auth'); const dir = path.join(auth, 'sensor-node-credentials'); fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, 'c1.secret'); fs.writeFileSync(target, 'secret', { mode: 0o600 });
  expect(deleteNodeCredentialSecret({ authDir: auth, credentialId: 'c1', fs })).toEqual({ credentialId: 'c1', deleted: true });
  expect(deleteNodeCredentialSecret({ authDir: auth, credentialId: 'missing', fs })).toEqual({ credentialId: 'missing', deleted: false });
  fs.writeFileSync(target, 'secret', { mode: 0o600 });
  const racedFs = { ...fs, unlinkSync(file) { fs.unlinkSync(file); throw Object.assign(new Error('gone'), { code: 'ENOENT' }); } };
  expect(deleteNodeCredentialSecret({ authDir: auth, credentialId: 'c1', fs: racedFs })).toEqual({ credentialId: 'c1', deleted: false });
});

test('credential secret deletion rejects unsafe targets and classifies filesystem failures', () => {
  const auth = path.join(root, 'notes', 'auth'); const dir = path.join(auth, 'sensor-node-credentials'); fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(path.join(dir, 'directory.secret'));
  expect(() => deleteNodeCredentialSecret({ authDir: auth, credentialId: 'directory', fs })).toThrow(expect.objectContaining({ code: 'SENSOR_CREDENTIAL_STORAGE_INSECURE' }));
  const target = path.join(dir, 'target'); fs.writeFileSync(target, 'secret'); fs.symlinkSync(target, path.join(dir, 'linked.secret'));
  expect(() => deleteNodeCredentialSecret({ authDir: auth, credentialId: 'linked', fs })).toThrow(expect.objectContaining({ code: 'SENSOR_CREDENTIAL_STORAGE_INSECURE' }));
  const inspectFs = { ...fs, lstatSync() { throw Object.assign(new Error('inspect denied'), { code: 'EACCES' }); } };
  expect(() => deleteNodeCredentialSecret({ authDir: auth, credentialId: 'c1', fs: inspectFs })).toThrow(expect.objectContaining({ code: 'SENSOR_CREDENTIAL_STORAGE_INSECURE', cause: expect.objectContaining({ code: 'EACCES' }) }));
  fs.writeFileSync(path.join(dir, 'c1.secret'), 'secret');
  const unlinkFs = { ...fs, unlinkSync() { throw Object.assign(new Error('unlink denied'), { code: 'EACCES' }); } };
  expect(() => deleteNodeCredentialSecret({ authDir: auth, credentialId: 'c1', fs: unlinkFs })).toThrow(expect.objectContaining({ code: 'SENSOR_CREDENTIAL_STORAGE_INSECURE', cause: expect.objectContaining({ code: 'EACCES' }) }));
  expect(() => deleteNodeCredentialSecret({ authDir: auth, credentialId: '../bad', fs })).toThrow(expect.objectContaining({ code: 'SENSOR_CREDENTIAL_STORAGE_INSECURE' }));
});
