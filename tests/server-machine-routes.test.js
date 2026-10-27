const { createSensorAuthorityGroup } = require('../lib/server-wiring/sensor-authority-group');
const { writeNodeCredentialSecret } = require('../lib/sensor-authority-credentials');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');

test('disabled authority group is lazy and exposes one stable service instance', () => {
  const fs = { realpathSync: jest.fn(() => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); }) };
  const Database = jest.fn();
  const group = createSensorAuthorityGroup({ env: { SENSOR_AUTHORITY_ENABLED: '0' }, notesDir: '/notes', authDir: '/notes/auth', fs, Database });
  const service = group.service;
  expect(service.open()).toBeNull(); expect(Database).not.toHaveBeenCalled();
  expect(group.service).toBe(service); expect(group.config.enabled).toBe(false);
  // A dormant authority opens no storage, so it does no filesystem probing either. It previously
  // validated bind-mount layout while disabled, which let an unused feature refuse to start the app.
  expect(fs.realpathSync).not.toHaveBeenCalled();
});

test('authority group applies injected defaults when optional construction dependencies are omitted', () => {
  const fs = { realpathSync: jest.fn(() => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); }) };
  const group = createSensorAuthorityGroup({ env: {}, notesDir: '/notes', authDir: '/notes/auth', fs, Database: jest.fn() });
  expect(group.config.enabled).toBe(false);
  expect(group.now).toBeUndefined();
  expect(group.authDir).toBe('/notes/auth');
});

test('authority group uses environment defaults and opens its constructed service store', () => {
  const previous = process.env.SENSOR_AUTHORITY_ENABLED;
  process.env.SENSOR_AUTHORITY_ENABLED = '0';
  try {
    expect(createSensorAuthorityGroup({ notesDir: '/notes', authDir: '/notes/auth', fs: { realpathSync: () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); } }, Database }).config.enabled).toBe(false);
  } finally {
    if (previous === undefined) delete process.env.SENSOR_AUTHORITY_ENABLED; else process.env.SENSOR_AUTHORITY_ENABLED = previous;
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sensor-group-')); const notesDir = path.join(root, 'notes'); fs.mkdirSync(notesDir);
  try {
    const group = createSensorAuthorityGroup({ env: { SENSOR_AUTHORITY_ENABLED: '1' }, notesDir, authDir: path.join(notesDir, 'auth'), fs, Database });
    expect(group.service.open()).toBeInstanceOf(Database);
    group.service.open().close();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

// The service passes `{ credentialId }`, so a group callback taking a bare string would turn every
// composed abort into SENSOR_CREDENTIAL_ABORT_INCOMPLETE and strand the secret on disk. Only a
// real group + real service + real filesystem proves the two halves of that contract still agree.
test('composed abort removes the pending credential secret through the real group wiring', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sensor-abort-'));
  const notesDir = path.join(root, 'notes'); fs.mkdirSync(notesDir);
  const authDir = path.join(notesDir, 'auth'); fs.mkdirSync(authDir, { recursive: true, mode: 0o700 });
  try {
    const group = createSensorAuthorityGroup({ env: { SENSOR_AUTHORITY_ENABLED: '1' }, notesDir, authDir, fs, Database });
    group.service.registerCredentialMetadata({ credentialId: 'pending-cred', nodeId: 'node-1' });
    const written = writeNodeCredentialSecret({ authDir, credentialId: 'pending-cred', secret: Buffer.alloc(32, 5), fs });
    expect(fs.existsSync(written.path)).toBe(true);

    expect(group.service.abortPendingCredential({ credentialId: 'pending-cred', nodeId: 'node-1' })).toMatchObject({ aborted: true });
    expect(fs.existsSync(written.path)).toBe(false);
    expect(group.service.open().prepare('SELECT COUNT(*) AS n FROM sensor_node_credentials').get().n).toBe(0);
    group.service.open().close();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('composed enrollment reads the registry and writes a unique mode-0600 secret exactly once', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sensor-enroll-')); const notesDir = path.join(root, 'notes'); fs.mkdirSync(notesDir);
  const registryFile = path.join(notesDir, 'terrariums.json'); fs.writeFileSync(registryFile, JSON.stringify({ terrariums: [{ id: 'terra' }] }));
  const authDir = path.join(notesDir, 'auth');
  const loadRegistry = () => {
    try { return JSON.parse(fs.readFileSync(registryFile, 'utf8')); } catch (_) { return { terrariums: [] }; }
  };
  const getRegistryTerrariums = (registry = loadRegistry()) =>
    (Array.isArray(registry && registry.terrariums) ? registry.terrariums : []).filter(t => t && typeof t.id === 'string');
  try {
    const group = createSensorAuthorityGroup({ env: { SENSOR_AUTHORITY_ENABLED: '1' }, notesDir, authDir, registryFile, loadRegistry, getRegistryTerrariums, fs, Database });
    const first = group.service.enrollNode({ allowedTerrariumIds: ['terra'] }); const second = group.service.enrollNode({ allowedTerrariumIds: ['terra'] });
    expect(first.secret).not.toBe(second.secret); expect(first.credentialId).not.toBe(second.credentialId);
    const target = path.join(authDir, 'sensor-node-credentials', `${first.credentialId}.secret`);
    expect(fs.readFileSync(target, 'utf8')).toBe(first.secret); expect(fs.statSync(target).mode & 0o777).toBe(0o600);
    expect(group.service.listNodeAssignments({ nodeId: first.nodeId })).toEqual([]);
    expect(() => group.service.enrollNode({ allowedTerrariumIds: ['missing'] })).toThrow(expect.objectContaining({ code: 'SENSOR_TERRARIUM_UNKNOWN' }));
    expect(() => group.service.enrollNode({ allowedTerrariumIds: [''] })).toThrow(expect.objectContaining({ code: 'SENSOR_TERRARIUM_UNKNOWN' }));
    fs.writeFileSync(registryFile, '{');
    expect(() => group.service.enrollNode({ allowedTerrariumIds: ['terra'] })).toThrow(expect.objectContaining({ code: 'SENSOR_TERRARIUM_UNKNOWN' }));
    fs.writeFileSync(registryFile, JSON.stringify({ terrariums: [null, { id: 'other' }] }));
    expect(() => group.service.enrollNode({ allowedTerrariumIds: ['terra'] })).toThrow(expect.objectContaining({ code: 'SENSOR_TERRARIUM_UNKNOWN' }));
    fs.writeFileSync(registryFile, JSON.stringify({ terrariums: null }));
    expect(() => group.service.enrollNode({ allowedTerrariumIds: ['terra'] })).toThrow(expect.objectContaining({ code: 'SENSOR_TERRARIUM_UNKNOWN' }));
    group.service.open().close();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('composed staged authorization is signed by the current active credential', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sensor-stage-sign-')); const notesDir = path.join(root, 'notes'); fs.mkdirSync(notesDir);
  const registryFile = path.join(notesDir, 'terrariums.json'); fs.writeFileSync(registryFile, JSON.stringify({ terrariums: [{ id: 'terra' }] }));
  const authDir = path.join(notesDir, 'auth'); fs.mkdirSync(authDir, { recursive: true, mode: 0o700 });
  const loadRegistry = ({ strict } = {}) => {
    const parsed = JSON.parse(fs.readFileSync(registryFile, 'utf8'));
    if (strict && (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Array.isArray(parsed.terrariums))) throw Object.assign(new Error('Registry is invalid.'), { code: 'REGISTRY_INVALID' });
    return parsed;
  };
  const getRegistryTerrariums = (registry = loadRegistry()) =>
    (Array.isArray(registry && registry.terrariums) ? registry.terrariums : []).filter(t => t && typeof t.id === 'string');
  try {
    const group = createSensorAuthorityGroup({ env: { SENSOR_AUTHORITY_ENABLED: '1' }, notesDir, authDir, registryFile, loadRegistry, getRegistryTerrariums, fs, Database, now: () => 1700000000000, randomBytes: size => Buffer.alloc(size, 1) });
    group.service.registerCredentialMetadata({ credentialId: 'active', nodeId: 'n1', state: 'active', allowedTerrariumIds: ['terra'] });
    writeNodeCredentialSecret({ authDir, credentialId: 'active', secret: Buffer.alloc(32, 1), fs });
    const db = group.service.open();
    db.prepare('INSERT OR IGNORE INTO sensor_producers(producer_id,node_id,terrarium_id,label,created_at_ms) VALUES (?,?,?,?,?)').run('p1', 'n1', 'terra', 'temp', 1);
    const hash = value => require('crypto').createHash('sha256').update(value).digest('hex');
    db.prepare('INSERT OR IGNORE INTO sensor_config_revisions(revision_id,terrarium_id,label,payload_json,payload_hash,created_at_ms) VALUES (?,?,?,?,?,?)').run('r1', 'terra', 'temp', '{}', hash('{}'), 1);
    db.prepare('INSERT OR IGNORE INTO sensor_calibration_revisions(revision_id,terrarium_id,label,payload_json,payload_hash,created_at_ms) VALUES (?,?,?,?,?,?)').run('c1', 'terra', 'temp', '{}', hash('{}'), 1);
    db.prepare("INSERT OR IGNORE INTO sensor_generations(producer_id,generation_id,terrarium_id,label,fence,state,purpose,created_at_ms) VALUES (?,?,?,?,?,?,?,?)").run('p1', 'g1', 'terra', 'temp', 1, 'active', 'capture', 1);
    db.prepare('INSERT OR IGNORE INTO sensor_generation_revisions(producer_id,generation_id,config_revision_id,calibration_revision_id,created_at_ms) VALUES (?,?,?,?,?)').run('p1', 'g1', 'r1', 'c1', 1);
    db.prepare('INSERT OR IGNORE INTO sensor_config_revisions(revision_id,terrarium_id,label,payload_json,payload_hash,created_at_ms) VALUES (?,?,?,?,?,?)').run('r2', 'terra', 'temp', '{"x":2}', hash('{"x":2}'), 1);
    db.prepare('INSERT OR IGNORE INTO sensor_calibration_revisions(revision_id,terrarium_id,label,payload_json,payload_hash,created_at_ms) VALUES (?,?,?,?,?,?)').run('c2', 'terra', 'temp', '{"y":2}', hash('{"y":2}'), 1);
    db.prepare("INSERT OR IGNORE INTO sensor_generations(producer_id,generation_id,terrarium_id,label,fence,state,purpose,created_at_ms) VALUES (?,?,?,?,?,?,?,?)").run('p1', 'g2', 'terra', 'temp', 2, 'staged', 'capture', 1);
    db.prepare('INSERT OR IGNORE INTO sensor_generation_revisions(producer_id,generation_id,config_revision_id,calibration_revision_id,created_at_ms) VALUES (?,?,?,?,?)').run('p1', 'g2', 'r2', 'c2', 1);
    group.service.recordStagedProvisioningAcknowledgment({ nodeId: 'n1', producerId: 'p1', terrariumId: 'terra', label: 'temp', generationId: 'g2', fence: 2, configRevisionId: 'r2', configRevisionSha256: hash('{"x":2}'), calibrationRevisionId: 'c2', calibrationRevisionSha256: hash('{"y":2}') });
    const authorization = group.service.stagedProvisioning({ nodeId: 'n1' }).activationAuthorization;
    expect(authorization.signing_credential_id).toBe('active'); expect(authorization.signature).toMatch(/^[0-9a-f]{64}$/);
    db.close();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('composed staged authorization fails closed when active signer disappears', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sensor-stage-no-signer-')); const notesDir = path.join(root, 'notes'); fs.mkdirSync(notesDir);
  const registryFile = path.join(notesDir, 'terrariums.json'); fs.writeFileSync(registryFile, JSON.stringify({ terrariums: [{ id: 'terra' }] })); const authDir = path.join(notesDir, 'auth');
  const loadRegistry = ({ strict } = {}) => {
    const parsed = JSON.parse(fs.readFileSync(registryFile, 'utf8'));
    if (strict && (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Array.isArray(parsed.terrariums))) throw Object.assign(new Error('Registry is invalid.'), { code: 'REGISTRY_INVALID' });
    return parsed;
  };
  const getRegistryTerrariums = (registry = loadRegistry()) =>
    (Array.isArray(registry && registry.terrariums) ? registry.terrariums : []).filter(t => t && typeof t.id === 'string');
  try {
    const group = createSensorAuthorityGroup({ env: { SENSOR_AUTHORITY_ENABLED: '1' }, notesDir, authDir, registryFile, loadRegistry, getRegistryTerrariums, fs, Database, now: () => 1700000000000, randomBytes: size => Buffer.alloc(size, 1) });
    const hash = value => require('crypto').createHash('sha256').update(value).digest('hex');
    group.service.registerCredentialMetadata({ credentialId: 'active', nodeId: 'n1', state: 'active', allowedTerrariumIds: ['terra'] });
    const db = group.service.open();
    db.prepare('INSERT OR IGNORE INTO sensor_producers(producer_id,node_id,terrarium_id,label,created_at_ms) VALUES (?,?,?,?,?)').run('p1', 'n1', 'terra', 'temp', 1);
    db.prepare('INSERT OR IGNORE INTO sensor_config_revisions(revision_id,terrarium_id,label,payload_json,payload_hash,created_at_ms) VALUES (?,?,?,?,?,?)').run('r1', 'terra', 'temp', '{}', hash('{}'), 1);
    db.prepare('INSERT OR IGNORE INTO sensor_calibration_revisions(revision_id,terrarium_id,label,payload_json,payload_hash,created_at_ms) VALUES (?,?,?,?,?,?)').run('c1', 'terra', 'temp', '{}', hash('{}'), 1);
    db.prepare("INSERT OR IGNORE INTO sensor_generations(producer_id,generation_id,terrarium_id,label,fence,state,purpose,created_at_ms) VALUES (?,?,?,?,?,?,?,?)").run('p1', 'g1', 'terra', 'temp', 1, 'active', 'capture', 1);
    db.prepare('INSERT OR IGNORE INTO sensor_generation_revisions(producer_id,generation_id,config_revision_id,calibration_revision_id,created_at_ms) VALUES (?,?,?,?,?)').run('p1', 'g1', 'r1', 'c1', 1);
    db.prepare('INSERT OR IGNORE INTO sensor_config_revisions(revision_id,terrarium_id,label,payload_json,payload_hash,created_at_ms) VALUES (?,?,?,?,?,?)').run('r2', 'terra', 'temp', '{}', hash('{}'), 1);
    db.prepare('INSERT OR IGNORE INTO sensor_calibration_revisions(revision_id,terrarium_id,label,payload_json,payload_hash,created_at_ms) VALUES (?,?,?,?,?,?)').run('c2', 'terra', 'temp', '{}', hash('{}'), 1);
    db.prepare("INSERT OR IGNORE INTO sensor_generations(producer_id,generation_id,terrarium_id,label,fence,state,purpose,created_at_ms) VALUES (?,?,?,?,?,?,?,?)").run('p1', 'g2', 'terra', 'temp', 2, 'staged', 'capture', 1);
    db.prepare('INSERT OR IGNORE INTO sensor_generation_revisions(producer_id,generation_id,config_revision_id,calibration_revision_id,created_at_ms) VALUES (?,?,?,?,?)').run('p1', 'g2', 'r2', 'c2', 1);
    group.service.recordStagedProvisioningAcknowledgment({ nodeId: 'n1', producerId: 'p1', terrariumId: 'terra', label: 'temp', generationId: 'g2', fence: 2, configRevisionId: 'r2', configRevisionSha256: hash('{}'), calibrationRevisionId: 'c2', calibrationRevisionSha256: hash('{}') });
    db.prepare("UPDATE sensor_node_credentials SET state='revoked'").run();
    expect(() => group.service.stagedProvisioning({ nodeId: 'n1' })).toThrow(expect.objectContaining({ code: 'SENSOR_ACTIVATION_SIGNER_UNAVAILABLE' }));
    db.close();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
