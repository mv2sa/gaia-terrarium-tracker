'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const { verifyRecoveryReplayRequest } = require('../../lib/sensor-authority-auth');
const { createDlaSchema, openDlaReadOnly } = require('../../lib/sensor-authority-dla/schema');
const {
  TARGET_ALLOCATION_FILENAME,
  allocateRecoveryPartial,
  publishRecoveryTarget,
  resolveRecoveryTarget,
  validateRetainedRecoveryPartial
} = require('../../lib/sensor-recovery-paths');
const {
  createSensorRecoveryR1Router,
  createSensorRecoveryReadinessMiddleware
} = require('../../lib/sensor-recovery-runtime/router');
const { createRecoveryRuntimeSchema } = require('../../lib/sensor-recovery-runtime/schema');

const RECOVERY_ID = 'a'.repeat(32);
const JOB_ID = '11111111-2222-4333-8444-555566667777';
const ARCHIVE_SHA = 'b'.repeat(64);
const ALLOCATION_TOKEN = 'coverage-lease-token';

describe('focused lease, auth, and recovery router coverage', () => {
  let scratch;
  let targetOptions;
  let target;

  beforeEach(() => {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'bw07-lease-router-coverage-'));
    fs.chmodSync(scratch, 0o700);
    for (const name of ['recovery', 'authority', 'notes', 'auth']) fs.mkdirSync(path.join(scratch, name), { mode: 0o700 });
    targetOptions = {
      recoveryRoot: path.join(scratch, 'recovery'), recoveryId: RECOVERY_ID,
      jobId: JOB_ID, archiveSha256: ARCHIVE_SHA,
      protectedRoots: {
        authorityDir: path.join(scratch, 'authority'), notesDir: path.join(scratch, 'notes'),
        authDir: path.join(scratch, 'auth')
      }
    };
    target = resolveRecoveryTarget(targetOptions);
  });

  afterEach(() => fs.rmSync(scratch, { recursive: true, force: true }));

  function createAllocatedDla() {
    allocateRecoveryPartial({ target, allocationToken: ALLOCATION_TOKEN });
    const writable = new Database(target.partialPath);
    try { createDlaSchema(writable); } finally { writable.close(); }
  }

  function validatorFor(test) {
    return async (filePath, binding, lease) => {
      await test(filePath, binding, lease);
      return { valid: true, ...binding };
    };
  }

  test('recovery auth rejects absent and mismatched route bindings without broadening the allowlist', () => {
    expect(() => verifyRecoveryReplayRequest(null))
      .toThrow(expect.objectContaining({ code: 'SENSOR_AUTH_ROUTE_INVALID', status: 404 }));
    expect(() => verifyRecoveryReplayRequest({ path: '/api/node/r1/not-replay' }))
      .toThrow(expect.objectContaining({ code: 'SENSOR_AUTH_ROUTE_INVALID', status: 404 }));
    expect(() => verifyRecoveryReplayRequest({ path: '/api/node/v1/sensor-batches' }))
      .toThrow(expect.objectContaining({ code: 'SENSOR_AUTH_ROUTE_INVALID', status: 404 }));
  });

  test('issued allocation lease authorizes DLA reads only with the exact binding and reasserts after construction', async () => {
    createAllocatedDla();
    const strictPath = path.join(scratch, 'ordinary-dla.sqlite');
    const strictDb = new Database(strictPath);
    try { createDlaSchema(strictDb); } finally { strictDb.close(); }
    fs.chmodSync(strictPath, 0o600);
    const ordinary = openDlaReadOnly(strictPath, { Database });
    expect(ordinary.pragma('query_only', { simple: true })).toBe(1);
    ordinary.close();
    const linkedWithoutLease = path.join(target.targetDir, 'ordinary-extra-link');
    fs.linkSync(target.partialPath, linkedWithoutLease);
    expect(() => openDlaReadOnly(target.partialPath, { Database }))
      .toThrow(expect.objectContaining({ code: 'DLA_SCHEMA_INVALID' }));
    fs.unlinkSync(linkedWithoutLease);

    let constructorCalls = 0;
    await expect(validateRetainedRecoveryPartial({
      target,
      validator: validatorFor(async (filePath, binding, lease) => {
        const opened = openDlaReadOnly(filePath, {
          Database: function LeaseBoundDatabase(...args) { constructorCalls += 1; return new Database(...args); },
          recoveryLease: lease,
          recoveryBinding: binding
        });
        expect(opened.pragma('query_only', { simple: true })).toBe(1);
        opened.close();
        const beforeConstruction = constructorCalls;
        expect(() => openDlaReadOnly(filePath, {
          Database: function MustNotConstruct() { constructorCalls += 1; },
          recoveryLease: lease
        })).toThrow(expect.objectContaining({ code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED' }));
        expect(constructorCalls).toBe(beforeConstruction);
      })
    })).resolves.toMatchObject({ valid: true, allocationToken: ALLOCATION_TOKEN });
    expect(constructorCalls).toBe(1);
  });

  test('post-constructor lease reassertion closes SQLite and preserves unexpected extra alias', async () => {
    createAllocatedDla();
    const alias = path.join(target.targetDir, 'foreign-extra-link');
    let openedDatabase;
    let closeCalls = 0;
    await expect(validateRetainedRecoveryPartial({
      target,
      validator: validatorFor(async (filePath, binding, lease) => {
        expect(() => openDlaReadOnly(filePath, {
          Database: function ReplaceTopologyDatabase(...args) {
            openedDatabase = new Database(...args);
            const close = openedDatabase.close.bind(openedDatabase);
            openedDatabase.close = () => { closeCalls += 1; return close(); };
            fs.linkSync(filePath, alias);
            return openedDatabase;
          },
          recoveryLease: lease,
          recoveryBinding: binding
        })).toThrow(expect.objectContaining({ code: 'SENSOR_RECOVERY_STORAGE_INSECURE' }));
        expect(openedDatabase.open).toBe(false);
        expect(closeCalls).toBe(1);
      })
    })).rejects.toMatchObject({ code: 'SENSOR_RECOVERY_STORAGE_INSECURE' });
    expect(fs.existsSync(alias)).toBe(true);
    expect(fs.lstatSync(target.partialPath).nlink).toBe(3);
    expect(fs.existsSync(path.join(target.targetDir, TARGET_ALLOCATION_FILENAME))).toBe(true);
    fs.unlinkSync(alias);
  });

  test('SQLite I/O failure after construction closes the opened handle and leaves owned files intact', async () => {
    createAllocatedDla();
    const names = [target.partialPath, path.join(target.targetDir, 'dla.sqlite.partial.anchor'),
      path.join(target.targetDir, TARGET_ALLOCATION_FILENAME)];
    const before = names.map(name => fs.readFileSync(name));
    let closed = false;
    await expect(validateRetainedRecoveryPartial({
      target,
      validator: validatorFor(async (filePath, binding, lease) => {
        openDlaReadOnly(filePath, {
          Database: function IoFailureDatabase(...args) {
            const database = new Database(...args);
            const pragma = database.pragma.bind(database);
            database.pragma = (sql, ...pragmaArgs) => {
              if (sql === 'query_only = ON') throw Object.assign(new Error('controlled sqlite I/O failure'), { code: 'SQLITE_IOERR' });
              return pragma(sql, ...pragmaArgs);
            };
            const close = database.close.bind(database);
            database.close = () => { closed = true; return close(); };
            return database;
          },
          recoveryLease: lease,
          recoveryBinding: binding
        });
      })
    })).rejects.toMatchObject({ code: 'SQLITE_IOERR' });
    expect(closed).toBe(true);
    expect(names.map(name => fs.readFileSync(name))).toEqual(before);
  });

  test.each([
    ['legacy V1', value => { value.contract_version = 'sensor-recovery-partial-allocation-v1'; }],
    ['unknown V3', value => { value.contract_version = 'sensor-recovery-partial-allocation-v3'; }]
  ])('%s allocation metadata is manual and cannot reach a validator or DLA constructor', async (_name, corrupt) => {
    allocateRecoveryPartial({ target, allocationToken: ALLOCATION_TOKEN, content: 'retained bytes' });
    const sidecarPath = path.join(target.targetDir, TARGET_ALLOCATION_FILENAME);
    const value = JSON.parse(fs.readFileSync(sidecarPath, 'utf8'));
    corrupt(value);
    fs.writeFileSync(sidecarPath, JSON.stringify(value), { mode: 0o600 });
    const retained = fs.readFileSync(sidecarPath);
    const validator = jest.fn(async () => ({ valid: true }));
    await expect(publishRecoveryTarget({ target, validatePartial: validator }))
      .rejects.toMatchObject({ code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED' });
    expect(validator).not.toHaveBeenCalled();
    expect(fs.readFileSync(sidecarPath)).toEqual(retained);
    expect(fs.readFileSync(target.partialPath, 'utf8')).toBe('retained bytes');
  });

  test('registered router handler and catchall use the public error response shape', () => {
    let route;
    let catchall;
    const router = {
      post: (...args) => { route = args; },
      use: handler => { catchall = handler; }
    };
    const express = {
      Router: () => router,
      raw: options => ({ rawOptions: options })
    };
    expect(createSensorRecoveryR1Router({ enabled: true, express, r1: null })).toBe(router);
    expect(route[0]).toBe('/api/node/r1/recovery-replay');
    expect(route[1].rawOptions.type).toBe('application/json');

    const makeResponse = () => ({
      statusCode: null,
      body: null,
      status(code) { this.statusCode = code; return this; },
      json(value) { this.body = value; return this; }
    });
    const invalidPayload = makeResponse();
    route[2]({ method: 'POST', path: route[0], body: 'not raw bytes' }, invalidPayload);
    expect(invalidPayload).toMatchObject({ statusCode: 413, body: { error: 'SENSOR_RECOVERY_R1_REQUEST_TOO_LARGE' } });
    expect(Object.keys(invalidPayload.body)).toEqual(['error']);

    const fallbackResponse = makeResponse();
    catchall({ path: '/api/node/r1/not-found' }, fallbackResponse);
    expect(fallbackResponse).toMatchObject({ statusCode: 503, body: { error: 'SENSOR_RECOVERY_R1_NOT_READY' } });
  });

  test('ready epoch without isolated-loopback evidence fails middleware with the real public response', () => {
    const r1 = new Database(':memory:');
    try {
      createRecoveryRuntimeSchema(r1);
      r1.prepare('INSERT INTO sensor_recovery_epoch (epoch_id, phase, updated_at_ms) VALUES (1, ?, ?)')
        .run('ready', 100);
      const response = {
        statusCode: null,
        body: null,
        status(code) { this.statusCode = code; return this; },
        json(value) { this.body = value; return this; }
      };
      let passed = false;
      createSensorRecoveryReadinessMiddleware({ enabled: true, r1, isolatedLoopback: true })({}, response, () => { passed = true; });
      expect(passed).toBe(false);
      expect(response).toMatchObject({ statusCode: 503, body: { error: 'SENSOR_RECOVERY_R1_NOT_READY' } });
      expect(Object.keys(response.body)).toEqual(['error']);
    } finally {
      r1.close();
    }
  });
});
