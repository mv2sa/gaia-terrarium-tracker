'use strict';

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const crypto = require('crypto');
const { Writable } = require('stream');
const http = require('http');
const https = require('https');

const REQUIRED_ASSIGNMENT_KEYS = ['terrarium_id', 'label', 'producer_id', 'generation_id', 'config_revision_id', 'calibration_revision_id'];
const MACHINE_ID = /^[A-Za-z0-9_-]{1,64}$/;
function isMachineId(value) { return typeof value === 'string' && MACHINE_ID.test(value); }

function fail(message) { throw new Error(message); }

function readManifest(file, io = fs) {
  let manifest;
  try { manifest = JSON.parse(io.readFileSync(file, 'utf8')); } catch (error) { fail(`cannot read manifest ${file}: ${error.message}`); }
  for (const key of ['base_url', 'env_file', 'server_url_for_pi', 'allowed_terrarium_ids', 'revisions_dir', 'assignments']) {
    if (manifest[key] === undefined) fail(`manifest is missing "${key}"`);
  }
  if (manifest.provisioning_state_path !== undefined &&
      (typeof manifest.provisioning_state_path !== 'string' || !path.posix.isAbsolute(manifest.provisioning_state_path)
        || [...manifest.provisioning_state_path].some(character => character.codePointAt(0) < 32))) fail('manifest "provisioning_state_path" must be an absolute Pi path');
  if (!Array.isArray(manifest.allowed_terrarium_ids) || manifest.allowed_terrarium_ids.length === 0) fail('manifest "allowed_terrarium_ids" must be a non-empty array');
  if (!Array.isArray(manifest.assignments) || manifest.assignments.length === 0) fail('manifest "assignments" must be a non-empty array; a node with no assignment cannot capture');
  if (manifest.assignments.length > 16) fail('manifest cannot contain more than 16 assignments');
  const pairs = new Set(); const producers = new Set();
  manifest.assignments.forEach((assignment, index) => {
    for (const key of REQUIRED_ASSIGNMENT_KEYS) if (typeof assignment[key] !== 'string' || !assignment[key]) fail(`assignments[${index}] is missing "${key}"`);
    for (const key of ['producer_id', 'generation_id', 'config_revision_id', 'calibration_revision_id']) if (!MACHINE_ID.test(assignment[key])) fail(`assignments[${index}] has invalid ${key}`);
    if (!manifest.allowed_terrarium_ids.includes(assignment.terrarium_id)) fail(`assignments[${index}] terrarium is not allowed`);
    const pair = `${assignment.terrarium_id}\u0000${assignment.label}`;
    if (pairs.has(pair)) fail(`assignments[${index}] duplicates terrarium and label`);
    if (producers.has(assignment.producer_id)) fail(`assignments[${index}] duplicates producer_id`);
    pairs.add(pair); producers.add(assignment.producer_id);
    for (const key of ['terrarium_id', 'label']) if ([...assignment[key]].length > 64) fail(`assignments[${index}] ${key} cannot exceed 64 code points`);
    if (!Number.isInteger(assignment.fence) || assignment.fence <= 0) fail(`assignments[${index}] fence must be a positive integer`);
  });
  return manifest;
}

function revisionBytes(revisionsDir, assignment, io = fs) {
  const root = path.resolve(revisionsDir);
  let realRoot;
  try { realRoot = io.realpathSync(root); } catch (error) { fail(`cannot resolve revisions directory: ${error.message}`); }
  for (const key of ['config_revision_id', 'calibration_revision_id']) if (!isMachineId(assignment[key])) fail(`invalid ${key}`);
  const files = { config: path.resolve(root, 'config', `${assignment.config_revision_id}.json`), calibration: path.resolve(root, 'calibration', `${assignment.calibration_revision_id}.json`) };
  const bytes = {};
  for (const [kind, file] of Object.entries(files)) {
    if (file !== root && !file.startsWith(`${root}${path.sep}`)) fail(`invalid ${kind} revision path`);
    let buffer;
    try {
      const stat = io.lstatSync(file);
      if (stat.isSymbolicLink() || !stat.isFile()) fail(`${kind} revision must be a regular non-symlink file`);
      const realFile = io.realpathSync(file);
      if (realFile !== realRoot && !realFile.startsWith(`${realRoot}${path.sep}`)) fail(`invalid ${kind} revision real path`);
      buffer = io.readFileSync(realFile);
    } catch (error) { fail(`cannot read ${kind} revision for ${assignment.terrarium_id} / ${assignment.label}: ${error.message}`); }
    const text = buffer.toString('utf8');
    if (!Buffer.from(text, 'utf8').equals(buffer)) fail(`invalid UTF-8 in ${kind} revision for ${assignment.terrarium_id} / ${assignment.label}`);
    bytes[kind] = text;
  }
  return bytes;
}

function prompt(question, { hidden = false, input = process.stdin, output = process.stdout } = {}) {
  return new Promise(resolve => {
    const muted = new Writable({ write(_chunk, _encoding, done) { done(); } });
    if (hidden) output.write(question);
    const rl = readline.createInterface({ input, output: hidden ? muted : output, terminal: Boolean(input.isTTY) });
    rl.question(hidden ? '' : question, answer => { rl.close(); if (hidden) output.write('\n'); resolve(answer); });
  });
}

function request(baseUrl, method, routePath, { body, cookie } = {}) {
  const url = new URL(routePath, baseUrl); const transport = url.protocol === 'https:' ? https : http; const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8'); const headers = {};
  if (payload) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = payload.length; } if (cookie) headers.Cookie = cookie;
  return new Promise((resolve, reject) => { const req = transport.request(url, { method, headers }, res => { let text = ''; res.setEncoding('utf8'); res.on('data', chunk => { text += chunk; }); res.on('end', () => { let parsed = null; try { parsed = text ? JSON.parse(text) : null; } catch { /* intentionally omit response bytes */ } resolve({ status: res.statusCode, body: parsed, setCookie: res.headers['set-cookie'] || [] }); }); }); req.on('error', () => reject(new Error('network request failed'))); if (payload) req.write(payload); req.end(); });
}

function expect(response, status, what) { if (response.status !== status) fail(`${what} failed: HTTP ${response.status}`); return response.body; }

function writeCredentialFile(envFile, values, io = fs) {
  try { io.mkdirSync(path.dirname(envFile), { recursive: true, mode: 0o700 }); io.writeFileSync(envFile, Object.entries(values).map(([key, value]) => `${key}=${value}`).join('\n') + '\n', { encoding: 'utf8', flag: 'wx', mode: 0o600 }); } catch (error) { fail(`cannot write ${envFile}: ${error.message}`); }
}

function progressFile(envFile) { return `${envFile}.progress.json`; }
function saveProgress(file, progress, io = fs) { const temp = `${file}.tmp`; try { io.writeFileSync(temp, JSON.stringify(progress) + '\n', { encoding: 'utf8', mode: 0o600 }); io.renameSync(temp, file); } catch (error) { fail(`cannot save enrollment progress: ${error.message}`); } }
function canonical(value) { if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`; if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`; return JSON.stringify(value); }
function manifestHash(manifest) { return crypto.createHash('sha256').update(canonical(manifest)).digest('hex'); }
function credentialIdFromFile(file, io) { const match = /^SENSOR_CREDENTIAL_ID=([^\r\n]+)$/m.exec(io.readFileSync(file, 'utf8')); return match && match[1]; }

async function main({ manifestPath = process.argv[2], io = fs, transport = request, ask = prompt, output = process.stdout, errorOutput = process.stderr } = {}) {
  if (!manifestPath) fail('usage: node scripts/enroll-sensor-node.js <manifest.json>');
  const manifest = readManifest(manifestPath, io);
  const payloads = manifest.assignments.map(assignment => revisionBytes(manifest.revisions_dir, assignment, io));
  const revisionIds = new Map();
  manifest.assignments.forEach((assignment, index) => {
    for (const kind of ['config', 'calibration']) {
      const id = assignment[`${kind}_revision_id`]; const previous = revisionIds.get(id);
      if (previous !== undefined && previous !== payloads[index][kind]) fail(`${kind} revision ${id} is reused with different bytes`);
      revisionIds.set(id, payloads[index][kind]);
    }
  });
  const hash = manifestHash(manifest);
  const send = async (...args) => {
    try { return await transport(...args); } catch { fail('network request failed'); }
  };
  const pfile = progressFile(manifest.env_file); const existing = io.existsSync(manifest.env_file); let progress;
  if (existing) {
    if (!io.existsSync(pfile)) fail(`${manifest.env_file} belongs to an existing enrollment; refusing to overwrite it or mint a different node`);
    try { progress = JSON.parse(io.readFileSync(pfile, 'utf8')); } catch { fail('existing enrollment progress is unreadable; refusing to continue'); }
    let credentialId;
    try { credentialId = credentialIdFromFile(manifest.env_file, io); } catch { fail('existing credential file is unreadable; refusing to continue'); }
    if (!progress || !isMachineId(progress.node_id) || progress.manifest_hash !== hash || progress.base_url !== manifest.base_url || progress.credential_id !== credentialId || !Array.isArray(progress.assignments) || progress.assignments.length !== manifest.assignments.length) fail('existing enrollment progress does not match this manifest, endpoint, and credential');
  }
  if (!progress && manifest.provisioning_state_path === undefined) fail('new enrollment requires an absolute Pi provisioning_state_path');
  const email = await ask('Owner email or username: '); const password = await ask('Password: ', { hidden: true });
  const login = await send(manifest.base_url, 'POST', '/api/auth/login', { body: { email, password } }); expect(login, 200, 'login');
  const cookie = login.setCookie.map(value => value.split(';')[0]).join('; '); if (!cookie) fail('login returned no session cookie');
  const status = expect(await send(manifest.base_url, 'GET', '/api/auth/status', { cookie }), 200, 'auth status'); if (!status || status.authenticated !== true) fail('session is not authenticated');
  if (!progress) {
    const enrolled = expect(await send(manifest.base_url, 'POST', '/api/sensor-authority/nodes', { cookie, body: { allowed_terrarium_ids: manifest.allowed_terrarium_ids } }), 201, 'node enrollment');
    if (!enrolled || !isMachineId(enrolled.node_id) || !isMachineId(enrolled.credential_id) || typeof enrolled.credential_secret !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(enrolled.credential_secret)) fail('node enrollment returned invalid credential data');
    writeCredentialFile(manifest.env_file, { SENSOR_SERVER_URL: manifest.server_url_for_pi, SENSOR_NODE_ID: enrolled.node_id, SENSOR_CREDENTIAL_ID: enrolled.credential_id, SENSOR_CREDENTIAL_SECRET: enrolled.credential_secret, SENSOR_PROVISIONING_STATE_PATH: manifest.provisioning_state_path }, io);
    progress = { node_id: enrolled.node_id, credential_id: enrolled.credential_id, base_url: manifest.base_url, manifest_hash: hash, assignments: manifest.assignments.map(() => ({})) }; saveProgress(pfile, progress, io);
    output.write(`Enrolled node ${enrolled.node_id}. Credential written to ${manifest.env_file} (mode 0600).\n`);
  } else output.write(`Already enrolled as ${progress.node_id}; resuming assignments.\n`);
  for (const [index, assignment] of manifest.assignments.entries()) {
    const state = progress.assignments[index]; let producer = state.producer;
    if (!producer) { producer = expect(await send(manifest.base_url, 'POST', '/api/sensor-authority/assignments', { cookie, body: { producer_id: assignment.producer_id, node_id: progress.node_id, terrarium_id: assignment.terrarium_id, label: assignment.label, generation_id: assignment.generation_id, fence: assignment.fence } }), 201, `producer registration for ${assignment.terrarium_id} / ${assignment.label}`); if (!producer || producer.producer_id !== assignment.producer_id || producer.generation_id !== assignment.generation_id) fail('producer registration returned mismatched identity'); state.producer = { producer_id: producer.producer_id, generation_id: producer.generation_id }; saveProgress(pfile, progress, io); }
    if (!state.revisions) { const route = `/api/sensor-authority/assignments/${encodeURIComponent(producer.producer_id)}/${encodeURIComponent(producer.generation_id)}/revisions`; expect(await send(manifest.base_url, 'POST', route, { cookie, body: { terrarium_id: assignment.terrarium_id, label: assignment.label, config_revision_id: assignment.config_revision_id, calibration_revision_id: assignment.calibration_revision_id, config_payload: payloads[index].config, calibration_payload: payloads[index].calibration } }), 201, `revision issuance for ${assignment.terrarium_id} / ${assignment.label}`); state.revisions = true; saveProgress(pfile, progress, io); }
    output.write(`Issued ${assignment.terrarium_id} / ${assignment.label}.\n`);
  }
  await send(manifest.base_url, 'POST', '/api/auth/logout', { cookie }); output.write('\nDone. Copy revisions and the credential file to the Pi, then run sensor_provision.py there.\n');
}

if (require.main === module) main().catch(error => { process.stderr.write(`enroll-sensor-node: ${error && error.message ? error.message : 'operation failed'}\n`); process.exitCode = 1; });
module.exports = { readManifest, revisionBytes, writeCredentialFile, main, expect, prompt };
