'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { spawnSync } = require('child_process');
const Database = require('better-sqlite3');
const express = require('express');
const { createExportRestoreMaterialization } = require('../helpers/bw07-two-server-dla');
const { makeOwnerInput, readPhysicalEvents, runPi } = require('../helpers/bw07-two-server-lifecycle');
const {
  USAGE, parseArgs, assertExactConfirmation, assertLoopbackBinding,
  assertProtectedSeparation, validatePinnedRuntime, createLauncher, runCli, launchCli
} = require('../../scripts/sensor-recovery-serve');
const {
  prepareRecovery, intakeAttestation, stageRecovery, activateRecovery, markReady,
  openSensorRecoveryRuntime, recoveryReadiness, createSensorRecoveryReadinessMiddleware
} = require('../../lib/sensor-recovery-runtime');
const { readVerifiedDlaIdentity } = require('../../lib/sensor-recovery-runtime/provenance');
const { createRecoveryRuntimeSchema } = require('../../lib/sensor-recovery-runtime/schema');
const { B_KEYS } = require('../../lib/sensor-recovery-canonical-types');
const { canonicalBytes, sha256 } = require('../../lib/sensor-recovery-canonical-types');
const { signRecoveryEnvelope } = require('../../lib/sensor-recovery-canonical-transport');
const { canonicalRecoveryArtifact } = require('../../lib/sensor-recovery-canonical-artifacts');
const { RECOVERY_REPLAY_PATH, signSignedRequest } = require('../../lib/sensor-authority-auth');
const { hashSensorPayload } = require('../../lib/sensor-authority-canonical');

const TMP = os.tmpdir();

function freePort() {
  return new Promise((resolve, reject) => {
    const server = http.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(error => error ? reject(error) : resolve(port));
    });
  });
}

function createSecret(authDir, credentialId, key) {
  fs.writeFileSync(path.join(authDir, `${credentialId}.key`), key, { mode: 0o600, flag: 'wx' });
  fs.chmodSync(path.join(authDir, `${credentialId}.key`), 0o600);
}

function makeReplay({ pair, receiptSha256, pointer, key, events }) {
  const nonce = crypto.randomBytes(32).toString('hex');
  const sentAtMs = Date.now();
  const transformed = events.map(event => {
    const fields = ['producer_id', 'generation_id', 'sequence', 'event_type', 'terrarium_id', 'label',
      'config_revision_id', 'calibration_revision_id', 'observed_at_utc', 'original_timestamp', 'source_timezone',
      ...(event.event_type === 'reading' ? ['raw_value', 'raw_unit', 'calibrated_value', 'calibrated_unit'] :
        event.event_type === 'heater_marker' ? ['heater_state', 'heater_reason'] : ['gap_range_end', 'gap_reason'])];
    const replayEvent = Object.fromEntries(fields.map(field => [field, event[field]]));
    replayEvent.payload_hash = hashSensorPayload(replayEvent);
    return replayEvent;
  });
  const batch = { batch_id: `launcher-${nonce.slice(0, 12)}`, node_id: pair.value.node_id,
    producer_id: pointer.producer_id, generation_id: pointer.generation_id, fence: pointer.fence,
    terrarium_id: pointer.terrarium_id, label: pointer.label, events: transformed };
  const binding = Object.fromEntries(B_KEYS.map(name => [name, pair.value[name]]));
  const artifact = canonicalRecoveryArtifact({ contract_version: 'bw07-recovery-replay-request-v1', ...binding,
    state: 'replay', nonce, sent_at_ms: sentAtMs, receipt_sha256: receiptSha256,
    cursor_before: 0, cursor_after: transformed.at(-1).sequence,
    batch_hex: Buffer.from(JSON.stringify(batch), 'utf8').toString('hex') }, { isolatedLoopback: true });
  const envelope = signRecoveryEnvelope({ artifact, signingCredentialId: pair.value.fresh_credential_id,
    secretKey: key, isolatedLoopback: true });
  const fields = { protocol_version: 'v1', method: 'POST', path: RECOVERY_REPLAY_PATH,
    credential_id: pair.value.fresh_credential_id, node_id: pair.value.node_id, batch_id: batch.batch_id,
    generation_id: batch.generation_id, fence: String(batch.fence),
    body_sha256: crypto.createHash('sha256').update(envelope.bytes).digest('hex'),
    timestamp: String(Math.floor(sentAtMs / 1000)), nonce };
  const headers = Object.fromEntries(Object.entries(fields).map(([name, value]) => [`x-tt-${name.replaceAll('_', '-')}`, value]));
  headers['x-tt-signature'] = signSignedRequest(key, fields);
  return { bytes: envelope.bytes, headers };
}

function post(port, bytes, headers) {
  return new Promise((resolve, reject) => {
    const request = http.request({ hostname: '127.0.0.1', port, path: RECOVERY_REPLAY_PATH,
      method: 'POST', headers: { 'content-type': 'application/json', ...headers } }, response => {
      response.resume();
      response.on('end', () => resolve(response.statusCode));
    });
    request.once('error', reject);
    request.end(bytes);
  });
}

async function probeReadiness(r1, enabled, isolatedLoopback = true) {
  const app = express();
  app.get('/ready', createSensorRecoveryReadinessMiddleware({ enabled, r1, isolatedLoopback }), (_req, res) => {
    res.sendStatus(200);
  });
  const server = http.createServer(app);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    return await new Promise((resolve, reject) => {
      const request = http.get({ hostname: '127.0.0.1', port: server.address().port, path: '/ready' }, response => {
        response.resume();
        response.on('end', () => resolve(response.statusCode));
      });
      request.once('error', reject);
    });
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

describe('standalone isolated R1 replay launcher', () => {
  let root;
  let chain;
  let r1;
  let endpointPort;
  let authDir;
  let roots;
  let key;
  let identity;

  beforeAll(async () => {
    fs.mkdirSync(TMP, { recursive: true, mode: 0o700 });
    root = fs.mkdtempSync(path.join(TMP, 'r1-serve-'));
    fs.chmodSync(root, 0o700);
    expect(path.dirname(root)).toBe(os.tmpdir());
    chain = await createExportRestoreMaterialization(root);
    chain.materialize();
    r1 = chain.r1;
    roots = {
      authorityDir: path.join(root, 'authority'),
      notesDir: path.join(root, 'notes'),
      authDir: path.join(root, 'fresh-auth')
    };
    authDir = roots.authDir;
    fs.mkdirSync(authDir, { mode: 0o700 });
    fs.chmodSync(authDir, 0o700);
    const port = await freePort();
    const endpoint = `http://127.0.0.1:${port}`;
    identity = readVerifiedDlaIdentity(chain.dla, chain.dlaPath, { fs });
    const ownerInput = makeOwnerInput({ dla: chain.dla, sourceIdentity: identity, endpoint });
    const node = ownerInput.nodes[0];
    key = crypto.randomBytes(32);
    createSecret(authDir, node.fresh_credential_id, key);
    const prepared = prepareRecovery({ r1, dla: chain.dla, ownerInput, authDir, fs,
      isolatedLoopback: true, randomBytes: () => key });
    chain.preparedPath = path.join(root, 'prepared-copy.sqlite');
    fs.writeFileSync(chain.preparedPath, r1.serialize(), { mode: 0o600, flag: 'wx' });
    fs.chmodSync(chain.preparedPath, 0o600);
    const pair = prepared.pairArtifacts[node.node_id];
    const ownerBinding = Object.fromEntries(B_KEYS.map(name => [name, pair.value[name]]));
    const events = readPhysicalEvents(chain.dla, 'producer-a', 'generation-a');
    const piDir = path.join(root, 'pi-auth');
    fs.mkdirSync(piDir, { mode: 0o700 });
    const piDbPath = path.join(root, 'pi.sqlite');
    const oldPointer = pair.value.scopes[0];
    runPi({ operation: 'init', database_path: piDbPath, credential_dir: piDir, binding: ownerBinding,
      pointer: { terrarium_id: oldPointer.terrarium_id, label: oldPointer.label,
        producer_id: 'producer-a', generation_id: 'generation-a', fence: 1,
        config_revision: oldPointer.config_revision, calibration_revision: oldPointer.calibration_revision },
      archive_events: events, key_hex: key.toString('hex') });
    runPi({ operation: 'progress', database_path: piDbPath, credential_dir: piDir, binding: ownerBinding });
    const piDatabase = new Database(piDbPath, { readonly: true, fileMustExist: true });
    const replayEvents = piDatabase.prepare('SELECT event_json FROM sensor_outbox ORDER BY sequence')
      .all().map(row => JSON.parse(row.event_json));
    piDatabase.close();
    const pairEnvelope = signRecoveryEnvelope({ artifact: pair, signingCredentialId: node.fresh_credential_id,
      secretKey: key, isolatedLoopback: true });
    const attested = runPi({ operation: 'attest', database_path: piDbPath, credential_dir: piDir,
      binding: ownerBinding, pair_envelope: pairEnvelope.bytes.toString('utf8') });
    const attestationEnvelope = attested.output.envelope;
    const attestationDoc = JSON.parse(JSON.parse(attestationEnvelope).artifact);
    intakeAttestation({ r1, dla: chain.dla, authDir, pairArtifact: pair,
      attestationEnvelope, fs, isolatedLoopback: true });
    const staged = stageRecovery({ r1, authDir, pairArtifacts: { [node.node_id]: pair },
      attestations: { [node.node_id]: attestationDoc }, fs, isolatedLoopback: true });
    const authEnvelope = JSON.stringify(staged.authorizationEnvelopes[node.node_id]);
    const receiptEnvelopeText = runPi({ operation: 'apply', database_path: piDbPath, credential_dir: piDir,
      binding: ownerBinding, pair_envelope: pairEnvelope.bytes.toString('utf8'), attestation_envelope: attestationEnvelope,
      authorization_envelope: authEnvelope }).output.envelope;
    const receiptEnvelope = JSON.parse(receiptEnvelopeText);
    const activated = activateRecovery({ r1, dla: chain.dla, authDir, pairArtifacts: { [node.node_id]: pair },
      attestations: { [node.node_id]: attestationDoc }, authorizations: staged.authorizations,
      receiptEnvelopes: { [node.node_id]: receiptEnvelope }, fs, isolatedLoopback: true });
    runPi({ operation: 'acknowledge', database_path: piDbPath, credential_dir: piDir,
      binding: ownerBinding, activation_ack_envelope: JSON.stringify(activated.activationAcks[node.node_id]),
      authorization_envelope: authEnvelope, receipt_envelope: receiptEnvelopeText });
    endpointPort = port;
    chain.unreadyPath = path.join(root, 'activated-copy.sqlite');
    fs.writeFileSync(chain.unreadyPath, r1.serialize(), { mode: 0o600, flag: 'wx' });
    fs.chmodSync(chain.unreadyPath, 0o600);
    const replayLauncher = createLauncher({ apply: true,
      confirm: `${identity.recoveryId}:${identity.dlaRootSha256}:${identity.archiveSha256}`,
      r1Db: chain.r1Path, authDir, protectedRoots: roots, isolatedLoopback: true,
      host: '127.0.0.1', port }, { fs });
    await replayLauncher.start();
    try {
      const replayRequest = makeReplay({ pair, receiptSha256: receiptEnvelope.sha256,
        pointer: attestationDoc.active_assignments[0].pointer, key, events: replayEvents });
      expect(await post(port, replayRequest.bytes, replayRequest.headers)).toBe(200);
    } finally {
      await replayLauncher.close();
    }
  }, 120000);

  afterAll(async () => {
    if (r1 && r1.open) r1.close();
    if (chain) chain.close();
    if (root && fs.existsSync(root)) fs.rmSync(root, { recursive: true, force: true });
  });

  function args(overrides = {}) {
    return { apply: true, confirm: `${identity.recoveryId}:${identity.dlaRootSha256}:${identity.archiveSha256}`,
      r1Db: chain.r1Path, authDir, protectedRoots: roots, isolatedLoopback: true, host: '127.0.0.1',
      port: endpointPort, ...overrides };
  }

  test('parses strict explicit loopback configuration and requires an exact pinned binding', () => {
    const argv = ['--r1-db', chain.r1Path, '--auth-dir', authDir, '--protected-roots', JSON.stringify(roots),
      '--isolated-loopback', '--host=127.0.0.1', `--port=${endpointPort}`];
    expect(parseArgs(argv)).toMatchObject({ apply: false, host: '127.0.0.1', port: endpointPort });
    expect(() => parseArgs([...argv, '--apply', '--apply'])).toThrow('invalid_arguments');
    expect(() => parseArgs(argv.filter(value => value !== '--isolated-loopback'))).toThrow('invalid_arguments');
    expect(() => parseArgs([...argv, '--surprise'])).toThrow('invalid_arguments');
    expect(() => parseArgs([...argv, `--port=${endpointPort}`, `--port=${endpointPort}`])).toThrow('invalid_arguments');
    expect(() => parseArgs(['--r1-db'])).toThrow('invalid_arguments');
    const invalidJsonArgs = [...argv];
    invalidJsonArgs[5] = '{';
    expect(() => parseArgs(invalidJsonArgs)).toThrow('invalid_arguments');
    expect(() => parseArgs(argv.filter(value => !value.startsWith('--port=')))).toThrow('invalid_arguments');
    expect(() => parseArgs([...argv.slice(0, -1), '--port=0'])).toThrow('invalid_arguments');
    expect(() => parseArgs([...argv.slice(0, -1), '--port=70000'])).toThrow('invalid_arguments');
    expect(USAGE).toContain('--confirm=RECOVERY_ID:DLA_ROOT_SHA256:ARCHIVE_SHA256');
    expect(assertLoopbackBinding(`http://127.0.0.1:${endpointPort}`, '127.0.0.1', endpointPort).port)
      .toBe(endpointPort);
    expect(() => assertLoopbackBinding('https://127.0.0.1:443', '127.0.0.1', 443)).toThrow('invalid_pinned_endpoint');
    expect(() => assertLoopbackBinding(null, '127.0.0.1', 443)).toThrow('invalid_pinned_endpoint');
    expect(() => assertLoopbackBinding('http://localhost:88', '127.0.0.1', 88)).toThrow('invalid_pinned_endpoint');
    expect(() => assertLoopbackBinding('http://0.0.0.0:88', '0.0.0.0', 88)).toThrow('invalid_pinned_endpoint');
    expect(() => assertLoopbackBinding('http://127.0.0.1:88/path', '127.0.0.1', 88)).toThrow('invalid_pinned_endpoint');
    expect(() => assertLoopbackBinding('http://[::1]:88', '127.0.0.1', 88)).toThrow('endpoint_binding_mismatch');
    expect(() => assertLoopbackBinding(`http://127.0.0.1:${endpointPort}`, '127.0.0.1', endpointPort + 1))
      .toThrow('endpoint_binding_mismatch');
    expect(() => assertExactConfirmation(true, null, identity)).toThrow('invalid_confirmation');
    expect(() => assertExactConfirmation(true, `${identity.recoveryId}:bad:${identity.archiveSha256}`, identity))
      .toThrow('invalid_confirmation');
    expect(() => assertExactConfirmation(false, null, identity)).not.toThrow();
  });

  test('rejects path aliases, mismatched protected auth roots, symlink R1, and foreign-owned R1', () => {
    const otherAuth = path.join(root, 'other-auth');
    fs.mkdirSync(otherAuth, { mode: 0o700 });
    fs.chmodSync(otherAuth, 0o700);
    expect(() => assertProtectedSeparation(chain.r1Path, otherAuth, roots, fs))
      .toThrow('auth_root_mismatch');
    expect(() => assertProtectedSeparation('relative.db', authDir, roots, fs)).toThrow('invalid_private_paths');
    expect(() => assertProtectedSeparation(authDir, authDir, roots, fs)).toThrow('protected_path_overlap');
    const link = path.join(root, 'r1-link.sqlite');
    fs.symlinkSync(chain.r1Path, link);
    expect(() => createLauncher(args({ r1Db: link }), { fs })).toThrow(/symlink/);
    fs.unlinkSync(link);
    expect(() => assertProtectedSeparation(path.join(roots.authorityDir, 'source.sqlite'), authDir, roots, fs))
      .toThrow('protected_path_overlap');
    const authorityAlias = path.join(root, 'authority-alias');
    fs.symlinkSync(roots.authorityDir, authorityAlias, 'dir');
    expect(() => assertProtectedSeparation(chain.r1Path, authDir, { ...roots, authorityDir: authorityAlias }, fs))
      .toThrow('invalid_protected_root');
    let authorityStats = 0;
    const racingFs = { ...fs, lstatSync: file => {
      const stat = fs.lstatSync(file);
      if (file !== roots.authorityDir) return stat;
      authorityStats += 1;
      return authorityStats === 2
        ? Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { ino: stat.ino + 1 }) : stat;
    } };
    expect(() => assertProtectedSeparation(chain.r1Path, authDir, roots, racingFs)).toThrow('protected_root_changed');
    const inodeFs = { ...fs,
      lstatSync: file => file === roots.authorityDir
        ? Object.assign(Object.create(Object.getPrototypeOf(fs.lstatSync(file))), fs.lstatSync(file),
          { dev: fs.lstatSync(chain.r1Path).dev, ino: fs.lstatSync(chain.r1Path).ino }) : fs.lstatSync(file),
      statSync: file => file === roots.authorityDir
        ? Object.assign(Object.create(Object.getPrototypeOf(fs.statSync(file))), fs.statSync(file),
          { dev: fs.statSync(chain.r1Path).dev, ino: fs.statSync(chain.r1Path).ino }) : fs.statSync(file) };
    expect(() => assertProtectedSeparation(chain.r1Path, authDir, roots, inodeFs)).toThrow('protected_path_overlap');
    const foreignFs = { ...fs, lstatSync: file => {
      const stat = fs.lstatSync(file);
      return file === chain.r1Path ? Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { uid: process.getuid() + 1 }) : stat;
    } };
    expect(() => createLauncher(args(), { fs: foreignFs })).toThrow(/owned by current user/);
  });

  test('dry-run is read-only and reports sanitized readiness; invalid apply gates do not start a socket', async () => {
    const ready = markReady({ r1, dla: chain.dla, isolatedLoopback: true });
    expect(ready.ready).toBe(true);
    const before = fs.readFileSync(chain.r1Path);
    const beforeEntries = fs.readdirSync(root).sort();
    const dry = createLauncher(args({ apply: false, confirm: null }), { fs });
    expect(dry.summary).toEqual({ mode: 'dry-run', phase: 'ready', nodeCount: 1, sealCount: 1,
      readiness: { ready: true, status: 200 } });
    expect(JSON.stringify(dry.summary)).not.toContain(root);
    expect(fs.readFileSync(chain.r1Path)).toEqual(before);
    expect(fs.readdirSync(root).sort()).toEqual(beforeEntries);
    const dryStdout = { value: '', write(text) { this.value += text; } };
    const cliResult = await runCli(['--r1-db', chain.r1Path, '--auth-dir', authDir,
      '--protected-roots', JSON.stringify(roots), '--isolated-loopback', '--host', '127.0.0.1',
      '--port', String(endpointPort)], { fs, stdout: dryStdout });
    expect(cliResult.mode).toBe('dry-run');
    expect(dryStdout.value).not.toContain(root);
    await runCli(['--r1-db', chain.r1Path, '--auth-dir', authDir,
      '--protected-roots', JSON.stringify(roots), '--isolated-loopback', '--host', '127.0.0.1',
      '--port', String(endpointPort)], { fs });
    await runCli(['--r1-db', chain.r1Path, '--auth-dir', authDir,
      '--protected-roots', JSON.stringify(roots), '--isolated-loopback', '--host', '127.0.0.1',
      '--port', String(endpointPort)]);
    const rejectedApplyBytes = fs.readFileSync(chain.r1Path);
    const rejectedApplyEntries = fs.readdirSync(root).sort();
    expect(() => createLauncher(args({ confirm: null }), { fs })).toThrow('invalid_confirmation');
    expect(() => createLauncher(args({ confirm: 'forged' }), { fs })).toThrow('invalid_confirmation');
    expect(() => createLauncher(args({ host: '0.0.0.0' }), { fs })).toThrow('invalid_bind_host');
    expect(() => createLauncher(args({ port: endpointPort + 1 }), { fs })).toThrow('endpoint_binding_mismatch');
    expect(() => createLauncher(args({ port: 70000 }), { fs })).toThrow('invalid_bind_port');
    expect(() => createLauncher(args({ protectedRoots: null }), { fs })).toThrow();
    expect(fs.readFileSync(chain.r1Path)).toEqual(rejectedApplyBytes);
    expect(fs.readdirSync(root).sort()).toEqual(rejectedApplyEntries);
    const badDir = path.join(root, 'bad-db');
    fs.mkdirSync(badDir, { mode: 0o700 });
    fs.chmodSync(badDir, 0o700);
    const badApplicationId = path.join(badDir, 'wrong-application-id.sqlite');
    const badDatabase = new Database(badApplicationId);
    badDatabase.close();
    fs.chmodSync(badApplicationId, 0o600);
    const badBytes = fs.readFileSync(badApplicationId);
    expect(() => createLauncher(args({ r1Db: badApplicationId }), { fs })).toThrow(/application_id/);
    expect(fs.readFileSync(badApplicationId)).toEqual(badBytes);
    expect(recoveryReadiness(r1, { isolatedLoopback: true }).status).toBe(200);
    const missingProvenance = path.join(root, 'missing-provenance.sqlite');
    const emptyRuntime = new Database(missingProvenance);
    createRecoveryRuntimeSchema(emptyRuntime);
    emptyRuntime.close();
    fs.chmodSync(missingProvenance, 0o600);
    expect(() => createLauncher(args({ r1Db: missingProvenance }), { fs })).toThrow(/Validated source provenance is missing/);
    const changedOwner = path.join(root, 'changed-owner.sqlite');
    fs.writeFileSync(changedOwner, r1.serialize(), { mode: 0o600, flag: 'wx' });
    fs.chmodSync(changedOwner, 0o600);
    const changedDb = new Database(changedOwner);
    const storedOwner = changedDb.prepare('SELECT owner_input_blob FROM sensor_recovery_owner_input WHERE singleton=1').get();
    const ownerDoc = JSON.parse(storedOwner.owner_input_blob);
    ownerDoc.recovery_id = crypto.randomBytes(16).toString('hex');
    const ownerBytes = canonicalBytes(ownerDoc);
    changedDb.exec('DROP TRIGGER sensor_recovery_owner_input_no_update');
    changedDb.prepare('UPDATE sensor_recovery_owner_input SET owner_input_blob=?,owner_input_sha256=? WHERE singleton=1')
      .run(ownerBytes.toString('utf8'), sha256(ownerBytes));
    changedDb.exec(`CREATE TRIGGER sensor_recovery_owner_input_no_update BEFORE UPDATE ON sensor_recovery_owner_input
      WHEN OLD.owner_input_blob <> '' OR NEW.owner_input_blob = '' OR NEW.owner_input_sha256 = '${'0'.repeat(64)}' OR
      NEW.recovery_id IS NOT OLD.recovery_id OR NEW.archive_sha256 IS NOT OLD.archive_sha256 OR
      NEW.dla_root_sha256 IS NOT OLD.dla_root_sha256 OR NEW.materialization_proof_blob IS NOT OLD.materialization_proof_blob OR
      NEW.materialization_proof_sha256 IS NOT OLD.materialization_proof_sha256 OR NEW.created_at_ms IS NOT OLD.created_at_ms
      BEGIN SELECT RAISE(ABORT, 'sensor_recovery_owner_input is append-only'); END`);
    changedDb.close();
    expect(() => createLauncher(args({ r1Db: changedOwner }), { fs })).toThrow('owner_binding_mismatch');
    const defaultDry = createLauncher(args({ apply: false, confirm: null }));
    expect(defaultDry.summary.mode).toBe('dry-run');
    let openedDatabase;
    class TrackDatabase extends Database {
      constructor(...constructorArgs) { super(...constructorArgs); openedDatabase = this; }
    }
    const closedLauncher = createLauncher(args(), { fs, Database: TrackDatabase });
    openedDatabase.close();
    await closedLauncher.close();
    const prepared = openSensorRecoveryRuntime({ dbPath: chain.preparedPath, Database, fs });
    try {
      const preActivation = createLauncher(args({ apply: false, confirm: null, r1Db: chain.preparedPath }), { fs });
      expect(preActivation.summary).toMatchObject({ phase: 'prepared', readiness: { ready: false, status: 503 } });
      expect(() => createLauncher(args({ r1Db: chain.preparedPath }), { fs })).toThrow('runtime_not_activated');
      expect(validatePinnedRuntime(prepared, args({ apply: false, confirm: null })).epoch.phase).toBe('prepared');
    } finally {
      prepared.close();
    }
    const noEpochPath = path.join(root, 'missing-epoch.sqlite');
    fs.writeFileSync(noEpochPath, r1.serialize(), { mode: 0o600, flag: 'wx' });
    fs.chmodSync(noEpochPath, 0o600);
    const noEpochDb = new Database(noEpochPath);
    noEpochDb.exec('DROP TRIGGER sensor_recovery_epoch_no_delete; DELETE FROM sensor_recovery_epoch; CREATE TRIGGER sensor_recovery_epoch_no_delete BEFORE DELETE ON sensor_recovery_epoch BEGIN SELECT RAISE(ABORT, \'sensor_recovery_epoch cannot be deleted\'); END');
    noEpochDb.close();
    const noEpoch = createLauncher(args({ apply: false, confirm: null, r1Db: noEpochPath }), { fs });
    expect(noEpoch.summary.phase).toBe('uninitialized');
    class ClosingDatabase extends Database {
      prepare(sql, ...params) {
        if (sql.includes('SELECT provenance_blob,provenance_sha256,recovery_id')) {
          this.close();
          throw new Error('synthetic handle closure');
        }
        return super.prepare(sql, ...params);
      }
    }
    expect(() => createLauncher(args(), { fs, Database: ClosingDatabase })).toThrow('synthetic handle closure');
  });

  test('verified pinned R1 chains provenance, materialization, Owner nodes, activation, and actual readiness middleware', async () => {
    const binding = validatePinnedRuntime(r1, args());
    expect(binding.source).toEqual(identity);
    expect(binding.owner.value.nodes).toHaveLength(1);
    expect(binding.epoch.phase).toBe('ready');
    expect(binding.readiness.status).toBe(200);
    expect(await probeReadiness(r1, true)).toBe(200);
    expect(await probeReadiness(r1, false)).toBe(503);
  });

  test('starts on the exact pinned loopback and closes idempotently after actual trusted replay', async () => {
    const stdout = { text: '', write(value) { this.text += value; } };
    const processSignals = new EventEmitter();
    const running = await runCli(['--r1-db', chain.r1Path, '--auth-dir', authDir,
      '--protected-roots', JSON.stringify(roots), '--isolated-loopback', '--host', '127.0.0.1',
      '--port', String(endpointPort), '--apply', '--confirm',
      `${identity.recoveryId}:${identity.dlaRootSha256}:${identity.archiveSha256}`], { fs, stdout, process: processSignals });
    try {
      expect(running.server.listening).toBe(true);
      expect(['activated', 'ready']).toContain(running.phase);
      expect(stdout.text).not.toContain(key.toString('hex'));
      expect(stdout.text).not.toContain(root);
      const noPath = await new Promise((resolve, reject) => {
        const request = http.request({ hostname: '127.0.0.1', port: endpointPort, path: '/unmounted', method: 'GET' }, response => {
          response.resume();
          response.on('end', () => resolve(response.statusCode));
        });
        request.on('error', reject);
        request.end();
      });
      expect(noPath).toBe(running.phase === 'ready' ? 404 : 503);
      processSignals.emit('SIGINT');
      const firstClose = running.close();
      processSignals.emit('SIGTERM');
      expect(running.close()).toBe(firstClose);
      await firstClose;
      expect(running.server.listening).toBe(false);
      expect(processSignals.listenerCount('SIGINT')).toBe(0);
      expect(processSignals.listenerCount('SIGTERM')).toBe(0);
    } finally {
      await running.close();
    }
    const defaultProcessRun = await runCli(['--r1-db', chain.r1Path, '--auth-dir', authDir,
      '--protected-roots', JSON.stringify(roots), '--isolated-loopback', '--host', '127.0.0.1',
      '--port', String(endpointPort), '--apply', '--confirm',
      `${identity.recoveryId}:${identity.dlaRootSha256}:${identity.archiveSha256}`]);
    await defaultProcessRun.close();
  });

  test('unready phase is an actual HTTP 503 while launcher readiness remains blocked', async () => {
    const unready = openSensorRecoveryRuntime({ dbPath: chain.unreadyPath, Database, fs });
    try {
      expect(await probeReadiness(unready, true)).toBe(503);
      const launcher = createLauncher(args({ r1Db: chain.unreadyPath }), { fs });
      expect(launcher.readiness).toEqual({ ready: false, status: 503 });
      expect(launcher.server).toBeDefined();
      return launcher.close();
    } finally {
      if (unready.open) unready.close();
    }
  });

  test('CLI launch guard is import-safe and errors expose neither private paths nor secrets', async () => {
    expect(launchCli(false)).toBeNull();
    let output = '';
    let exitCode = null;
    await launchCli(true, { argv: ['--r1-db', chain.r1Path], run: async () => { throw new Error(root); },
      stderr: { write(value) { output += value; } }, exit(code) { exitCode = code; } });
    expect(exitCode).toBe(1);
    expect(output).toContain(USAGE);
    expect(output).not.toContain(root);
    expect(output).not.toContain(key.toString('hex'));
    let recognized = '';
    await launchCli(true, { run: async () => { throw new Error('invalid_arguments'); },
      stderr: { write(value) { recognized += value; } }, exit() {} });
    expect(recognized).toContain('"error":"invalid_arguments"');
    await expect(launchCli(true, { run: async () => 'import-safe-result' })).resolves.toBe('import-safe-result');
    await expect(launchCli(true, { argv: ['--r1-db', chain.r1Path, '--auth-dir', authDir,
      '--protected-roots', JSON.stringify(roots), '--isolated-loopback', '--host', '127.0.0.1',
      '--port', String(endpointPort)] })).resolves.toMatchObject({ mode: 'dry-run' });
    const dependencies = path.dirname(path.dirname(path.dirname(require.resolve('better-sqlite3'))));
    const spawned = spawnSync(process.execPath, [path.join(__dirname, '../../scripts/sensor-recovery-serve.js'),
      '--r1-db', chain.r1Path, '--auth-dir', authDir, '--protected-roots', JSON.stringify(roots),
      '--isolated-loopback', '--host', '127.0.0.1', '--port', String(endpointPort)], {
      encoding: 'utf8', env: { ...process.env, NODE_PATH: dependencies }
    });
    expect(spawned.status).toBe(0);
    expect(spawned.stdout).toContain('"mode":"dry-run"');
    expect(spawned.stdout).not.toContain(root);
  });

  test('standalone startup closes cleanly on listen failure and endpoint mismatch', async () => {
    class FakeServer extends EventEmitter {
      constructor(mode) { super(); this.mode = mode; this.listening = false; }
      listen(_port, _host, callback) {
        if (this.mode === 'error') process.nextTick(() => this.emit('error', new Error('synthetic bind failure')));
        else process.nextTick(() => callback());
      }
      address() { return { address: '127.0.0.1', port: endpointPort + 1 }; }
    }
    const failedHttp = mode => ({ createServer: () => new FakeServer(mode) });
    const processes = new EventEmitter();
    await expect(runCli(['--r1-db', chain.r1Path, '--auth-dir', authDir, '--protected-roots', JSON.stringify(roots),
      '--isolated-loopback', '--host', '127.0.0.1', '--port', String(endpointPort), '--apply', '--confirm',
      `${identity.recoveryId}:${identity.dlaRootSha256}:${identity.archiveSha256}`],
    { fs, http: failedHttp('error'), process: processes, stdout: { write() {} } })).rejects.toThrow('synthetic bind failure');
    expect(processes.listenerCount('SIGINT')).toBe(0);
    await expect(runCli(['--r1-db', chain.r1Path, '--auth-dir', authDir, '--protected-roots', JSON.stringify(roots),
      '--isolated-loopback', '--host', '127.0.0.1', '--port', String(endpointPort), '--apply', '--confirm',
      `${identity.recoveryId}:${identity.dlaRootSha256}:${identity.archiveSha256}`],
    { fs, http: failedHttp('mismatch'), process: new EventEmitter(), stdout: { write() {} } }))
      .rejects.toThrow('bound_endpoint_mismatch');
  });

  test('signal close rejection is consumed without leaking signal listeners', async () => {
    class CloseErrorDatabase extends Database {
      close() { super.close(); throw new Error('synthetic close error'); }
    }
    class ClosingServer extends EventEmitter {
      constructor() { super(); this.listening = false; }
      listen(_port, _host, callback) { this.listening = true; process.nextTick(callback); }
      address() { return { address: '127.0.0.1', port: endpointPort }; }
      close(callback) { this.listening = false; callback(); }
    }
    const signalSource = new EventEmitter();
    const closing = await runCli(['--r1-db', chain.r1Path, '--auth-dir', authDir,
      '--protected-roots', JSON.stringify(roots), '--isolated-loopback', '--host', '127.0.0.1',
      '--port', String(endpointPort), '--apply', '--confirm',
      `${identity.recoveryId}:${identity.dlaRootSha256}:${identity.archiveSha256}`], {
      fs, Database: CloseErrorDatabase, http: { createServer: () => new ClosingServer() },
      process: signalSource, stdout: { write() {} }
    });
    signalSource.emit('SIGINT');
    await expect(closing.close()).rejects.toThrow('synthetic close error');
    expect(signalSource.listenerCount('SIGINT')).toBe(0);
    expect(signalSource.listenerCount('SIGTERM')).toBe(0);
  });
});
