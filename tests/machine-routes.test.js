const crypto = require('crypto');
const { EventEmitter } = require('events');
const express = require('express');
const request = require('supertest');

const mockSecrets = { active: Buffer.alloc(32, 1), pending: Buffer.alloc(32, 2) };
jest.mock('../lib/sensor-authority-credentials', () => ({
  readNodeCredentialSecret: jest.fn(({ credentialId }) => mockSecrets[credentialId])
}));
const { readNodeCredentialSecret } = require('../lib/sensor-authority-credentials');
const { signSignedRequest } = require('../lib/sensor-authority-auth');
const v3 = require('../lib/sensor-assignment-v3-canonical');
const { mountMachineRoutes, readBody, createBoundedLimiter, duplicateSignedHeaders } = require('../lib/route-wiring/machine-routes');

const NOW = 1700000000000;
function signedHeaders(body, { credentialId = 'active', nodeId = 'node', batchId = 'proof1', generationId = 'proof', fence = '0', path = '/api/node/v1/credentials/proof', nonce = 'a'.repeat(64), nowMs = NOW } = {}) {
  const fields = { protocol_version: 'v1', method: 'POST', path, credential_id: credentialId, node_id: nodeId, batch_id: batchId, generation_id: generationId, fence, body_sha256: crypto.createHash('sha256').update(body).digest('hex'), timestamp: String(Math.floor(nowMs / 1000)), nonce };
  return {
    'X-TT-Protocol-Version': 'v1', 'X-TT-Method': 'POST', 'X-TT-Path': path,
    'X-TT-Credential-Id': credentialId, 'X-TT-Node-Id': nodeId, 'X-TT-Batch-Id': batchId,
    'X-TT-Generation-Id': generationId, 'X-TT-Fence': fence, 'X-TT-Body-SHA256': fields.body_sha256,
    'X-TT-Timestamp': fields.timestamp, 'X-TT-Nonce': nonce, 'X-TT-Signature': signSignedRequest(mockSecrets[credentialId], fields)
  };
}
function canonicalAck(overrides = {}) {
  return JSON.stringify({ calibration_revision_id: 'cal-1', calibration_revision_sha256: 'a'.repeat(64), config_revision_id: 'cfg-1', config_revision_sha256: 'b'.repeat(64), fence: 3, generation_id: 'gen-1', label: 'humidity', mode: 'acknowledge', producer_id: 'prod-1', terrarium_id: 'terra-1', ...overrides });
}
function service(overrides = {}) {
  const release = jest.fn(); release.lease = {};
  return {
    release,
    value: {
      admitIngest: jest.fn(() => release),
      authorizeCredential: jest.fn(),
      claimAuthenticatedNonce: jest.fn(),
      validateDeferredBatch: jest.fn(),
      claimNonce: jest.fn(),
      proof: jest.fn(({ body }) => body.mode === 'prepare'
        ? { challenge: 'c'.repeat(64), expires_at: 1700000030, mode: 'prepare', pending_credential_id: 'pending', proof_id: 'proof1' }
        : { mode: 'prove', pending_credential_id: 'pending', proof_id: 'proof1', proven: true }),
      resolveProofSigningCredential: jest.fn(() => ({ proofId: 'proof1', nodeId: 'node', credentialId: 'active' })),
      resolveProvisioningSigningCredential: jest.fn(() => ({ nodeId: 'node', credentialId: 'active' })),
      listNodeAssignments: jest.fn(() => []),
      stagedProvisioning: jest.fn(() => ({ activeAssignments: [], stagedAssignments: [], activationAuthorization: null })),
      recordStagedProvisioningAcknowledgment: jest.fn(({ producerId, generationId }) => ({ producerId, generationId, acknowledged: true })),
      recordProvisioningAcknowledgment: jest.fn(({ producerId, generationId }) => ({ producerId, generationId, acknowledged: true })),
      ingest: jest.fn(() => ({ acknowledged: true, committedThroughSequence: 0 })), ...overrides
    }
  };
}
function appFor(authority, beforeMount) { const app = express(); if (beforeMount) app.use(beforeMount); mountMachineRoutes(app, authority); app.use((_req, res) => res.status(418).json({ browser: true })); return app; }
function authority(svc, extra = {}) { return { service: svc, config: { enabled: true }, authDir: '/auth', fs: {}, now: () => NOW, ...extra }; }
function captureMachineHandler(authorityValue) {
  let handler;
  const app = { use: jest.fn((_prefix, mounted) => { handler = mounted; }) };
  const mounted = mountMachineRoutes(app, authorityValue);
  return { handler, mounted };
}
function fakeResponse(overrides = {}) {
  const res = {
    headersSent: false, destroyed: false, writable: true,
    status: jest.fn(function status() { return this; }),
    type: jest.fn(function type() { return this; }),
    send: jest.fn(function send() { return this; }),
    set: jest.fn(function set() { return this; }),
    ...overrides
  };
  return res;
}

describe('machine routes', () => {
  beforeEach(() => jest.clearAllMocks());

  test('fails closed before CORS/browser middleware and returns exact method/path statuses', async () => {
    const svc = service(); const app = appFor(authority(svc.value));
    const options = await request(app).options('/api/node/v1/sensor-batches').set('Origin', 'https://browser');
    expect(options.status).toBe(405); expect(options.headers.allow).toBe('POST'); expect(options.headers['access-control-allow-origin']).toBeUndefined();
    const unknown = await request(app).get('/api/node/v1/nope').set('Cookie', 'session=owner');
    expect(unknown.status).toBe(404); expect(unknown.headers['access-control-allow-origin']).toBeUndefined();
    const unknownVersion = await request(app).get('/api/node/v2/nope').set('Origin', 'https://browser');
    expect(unknownVersion.status).toBe(404); expect(unknownVersion.headers['access-control-allow-origin']).toBeUndefined();
  });

  test('rejects missing JSON content type and query-bearing unknown paths without authority IO', async () => {
    const svc = service(); const app = appFor(authority(svc.value));
    const header = await request(app).post('/api/node/v1/sensor-batches').send('x');
    expect(header.status).toBe(400); expect(header.body.code).toBe('SENSOR_NODE_REQUEST_INVALID');
    const unknownQuery = await request(app).post('/api/node/v1/nope?x=1').set('Content-Type', 'application/json').send('{}');
    expect(unknownQuery.status).toBe(404); expect(svc.value.admitIngest).not.toHaveBeenCalled();
  });

  test.each([
    ['headersSent', { headersSent: true }],
    ['destroyed', { destroyed: true }],
    ['not writable', { writable: false }]
  ])('response guard does not write when response is %s', (_label, state) => {
    const svc = service(); const { handler } = captureMachineHandler({ ...authority(svc.value), config: { enabled: false } });
    const res = fakeResponse(state);
    handler({ path: '/v1/sensor-batches', method: 'POST', headers: {}, rawHeaders: [], originalUrl: '/api/node/v1/sensor-batches' }, res);
    expect(res.status).not.toHaveBeenCalled(); expect(res.send).not.toHaveBeenCalled();
  });

  test('disabled exact routes perform no authority or credential IO', async () => {
    const svc = service(); const app = appFor({ ...authority(svc.value), config: { enabled: false } });
    const response = await request(app).post('/api/node/v1/sensor-batches').set('Content-Type', 'application/json').send('{}');
    expect(response.status).toBe(503); expect(response.body.retryable).toBe(true); expect(svc.value.admitIngest).not.toHaveBeenCalled(); expect(readNodeCredentialSecret).not.toHaveBeenCalled();
  });

  test.each([
    ['prepare', '{"mode":"prepare","pending_credential_id":"pending"}', 'active'],
    ['prove', '{"challenge":"' + 'c'.repeat(64) + '","mode":"prove","proof_id":"proof1"}', 'pending']
  ])('returns exact independently verifiable %s proof response signed by active credential', async (_mode, body, credentialId) => {
    const svc = service(); const response = await request(appFor(authority(svc.value)))
      .post('/api/node/v1/credentials/proof').set('Content-Type', 'application/json').set(signedHeaders(body, { credentialId })).send(body);
    expect(response.status).toBe(200); expect(response.headers['x-tt-proof-signing-credential-id']).toBe('active');
    const digest = crypto.createHash('sha256').update(response.text).digest('hex');
    const base = `protocol_version:v1\nmethod:POST\npath:/api/node/v1/credentials/proof\nproof_id:proof1\nsigning_credential_id:active\nbody_sha256:${digest}\n`;
    expect(response.headers['x-tt-proof-body-sha256']).toBe(digest);
    expect(response.headers['x-tt-proof-signature']).toBe(crypto.createHmac('sha256', mockSecrets.active).update(base).digest('hex'));
    expect(svc.value.claimAuthenticatedNonce).toHaveBeenCalledWith(expect.objectContaining({ timestampSeconds: NOW / 1000, expiresAtMs: NOW + 30000 }));
    expect(svc.value.claimNonce).not.toHaveBeenCalled();
    expect(svc.value.authorizeCredential).toHaveBeenCalledWith(expect.objectContaining({ route: `proof_${_mode}` }));
    expect(svc.value.resolveProofSigningCredential).toHaveBeenCalledWith(expect.objectContaining({ proofId: 'proof1', nodeId: 'node' }));
    expect(readNodeCredentialSecret.mock.calls.map(([input]) => input.credentialId)).toEqual(
      credentialId === 'active' ? ['active', 'active'] : ['pending', 'active']
    );
  });

  test('compact proof grammar rejects whitespace after authentication and leaves nonce claimed', async () => {
    const body = '{"mode":"prepare", "pending_credential_id":"pending"}'; const svc = service();
    const response = await request(appFor(authority(svc.value))).post('/api/node/v1/credentials/proof').set('Content-Type', 'application/json').set(signedHeaders(body)).send(body);
    expect(response.status).toBe(400); expect(response.body.code).toBe('SENSOR_PROOF_INVALID'); expect(svc.value.claimAuthenticatedNonce).toHaveBeenCalledTimes(1); expect(svc.value.proof).not.toHaveBeenCalled();
  });

  test('batch emits the exact ACK bytes and active signature during request-credential overlap', async () => {
    const body = JSON.stringify({ batch_id: 'batch', node_id: 'node', generation_id: 'gen', fence: 2, terrarium_id: 'custom', events: [{}] }); const svc = service();
    const requestDigest = crypto.createHash('sha256').update(body).digest('hex');
    const response = await request(appFor(authority(svc.value))).post('/api/node/v1/sensor-batches').set('Content-Type', 'application/json').set(signedHeaders(body, { credentialId: 'pending', batchId: 'batch', generationId: 'gen', fence: '2', path: '/api/node/v1/sensor-batches' })).send(body);
    const expectedBody = JSON.stringify({ batch_id: 'batch', committed_through_sequence: 0, fence: 2, generation_id: 'gen', node_id: 'node', protocol_version: 'v1', request_body_sha256: requestDigest, request_credential_id: 'pending', signing_credential_id: 'active' });
    const responseDigest = crypto.createHash('sha256').update(expectedBody).digest('hex');
    const base = `protocol_version:v1\nmethod:POST\npath:/api/node/v1/sensor-batches\nnode_id:node\nbatch_id:batch\ngeneration_id:gen\nfence:2\nrequest_credential_id:pending\nsigning_credential_id:active\nrequest_body_sha256:${requestDigest}\ncommitted_through_sequence:0\nbody_sha256:${responseDigest}\n`;
    expect(response.status).toBe(200); expect(response.text).toBe(expectedBody);
    expect(response.headers['x-tt-ack-protocol-version']).toBe('v1');
    expect(response.headers['x-tt-ack-body-sha256']).toBe(responseDigest);
    expect(response.headers['x-tt-ack-signing-credential-id']).toBe('active');
    expect(response.headers['x-tt-ack-signature']).toBe(crypto.createHmac('sha256', mockSecrets.active).update(base).digest('hex'));
    expect(svc.value.claimAuthenticatedNonce).toHaveBeenCalledTimes(1);
    expect(svc.value.validateDeferredBatch).toHaveBeenCalledWith(expect.objectContaining({
      batch: expect.objectContaining({ terrarium_id: 'custom' }),
      signed: expect.objectContaining({ credential_id: 'pending', node_id: 'node', batch_id: 'batch', generation_id: 'gen', fence: '2' })
    }));
    expect(svc.value.ingest).toHaveBeenCalled();
    expect(readNodeCredentialSecret.mock.calls.map(([input]) => input.credentialId)).toEqual(['pending', 'active']);
  });

  test.each([
    ['no commit result', undefined],
    ['an unsafe committed sequence', { acknowledged: true, committedThroughSequence: Number.MAX_SAFE_INTEGER + 1 }]
  ])('batch returns retryable without an ACK when ingest reports %s', async (_label, committed) => {
    const body = JSON.stringify({ batch_id: 'batch', node_id: 'node', generation_id: 'gen', fence: 2, terrarium_id: 'custom', events: [{}] });
    const svc = service({ ingest: jest.fn(() => committed) });
    const response = await request(appFor(authority(svc.value))).post('/api/node/v1/sensor-batches').set('Content-Type', 'application/json').set(signedHeaders(body, { batchId: 'batch', generationId: 'gen', fence: '2', path: '/api/node/v1/sensor-batches' })).send(body);
    expect(response.status).toBe(503);
    expect(response.body).toEqual({ code: 'SENSOR_BATCH_NOT_COMMITTED', retryable: true });
    expect(response.headers['x-tt-ack-protocol-version']).toBeUndefined();
    expect(response.headers['x-tt-ack-body-sha256']).toBeUndefined();
    expect(response.headers['x-tt-ack-signing-credential-id']).toBeUndefined();
    expect(response.headers['x-tt-ack-signature']).toBeUndefined();
    expect(svc.value.resolveProvisioningSigningCredential).not.toHaveBeenCalled();
  });

  test.each([
    ['null', null],
    ['undefined', undefined]
  ])('batch returns unsigned 503 when the ACK signer is %s', async (_label, signer) => {
    const body = JSON.stringify({ batch_id: 'batch', node_id: 'node', generation_id: 'gen', fence: 2, terrarium_id: 'custom', events: [{}] });
    const svc = service({ resolveProvisioningSigningCredential: jest.fn(() => signer) });
    const response = await request(appFor(authority(svc.value))).post('/api/node/v1/sensor-batches').set('Content-Type', 'application/json').set(signedHeaders(body, { batchId: 'batch', generationId: 'gen', fence: '2', path: '/api/node/v1/sensor-batches' })).send(body);
    expect(response.status).toBe(503);
    expect(response.body).toEqual({ code: 'SENSOR_BATCH_SIGNER_UNAVAILABLE' });
    expect(response.headers['x-tt-ack-protocol-version']).toBeUndefined();
    expect(response.headers['x-tt-ack-body-sha256']).toBeUndefined();
    expect(response.headers['x-tt-ack-signing-credential-id']).toBeUndefined();
    expect(response.headers['x-tt-ack-signature']).toBeUndefined();
  });

  test('batch accepts a directly returned signing credential id', async () => {
    const body = JSON.stringify({ batch_id: 'batch', node_id: 'node', generation_id: 'gen', fence: 2, terrarium_id: 'custom', events: [{}] });
    const svc = service({ resolveProvisioningSigningCredential: jest.fn(() => 'active') });
    const response = await request(appFor(authority(svc.value))).post('/api/node/v1/sensor-batches').set('Content-Type', 'application/json').set(signedHeaders(body, { batchId: 'batch', generationId: 'gen', fence: '2', path: '/api/node/v1/sensor-batches' })).send(body);
    expect(response.status).toBe(200);
    expect(response.headers['x-tt-ack-signing-credential-id']).toBe('active');
    expect(response.headers['x-tt-ack-signature']).toMatch(/^[0-9a-f]{64}$/);
  });

  test('provisioning fetch returns assignments and independently verifiable active signature', async () => {
    const body = '{"mode":"fetch"}';
    const storedAssignments = [{ producer_id: 'prod-1', terrarium_id: 'terra-1', label: 'humidity', generation_id: 'gen-1', fence: 3, config_revision_sha256: 'b'.repeat(64), config_revision_id: 'cfg-1', calibration_revision_sha256: 'a'.repeat(64), calibration_revision_id: 'cal-1' }];
    const expectedAssignment = { calibration_revision_id: 'cal-1', calibration_revision_sha256: 'a'.repeat(64), config_revision_id: 'cfg-1', config_revision_sha256: 'b'.repeat(64), fence: 3, generation_id: 'gen-1', label: 'humidity', producer_id: 'prod-1', terrarium_id: 'terra-1' };
    const svc = service({ listNodeAssignments: jest.fn(() => storedAssignments) });
    const response = await request(appFor(authority(svc.value))).post('/api/node/v1/provisioning')
      .set('Content-Type', 'application/json')
      .set(signedHeaders(body, { path: '/api/node/v1/provisioning', batchId: 'provision-1', generationId: 'provision', fence: '0' }))
      .send(body);
    expect(response.status).toBe(200);
    expect(response.text).toBe(JSON.stringify({ assignments: [expectedAssignment], mode: 'fetch', node_id: 'node', protocol_version: 'v1' }));
    expect(svc.value.listNodeAssignments).toHaveBeenCalledWith({ nodeId: 'node', lease: expect.anything() });
    const digest = crypto.createHash('sha256').update(response.text).digest('hex');
    const base = `protocol_version:v1\nmethod:POST\npath:/api/node/v1/provisioning\nprovisioning_id:provision-1\nsigning_credential_id:active\nbody_sha256:${digest}\n`;
    expect(response.headers['x-tt-provisioning-signature']).toBe(crypto.createHmac('sha256', mockSecrets.active).update(base).digest('hex'));
    expect(response.headers['x-tt-provisioning-body-sha256']).toBe(digest);
  });

  test('v3 fetch preserves outer v1 signing and uses the independent one-per-second limiter', async () => {
    const body='{"mode":"config-transition-fetch","protocol_version":"v3","node_id":"node","allow_publish":false}',value={mode:v3.MODES.fetch,protocol_version:'v3',operation:null,operation_sha256:crypto.createHash('sha256').update('null').digest('hex'),signing_credential_id:'active',signature:'b'.repeat(64)},bytes=v3.json(value),machineService={fetch:jest.fn(()=>({value,bytes,responseSignerId:'active'})),acknowledge:jest.fn(),receipt:jest.fn()},svc=service(),app=appFor(authority(svc.value,{machineService}));
    const call=nonce=>request(app).post('/api/node/v1/provisioning').set('Content-Type','application/json').set(signedHeaders(body,{path:'/api/node/v1/provisioning',batchId:`v3-${nonce}`,generationId:'provision',fence:'0',nonce:nonce.repeat(64)})).send(body);
    const first=await call('c');expect(first.status).toBe(200);expect(first.text).toBe(bytes.toString());expect(first.headers['x-tt-provisioning-protocol-version']).toBe('v1');const digest=crypto.createHash('sha256').update(first.text).digest('hex'),base=`protocol_version:v1\nmethod:POST\npath:/api/node/v1/provisioning\nprovisioning_id:v3-c\nsigning_credential_id:active\nbody_sha256:${digest}\n`;expect(first.headers['x-tt-provisioning-signature']).toBe(crypto.createHmac('sha256',mockSecrets.active).update(base).digest('hex'));
    const limited=await call('d');expect(limited.status).toBe(503);expect(limited.body).toEqual({code:'SENSOR_NODE_RATE_LIMITED',retryable:true});expect(machineService.fetch).toHaveBeenCalledTimes(1);
  });

  test('v3 fetch pairs stay idle beyond the legacy provisioning quota when correctly paced', async () => {
    let clock = NOW;
    const body = allowPublish => JSON.stringify({ mode: 'config-transition-fetch', protocol_version: 'v3', node_id: 'node', allow_publish: allowPublish });
    const value = { mode: v3.MODES.fetch, protocol_version: 'v3', operation: null, operation_sha256: crypto.createHash('sha256').update('null').digest('hex'), signing_credential_id: 'active', signature: 'b'.repeat(64) };
    const machineService = { fetch: jest.fn(() => ({ value, bytes: v3.json(value), responseSignerId: 'active' })), acknowledge: jest.fn(), receipt: jest.fn() };
    const limiter = { take: jest.fn(() => false) };
    const svc = service();
    const app = appFor(authority(svc.value, { machineService, limiter, now: () => clock }));
    for (let index = 0; index < 12; index += 1) {
      const requestBody = body(index % 2 === 1);
      const response = await request(app).post('/api/node/v1/provisioning').set('Content-Type', 'application/json')
        .set(signedHeaders(requestBody, { path: '/api/node/v1/provisioning', batchId: `paced-${index}`, generationId: 'provision', fence: '0', nonce: (index + 10).toString(16).padStart(2, '0').repeat(32), nowMs: clock })).send(requestBody);
      expect(response.status).toBe(200);
      clock += 5000;
    }
    expect(machineService.fetch).toHaveBeenCalledTimes(12);
    expect(limiter.take).not.toHaveBeenCalled();
  });

  test('legacy provisioning still consumes the general quota', async () => {
    const body = '{"mode":"fetch"}';
    const limiter = { take: jest.fn(() => false) };
    const svc = service();
    const response = await request(appFor(authority(svc.value, { limiter }))).post('/api/node/v1/provisioning')
      .set('Content-Type', 'application/json').set(signedHeaders(body, { path: '/api/node/v1/provisioning', batchId: 'legacy-limited', generationId: 'provision', fence: '0' })).send(body);
    expect(response.status).toBe(503);
    expect(response.body).toEqual({ code: 'SENSOR_NODE_RATE_LIMITED', retryable: true });
    expect(limiter.take).toHaveBeenCalled();
  });

  test('v3 ACK is not fetch-limited and V7/unwired mode is retryable unavailable', async () => {
    const fetch='{"mode":"config-transition-fetch","protocol_version":"v3","node_id":"node","allow_publish":false}',ack=v3.json({mode:v3.MODES.ack,protocol_version:'v3',node_id:'node',operation_id:'01234567-89ab-4cde-8123-456789abcdef',request_sha256:'a'.repeat(64),operation_set_sha256:'b'.repeat(64),staged:[]}).toString(),ackValue={mode:v3.MODES.ack,protocol_version:'v3',node_id:'node',operation_id:'01234567-89ab-4cde-8123-456789abcdef',operation_set_sha256:'b'.repeat(64),authorization:{},grant:{}},machineService={fetch:jest.fn(()=>({value:{},bytes:Buffer.from('{}'),responseSignerId:'active'})),acknowledge:jest.fn(()=>({value:ackValue,bytes:v3.json(ackValue),responseSignerId:'active'})),receipt:jest.fn()},svc=service(),app=appFor(authority(svc.value,{machineService}));
    const send=async(body,nonce,batchId)=>request(app).post('/api/node/v1/provisioning').set('Content-Type','application/json').set(signedHeaders(body,{path:'/api/node/v1/provisioning',batchId,generationId:'provision',fence:'0',nonce:nonce.repeat(64)})).send(body);
    expect((await send(fetch,'e','fetch-e')).status).toBe(200);expect((await send(ack,'f','ack-f')).status).toBe(200);expect(machineService.acknowledge).toHaveBeenCalledTimes(1);
    const limited = await request(appFor(authority(service().value, { machineService, limiter: { take: jest.fn(() => false) } }))).post('/api/node/v1/provisioning').set('Content-Type', 'application/json').set(signedHeaders(ack, { path: '/api/node/v1/provisioning', batchId: 'ack-limited', generationId: 'provision', fence: '0', nonce: 'a'.repeat(64) })).send(ack);
    expect(limited.status).toBe(503); expect(limited.body.code).toBe('SENSOR_NODE_RATE_LIMITED');
    const unavailable=await request(appFor(authority(service().value))).post('/api/node/v1/provisioning').set('Content-Type','application/json').set(signedHeaders(fetch,{path:'/api/node/v1/provisioning',batchId:'missing',generationId:'provision',fence:'0',nonce:'9'.repeat(64)})).send(fetch);expect(unavailable.status).toBe(503);expect(unavailable.body).toEqual({code:'SENSOR_ASSIGNMENT_V8_UNAVAILABLE',retryable:true});
  });

  test('v3 ACK route accepts 65536 response bytes and rejects 65537', async () => {
    const body=v3.json({mode:v3.MODES.ack,protocol_version:'v3',node_id:'node',operation_id:'01234567-89ab-4cde-8123-456789abcdef',request_sha256:'a'.repeat(64),operation_set_sha256:'b'.repeat(64),staged:[]}).toString();
    const send=machineService=>request(appFor(authority(service().value,{machineService}))).post('/api/node/v1/provisioning').set('Content-Type','application/json').set(signedHeaders(body,{path:'/api/node/v1/provisioning',batchId:crypto.randomUUID(),generationId:'provision',fence:'0',nonce:crypto.randomBytes(32).toString('hex')})).send(body);
    const value={mode:v3.MODES.ack,protocol_version:'v3',node_id:'node',operation_id:'01234567-89ab-4cde-8123-456789abcdef',operation_set_sha256:'b'.repeat(64),authorization:{},grant:{}};
    const responseBytes=length=>Buffer.from(`"${'a'.repeat(length-2)}"`);
    const accepted=await send({fetch:jest.fn(),acknowledge:jest.fn(()=>({value,bytes:responseBytes(65536),responseSignerId:'active'})),receipt:jest.fn()});expect(accepted.status).toBe(200);expect(Buffer.byteLength(accepted.text)).toBe(65536);
    const rejected=await send({fetch:jest.fn(),acknowledge:jest.fn(()=>({value,bytes:responseBytes(65537),responseSignerId:'active'})),receipt:jest.fn()});expect(rejected.status).toBe(503);expect(rejected.body.code).toBe('SENSOR_PROVISIONING_RESPONSE_TOO_LARGE');
  });

  test('v3 rejects node mismatch, malformed canonical bytes, oversized bodies and responses before mutation/send', async () => {
    const mismatch='{"mode":"config-transition-fetch","protocol_version":"v3","node_id":"other","allow_publish":false}',svc=service(),machineService={fetch:jest.fn(),acknowledge:jest.fn(),receipt:jest.fn()},call=bytes=>request(appFor(authority(svc.value,{machineService,bodyReader:jest.fn(()=>Promise.resolve(bytes))}))).post('/api/node/v1/provisioning').set('Content-Type','application/json').set(signedHeaders(bytes,{path:'/api/node/v1/provisioning',batchId:'bad',generationId:'provision',fence:'0'})).send('{}');
    expect((await call(Buffer.from(mismatch))).body.code).toBe('SENSOR_PROVISIONING_INVALID');expect((await call(Buffer.from('{ "mode":"config-transition-fetch","protocol_version":"v3","node_id":"node","allow_publish":false}'))).body.code).toBe('SENSOR_PROVISIONING_INVALID');expect(machineService.fetch).not.toHaveBeenCalled();
    const huge=Buffer.alloc(32769,32),oversized=await request(appFor(authority(svc.value,{machineService,bodyReader:jest.fn(()=>Promise.reject(Object.assign(new Error('large'),{code:'SENSOR_NODE_BODY_TOO_LARGE',status:413})))}))).post('/api/node/v1/provisioning').set('Content-Type','application/json').send(huge);expect(oversized.status).toBe(413);expect(machineService.fetch).not.toHaveBeenCalled();
    const body='{"mode":"config-transition-fetch","protocol_version":"v3","node_id":"node","allow_publish":false}',largeMachine={...machineService,fetch:jest.fn(()=>({value:{},bytes:Buffer.alloc(16385,32),responseSignerId:'active'}))},large=await request(appFor(authority(service().value,{machineService:largeMachine}))).post('/api/node/v1/provisioning').set('Content-Type','application/json').set(signedHeaders(body,{path:'/api/node/v1/provisioning',batchId:'large',generationId:'provision',fence:'0',nonce:'8'.repeat(64)})).send(body);expect(large.status).toBe(503);expect(large.body.code).toBe('SENSOR_PROVISIONING_RESPONSE_TOO_LARGE');expect(large.headers['x-tt-provisioning-signature']).toBeUndefined();
  });

  test('v3 receipt dispatches, accepts string outer signer, and fails closed without one',async()=>{
    const canonicalReceipt=require('../lib/sensor-assignment-canonical').canonicalReceipt({contract_version:'bw07-config-transition-receipt-v1',operation_id:'01234567-89ab-4cde-8123-456789abcdef',request_sha256:'a'.repeat(64),operation_set_sha256:'b'.repeat(64),authorization_sha256:'c'.repeat(64),grant_sha256:'d'.repeat(64),retained:[],new:[],old_seals:[],local_committed_at:1}),body=v3.json({mode:v3.MODES.receipt,protocol_version:'v3',node_id:'node',operation_id:'01234567-89ab-4cde-8123-456789abcdef',receipt:canonicalReceipt.bytes.toString(),receipt_sha256:canonicalReceipt.sha256,signing_credential_id:'active',signature:'e'.repeat(64)}).toString(),value={mode:v3.MODES.receipt,protocol_version:'v3',node_id:'node',operation_id:'01234567-89ab-4cde-8123-456789abcdef',receipt_sha256:canonicalReceipt.sha256,committed:true,state:'committed'},machineService={fetch:jest.fn(),acknowledge:jest.fn(),receipt:jest.fn(()=>({value,bytes:v3.json(value),responseSignerId:'active'}))};
    let svc=service({resolveProvisioningSigningCredential:jest.fn(()=> 'active')}),response=await request(appFor(authority(svc.value,{machineService}))).post('/api/node/v1/provisioning').set('Content-Type','application/json').set(signedHeaders(body,{path:'/api/node/v1/provisioning',batchId:'receipt',generationId:'provision',fence:'0',nonce:'7'.repeat(64)})).send(body);expect(response.status).toBe(200);expect(machineService.receipt).toHaveBeenCalledTimes(1);
    const missingSignerMachine={...machineService,receipt:jest.fn(()=>({value,bytes:v3.json(value)}))};response=await request(appFor(authority(service().value,{machineService:missingSignerMachine}))).post('/api/node/v1/provisioning').set('Content-Type','application/json').set(signedHeaders(body,{path:'/api/node/v1/provisioning',batchId:'receipt-missing',generationId:'provision',fence:'0',nonce:'6'.repeat(64)})).send(body);expect(response.status).toBe(503);expect(response.body.code).toBe('SENSOR_PROVISIONING_SIGNER_UNAVAILABLE');
  });

  test('oversized valid non-v3 provisioning JSON is rejected as 413 before nonce/admission',async()=>{const bytes=Buffer.from(JSON.stringify({mode:'fetch',padding:'x'.repeat(1024)})),svc=service(),response=await request(appFor(authority(svc.value,{bodyReader:jest.fn(()=>Promise.resolve(bytes))}))).post('/api/node/v1/provisioning').set('Content-Type','application/json').set(signedHeaders(bytes,{path:'/api/node/v1/provisioning',batchId:'legacy-large',generationId:'provision',fence:'0',nonce:'5'.repeat(64)})).send('{}');expect(response.status).toBe(413);expect(response.body.code).toBe('SENSOR_NODE_BODY_TOO_LARGE');expect(svc.value.claimAuthenticatedNonce).not.toHaveBeenCalled();expect(svc.value.admitIngest).not.toHaveBeenCalled();});
  test('oversized malformed provisioning bytes are rejected as canonical invalid',async()=>{const bytes=Buffer.concat([Buffer.from('{'),Buffer.alloc(1024,32)]),svc=service(),response=await request(appFor(authority(svc.value,{bodyReader:jest.fn(()=>Promise.resolve(bytes))}))).post('/api/node/v1/provisioning').set('Content-Type','application/json').set(signedHeaders(bytes,{path:'/api/node/v1/provisioning',batchId:'malformed-large',generationId:'provision',fence:'0',nonce:'4'.repeat(64)})).send('{}');expect(response.status).toBe(400);expect(response.body.code).toBe('SENSOR_PROVISIONING_INVALID');});
  test('v3 ACK uses the general provisioning quota', async () => {
    const body = v3.json({ mode: v3.MODES.ack, protocol_version: 'v3', node_id: 'node', operation_id: '01234567-89ab-4cde-8123-456789abcdef', request_sha256: 'a'.repeat(64), operation_set_sha256: 'b'.repeat(64), staged: [] }).toString();
    const machineService = { fetch: jest.fn(), acknowledge: jest.fn(), receipt: jest.fn() };
    const response = await request(appFor(authority(service().value, { machineService, limiter: { take: jest.fn(() => false) } }))).post('/api/node/v1/provisioning')
      .set('Content-Type', 'application/json').set(signedHeaders(body, { path: '/api/node/v1/provisioning', batchId: 'ack-limited', generationId: 'provision', fence: '0', nonce: '3'.repeat(64) })).send(body);
    expect(response.status).toBe(503); expect(response.body.code).toBe('SENSOR_NODE_RATE_LIMITED'); expect(machineService.acknowledge).not.toHaveBeenCalled();
  });
  test('v3 receipt uses the general provisioning quota', async () => {
    const canonicalReceipt = require('../lib/sensor-assignment-canonical').canonicalReceipt({ contract_version: 'bw07-config-transition-receipt-v1', operation_id: '01234567-89ab-4cde-8123-456789abcdef', request_sha256: 'a'.repeat(64), operation_set_sha256: 'b'.repeat(64), authorization_sha256: 'c'.repeat(64), grant_sha256: 'd'.repeat(64), retained: [], new: [], old_seals: [], local_committed_at: 1 });
    const body = v3.json({ mode: v3.MODES.receipt, protocol_version: 'v3', node_id: 'node', operation_id: '01234567-89ab-4cde-8123-456789abcdef', receipt: canonicalReceipt.bytes.toString(), receipt_sha256: canonicalReceipt.sha256, signing_credential_id: 'active', signature: 'e'.repeat(64) }).toString();
    const machineService = { fetch: jest.fn(), acknowledge: jest.fn(), receipt: jest.fn() };
    const response = await request(appFor(authority(service().value, { machineService, limiter: { take: jest.fn(() => false) } }))).post('/api/node/v1/provisioning')
      .set('Content-Type', 'application/json').set(signedHeaders(body, { path: '/api/node/v1/provisioning', batchId: 'receipt-limited', generationId: 'provision', fence: '0', nonce: '2'.repeat(64) })).send(body);
    expect(response.status).toBe(503); expect(response.body.code).toBe('SENSOR_NODE_RATE_LIMITED'); expect(machineService.receipt).not.toHaveBeenCalled();
  });
  test('provisioning acknowledge delegates the exact assignment fields and returns frozen shape', async () => {
    const label = 'warm "side" \\ café 🦎';
    const body = JSON.stringify({ calibration_revision_id: 'cal-1', calibration_revision_sha256: 'a'.repeat(64), config_revision_id: 'cfg-1', config_revision_sha256: 'b'.repeat(64), fence: 3, generation_id: 'gen-1', label, mode: 'acknowledge', producer_id: 'prod-1', terrarium_id: 'terra-1' });
    const svc = service({ recordProvisioningAcknowledgment: jest.fn(() => ({ producerId: 'prod-1', generationId: 'gen-1', acknowledged: true })) });
    const response = await request(appFor(authority(svc.value))).post('/api/node/v1/provisioning')
      .set('Content-Type', 'application/json')
      .set(signedHeaders(body, { path: '/api/node/v1/provisioning', batchId: 'provision-1', generationId: 'provision', fence: '0' }))
      .send(body);
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ acknowledged: true, generation_id: 'gen-1', label, mode: 'acknowledge', node_id: 'node', producer_id: 'prod-1', protocol_version: 'v1', terrarium_id: 'terra-1' });
    expect(svc.value.recordProvisioningAcknowledgment).toHaveBeenCalledWith(expect.objectContaining({ nodeId: 'node', producerId: 'prod-1', generationId: 'gen-1', label, fence: 3, configRevisionId: 'cfg-1', calibrationRevisionId: 'cal-1' , lease: expect.anything() }));
  });

  test('staged provisioning uses exact v2 bytes and active signer', async () => {
    const staged = { calibration_revision_id: 'cal-2', calibration_revision_sha256: 'a'.repeat(64), config_revision_id: 'cfg-2', config_revision_sha256: 'b'.repeat(64), fence: 4, generation_id: 'gen-2', label: 'humidity', producer_id: 'prod-1', terrarium_id: 'terra-1' };
    const svc = service({ stagedProvisioning: jest.fn(() => ({ activeAssignments: [], stagedAssignments: [staged], activationAuthorization: null })) });
    const body = '{"mode":"staged-fetch"}';
    const response = await request(appFor(authority(svc.value))).post('/api/node/v1/provisioning').set('Content-Type', 'application/json').set(signedHeaders(body, { path: '/api/node/v1/provisioning', batchId: 'stage-1', generationId: 'provision', fence: '0' })).send(body);
    const expected = JSON.stringify({ activation_authorization: null, active_assignments: [], mode: 'staged-fetch', node_id: 'node', protocol_version: 'v2', staged_assignments: [staged] });
    expect(response.status).toBe(200); expect(response.text).toBe(expected);
    expect(response.headers['x-tt-provisioning-protocol-version']).toBe('v2');
    const digest = crypto.createHash('sha256').update(expected).digest('hex');
    const base = `protocol_version:v2\nmethod:POST\npath:/api/node/v1/provisioning\nprovisioning_id:stage-1\nsigning_credential_id:active\nbody_sha256:${digest}\n`;
    expect(response.headers['x-tt-provisioning-signature']).toBe(crypto.createHmac('sha256', mockSecrets.active).update(base).digest('hex'));
  });

  test('rejects noncanonical staged fetch bytes', async () => {
    const bytes = Buffer.from('{"mode":"staged-fetch","extra":1}'); const svc = service();
    const response = await request(appFor(authority(svc.value, { bodyReader: jest.fn(() => Promise.resolve(bytes)) }))).post('/api/node/v1/provisioning').set('Content-Type', 'application/json').set(signedHeaders(bytes, { path: '/api/node/v1/provisioning', batchId: 'stage-extra', generationId: 'provision', fence: '0' })).send(bytes);
    expect(response.status).toBe(400); expect(response.body.code).toBe('SENSOR_PROVISIONING_INVALID'); expect(svc.value.stagedProvisioning).not.toHaveBeenCalled();
  });

  test('staged acknowledge delegates exact fields and returns v2 shape', async () => {
    const svc = service(); const body = canonicalAck({ mode: 'staged-acknowledge' });
    const response = await request(appFor(authority(svc.value))).post('/api/node/v1/provisioning').set('Content-Type', 'application/json').set(signedHeaders(body, { path: '/api/node/v1/provisioning', batchId: 'stage-ack', generationId: 'provision', fence: '0' })).send(body);
    expect(response.status).toBe(200); expect(response.body).toMatchObject({ acknowledged: true, mode: 'staged-acknowledge', protocol_version: 'v2' });
    expect(svc.value.recordStagedProvisioningAcknowledgment).toHaveBeenCalledWith(expect.objectContaining({ generationId: 'gen-1', configRevisionId: 'cfg-1' }));
  });

  test.each([
    ['leading-zero fence', `{"calibration_revision_id":"cal-1","calibration_revision_sha256":"${'a'.repeat(64)}","config_revision_id":"cfg-1","config_revision_sha256":"${'b'.repeat(64)}","fence":03,"generation_id":"gen-1","label":"humidity","mode":"acknowledge","producer_id":"prod-1","terrarium_id":"terra-1"}`],
    ['raw control character', `{"calibration_revision_id":"cal-1","calibration_revision_sha256":"${'a'.repeat(64)}","config_revision_id":"cfg-1","config_revision_sha256":"${'b'.repeat(64)}","fence":3,"generation_id":"gen-1","label":"bad\u0001label","mode":"acknowledge","producer_id":"prod-1","terrarium_id":"terra-1"}`],
    ['whitespace padding', ' {"mode":"fetch"}'],
    ['reordered keys', '{"mode":"acknowledge","calibration_revision_id":"cal-1"}']
  ])('rejects noncanonical provisioning JSON: %s', async (_label, body) => {
    const bytes = Buffer.from(body);
    const svc = service();
    const response = await request(appFor(authority(svc.value, { bodyReader: jest.fn(() => Promise.resolve(bytes)) }))).post('/api/node/v1/provisioning')
      .set('Content-Type', 'application/json')
      .set(signedHeaders(bytes, { path: '/api/node/v1/provisioning', batchId: 'provision-1', generationId: 'provision', fence: '0' }))
      .send('{}');
    expect(response.status).toBe(400);
    expect(response.body.code).toBe('SENSOR_PROVISIONING_INVALID');
    expect(svc.value.claimAuthenticatedNonce).toHaveBeenCalledTimes(1);
    expect(svc.value.recordProvisioningAcknowledgment).not.toHaveBeenCalled();
  });

  test('rejects a BOM-prefixed provisioning body after claiming the nonce', async () => {
    const bytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{"mode":"fetch"}')]);
    const svc = service();
    const response = await request(appFor(authority(svc.value, { bodyReader: jest.fn(() => Promise.resolve(bytes)) }))).post('/api/node/v1/provisioning')
      .set('Content-Type', 'application/json')
      .set(signedHeaders(bytes, { path: '/api/node/v1/provisioning', batchId: 'provision-1', generationId: 'provision', fence: '0' }))
      .send('{}');
    expect(response.status).toBe(400);
    expect(response.body.code).toBe('SENSOR_PROVISIONING_INVALID');
    expect(svc.value.claimAuthenticatedNonce).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['null', 'null'],
    ['array', '[]'],
    ['wrong mode', '{"mode":"other"}'],
    ['bad calibration id', canonicalAck({ calibration_revision_id: 'bad id' })],
    ['bad calibration hash', canonicalAck({ calibration_revision_sha256: 'A'.repeat(64) })],
    ['bad config id', canonicalAck({ config_revision_id: 'bad id' })],
    ['bad config hash', canonicalAck({ config_revision_sha256: 'x' })],
    ['fractional fence', canonicalAck({ fence: 1.5 })],
    ['zero fence', canonicalAck({ fence: 0 })],
    ['bad generation', canonicalAck({ generation_id: 'bad id' })],
    ['empty label', canonicalAck({ label: '' })],
    ['non-string label', canonicalAck({ label: 4 })],
    ['long label', canonicalAck({ label: 'x'.repeat(65) })],
    ['lone high surrogate', canonicalAck({ label: '\ud800' })],
    ['lone low surrogate', canonicalAck({ terrarium_id: '\udc00' })],
    ['bad producer', canonicalAck({ producer_id: 'bad id' })],
    ['empty terrarium', canonicalAck({ terrarium_id: '' })],
    ['non-string terrarium', canonicalAck({ terrarium_id: 4 })],
    ['long terrarium', canonicalAck({ terrarium_id: 'x'.repeat(65) })],
    ['duplicate canonical key', canonicalAck().replace('"fence":3', '"fence":3,"fence":3')]
  ])('rejects invalid provisioning acknowledgment shape: %s', async (_label, body) => {
    const bytes = Buffer.from(body);
    const svc = service();
    const response = await request(appFor(authority(svc.value, { bodyReader: jest.fn(() => Promise.resolve(bytes)) }))).post('/api/node/v1/provisioning')
      .set('Content-Type', 'application/json')
      .set(signedHeaders(bytes, { path: '/api/node/v1/provisioning', batchId: 'provision-1', generationId: 'provision', fence: '0' }))
      .send('{}');
    expect(response.status).toBe(400);
    expect(response.body.code).toBe('SENSOR_PROVISIONING_INVALID');
    expect(svc.value.claimAuthenticatedNonce).toHaveBeenCalledTimes(1);
  });

  test('rejects staged acknowledgment with a lone surrogate label', async () => {
    const body = canonicalAck({ mode: 'staged-acknowledge', label: '\ud800' }); const bytes = Buffer.from(body);
    const svc = service();
    const response = await request(appFor(authority(svc.value, { bodyReader: jest.fn(() => Promise.resolve(bytes)) }))).post('/api/node/v1/provisioning').set('Content-Type', 'application/json').set(signedHeaders(bytes, { path: '/api/node/v1/provisioning', batchId: 'stage-bad', generationId: 'provision', fence: '0' })).send(bytes);
    expect(response.status).toBe(400); expect(response.body.code).toBe('SENSOR_PROVISIONING_INVALID'); expect(svc.value.recordStagedProvisioningAcknowledgment).not.toHaveBeenCalled();
  });

  test('rejects provisioning sentinels after claiming the nonce', async () => {
    const body = '{"mode":"fetch"}'; const svc = service();
    const response = await request(appFor(authority(svc.value))).post('/api/node/v1/provisioning').set('Content-Type', 'application/json')
      .set(signedHeaders(body, { path: '/api/node/v1/provisioning', batchId: 'provision-1', generationId: 'wrong', fence: '1' })).send(body);
    expect(response.status).toBe(400); expect(response.body.code).toBe('SENSOR_PROVISIONING_INVALID');
    expect(svc.value.claimAuthenticatedNonce).toHaveBeenCalledTimes(1);
  });

  test('fails closed for oversized provisioning responses and unavailable signers', async () => {
    const body = '{"mode":"fetch"}';
    const call = svc => request(appFor(authority(svc.value))).post('/api/node/v1/provisioning').set('Content-Type', 'application/json')
      .set(signedHeaders(body, { path: '/api/node/v1/provisioning', batchId: 'provision-1', generationId: 'provision', fence: '0' })).send(body);
    const oversized = service({ listNodeAssignments: jest.fn(() => [{ label: 'x'.repeat(65536) }]) });
    expect((await call(oversized)).body.code).toBe('SENSOR_PROVISIONING_RESPONSE_TOO_LARGE');
    const missing = service({ resolveProvisioningSigningCredential: jest.fn(() => null) });
    expect((await call(missing)).body.code).toBe('SENSOR_PROVISIONING_SIGNER_UNAVAILABLE');
    const stringSigner = service({ resolveProvisioningSigningCredential: jest.fn(() => 'active') });
    expect((await call(stringSigner)).status).toBe(200);
  });

  test.each([
    ['proof', '/api/node/v1/credentials/proof'],
    ['batch', '/api/node/v1/sensor-batches']
  ])('rejects authenticated invalid UTF-8 for %s after claiming its nonce', async (route, path) => {
    const bytes = Buffer.from([0xc3, 0x28]);
    const svc = service();
    const bodyReader = jest.fn(() => Promise.resolve(bytes));
    const response = await request(appFor(authority(svc.value, { bodyReader })))
      .post(path)
      .set('Content-Type', 'application/json')
      .set(signedHeaders(bytes, { path }))
      .send('{}');

    expect(response.status).toBe(400);
    expect(response.body.code).toBe('SENSOR_NODE_BODY_INVALID_UTF8');
    expect(svc.value.claimAuthenticatedNonce).toHaveBeenCalledTimes(1);
    expect(svc.value.validateDeferredBatch).not.toHaveBeenCalled();
    expect(svc.value.authorizeCredential).not.toHaveBeenCalled();
  });

  test('malformed batch event is rejected by deferred validation without retry or ingest', async () => {
    const body = JSON.stringify({ batch_id: 'batch', node_id: 'node', generation_id: 'gen', fence: 2, terrarium_id: 'custom', events: [{}] }); const svc = service();
    svc.value.validateDeferredBatch.mockImplementation(() => { throw Object.assign(new Error('bad hash'), { code: 'SENSOR_BATCH_HASH_MISMATCH', status: 400 }); });
    const response = await request(appFor(authority(svc.value))).post('/api/node/v1/sensor-batches').set('Content-Type', 'application/json').set(signedHeaders(body, { batchId: 'batch', generationId: 'gen', fence: '2', path: '/api/node/v1/sensor-batches' })).send(body);
    expect(response.status).toBe(400); expect(response.body.code).toBe('SENSOR_BATCH_HASH_MISMATCH'); expect(svc.value.ingest).not.toHaveBeenCalled();
  });

  test('maintenance is retryable and does not leak admission', async () => {
    const svc = service({ admitIngest: jest.fn(() => { throw Object.assign(new Error('private'), { code: 'SENSOR_AUTHORITY_MAINTENANCE' }); }) });
    const body = JSON.stringify({ batch_id: 'batch', node_id: 'node', generation_id: 'gen', fence: 2, terrarium_id: 'custom', events: [{}] });
    const response = await request(appFor(authority(svc.value))).post('/api/node/v1/sensor-batches').set('Content-Type', 'application/json').set(signedHeaders(body, { batchId: 'batch', generationId: 'gen', fence: '2', path: '/api/node/v1/sensor-batches' })).send(body);
    expect(response.status).toBe(503); expect(response.body.retryable).toBe(true); expect(response.text).not.toContain('private'); expect(svc.value.admitIngest).toHaveBeenCalledTimes(1); expect(svc.release).not.toHaveBeenCalled();
  });

  test('generic admission failure is safely mapped without leaking its message', async () => {
    const svc = service({ admitIngest: jest.fn(() => { throw new Error('database details'); }) });
    const body = JSON.stringify({ batch_id: 'batch', node_id: 'node', generation_id: 'gen', fence: 2, terrarium_id: 'custom', events: [{}] });
    const response = await request(appFor(authority(svc.value))).post('/api/node/v1/sensor-batches').set('Content-Type', 'application/json').set(signedHeaders(body, { batchId: 'batch', generationId: 'gen', fence: '2', path: '/api/node/v1/sensor-batches' })).send(body);
    expect(response.status).toBe(503); expect(response.body.code).toBe('SENSOR_AUTHORITY_UNAVAILABLE'); expect(response.text).not.toContain('database details');
  });

  test('retryable service failure and unknown service failure use safe catch mappings', async () => {
    const body = '{"mode":"prepare","pending_credential_id":"pending"}';
    const retryable = service({ claimAuthenticatedNonce: jest.fn(() => { throw Object.assign(new Error('secret'), { code: 'SENSOR_STORE_BUSY', retryable: true }); }) });
    const busy = await request(appFor(authority(retryable.value))).post('/api/node/v1/credentials/proof').set('Content-Type', 'application/json').set(signedHeaders(body)).send(body);
    expect(busy.status).toBe(503); expect(busy.body).toEqual({ code: 'SENSOR_STORE_BUSY', retryable: true }); expect(busy.text).not.toContain('secret');
    const unknown = service({ claimAuthenticatedNonce: jest.fn(() => { throw new Error('private failure'); }) });
    const refused = await request(appFor(authority(unknown.value))).post('/api/node/v1/credentials/proof').set('Content-Type', 'application/json').set(signedHeaders(body)).send(body);
    expect(refused.status).toBe(400); expect(refused.body.code).toBe('SENSOR_NODE_REQUEST_INVALID'); expect(refused.text).not.toContain('private failure');
  });

  test('synchronous body-reader failures use the safe request catch', async () => {
    const svc = service();
    const bodyReader = jest.fn(() => { throw new Error('private reader details'); });
    const body = '{"mode":"prepare","pending_credential_id":"pending"}';
    const response = await request(appFor(authority(svc.value, { bodyReader })))
      .post('/api/node/v1/credentials/proof')
      .set('Content-Type', 'application/json')
      .set(signedHeaders(body))
      .send(body);

    expect(response.status).toBe(400);
    expect(response.body).toEqual({ code: 'SENSOR_NODE_REQUEST_INVALID' });
    expect(response.text).not.toContain('private reader details');
    expect(svc.value.admitIngest).not.toHaveBeenCalled();
  });

  test('rate limiter denial releases admission and returns retryable response', async () => {
    const body = '{"mode":"prepare","pending_credential_id":"pending"}'; const svc = service();
    const limiter = { take: jest.fn(() => false) };
    const response = await request(appFor(authority(svc.value, { limiter }))).post('/api/node/v1/credentials/proof').set('Content-Type', 'application/json').set(signedHeaders(body)).send(body);
    expect(response.status).toBe(503); expect(response.body.code).toBe('SENSOR_NODE_RATE_LIMITED'); expect(svc.release).toHaveBeenCalledTimes(1); expect(svc.value.proof).not.toHaveBeenCalled();
  });

  test('authenticated node concurrency denial releases only the new admission', async () => {
    const body = JSON.stringify({ batch_id: 'batch', node_id: 'node', generation_id: 'gen', fence: 2, terrarium_id: 'custom', events: [{}] }); const svc = service();
    const mountedApp = express(); const mounted = mountMachineRoutes(mountedApp, authority(svc.value));
    mounted.activeNodes.add('node');
    const response = await request(mountedApp).post('/api/node/v1/sensor-batches').set('Content-Type', 'application/json').set(signedHeaders(body, { batchId: 'batch', generationId: 'gen', fence: '2', path: '/api/node/v1/sensor-batches' })).send(body);
    expect(response.status).toBe(503); expect(response.body.code).toBe('SENSOR_NODE_CONCURRENCY_LIMITED'); expect(svc.release).toHaveBeenCalledTimes(1); expect(mounted.activeNodes.has('node')).toBe(true);
  });

  test('missing proof signer maps to safe unavailable response', async () => {
    const body = '{"mode":"prepare","pending_credential_id":"pending"}'; const svc = service({ resolveProofSigningCredential: jest.fn(() => null) });
    const response = await request(appFor(authority(svc.value))).post('/api/node/v1/credentials/proof').set('Content-Type', 'application/json').set(signedHeaders(body)).send(body);
    expect(response.status).toBe(503); expect(response.body.code).toBe('SENSOR_PROOF_SIGNER_UNAVAILABLE'); expect(svc.release).toHaveBeenCalledTimes(1);
  });

  test('accepts a string proof signer and the default wall clock', async () => {
    const body = '{"mode":"prepare","pending_credential_id":"pending"}';
    const nowMs = Date.now();
    const svc = service({ resolveProofSigningCredential: jest.fn(() => 'active') });
    const response = await request(appFor({ ...authority(svc.value), now: undefined }))
      .post('/api/node/v1/credentials/proof')
      .set('Content-Type', 'application/json')
      .set(signedHeaders(body, { nowMs }))
      .send(body);
    expect(response.status).toBe(200);
    expect(response.headers['x-tt-proof-signing-credential-id']).toBe('active');
  });

  test('maps maintenance and code-free retryable request errors safely', async () => {
    const body = '{"mode":"prepare","pending_credential_id":"pending"}';
    const maintenanceSvc = service({ claimAuthenticatedNonce: jest.fn(() => { throw Object.assign(new Error('private'), { code: 'SENSOR_AUTHORITY_MAINTENANCE' }); }) });
    const maintenance = await request(appFor(authority(maintenanceSvc.value))).post('/api/node/v1/credentials/proof').set('Content-Type', 'application/json').set(signedHeaders(body)).send(body);
    expect(maintenance.status).toBe(503); expect(maintenance.body.code).toBe('SENSOR_AUTHORITY_MAINTENANCE');

    const retryableSvc = service({ claimAuthenticatedNonce: jest.fn(() => { throw Object.assign(new Error('private'), { retryable: true }); }) });
    const retryable = await request(appFor(authority(retryableSvc.value))).post('/api/node/v1/credentials/proof').set('Content-Type', 'application/json').set(signedHeaders(body)).send(body);
    expect(retryable.status).toBe(503); expect(retryable.body.code).toBe('SENSOR_AUTHORITY_UNAVAILABLE');
  });

  test.each([
    ['null', 'null'],
    ['primitive', '1'],
    ['array', '[]'],
    ['missing terrarium', '{}'],
    ['non-string terrarium', '{"terrarium_id":1}'],
    ['empty terrarium', '{"terrarium_id":""}'],
    ['long terrarium', JSON.stringify({ terrarium_id: 't'.repeat(65) })]
  ])('rejects an invalid batch envelope: %s', async (_label, body) => {
    const svc = service();
    const response = await request(appFor(authority(svc.value)))
      .post('/api/node/v1/sensor-batches')
      .set('Content-Type', 'application/json')
      .set(signedHeaders(body, { path: '/api/node/v1/sensor-batches' }))
      .send(body);
    expect(response.status).toBe(400);
    expect(response.body.code).toBe('SENSOR_BATCH_INVALID');
    expect(svc.value.claimAuthenticatedNonce).toHaveBeenCalledTimes(1);
  });

  test('outer handler catch returns a safe internal response when response dispatch throws once', async () => {
    const svc = service();
    const bodyReader = jest.fn(() => Promise.reject(new Error('private')));
    const { handler } = captureMachineHandler(authority(svc.value, { bodyReader }));
    const req = { path: '/v1/credentials/proof', method: 'POST', headers: { 'content-type': 'application/json' }, rawHeaders: [], originalUrl: '/api/node/v1/credentials/proof' };
    const res = fakeResponse();
    res.status.mockImplementationOnce(() => { throw new Error('dispatch failed'); }).mockImplementation(function status() { return this; });
    handler(req, res);
    await new Promise(resolve => setImmediate(resolve));
    expect(res.status).toHaveBeenLastCalledWith(500);
    expect(res.send).toHaveBeenCalledWith(JSON.stringify({ code: 'SENSOR_NODE_INTERNAL' }));
  });

  test('declared oversize maps to 413 and releases exactly once', async () => {
    const svc = service(); const response = await request(appFor(authority(svc.value))).post('/api/node/v1/credentials/proof').set('Content-Type', 'application/json').set('Content-Length', '1025').send('x');
    expect(response.status).toBe(413); expect(svc.value.admitIngest).not.toHaveBeenCalled(); expect(svc.release).not.toHaveBeenCalled();
  });

  test('duplicate signed headers fail before credential IO', async () => {
    const svc = service(); const body = '{"mode":"prepare","pending_credential_id":"pending"}';
    const injectDuplicate = (req, _res, next) => { req.rawHeaders.push('X-TT-Nonce', 'b'.repeat(64)); next(); };
    const response = await request(appFor(authority(svc.value), injectDuplicate)).post('/api/node/v1/credentials/proof').set('Content-Type', 'application/json').set(signedHeaders(body)).send(body);
    expect(response.status).toBe(400); expect(svc.value.admitIngest).not.toHaveBeenCalled(); expect(readNodeCredentialSecret).not.toHaveBeenCalled();
  });

  test('valid-HMAC malformed batch and invalid proof mode claim nonce before semantic rejection', async () => {
    const batch = '{"batch_id":"batch","node_id":"node","generation_id":"gen","fence":2,"terrarium_id":"custom","events":[';
    const batchSvc = service();
    const batchResponse = await request(appFor(authority(batchSvc.value))).post('/api/node/v1/sensor-batches').set('Content-Type', 'application/json').set(signedHeaders(batch, { batchId: 'batch', generationId: 'gen', fence: '2', path: '/api/node/v1/sensor-batches' })).send(batch);
    expect(batchResponse.status).toBe(400); expect(batchSvc.value.claimAuthenticatedNonce).toHaveBeenCalledTimes(1);
    const proof = '{"mode":"other"}'; const proofSvc = service();
    const proofResponse = await request(appFor(authority(proofSvc.value))).post('/api/node/v1/credentials/proof').set('Content-Type', 'application/json').set(signedHeaders(proof)).send(proof);
    expect(proofResponse.status).toBe(400); expect(proofSvc.value.claimAuthenticatedNonce).toHaveBeenCalledTimes(1);
  });

  test('freshness timestamp controls nonce expiry at the thirty-second boundary', async () => {
    const body = '{"mode":"prepare","pending_credential_id":"pending"}'; const svc = service();
    await request(appFor(authority(svc.value))).post('/api/node/v1/credentials/proof').set('Content-Type', 'application/json').set(signedHeaders(body)).send(body);
    expect(svc.value.claimAuthenticatedNonce).toHaveBeenCalledWith(expect.objectContaining({ expiresAtMs: (NOW / 1000) * 1000 + 30000 }));
  });

  test('route timeout responds safely and releases its lease', async () => {
    const svc = service(); const bodyReader = jest.fn(() => Promise.reject(Object.assign(new Error('timeout'), { code: 'SENSOR_NODE_BODY_TIMEOUT', status: 408 })));
    const response = await request(appFor(authority(svc.value, { bodyReader }))).post('/api/node/v1/credentials/proof').set('Content-Type', 'application/json').send('{}');
    expect(response.status).toBe(408); expect(response.body.code).toBe('SENSOR_NODE_BODY_TIMEOUT'); expect(svc.value.admitIngest).not.toHaveBeenCalled(); expect(svc.release).not.toHaveBeenCalled();
  });

  test('body-reading unauthenticated requests occupy only the bounded pre-auth guard', async () => {
    const svc = service(); let finishFirst;
    const bodyReader = jest.fn(() => new Promise(resolve => { finishFirst = resolve; }));
    const app = appFor(authority(svc.value, { bodyReader, maxPreAuthInFlight: 1 }));
    const firstPromise = request(app).post('/api/node/v1/sensor-batches').set('Content-Type', 'application/json').send('{}').then(value => value);
    await new Promise(resolve => setImmediate(resolve));
    const second = await request(app).post('/api/node/v1/sensor-batches').set('Content-Type', 'application/json').send('{}');
    expect(second.status).toBe(503); expect(second.body.code).toBe('SENSOR_NODE_PREAUTH_LIMITED'); expect(svc.value.admitIngest).not.toHaveBeenCalled();
    finishFirst(Buffer.from('{}')); await firstPromise; expect(svc.value.admitIngest).not.toHaveBeenCalled();
  });

  test('rejects query-bearing targets before body and authority work', async () => {
    const body = JSON.stringify({ batch_id: 'batch', node_id: 'node', generation_id: 'gen', fence: 2, terrarium_id: 'custom', events: [{}] }); const svc = service();
    const response = await request(appFor(authority(svc.value))).post('/api/node/v1/sensor-batches?x=1').set('Content-Type', 'application/json').set(signedHeaders(body, { batchId: 'batch', generationId: 'gen', fence: '2', path: '/api/node/v1/sensor-batches' })).send(body);
    expect(response.status).toBe(400); expect(response.body.code).toBe('SENSOR_NODE_TARGET_INVALID'); expect(svc.value.admitIngest).not.toHaveBeenCalled(); expect(readNodeCredentialSecret).not.toHaveBeenCalled();
  });
});

describe('machine route primitives', () => {
  beforeEach(() => jest.clearAllMocks());
  test('detects duplicate raw signed headers', () => expect(duplicateSignedHeaders({ rawHeaders: ['X-TT-Nonce', 'a', 'x-tt-nonce', 'b'] })).toBe(true));
  test('bounds limiter memory and applies independent keys', () => { const limiter = createBoundedLimiter({ maxKeys: 2 }); limiter.take('a', 1, 10, 0); limiter.take('b', 1, 10, 0); limiter.take('c', 1, 10, 0); expect(limiter.size()).toBe(2); });
  test('limiter denies within a window and resets after expiry', () => { const limiter = createBoundedLimiter(); expect(limiter.take('a', 1, 10, 0)).toBe(true); expect(limiter.take('a', 1, 10, 9)).toBe(false); expect(limiter.take('a', 1, 10, 10)).toBe(true); });
  test.each(['invalid', '3'])('declared invalid or oversized body %s drains without listeners', async declared => {
    const req = new EventEmitter(); req.headers = { 'content-length': declared }; req.resume = jest.fn();
    await expect(readBody(req, 2)).rejects.toMatchObject({ status: 413 }); expect(req.resume).toHaveBeenCalledTimes(1); expect(req.eventNames()).toEqual([]);
  });
  test('declared invalid body rejects when the request cannot be resumed', async () => {
    const req = new EventEmitter(); req.headers = { 'content-length': 'invalid' };
    await expect(readBody(req, 2)).rejects.toMatchObject({ code: 'SENSOR_NODE_BODY_TOO_LARGE', status: 413 });
    expect(req.eventNames()).toEqual([]);
  });

  test('exposes pre-auth guard occupancy while a body read is pending', async () => {
    const svc = service(); let resolveBody;
    const bodyReader = jest.fn(() => new Promise(resolve => { resolveBody = resolve; }));
    const { handler, mounted } = captureMachineHandler(authority(svc.value, { bodyReader }));
    const res = fakeResponse();
    handler({ path: '/v1/credentials/proof', method: 'POST', headers: { 'content-type': 'application/json' }, rawHeaders: [], originalUrl: '/api/node/v1/credentials/proof' }, res);
    expect(mounted.preAuthGuard.size()).toBe(1);
    resolveBody(Buffer.from('{}'));
    await new Promise(resolve => setImmediate(resolve));
    expect(mounted.preAuthGuard.size()).toBe(0);
  });
  test('chunked oversize rejects once and removes listeners', async () => {
    const req = new EventEmitter(); req.headers = {}; req.complete = false; req.resume = jest.fn(); const promise = readBody(req, 2, { setTimer: () => 1, clearTimer: jest.fn() });
    req.emit('data', Buffer.from('abc')); req.emit('aborted'); await expect(promise).rejects.toMatchObject({ status: 413 }); expect(req.listenerCount('data')).toBe(0); expect(req.resume).toHaveBeenCalledTimes(1);
  });
  test('injectable timeout rejects once and removes listeners', async () => {
    const req = new EventEmitter(); req.headers = {}; req.complete = false; req.resume = jest.fn(); let fire; const promise = readBody(req, 2, { setTimer: fn => { fire = fn; return 1; }, clearTimer: jest.fn() });
    fire(); req.emit('aborted'); await expect(promise).rejects.toMatchObject({ status: 408 }); expect(req.listenerCount('aborted')).toBe(0); expect(req.resume).toHaveBeenCalledTimes(1);
  });
  test.each(['error', 'aborted'])('raw reader handles %s once and drains safely', async event => {
    const req = new EventEmitter(); req.headers = {}; req.complete = false; req.resume = jest.fn(); const promise = readBody(req, 8, { setTimer: () => 1, clearTimer: jest.fn() });
    const listener = req.listeners(event)[0]; listener(new Error('socket')); listener(new Error('again'));
    await expect(promise).rejects.toMatchObject({ code: 'SENSOR_NODE_REQUEST_ABORTED', status: 400 }); expect(req.resume).toHaveBeenCalledTimes(1); expect(req.eventNames()).toEqual([]);
  });
  test('raw reader ignores complete close and resolves on end', async () => {
    const req = new EventEmitter(); req.headers = {}; req.complete = true; const promise = readBody(req, 8, { setTimer: () => 1, clearTimer: jest.fn() });
    req.emit('data', Buffer.from('ok')); req.emit('close'); req.emit('end'); await expect(promise).resolves.toEqual(Buffer.from('ok'));
  });
  test('raw reader rejects incomplete close and drains', async () => {
    const req = new EventEmitter(); req.headers = {}; req.complete = false; req.resume = jest.fn(); const promise = readBody(req, 8, { setTimer: () => 1, clearTimer: jest.fn() });
    req.emit('close'); await expect(promise).rejects.toMatchObject({ code: 'SENSOR_NODE_REQUEST_ABORTED' }); expect(req.resume).toHaveBeenCalledTimes(1);
  });
});
