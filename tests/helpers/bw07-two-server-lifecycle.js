'use strict';

const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const crypto = require('crypto');

const REPO_ROOT = path.join(__dirname, '..', '..');
const HTTP_SERVER_PATH = require.resolve('./bw07-two-server-http-server');

function resolvePythonBinary() {
  if (process.env.VENV_PYTHON && fs.existsSync(process.env.VENV_PYTHON)) return process.env.VENV_PYTHON;
  try {
    const gitDir = spawnSync('git', ['rev-parse', '--git-dir'], { cwd: REPO_ROOT, encoding: 'utf8' }).stdout.trim();
    if (gitDir) {
      const candidate = path.resolve(REPO_ROOT, gitDir, 'ex02-toolset/venv/bin/python');
      if (fs.existsSync(candidate)) return candidate;
    }
  } catch (_error) {
    // The developer's configured Python remains the final fallback.
  }
  return process.env.PYTHON || 'python3';
}

const PYTHON = resolvePythonBinary();

function runPi(input, { allowFailure = false } = {}) {
  const result = spawnSync(PYTHON, ['-I', '-B', path.join(REPO_ROOT, 'sensors/test_sensor_recovery_harness.py')], {
    cwd: REPO_ROOT,
    input: JSON.stringify(input),
    encoding: 'utf8',
    timeout: 30000,
    env: { ...process.env, PYTHONHASHSEED: '0' }
  });
  if (result.error) throw result.error;
  if (!allowFailure && result.status !== 0) {
    const detail = (result.stderr || '').trim().split('\n').filter(Boolean).at(-1) || 'no diagnostic';
    throw new Error(`Pi harness subprocess failed (${result.status}): ${detail}`);
  }
  let output = null;
  if (result.stdout.trim()) output = JSON.parse(result.stdout.trim());
  return { ...result, output };
}

function startServer({ dbPath, authDir, enabled, port = 0 }) {
  const child = spawn(process.execPath, [HTTP_SERVER_PATH,
    dbPath, authDir, String(enabled), String(port)], {
    cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'pipe'], env: process.env
  });
  return new Promise((resolve, reject) => {
    let output = '';
    let settled = false;
    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGKILL');
      reject(new Error('loopback server failed to become ready within 10 seconds'));
    }, 10000);
    child.stdout.setEncoding('utf8');
    child.stderr.resume();
    child.stdout.on('data', chunk => {
      output += chunk;
      const match = output.match(/(?:^|\n)READY:(\d+)\n/);
      if (!match || settled) return;
      settled = true;
      clearTimeout(timeout);
      resolve({ child, port: Number(match[1]), stop: () => new Promise(stopResolve => {
        if (child.exitCode !== null || child.signalCode !== null) return stopResolve();
        const force = setTimeout(() => child.kill('SIGKILL'), 10000);
        child.once('exit', () => { clearTimeout(force); stopResolve(); });
        child.kill('SIGTERM');
      }) });
    });
    child.once('error', error => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      reject(error);
    });
    child.once('exit', code => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      reject(new Error(`loopback server exited before readiness (status ${code})`));
    });
  });
}

function postBytes(port, body, headers, requestPath = '/api/node/r1/recovery-replay') {
  return new Promise((resolve, reject) => {
    const req = require('http').request({ hostname: '127.0.0.1', port, path: requestPath, method: 'POST',
      headers: { 'content-type': 'application/json', ...headers } }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode, body: Buffer.concat(chunks), headers: response.headers }));
    });
    req.setTimeout(10000, () => req.destroy(new Error('loopback request timed out')));
    req.on('error', reject);
    req.end(body);
  });
}

function requestStatus(port, { path: requestPath = '/api/node/r1/recovery-replay', method = 'POST' } = {}) {
  return new Promise((resolve, reject) => {
    const req = require('http').request({ hostname: '127.0.0.1', port, path: requestPath, method,
      headers: { 'content-type': 'application/json', 'content-length': '2' } }, response => {
      response.resume();
      response.on('end', () => resolve(response.statusCode));
    });
    req.on('error', reject);
    req.end('{}');
  });
}

function readPhysicalEvents(dla, producerId, generationId) {
  return dla.prepare(`SELECT e.producer_id,e.generation_id,e.sequence,e.event_type,e.terrarium_id,e.label,e.config_revision_id,
    e.calibration_revision_id,e.observed_at_utc,e.original_timestamp,e.source_timezone,e.raw_value,e.raw_unit,
    e.calibrated_value,e.calibrated_unit,e.heater_state,e.heater_reason,e.payload_hash,
    gm.range_end AS gap_range_end,gm.reason AS gap_reason
    FROM sensor_events e LEFT JOIN sensor_gap_markers gm USING(producer_id,generation_id,sequence)
    WHERE producer_id=? AND generation_id=? ORDER BY sequence`).all(producerId, generationId);
}

function makeOwnerInput({ dla, sourceIdentity, endpoint }) {
  const lineage = dla.prepare(`SELECT p.node_id,g.fence,gr.config_revision_id,gr.calibration_revision_id,
    cr.payload_json,cr.payload_hash AS config_hash,ar.payload_json AS calibration_payload,ar.payload_hash AS calibration_hash
    FROM sensor_producers p JOIN sensor_generations g USING(producer_id)
    JOIN sensor_generation_revisions gr USING(producer_id,generation_id)
    JOIN sensor_config_revisions cr ON cr.revision_id=gr.config_revision_id
    JOIN sensor_calibration_revisions ar ON ar.revision_id=gr.calibration_revision_id
    WHERE p.producer_id='producer-a' AND g.generation_id='generation-a'`).get();
  if (!lineage) throw new Error('fixture historical scope lineage missing');
  const maximum = dla.prepare('SELECT MAX(fence) AS fence FROM sensor_generations WHERE terrarium_id=? AND label=?').get('terra', 'temp');
  const configPayload = Buffer.from(lineage.payload_json);
  const calibrationPayload = Buffer.from(lineage.calibration_payload);
  return {
    contract_version: 'bw07-recovery-owner-input-v1',
    recovery_id: sourceIdentity.recoveryId,
    recovery_root_id: crypto.randomUUID(),
    installation_id: crypto.randomUUID(),
    archive_sha256: sourceIdentity.archiveSha256,
    dla_root_sha256: sourceIdentity.dlaRootSha256,
    endpoint,
    nodes: [{
      node_id: lineage.node_id,
      fresh_credential_id: 'recovery-cred-a',
      operation_id: crypto.randomUUID(),
      scopes: [{
        terrarium_id: 'terra', label: 'temp', max_archived_fence: Number(maximum.fence),
        config_revision: { id: lineage.config_revision_id, sha256: lineage.config_hash, payload_hex: configPayload.toString('hex') },
        calibration_revision: { id: lineage.calibration_revision_id, sha256: lineage.calibration_hash, payload_hex: calibrationPayload.toString('hex') }
      }]
    }]
  };
}

function copyPrivate(source, target) {
  fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
  fs.chmodSync(target, 0o600);
}

module.exports = {
  PYTHON,
  copyPrivate,
  makeOwnerInput,
  postBytes,
  readPhysicalEvents,
  requestStatus,
  runPi,
  startServer
};
