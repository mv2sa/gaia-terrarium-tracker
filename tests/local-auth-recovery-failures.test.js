'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  ensureAuthStorage,
  generateSetupToken
} = require('../lib/auth-bootstrap');
const {
  recoveryTransactionPath,
  writeRecoveryMarker
} = require('../lib/auth-recovery');
const {
  RECOVERY_EVENT,
  RECOVERY_OUTCOMES
} = require('../lib/auth-audit');
const {
  createLocalAuthService,
  createPasswordRecord
} = require('../lib/local-auth');

const tempRoots = [];

function tempDir() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'local-auth-recovery-failure-'));
  tempRoots.push(root);
  return root;
}

function configuredService() {
  const notesDir = tempDir();
  const storage = ensureAuthStorage(notesDir, { token: generateSetupToken() });
  const recordAuditEvent = jest.fn();
  const service = createLocalAuthService({
    notesDir,
    setupTokenFile: storage.setupTokenFile,
    recordAuditEvent
  });
  const setupToken = fs.readFileSync(storage.setupTokenFile, 'utf8').trim();
  const setup = service.setup({
    setupToken,
    username: 'admin',
    email: 'admin@example.com',
    password: 'original-long-password',
    confirmPassword: 'original-long-password'
  });
  recordAuditEvent.mockClear();
  return { notesDir, storage, service, setup, recordAuditEvent };
}

afterAll(() => {
  for (const root of tempRoots) fs.rmSync(root, { recursive: true, force: true });
});

describe('Local Auth recovery failure semantics', () => {
  test('audits only the first blocked transition for each recovery limiter', () => {
    const identifier = configuredService();
    for (let index = 0; index < 5; index += 1) {
      identifier.service.recover({
        setupToken: 'wrong',
        identifier: 'admin@example.com',
        password: 'irrelevant-password',
        confirmPassword: 'irrelevant-password'
      });
    }
    identifier.recordAuditEvent.mockClear();
    expect(identifier.service.recover({
      setupToken: 'wrong',
      identifier: 'admin@example.com'
    }).status).toBe(429);
    expect(identifier.recordAuditEvent).toHaveBeenCalledTimes(1);
    expect(identifier.service.recover({
      setupToken: 'wrong',
      identifier: 'admin@example.com'
    }).status).toBe(429);
    expect(identifier.recordAuditEvent).toHaveBeenCalledTimes(1);

    const global = configuredService();
    for (let index = 0; index < 10; index += 1) {
      global.service.recover({
        setupToken: 'wrong',
        identifier: `unknown-${index}@example.com`
      });
    }
    global.recordAuditEvent.mockClear();
    expect(global.service.recover({
      setupToken: 'wrong',
      identifier: 'another@example.com'
    }).status).toBe(429);
    expect(global.recordAuditEvent).toHaveBeenCalledTimes(1);
    expect(global.service.recover({
      setupToken: 'wrong',
      identifier: 'again@example.com'
    }).status).toBe(429);
    expect(global.recordAuditEvent).toHaveBeenCalledTimes(1);
  });

  test('audits an unreadable setup-token file and propagates the primary error', () => {
    const { storage, service, recordAuditEvent } = configuredService();
    fs.unlinkSync(storage.setupTokenFile);

    expect(() => service.recover({
      setupToken: 'unavailable',
      identifier: 'admin@example.com',
      password: 'recovered-long-password',
      confirmPassword: 'recovered-long-password'
    })).toThrow(expect.objectContaining({ code: 'ENOENT' }));

    expect(recordAuditEvent).toHaveBeenCalledWith({
      event: RECOVERY_EVENT,
      outcome: RECOVERY_OUTCOMES.TRANSACTION_FAILED
    });
  });

  test('surfaces both the transaction and audit failures without masking either', () => {
    const { storage, service, recordAuditEvent } = configuredService();
    const currentToken = fs.readFileSync(storage.setupTokenFile, 'utf8').trim();
    const originalRenameSync = fs.renameSync.bind(fs);
    const renameSpy = jest.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
      if (destination === storage.setupTokenFile) throw new Error('token rotation failed');
      return originalRenameSync(source, destination);
    });
    recordAuditEvent.mockImplementation(() => {
      throw new Error('audit append failed');
    });

    let thrown;
    try {
      service.recover({
        setupToken: currentToken,
        identifier: 'admin@example.com',
        password: 'recovered-long-password',
        confirmPassword: 'recovered-long-password'
      });
    } catch (err) {
      thrown = err;
    } finally {
      renameSpy.mockRestore();
    }

    expect(thrown).toBeInstanceOf(AggregateError);
    expect(thrown.errors.map(error => error.message)).toEqual([
      'token rotation failed',
      'audit append failed'
    ]);
    expect(thrown.cause.message).toBe('token rotation failed');
  });

  test('returns success-with-warning after committed recovery when marker cleanup is pending', async () => {
    const { notesDir, storage, service, setup, recordAuditEvent } = configuredService();
    const markerPath = recoveryTransactionPath(notesDir);
    const currentToken = fs.readFileSync(storage.setupTokenFile, 'utf8').trim();
    const unlinkSpy = jest.spyOn(fs, 'unlinkSync').mockImplementation(filePath => {
      if (filePath === markerPath) {
        const error = new Error('marker cleanup denied');
        error.code = 'EACCES';
        throw error;
      }
      return undefined;
    });

    try {
      const result = service.recover({
        setupToken: currentToken,
        identifier: 'admin@example.com',
        password: 'recovered-long-password',
        confirmPassword: 'recovered-long-password'
      });

      expect(result).toEqual({
        status: 200,
        body: { success: true, cleanupPending: true }
      });
      expect(fs.existsSync(markerPath)).toBe(true);
      expect(fs.readFileSync(storage.setupTokenFile, 'utf8').trim()).not.toBe(currentToken);
      expect(service.login({
        email: 'admin@example.com',
        password: 'recovered-long-password'
      })).toMatchObject({ status: 200 });
      expect(service.sessionFromRequest({
        headers: { cookie: `tt_session=${encodeURIComponent(setup.token)}` }
      })).toBeNull();
      expect(recordAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
        event: RECOVERY_EVENT,
        outcome: RECOVERY_OUTCOMES.CLEANUP_PENDING
      }));

      const blocked = service.recover({
        setupToken: currentToken,
        identifier: 'admin@example.com',
        password: 'another-long-password',
        confirmPassword: 'another-long-password'
      });
      expect(blocked).toMatchObject({
        status: 503,
        body: { code: 'RECOVERY_CLEANUP_PENDING' }
      });
      await expect(service.close()).rejects.toThrow('Local Auth recovery remains incomplete');
    } finally {
      unlinkSpy.mockRestore();
    }
  });

  test('fails closed without rotating the token when a pending marker target disappeared', () => {
    const notesDir = tempDir();
    const storage = ensureAuthStorage(notesDir, { token: generateSetupToken() });
    const originalToken = fs.readFileSync(storage.setupTokenFile, 'utf8').trim();
    const markerPath = recoveryTransactionPath(notesDir);
    writeRecoveryMarker(markerPath, {
      userId: 'missing-user',
      passwordRecord: createPasswordRecord('recovered-long-password'),
      newToken: generateSetupToken(),
      startedAt: new Date().toISOString()
    });
    const recordAuditEvent = jest.fn();

    expect(() => createLocalAuthService({
      notesDir,
      setupTokenFile: storage.setupTokenFile,
      recordAuditEvent
    })).toThrow(expect.objectContaining({ code: 'RECOVERY_TARGET_USER_MISSING' }));

    expect(fs.readFileSync(storage.setupTokenFile, 'utf8').trim()).toBe(originalToken);
    expect(fs.existsSync(markerPath)).toBe(true);
    expect(recordAuditEvent).toHaveBeenCalledWith({
      event: RECOVERY_EVENT,
      outcome: RECOVERY_OUTCOMES.TRANSACTION_FAILED
    });
  });
});
