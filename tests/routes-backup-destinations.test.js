'use strict';

const express = require('express');
const request = require('supertest');
const { createBackupDestinationRouter, errorCode, statusFor, sendFailure } = require('../routes/backup-destinations');

const CATALOG = Object.freeze({ enabled: true, state: 'available', config_revision: 'a'.repeat(64),
  destinations: [], attempts: [] });
const ATTEMPT = Object.freeze({ attempt_id: '00000000-0000-4000-8000-000000000201', status: 'accepted',
  idempotency_key: '00000000-0000-4000-8000-000000000301',
  phase: 'source-acquired', destination: { id: 'target-1', label: 'Generated target', kind: 'local', config_revision: 'a'.repeat(64) },
  source: { job_id: '00000000-0000-4000-8000-000000000101', sha256: 'b'.repeat(64), bytes: 42, encryption: 'plain' },
  copied_bytes: 0, capacity: null, risk: { condition: 'unknown', independence: 'unverified', acknowledged: true },
  receipt: null, reconciliation_required: false, source_release_reconciliation_required: false,
  cancel_available: true, error: null });

function makeApp(service) {
  const app = express();
  app.use(express.json());
  app.use(createBackupDestinationRouter({ service }));
  return app;
}

test('four frozen routes delegate to their matching service methods and set no-store', async () => {
  const calls = [];
  const service = {
    status: async (_req, query) => { calls.push(['status', query]); return CATALOG; },
    create: async (_req, body) => { calls.push(['create', body]); return ATTEMPT; },
    get: async (_req, id) => { calls.push(['get', id]); return ATTEMPT; },
    cancel: async (_req, id, body) => { calls.push(['cancel', id, body]); return { ...ATTEMPT, status: 'cancel-requested' }; }
  };
  const client = request(makeApp(service));
  const catalog = await client.get('/api/backup/destinations?source_job_id=00000000-0000-4000-8000-000000000101');
  expect(catalog.status).toBe(200);
  expect(catalog.headers['cache-control']).toBe('private, no-store');
  expect(catalog.body.state).toBe('available');

  const body = { destination_id: 'target-1', config_revision: 'a'.repeat(64),
    source_job_id: '00000000-0000-4000-8000-000000000101', sha256: 'b'.repeat(64), bytes: 42,
    idempotency_key: '00000000-0000-4000-8000-000000000301',
    risk_acknowledgement: { accepted: true, condition: 'unknown' } };
  const created = await client.post('/api/backup/deliveries').send(body);
  expect(created.status).toBe(202);
  expect(created.headers['cache-control']).toBe('private, no-store');
  expect(created.body.attempt_id).toBe(ATTEMPT.attempt_id);
  const current = await client.get(`/api/backup/deliveries/${ATTEMPT.attempt_id}`);
  expect(current.status).toBe(200);
  const cancelled = await client.post(`/api/backup/deliveries/${ATTEMPT.attempt_id}/cancel`).send({});
  expect(cancelled.status).toBe(200);
  expect(cancelled.body.status).toBe('cancel-requested');
  expect(calls.map(call => call[0])).toEqual(['status', 'create', 'get', 'cancel']);
  expect(calls[3]).toEqual(['cancel', ATTEMPT.attempt_id, {}]);

  const unmatched = await client.get('/api/not-a-backup-destination');
  expect(unmatched.status).toBe(404);
  expect(unmatched.headers['cache-control']).toBeUndefined();
});

test('route failures use fixed safe status and copy without exposing raw filesystem details', async () => {
  const failures = {
    status: async () => { throw Object.assign(new Error('/private/path mount source secret'), { code: 'BACKUP_DELIVERY_INVALID_INPUT' }); },
    create: async () => { throw Object.assign(new Error('/private/path'), { code: 'BACKUP_DELIVERY_CAPACITY_INSUFFICIENT' }); },
    get: async () => { throw Object.assign(new Error('raw details'), { code: 'NOT_A_SAFE_CODE' }); },
    cancel: async () => { throw Object.assign(new Error('missing'), { code: 'BACKUP_DELIVERY_NOT_FOUND' }); }
  };
  const client = request(makeApp(failures));
  const invalid = await client.get('/api/backup/destinations?extra=x');
  expect(invalid).toMatchObject({ status: 400, body: { code: 'BACKUP_DELIVERY_INVALID_INPUT' } });
  expect(invalid.body.error).not.toContain('/private/path');
  const capacity = await client.post('/api/backup/deliveries').send({});
  expect(capacity.status).toBe(507);
  const unknown = await client.get('/api/backup/deliveries/00000000-0000-4000-8000-000000000201');
  expect(unknown).toMatchObject({ status: 503, body: { code: 'BACKUP_DELIVERY_IO_FAILED' } });
  expect(JSON.stringify(unknown.body)).not.toContain('raw details');
  const missing = await client.post('/api/backup/deliveries/00000000-0000-4000-8000-000000000201/cancel').send({});
  expect(missing.status).toBe(404);
});

test('route factories require the matching service and status classification is closed', () => {
  expect(() => createBackupDestinationRouter()).toThrow('Backup destination service is required.');
  expect(() => createBackupDestinationRouter({})).toThrow('Backup destination service is required.');
  expect(() => createBackupDestinationRouter({ serviceDeps: {} })).toThrow('Backup destination service dependencies are incomplete.');
  expect(errorCode(Object.assign(new Error('x'), { code: 'BACKUP_DELIVERY_NOT_FOUND' }))).toBe('BACKUP_DELIVERY_NOT_FOUND');
  expect(errorCode(Object.assign(new Error('x'), { code: 'BACKUP_DELIVERY_PRIVATE_PATH' }))).toBe('');
  expect(errorCode(null)).toBe('');
  expect(statusFor('BACKUP_DELIVERY_AUTHORITY_REQUIRED')).toBe(403);
  expect(statusFor('BACKUP_DELIVERY_INVALID_INPUT')).toBe(400);
  expect(statusFor('BACKUP_DELIVERY_NOT_FOUND')).toBe(404);
  expect(statusFor('BACKUP_DELIVERY_CAPACITY_INSUFFICIENT')).toBe(507);
  expect(statusFor('BACKUP_DELIVERY_CONFIG_STALE')).toBe(409);
  expect(statusFor('BACKUP_DELIVERY_IO_FAILED')).toBe(503);
  const destroy = jest.fn();
  expect(sendFailure({ headersSent: true, destroy }, new Error('private'))).toBeUndefined();
  expect(destroy).toHaveBeenCalledTimes(1);
  expect(sendFailure({ headersSent: true }, new Error('private'))).toBeUndefined();
});
