'use strict';

const fs = require('fs');
const crypto = require('crypto');
const os = require('os');
const path = require('path');
const { PassThrough } = require('stream');
const { main, prompt, readManifest, revisionBytes, writeCredentialFile } = require('../scripts/enroll-sensor-node');

const SECRET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopq';
const tempDirs = [];

afterAll(() => { for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true }); });

function fixture(overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'enroll-node-test-')); tempDirs.push(dir);
  const revisions = path.join(dir, 'revisions'); fs.mkdirSync(path.join(revisions, 'config'), { recursive: true }); fs.mkdirSync(path.join(revisions, 'calibration'));
  fs.writeFileSync(path.join(revisions, 'config', 'config-1.json'), '{"config":true}\n');
  fs.writeFileSync(path.join(revisions, 'calibration', 'calibration-1.json'), '{"calibration":true}\n');
  const assignment = { terrarium_id: 'terrarium-1', label: 'Upper Perch', producer_id: 'producer-1', generation_id: 'generation-1', config_revision_id: 'config-1', calibration_revision_id: 'calibration-1', fence: 1 };
  const manifest = { base_url: 'https://server.invalid', env_file: path.join(dir, 'credential.env'), server_url_for_pi: 'https://server.invalid', allowed_terrarium_ids: ['terrarium-1'], revisions_dir: revisions, provisioning_state_path: '/srv/terrarium-sensors/data/provisioning', assignments: [assignment], ...overrides };
  const manifestPath = path.join(dir, 'manifest.json'); fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  return { dir, manifest, manifestPath };
}

function response(route, failureRoute) {
  if (route === failureRoute) return { status: 500, body: { error: SECRET }, setCookie: [] };
  if (route === '/api/auth/login') return { status: 200, body: {}, setCookie: ['session=safe; HttpOnly'] };
  if (route === '/api/auth/status') return { status: 200, body: { authenticated: true }, setCookie: [] };
  if (route === '/api/sensor-authority/nodes') return { status: 201, body: { node_id: 'node-1', credential_id: 'credential-1', credential_secret: SECRET }, setCookie: [] };
  if (route === '/api/sensor-authority/assignments') return { status: 201, body: { producer_id: 'producer-1', generation_id: 'generation-1' }, setCookie: [] };
  return { status: 201, body: {}, setCookie: [] };
}

function harness(manifestPath, transport) {
  let stdout = ''; let stderr = '';
  const run = main({ manifestPath, transport, ask: async () => 'not-a-real-password', output: { write: value => { stdout += value; } }, errorOutput: { write: value => { stderr += value; } } })
    .catch(error => { stderr += error.message; });
  return { run, streams: () => ({ stdout, stderr }) };
}

describe('sensor-node enrollment safety', () => {
  test.each([
    ['too many assignments', manifest => { manifest.assignments = Array.from({ length: 17 }, (_, index) => ({ ...manifest.assignments[0], label: `Label ${index}`, producer_id: `producer-${index}` })); }],
    ['invalid machine ID', manifest => { manifest.assignments[0].generation_id = '../generation'; }],
    ['duplicate producer', manifest => { manifest.assignments.push({ ...manifest.assignments[0], label: 'Lower Perch' }); }],
    ['duplicate terrarium and label', manifest => { manifest.assignments.push({ ...manifest.assignments[0], producer_id: 'producer-2' }); }],
    ['non-positive fence', manifest => { manifest.assignments[0].fence = 0; }],
    ['missing path for new enrollment', manifest => { delete manifest.provisioning_state_path; }],
    ['relative provisioning path', manifest => { manifest.provisioning_state_path = 'relative/state'; }],
    ['non-string provisioning path', manifest => { manifest.provisioning_state_path = 1; }],
    ['multiline provisioning path', manifest => { manifest.provisioning_state_path = '/srv/pi\nstate'; }],
    ['missing fence', manifest => { delete manifest.assignments[0].fence; }],
    ['long terrarium ID', manifest => { const value = '🐢'.repeat(65); manifest.allowed_terrarium_ids = [value]; manifest.assignments[0].terrarium_id = value; }],
    ['long label', manifest => { manifest.assignments[0].label = 'L'.repeat(65); }]
  ])('preflight rejects %s before any HTTP request', async (_name, mutate) => {
    const item = fixture(); mutate(item.manifest); fs.writeFileSync(item.manifestPath, JSON.stringify(item.manifest));
    const transport = jest.fn(); await expect(main({ manifestPath: item.manifestPath, transport })).rejects.toThrow();
    expect(transport).not.toHaveBeenCalled();
  });

  test.each(['/api/auth/login', '/api/sensor-authority/nodes', '/api/sensor-authority/assignments', '/api/sensor-authority/assignments/producer-1/generation-1/revisions'])('never prints a credential when %s fails', async failureRoute => {
    const item = fixture(); const transport = jest.fn(async (_base, _method, route) => response(route, failureRoute)); const capture = harness(item.manifestPath, transport);
    await capture.run; expect(capture.streams().stdout).not.toContain(SECRET); expect(capture.streams().stderr).not.toContain(SECRET);
  });

  test('sanitizes an unexpected transport exception containing a credential', async () => {
    const item = fixture(); const capture = harness(item.manifestPath, async () => { throw new Error(SECRET); });
    await capture.run; expect(capture.streams().stdout).not.toContain(SECRET); expect(capture.streams().stderr).toBe('network request failed');
  });

  test('writes credentials with mode 0600 and refuses wx overwrite', () => {
    const item = fixture(); writeCredentialFile(item.manifest.env_file, { SENSOR_CREDENTIAL_SECRET: SECRET });
    expect(fs.statSync(item.manifest.env_file).mode & 0o777).toBe(0o600);
    expect(() => writeCredentialFile(item.manifest.env_file, { SENSOR_CREDENTIAL_SECRET: 'different' })).toThrow('cannot write');
  });

  test('refuses an existing credential from a different enrollment without HTTP', async () => {
    const item = fixture(); fs.writeFileSync(item.manifest.env_file, 'SENSOR_NODE_ID=different\n', { mode: 0o600 }); const transport = jest.fn();
    await expect(main({ manifestPath: item.manifestPath, transport })).rejects.toThrow('existing enrollment'); expect(transport).not.toHaveBeenCalled();
  });

  test('resumes revision issuance without enrolling or registering the producer again', async () => {
    const item = fixture(); let failRevision = true; const routes = [];
    const transport = jest.fn(async (_base, _method, route) => { routes.push(route); if (route.endsWith('/revisions') && failRevision) return response(route, route); return response(route); });
    await harness(item.manifestPath, transport).run; failRevision = false; await harness(item.manifestPath, transport).run;
    expect(routes.filter(route => route === '/api/sensor-authority/nodes')).toHaveLength(1);
    expect(routes.filter(route => route === '/api/sensor-authority/assignments')).toHaveLength(1);
    expect(routes.filter(route => route.endsWith('/revisions'))).toHaveLength(2);
  });

  test('refuses path traversal and invalid UTF-8 revision bytes', () => {
    const item = fixture(); const assignment = item.manifest.assignments[0];
    expect(() => revisionBytes(item.manifest.revisions_dir, { ...assignment, config_revision_id: '../../secret' })).toThrow('invalid config_revision_id');
    fs.writeFileSync(path.join(item.manifest.revisions_dir, 'config', 'config-1.json'), Buffer.from([0xc3, 0x28]));
    expect(() => revisionBytes(item.manifest.revisions_dir, assignment)).toThrow('invalid UTF-8');
  });

  test('writes the absolute provisioning path required by current and older Pi CLIs', async () => {
    const item = fixture({ provisioning_state_path: '/srv/sensor-state' });
    await harness(item.manifestPath, async (_base, _method, route) => response(route)).run;
    const env = fs.readFileSync(item.manifest.env_file, 'utf8');
    expect(env).toContain('SENSOR_PROVISIONING_STATE_PATH=/srv/sensor-state');
  });

  test('resumes an existing legacy enrollment without changing its credential', async () => {
    const item = fixture({ provisioning_state_path: undefined });
    const envFile = item.manifest.env_file;
    const credential = 'SENSOR_CREDENTIAL_ID=credential-1\nSENSOR_PROVISIONING_STATE_PATH=/retained/state\n';
    fs.writeFileSync(envFile, credential, { mode: 0o600 });
    const canonicalManifest = JSON.stringify(JSON.parse(fs.readFileSync(item.manifestPath)), (_key, value) =>
      value && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
        : value);
    fs.writeFileSync(`${envFile}.progress.json`, JSON.stringify({
      node_id: 'node-1', credential_id: 'credential-1', base_url: item.manifest.base_url,
      manifest_hash: crypto.createHash('sha256').update(canonicalManifest).digest('hex'),
      assignments: [{ producer: { producer_id: 'producer-1', generation_id: 'generation-1' }, revisions: true }]
    }), { mode: 0o600 });
    const transport = jest.fn(async (_base, _method, route) => response(route));
    await harness(item.manifestPath, transport).run;
    expect(transport.mock.calls.map(call => call[2])).not.toContain('/api/sensor-authority/nodes');
    expect(fs.readFileSync(envFile, 'utf8')).toBe(credential);
  });

  test('refuses a symlinked revision that escapes revisions_dir', () => {
    const item = fixture(); const outside = path.join(item.dir, 'outside.json'); fs.writeFileSync(outside, '{}');
    const config = path.join(item.manifest.revisions_dir, 'config', 'config-1.json'); fs.unlinkSync(config); fs.symlinkSync(outside, config);
    expect(() => revisionBytes(item.manifest.revisions_dir, item.manifest.assignments[0])).toThrow('regular non-symlink');
  });

  test('hidden prompt suppresses every input byte even when it contains the prompt text', async () => {
    const input = new PassThrough(); const output = new PassThrough(); let shown = ''; output.on('data', chunk => { shown += chunk; });
    const answer = prompt('Password: ', { hidden: true, input, output }); input.end('secret Password: leaked\n');
    await expect(answer).resolves.toBe('secret Password: leaked'); expect(shown).toBe('Password: \n');
  });

  test.each([
    ['missing credential ID', body => { delete body.credential_id; }],
    ['non-canonical secret', body => { body.credential_secret = 'not-base64url'; }],
    ['mismatched producer', (_body, route) => route === '/api/sensor-authority/assignments' && { producer_id: 'other', generation_id: 'generation-1' }],
    ['mismatched generation', (_body, route) => route === '/api/sensor-authority/assignments' && { producer_id: 'producer-1', generation_id: 'other' }]
  ])('refuses malformed response: %s', async (_name, mutate) => {
    const item = fixture(); const transport = jest.fn(async (_base, _method, route) => {
      const result = response(route); const replacement = mutate(result.body, route); if (replacement) result.body = replacement; return result;
    });
    await expect(main({ manifestPath: item.manifestPath, transport, ask: async () => 'safe', output: { write() {} } })).rejects.toThrow();
  });

  test('preflight refuses a globally reused revision ID with different bytes', async () => {
    const item = fixture(); item.manifest.assignments[0].calibration_revision_id = 'config-1';
    fs.writeFileSync(path.join(item.manifest.revisions_dir, 'calibration', 'config-1.json'), '{"different":true}\n'); fs.writeFileSync(item.manifestPath, JSON.stringify(item.manifest));
    const transport = jest.fn(); await expect(main({ manifestPath: item.manifestPath, transport })).rejects.toThrow('reused with different bytes'); expect(transport).not.toHaveBeenCalled();
  });

  test('resume refuses a changed manifest and progress never contains the secret', async () => {
    const item = fixture(); const first = harness(item.manifestPath, async (_base, _method, route) => response(route, route.endsWith('/revisions') ? route : null)); await first.run;
    const progress = fs.readFileSync(`${item.manifest.env_file}.progress.json`, 'utf8'); expect(progress).not.toContain(SECRET);
    item.manifest.assignments[0].label = 'Changed'; fs.writeFileSync(item.manifestPath, JSON.stringify(item.manifest)); const transport = jest.fn();
    await expect(main({ manifestPath: item.manifestPath, transport })).rejects.toThrow('does not match'); expect(transport).not.toHaveBeenCalled();
  });

  test('readManifest directly enforces frozen manifest constraints', () => {
    const item = fixture(); item.manifest.assignments[0].producer_id = 'bad/id'; fs.writeFileSync(item.manifestPath, JSON.stringify(item.manifest));
    expect(() => readManifest(item.manifestPath)).toThrow('invalid producer_id');
  });
});
