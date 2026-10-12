'use strict';

const crypto = require('crypto');
const { TextDecoder } = require('util');
const { readNodeCredentialSecret } = require('../sensor-authority-credentials');
const { verifySignedRequest, INGEST_PATH, PROOF_PATH, PROVISIONING_PATH } = require('../sensor-authority-auth');
const { buildAck, serializeAck, signAckHeaders } = require('../sensor-authority-ack');
const { LIMITS: V3_LIMITS, parseRequest: parseV3Request, checkRequestSize: checkV3RequestSize } = require('../sensor-assignment-v3-canonical');

const BATCH_LIMIT = 1024 * 1024;
const PROOF_LIMIT = 1024;
const PROVISIONING_LIMIT = 1024;
const PROVISIONING_RESPONSE_LIMIT = 64 * 1024;
const BODY_TIMEOUT_MS = 30000;
const MACHINE_ID = '[A-Za-z0-9_-]{1,64}';
const PREPARE = new RegExp(`^\\{"mode":"prepare","pending_credential_id":"(${MACHINE_ID})"\\}$`);
const PROVE = new RegExp(`^\\{"challenge":"([0-9a-f]{64})","mode":"prove","proof_id":"(${MACHINE_ID})"\\}$`);
const MACHINE_ID_VALUE = new RegExp(`^${MACHINE_ID}$`);
const HEX_64 = /^[0-9a-f]{64}$/;
const FETCH_KEYS = ['mode'];
const ACK_KEYS = ['calibration_revision_id', 'calibration_revision_sha256', 'config_revision_id', 'config_revision_sha256', 'fence', 'generation_id', 'label', 'mode', 'producer_id', 'terrarium_id'];
const STAGED_FETCH_KEYS = ['mode'];

function routeError(code, status = 400) { return Object.assign(new Error(code), { code, status }); }
function sendJson(res, status, body) {
  if (!res.headersSent && !res.destroyed && res.writable !== false) res.status(status).type('application/json').send(JSON.stringify(body));
}
function retry(res, code) { sendJson(res, 503, { code, retryable: true }); }

function duplicateSignedHeaders(req) {
  const seen = new Set();
  for (let index = 0; index < req.rawHeaders.length; index += 2) {
    const name = req.rawHeaders[index].toLowerCase();
    if (name.startsWith('x-tt-') && seen.has(name)) return true;
    if (name.startsWith('x-tt-')) seen.add(name);
  }
  return false;
}

function readBody(req, limit, { timeoutMs = BODY_TIMEOUT_MS, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  const declared = req.headers && req.headers['content-length'];
  if (declared !== undefined && (!/^\d+$/.test(declared) || Number(declared) > limit)) {
    if (typeof req.resume === 'function') req.resume();
    return Promise.reject(routeError('SENSOR_NODE_BODY_TOO_LARGE', 413));
  }
  return new Promise((resolve, reject) => {
    let size = 0; let settled = false; const chunks = [];
    const listeners = {};
    const cleanup = () => {
      clearTimer(timer);
      for (const [event, listener] of Object.entries(listeners)) req.removeListener(event, listener);
    };
    const finish = (error, body) => {
      if (settled) return;
      settled = true; cleanup();
      if (error && typeof req.resume === 'function') req.resume();
      if (error) reject(error); else resolve(body);
    };
    listeners.data = chunk => {
      size += chunk.length;
      if (size > limit) finish(routeError('SENSOR_NODE_BODY_TOO_LARGE', 413)); else chunks.push(chunk);
    };
    listeners.end = () => finish(null, Buffer.concat(chunks));
    listeners.aborted = () => finish(routeError('SENSOR_NODE_REQUEST_ABORTED', 400));
    listeners.error = () => finish(routeError('SENSOR_NODE_REQUEST_ABORTED', 400));
    listeners.close = () => { if (!req.complete) finish(routeError('SENSOR_NODE_REQUEST_ABORTED', 400)); };
    const timer = setTimer(() => finish(routeError('SENSOR_NODE_BODY_TIMEOUT', 408)), timeoutMs);
    for (const [event, listener] of Object.entries(listeners)) req.on(event, listener);
  });
}

function createBoundedLimiter({ maxKeys = 4096 } = {}) {
  const entries = new Map();
  function take(key, maximum, windowMs, nowMs) {
    let entry = entries.get(key);
    if (!entry || nowMs - entry.startedAt >= windowMs) entry = { startedAt: nowMs, count: 0 };
    entry.count += 1;
    entries.delete(key); entries.set(key, entry);
    while (entries.size > maxKeys) entries.delete(entries.keys().next().value);
    return entry.count <= maximum;
  }
  return { take, size: () => entries.size };
}

function createPreAuthGuard(maximum = 64) {
  let active = 0;
  return {
    enter() {
      if (active >= maximum) return null;
      active += 1; let released = false;
      return () => { if (!released) { released = true; active -= 1; } };
    },
    size: () => active
  };
}

function decodeUtf8(bytes) {
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); } catch (_) { throw routeError('SENSOR_NODE_BODY_INVALID_UTF8'); }
}
function parseProofMode(bytes) {
  const text = decodeUtf8(bytes);
  if (text.includes('"mode":"prepare"')) return 'proof_prepare';
  if (text.includes('"mode":"prove"')) return 'proof_prove';
  throw routeError('SENSOR_PROOF_INVALID');
}
function parseProof(bytes, route) {
  const text = decodeUtf8(bytes); const match = (route === 'proof_prepare' ? PREPARE : PROVE).exec(text);
  if (!match) throw routeError('SENSOR_PROOF_INVALID');
  return route === 'proof_prepare'
    ? { mode: 'prepare', pending_credential_id: match[1] }
    : { challenge: match[1], mode: 'prove', proof_id: match[2] };
}
function parseBatchEnvelope(bytes, signed) {
  let body;
  try { body = JSON.parse(decodeUtf8(bytes)); } catch (error) {
    if (error.code === 'SENSOR_NODE_BODY_INVALID_UTF8') throw error;
    throw routeError('SENSOR_BATCH_INVALID');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.terrarium_id !== 'string' || !body.terrarium_id || [...body.terrarium_id].length > 64) throw routeError('SENSOR_BATCH_INVALID');
  return body;
}
function proofResponseHeaders({ body, proofId, signerId, secret, cryptoImpl }) {
  const digest = cryptoImpl.createHash('sha256').update(body).digest('hex');
  const base = `protocol_version:v1\nmethod:POST\npath:${PROOF_PATH}\nproof_id:${proofId}\nsigning_credential_id:${signerId}\nbody_sha256:${digest}\n`;
  return {
    'X-TT-Proof-Protocol-Version': 'v1',
    'X-TT-Proof-Body-SHA256': digest,
    'X-TT-Proof-Signing-Credential-Id': signerId,
    'X-TT-Proof-Signature': cryptoImpl.createHmac('sha256', secret).update(base).digest('hex')
  };
}
function provisioningResponseHeaders({ body, provisioningId, signerId, secret, cryptoImpl, protocolVersion }) {
  const digest = cryptoImpl.createHash('sha256').update(body).digest('hex');
  const base = `protocol_version:${protocolVersion}\nmethod:POST\npath:${PROVISIONING_PATH}\nprovisioning_id:${provisioningId}\nsigning_credential_id:${signerId}\nbody_sha256:${digest}\n`;
  return {
    'X-TT-Provisioning-Protocol-Version': protocolVersion,
    'X-TT-Provisioning-Body-SHA256': digest,
    'X-TT-Provisioning-Signing-Credential-Id': signerId,
    'X-TT-Provisioning-Signature': cryptoImpl.createHmac('sha256', secret).update(base).digest('hex')
  };
}
// Ingest ACK serialization, signing, and verification live in the shared pure
// `lib/sensor-authority-ack.js`, so the production route and the isolated R1 recovery replay plane
// emit and check identical bytes. This route is the production producer with the ingest default path.
function parseProvisioning(bytes) {
  const text = decodeUtf8(bytes);
  let body;
  try { body = JSON.parse(text); } catch (_) { throw routeError('SENSOR_PROVISIONING_INVALID'); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw routeError('SENSOR_PROVISIONING_INVALID');
  if (body.mode === 'fetch') {
    const canonical = { mode: 'fetch' };
    if (Object.keys(body).join('\0') !== FETCH_KEYS.join('\0') || JSON.stringify(canonical) !== text) throw routeError('SENSOR_PROVISIONING_INVALID');
    return canonical;
  }
  if (body.mode === 'staged-fetch') {
    const canonical = { mode: 'staged-fetch' };
    if (Object.keys(body).join('\0') !== STAGED_FETCH_KEYS.join('\0') || JSON.stringify(canonical) !== text) throw routeError('SENSOR_PROVISIONING_INVALID');
    return canonical;
  }
  const validText = value => {
    if (typeof value !== 'string' || value.length === 0 || [...value].length > 64) return false;
    for (let index = 0; index < value.length; index += 1) {
      const code = value.charCodeAt(index);
      if (code >= 0xD800 && code <= 0xDBFF && index + 1 < value.length && value.charCodeAt(index + 1) >= 0xDC00 && value.charCodeAt(index + 1) <= 0xDFFF) index += 1;
      else if (code >= 0xD800 && code <= 0xDFFF) return false;
    }
    return true;
  };
  if (Object.keys(body).join('\0') !== ACK_KEYS.join('\0') || !['acknowledge', 'staged-acknowledge'].includes(body.mode) ||
      !MACHINE_ID_VALUE.test(body.calibration_revision_id) || !HEX_64.test(body.calibration_revision_sha256) ||
      !MACHINE_ID_VALUE.test(body.config_revision_id) || !HEX_64.test(body.config_revision_sha256) ||
      !Number.isSafeInteger(body.fence) || body.fence < 1 || !MACHINE_ID_VALUE.test(body.generation_id) ||
      !validText(body.label) || !MACHINE_ID_VALUE.test(body.producer_id) || !validText(body.terrarium_id)) throw routeError('SENSOR_PROVISIONING_INVALID');
  const canonical = {
    calibration_revision_id: body.calibration_revision_id, calibration_revision_sha256: body.calibration_revision_sha256,
    config_revision_id: body.config_revision_id, config_revision_sha256: body.config_revision_sha256,
    fence: body.fence, generation_id: body.generation_id, label: body.label, mode: body.mode,
    producer_id: body.producer_id, terrarium_id: body.terrarium_id
  };
  if (JSON.stringify(canonical) !== text) throw routeError('SENSOR_PROVISIONING_INVALID');
  return canonical;
}

function mountMachineRoutes(app, authority) {
  const { service, config, authDir, fs, now = () => Date.now(), cryptoImpl = crypto, bodyReader = readBody } = authority;
  const limiter = authority.limiter || createBoundedLimiter(); const activeNodes = new Set();
  const fetchLimiter = authority.fetchLimiter || createBoundedLimiter();
  const preAuthGuard = authority.preAuthGuard || createPreAuthGuard(authority.maxPreAuthInFlight);
  app.use('/api/node', (req, res) => {
    const path = req.path === '/v1/sensor-batches' ? INGEST_PATH : req.path === '/v1/credentials/proof' ? PROOF_PATH : req.path === '/v1/provisioning' ? PROVISIONING_PATH : null;
    if (!path) return sendJson(res, 404, { code: 'SENSOR_NODE_ROUTE_NOT_FOUND' });
    if (req.method !== 'POST') { res.set('Allow', 'POST'); return sendJson(res, 405, { code: 'SENSOR_NODE_METHOD_NOT_ALLOWED' }); }
    if (!config.enabled) return retry(res, 'SENSOR_AUTHORITY_DISABLED');
    if (req.headers['content-type'] !== 'application/json' || duplicateSignedHeaders(req)) return sendJson(res, 400, { code: 'SENSOR_NODE_REQUEST_INVALID' });
    if (req.originalUrl !== path) return sendJson(res, 400, { code: 'SENSOR_NODE_TARGET_INVALID' });
    const leavePreAuth = preAuthGuard.enter();
    if (!leavePreAuth) return retry(res, 'SENSOR_NODE_PREAUTH_LIMITED');
    return (async () => {
      let release; let activeNode;
      const cleanup = () => { if (activeNode) activeNodes.delete(activeNode); if (release) release(); };
      try {
        const bytes = await bodyReader(req, path === PROVISIONING_PATH ? 32 * 1024 : path === PROOF_PATH ? PROOF_LIMIT : BATCH_LIMIT);
        const requestSecret = readNodeCredentialSecret({ authDir, credentialId: req.headers['x-tt-credential-id'], fs });
        const verified = verifySignedRequest({ headers: req.headers, rawBody: bytes, path, secret: requestSecret, now, cryptoImpl });
        leavePreAuth();
        let v3Request = null;
        if(path===PROVISIONING_PATH){
          try{const parsed=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));if(parsed&&parsed.protocol_version==='v3')v3Request=parseV3Request(bytes);}
          catch(error){if(bytes.length>PROVISIONING_LIMIT||error.code==='SENSOR_PROVISIONING_INVALID')throw error.code?error:routeError('SENSOR_PROVISIONING_INVALID');}
          if(bytes.length>PROVISIONING_LIMIT&&!v3Request)throw routeError('SENSOR_NODE_BODY_TOO_LARGE',413);
          if(v3Request){
            if(verified.fields.generation_id!=='provision'||verified.fields.fence!=='0'||v3Request.node_id!==verified.nodeId)throw routeError('SENSOR_PROVISIONING_INVALID');
            const stamp=now(),limit=[10,900000];
            if(v3Request.mode!=='config-transition-fetch' && (!limiter.take(`credential:${verified.credentialId}:${path}`,...limit,stamp)||!limiter.take(`node:${verified.nodeId}:${path}`,...limit,stamp)))return retry(res,'SENSOR_NODE_RATE_LIMITED');
            if(v3Request.mode==='config-transition-fetch'&&!fetchLimiter.take(`fetch:${verified.nodeId}`,1,1000,stamp))return retry(res,'SENSOR_NODE_RATE_LIMITED');
            const machine=authority.machineService;if(!machine)throw Object.assign(new Error('SENSOR_ASSIGNMENT_V8_UNAVAILABLE'),{code:'SENSOR_ASSIGNMENT_V8_UNAVAILABLE',retryable:true,status:503});
            const timestampSeconds=Number(verified.fields.timestamp),transport={credentialId:verified.credentialId,nodeId:verified.nodeId,nonce:verified.nonce,timestampSeconds,expiresAtMs:timestampSeconds*1000+30000};
            const result=v3Request.mode==='config-transition-fetch'?await machine.fetch({...v3Request,signing_credential_id:verified.credentialId},transport):v3Request.mode==='config-transition-ack'?await machine.acknowledge(v3Request,transport):await machine.receipt(v3Request,transport);
            const responseBody=result.bytes.toString('utf8');checkV3RequestSize(bytes.length,v3Request.mode==='config-transition-fetch'?'fetch':v3Request.mode==='config-transition-ack'?'ack':'receipt');if(Buffer.byteLength(responseBody)>(v3Request.mode==='config-transition-fetch'?V3_LIMITS.fetchResponse:v3Request.mode==='config-transition-ack'?V3_LIMITS.ackResponse:V3_LIMITS.receiptResponse))throw routeError('SENSOR_PROVISIONING_RESPONSE_TOO_LARGE',503);
            const signerId=result.responseSignerId;if(!signerId)throw routeError('SENSOR_PROVISIONING_SIGNER_UNAVAILABLE',503);const signerSecret=readNodeCredentialSecret({authDir,credentialId:signerId,fs});res.set(provisioningResponseHeaders({body:responseBody,provisioningId:verified.fields.batch_id,signerId,secret:signerSecret,cryptoImpl,protocolVersion:'v1'}));return res.status(200).type('application/json').send(responseBody);
          }
        }
        try { release = service.admitIngest(); } catch (error) { return retry(res, error.code === 'SENSOR_AUTHORITY_MAINTENANCE' ? error.code : 'SENSOR_AUTHORITY_UNAVAILABLE'); }
        if (path === INGEST_PATH) {
          if (activeNodes.has(verified.nodeId)) return retry(res, 'SENSOR_NODE_CONCURRENCY_LIMITED');
          activeNodes.add(verified.nodeId); activeNode = verified.nodeId;
        }
        const timestampSeconds = Number(verified.fields.timestamp);
        service.claimAuthenticatedNonce({ credentialId: verified.credentialId, nodeId: verified.nodeId, nonce: verified.nonce, timestampSeconds, expiresAtMs: timestampSeconds * 1000 + 30000, lease: release.lease });
        if (path === PROVISIONING_PATH && (verified.fields.generation_id !== 'provision' || verified.fields.fence !== '0')) throw routeError('SENSOR_PROVISIONING_INVALID');
        const limit = path === PROOF_PATH || path === PROVISIONING_PATH ? [10, 900000] : [60, 60000]; const stamp = now();
        if (!limiter.take(`credential:${verified.credentialId}:${path}`, ...limit, stamp) || !limiter.take(`node:${verified.nodeId}:${path}`, ...limit, stamp)) return retry(res, 'SENSOR_NODE_RATE_LIMITED');
        if (path === INGEST_PATH) {
          const batch = parseBatchEnvelope(bytes, verified.fields);
          service.validateDeferredBatch({ batch, credentialId: verified.credentialId, nodeId: verified.nodeId, lease: release.lease, signed: verified.fields });
          const committed = service.ingest(batch, release.lease);
          if (!committed || !Number.isSafeInteger(committed.committedThroughSequence)) return retry(res, 'SENSOR_BATCH_NOT_COMMITTED');
          const signer = service.resolveProvisioningSigningCredential({ nodeId: verified.nodeId, lease: release.lease });
          const signerId = typeof signer === 'string' ? signer : signer && signer.credentialId;
          if (!signerId) throw routeError('SENSOR_BATCH_SIGNER_UNAVAILABLE', 503);
          const ack = buildAck({
            batchId: batch.batch_id,
            committedThroughSequence: committed.committedThroughSequence,
            fence: batch.fence,
            generationId: batch.generation_id,
            nodeId: batch.node_id,
            requestBodySha256: verified.fields.body_sha256,
            requestCredentialId: verified.credentialId,
            signingCredentialId: signerId
          });
          const ackBytes = serializeAck(ack);
          const signerSecret = readNodeCredentialSecret({ authDir, credentialId: signerId, fs });
          res.set(signAckHeaders({ ackBytes, ack, path: INGEST_PATH, signerCredentialId: signerId, signerSecret, cryptoImpl }));
          return res.status(200).type('application/json').send(ackBytes.toString('utf8'));
        }
        if (path === PROVISIONING_PATH) {
          service.authorizeCredential({ credentialId: verified.credentialId, nodeId: verified.nodeId, route: 'provisioning', lease: release.lease });
          const provisioning = parseProvisioning(bytes);
          let result;
          let protocolVersion = 'v1';
          const assignmentBody = assignment => ({ calibration_revision_id: assignment.calibration_revision_id, calibration_revision_sha256: assignment.calibration_revision_sha256, config_revision_id: assignment.config_revision_id, config_revision_sha256: assignment.config_revision_sha256, fence: assignment.fence, generation_id: assignment.generation_id, label: assignment.label, producer_id: assignment.producer_id, terrarium_id: assignment.terrarium_id });
          if (provisioning.mode === 'fetch') {
            const assignments = service.listNodeAssignments({ nodeId: verified.nodeId, lease: release.lease }).map(assignment => ({
              calibration_revision_id: assignment.calibration_revision_id,
              calibration_revision_sha256: assignment.calibration_revision_sha256,
              config_revision_id: assignment.config_revision_id,
              config_revision_sha256: assignment.config_revision_sha256,
              fence: assignment.fence,
              generation_id: assignment.generation_id,
              label: assignment.label,
              producer_id: assignment.producer_id,
              terrarium_id: assignment.terrarium_id
            }));
            result = { assignments, mode: 'fetch', node_id: verified.nodeId, protocol_version: 'v1' };
          } else if (provisioning.mode === 'staged-fetch') {
            protocolVersion = 'v2'; const staged = service.stagedProvisioning({ nodeId: verified.nodeId, lease: release.lease });
            result = { activation_authorization: staged.activationAuthorization, active_assignments: staged.activeAssignments.map(assignmentBody), mode: 'staged-fetch', node_id: verified.nodeId, protocol_version: 'v2', staged_assignments: staged.stagedAssignments.map(assignmentBody) };
          } else if (provisioning.mode === 'staged-acknowledge') {
            protocolVersion = 'v2';
            const acknowledged = service.recordStagedProvisioningAcknowledgment({ nodeId: verified.nodeId, producerId: provisioning.producer_id, terrariumId: provisioning.terrarium_id, label: provisioning.label, generationId: provisioning.generation_id, fence: provisioning.fence, configRevisionId: provisioning.config_revision_id, configRevisionSha256: provisioning.config_revision_sha256, calibrationRevisionId: provisioning.calibration_revision_id, calibrationRevisionSha256: provisioning.calibration_revision_sha256, lease: release.lease });
            result = { acknowledged: true, generation_id: acknowledged.generationId, label: provisioning.label, mode: 'staged-acknowledge', node_id: verified.nodeId, producer_id: acknowledged.producerId, protocol_version: 'v2', terrarium_id: provisioning.terrarium_id };
          } else {
            const acknowledged = service.recordProvisioningAcknowledgment({ nodeId: verified.nodeId, producerId: provisioning.producer_id, terrariumId: provisioning.terrarium_id, label: provisioning.label, generationId: provisioning.generation_id, fence: provisioning.fence, configRevisionId: provisioning.config_revision_id, configRevisionSha256: provisioning.config_revision_sha256, calibrationRevisionId: provisioning.calibration_revision_id, calibrationRevisionSha256: provisioning.calibration_revision_sha256, lease: release.lease });
            result = { acknowledged: true, generation_id: acknowledged.generationId, label: provisioning.label, mode: 'acknowledge', node_id: verified.nodeId, producer_id: acknowledged.producerId, protocol_version: 'v1', terrarium_id: provisioning.terrarium_id };
          }
          const responseBody = JSON.stringify(result);
          if (Buffer.byteLength(responseBody) > PROVISIONING_RESPONSE_LIMIT) throw routeError('SENSOR_PROVISIONING_RESPONSE_TOO_LARGE', 503);
          const signer = service.resolveProvisioningSigningCredential({ nodeId: verified.nodeId, lease: release.lease });
          const signerId = typeof signer === 'string' ? signer : signer && signer.credentialId;
          if (!signerId) throw routeError('SENSOR_PROVISIONING_SIGNER_UNAVAILABLE', 503);
          const signerSecret = readNodeCredentialSecret({ authDir, credentialId: signerId, fs });
          res.set(provisioningResponseHeaders({ body: responseBody, provisioningId: verified.fields.batch_id, signerId, secret: signerSecret, cryptoImpl, protocolVersion }));
          return res.status(200).type('application/json').send(responseBody);
        }
        const proofRoute = parseProofMode(bytes);
        service.authorizeCredential({ credentialId: verified.credentialId, nodeId: verified.nodeId, route: proofRoute, lease: release.lease });
        const proofBody = parseProof(bytes, proofRoute);
        const result = service.proof({ signed: verified.fields, body: proofBody, lease: release.lease });
        const responseBody = JSON.stringify(result); const signer = service.resolveProofSigningCredential({ proofId: verified.fields.batch_id, nodeId: verified.nodeId, lease: release.lease });
        const signerId = typeof signer === 'string' ? signer : signer && signer.credentialId;
        if (!signerId) throw routeError('SENSOR_PROOF_SIGNER_UNAVAILABLE', 503);
        const signerSecret = readNodeCredentialSecret({ authDir, credentialId: signerId, fs });
        res.set(proofResponseHeaders({ body: responseBody, proofId: verified.fields.batch_id, signerId, secret: signerSecret, cryptoImpl }));
        return res.status(200).type('application/json').send(responseBody);
      } catch (error) {
        if (error.code === 'SENSOR_AUTHORITY_MAINTENANCE' || error.retryable) return retry(res, error.code || 'SENSOR_AUTHORITY_UNAVAILABLE');
        return sendJson(res, error.status || 400, { code: error.code || 'SENSOR_NODE_REQUEST_INVALID' });
      } finally { leavePreAuth(); cleanup(); }
    })().catch(() => sendJson(res, 500, { code: 'SENSOR_NODE_INTERNAL' }));
  });
  return { service, limiter, fetchLimiter, activeNodes, preAuthGuard };
}

module.exports = { mountMachineRoutes, readBody, createBoundedLimiter, duplicateSignedHeaders };
