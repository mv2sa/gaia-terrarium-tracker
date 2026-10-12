'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  RECOVERY_TRANSACTION_FILE,
  RECOVERY_MARKER_INVALID,
  RECOVERY_MARKER_CLEANUP_FAILED,
  recoveryTransactionPath,
  readRecoveryMarker,
  writeRecoveryMarker,
  clearRecoveryMarker,
  runRecoveryTransaction,
  resumeRecoveryTransaction
} = require('../lib/auth-recovery');
const { AUTH_DIR } = require('../lib/auth-bootstrap');
const { trackTempDir, cleanupTempDirs } = require('./temp-dir-cleanup')(fs);

afterAll(cleanupTempDirs);

describe('auth-recovery', () => {
  const validSalt = 's'.repeat(22);
  const validHash = 'h'.repeat(43);
  const validToken = 't'.repeat(43);

  function tempDir(prefix = 'auth-recovery-') {
    return trackTempDir(path.join(os.tmpdir(), prefix));
  }

  function sampleMarker(overrides = {}) {
    return {
      userId: 'user-1',
      passwordRecord: { algorithm: 'scrypt', salt: validSalt, hash: validHash, keylen: 32 },
      newToken: validToken,
      startedAt: '2024-01-01T00:00:00.000Z',
      ...overrides
    };
  }

  test('recoveryTransactionPath resolves under NOTES_DIR/auth', () => {
    const root = tempDir();
    expect(recoveryTransactionPath(root)).toBe(path.join(path.resolve(root), AUTH_DIR, RECOVERY_TRANSACTION_FILE));
  });

  describe('readRecoveryMarker', () => {
    test('returns null when no marker file exists', () => {
      const root = tempDir();
      expect(readRecoveryMarker(path.join(root, 'missing.json'))).toBeNull();
    });

    test('returns the parsed marker when the file holds a valid marker', () => {
      const root = tempDir();
      const markerPath = path.join(root, 'marker.json');
      const marker = sampleMarker();
      writeRecoveryMarker(markerPath, marker);
      expect(readRecoveryMarker(markerPath)).toEqual(marker);
    });

    test('fails closed on unparseable marker content', () => {
      const root = tempDir();
      const markerPath = path.join(root, 'marker.json');
      fs.mkdirSync(path.dirname(markerPath), { recursive: true });
      fs.writeFileSync(markerPath, 'not-json{{{', 'utf8');
      expect(() => readRecoveryMarker(markerPath)).toThrow(
        expect.objectContaining({ code: RECOVERY_MARKER_INVALID })
      );
    });

    test('fails closed on every invalid marker field', () => {
      const root = tempDir();
      const markerPath = path.join(root, 'marker.json');
      fs.mkdirSync(path.dirname(markerPath), { recursive: true });
      const invalidMarkers = [
        null,
        'a string, not an object',
        { ...sampleMarker(), userId: null },
        { ...sampleMarker(), userId: '' },
        { ...sampleMarker(), userId: 42 },
        { ...sampleMarker(), passwordRecord: null },
        { ...sampleMarker(), passwordRecord: { ...sampleMarker().passwordRecord, algorithm: 'plain' } },
        { ...sampleMarker(), passwordRecord: { ...sampleMarker().passwordRecord, salt: 'short' } },
        { ...sampleMarker(), passwordRecord: { ...sampleMarker().passwordRecord, hash: 'short' } },
        { ...sampleMarker(), passwordRecord: { ...sampleMarker().passwordRecord, keylen: 64 } },
        { ...sampleMarker(), newToken: 'short' },
        { ...sampleMarker(), startedAt: null },
        { ...sampleMarker(), startedAt: 'not-a-date' }
      ];
      for (const marker of invalidMarkers) {
        fs.writeFileSync(markerPath, JSON.stringify(marker), 'utf8');
        expect(() => readRecoveryMarker(markerPath)).toThrow(
          expect.objectContaining({ code: RECOVERY_MARKER_INVALID })
        );
      }
    });

    test('propagates unexpected read errors instead of treating them as "no transaction"', () => {
      const root = tempDir();
      const markerPath = path.join(root, 'marker.json');
      const spy = jest.spyOn(fs, 'readFileSync').mockImplementation(() => {
        const err = new Error('permission denied');
        err.code = 'EACCES';
        throw err;
      });
      try {
        expect(() => readRecoveryMarker(markerPath)).toThrow('permission denied');
      } finally {
        spy.mockRestore();
      }
    });
  });

  describe('writeRecoveryMarker / clearRecoveryMarker', () => {
    test('writes a mode-0600 marker file, creating the directory first', () => {
      const root = tempDir();
      const markerPath = path.join(root, 'nested', 'marker.json');
      const marker = sampleMarker();
      writeRecoveryMarker(markerPath, marker);
      expect(JSON.parse(fs.readFileSync(markerPath, 'utf8'))).toEqual(marker);
      expect(fs.statSync(markerPath).mode & 0o777).toBe(0o600);
    });

    test('writes the marker via a sibling temp file renamed into place', () => {
      const root = tempDir();
      const markerPath = path.join(root, 'marker.json');
      const renameSpy = jest.spyOn(fs, 'renameSync');
      const fsyncSpy = jest.spyOn(fs, 'fsyncSync');
      writeRecoveryMarker(markerPath, sampleMarker());
      expect(renameSpy).toHaveBeenCalledTimes(1);
      const [tmpArg, destArg] = renameSpy.mock.calls[0];
      expect(tmpArg).not.toBe(markerPath);
      expect(tmpArg.startsWith(`${markerPath}.`)).toBe(true);
      expect(destArg).toBe(markerPath);
      expect(fsyncSpy).toHaveBeenCalledTimes(2);
      expect(fsyncSpy.mock.invocationCallOrder[0]).toBeLessThan(renameSpy.mock.invocationCallOrder[0]);
      expect(fsyncSpy.mock.invocationCallOrder[1]).toBeGreaterThan(renameSpy.mock.invocationCallOrder[0]);
      renameSpy.mockRestore();
      fsyncSpy.mockRestore();
      expect(fs.readdirSync(root)).toEqual(['marker.json']);
    });

    test('removes a sensitive temp marker when its atomic rename fails', () => {
      const root = tempDir();
      const markerPath = path.join(root, 'marker.json');
      const spy = jest.spyOn(fs, 'renameSync').mockImplementation(() => {
        throw new Error('rename failed');
      });
      try {
        expect(() => writeRecoveryMarker(markerPath, sampleMarker())).toThrow('rename failed');
      } finally {
        spy.mockRestore();
      }
      expect(fs.readdirSync(root)).toEqual([]);
    });

    test('preserves a marker write failure when its temp file is already absent during cleanup', () => {
      const root = tempDir();
      const markerPath = path.join(root, 'marker.json');
      const renameSpy = jest.spyOn(fs, 'renameSync').mockImplementation(() => {
        throw new Error('rename failed');
      });
      const unlinkSpy = jest.spyOn(fs, 'unlinkSync').mockImplementation(() => {
        const error = new Error('already gone');
        error.code = 'ENOENT';
        throw error;
      });
      try {
        expect(() => writeRecoveryMarker(markerPath, sampleMarker())).toThrow('rename failed');
      } finally {
        renameSpy.mockRestore();
        unlinkSpy.mockRestore();
      }
    });

    test('surfaces both marker-write and temp-cleanup failures', () => {
      const root = tempDir();
      const markerPath = path.join(root, 'marker.json');
      const renameSpy = jest.spyOn(fs, 'renameSync').mockImplementation(() => {
        throw new Error('rename failed');
      });
      const unlinkSpy = jest.spyOn(fs, 'unlinkSync').mockImplementation(() => {
        throw new Error('cleanup failed');
      });
      try {
        expect(() => writeRecoveryMarker(markerPath, sampleMarker())).toThrow(AggregateError);
      } finally {
        renameSpy.mockRestore();
        unlinkSpy.mockRestore();
      }
    });

    test('rejects an invalid marker before writing any file', () => {
      const root = tempDir();
      const markerPath = path.join(root, 'marker.json');
      expect(() => writeRecoveryMarker(markerPath, { userId: 'user-1' })).toThrow(
        expect.objectContaining({ code: RECOVERY_MARKER_INVALID })
      );
      expect(fs.existsSync(markerPath)).toBe(false);
    });

    test('clearRecoveryMarker removes an existing marker', () => {
      const root = tempDir();
      const markerPath = path.join(root, 'marker.json');
      writeRecoveryMarker(markerPath, sampleMarker());
      clearRecoveryMarker(markerPath);
      expect(fs.existsSync(markerPath)).toBe(false);
    });

    test('clearRecoveryMarker is a no-op when no marker is present', () => {
      const root = tempDir();
      const markerPath = path.join(root, 'missing.json');
      expect(() => clearRecoveryMarker(markerPath)).not.toThrow();
    });

    test('clearRecoveryMarker propagates unexpected unlink errors', () => {
      const root = tempDir();
      const markerPath = path.join(root, 'marker.json');
      writeRecoveryMarker(markerPath, sampleMarker());
      const spy = jest.spyOn(fs, 'unlinkSync').mockImplementation(() => {
        const err = new Error('permission denied');
        err.code = 'EACCES';
        throw err;
      });
      try {
        expect(() => clearRecoveryMarker(markerPath)).toThrow('permission denied');
      } finally {
        spy.mockRestore();
      }
    });
  });

  describe('runRecoveryTransaction', () => {
    function trackingPhases() {
      const calls = [];
      return {
        calls,
        applyAuthState: jest.fn(marker => calls.push(['applyAuthState', marker.userId])),
        rotateToken: jest.fn(marker => calls.push(['rotateToken', marker.userId]))
      };
    }

    test('happy path runs phases A-D in order and leaves no marker behind', () => {
      const root = tempDir();
      const markerPath = recoveryTransactionPath(root);
      const marker = sampleMarker();
      const { calls, applyAuthState, rotateToken } = trackingPhases();
      runRecoveryTransaction(marker, { markerPath, applyAuthState, rotateToken });
      expect(calls).toEqual([['applyAuthState', 'user-1'], ['rotateToken', 'user-1']]);
      expect(applyAuthState).toHaveBeenCalledWith(marker);
      expect(rotateToken).toHaveBeenCalledWith(marker);
      expect(fs.existsSync(markerPath)).toBe(false);
    });

    test('phase A failure (marker write) propagates and never invokes B or C', () => {
      const root = tempDir();
      const markerPath = recoveryTransactionPath(root);
      const marker = sampleMarker();
      const { applyAuthState, rotateToken } = trackingPhases();
      const spy = jest.spyOn(fs, 'writeFileSync').mockImplementation(() => {
        throw new Error('disk full');
      });
      try {
        expect(() => runRecoveryTransaction(marker, { markerPath, applyAuthState, rotateToken })).toThrow('disk full');
      } finally {
        spy.mockRestore();
      }
      expect(applyAuthState).not.toHaveBeenCalled();
      expect(rotateToken).not.toHaveBeenCalled();
      expect(fs.existsSync(markerPath)).toBe(false);
    });

    test('phase B failure (applyAuthState) propagates, skips C/D, and leaves the marker durable for resume', () => {
      const root = tempDir();
      const markerPath = recoveryTransactionPath(root);
      const marker = sampleMarker();
      const rotateToken = jest.fn();
      const applyAuthState = jest.fn(() => {
        throw new Error('state write failed');
      });
      expect(() => runRecoveryTransaction(marker, { markerPath, applyAuthState, rotateToken })).toThrow('state write failed');
      expect(rotateToken).not.toHaveBeenCalled();
      expect(fs.existsSync(markerPath)).toBe(true);
      expect(readRecoveryMarker(markerPath)).toEqual(marker);
    });

    test('phase C failure (rotateToken) propagates, skips D, and leaves the marker durable for resume', () => {
      const root = tempDir();
      const markerPath = recoveryTransactionPath(root);
      const marker = sampleMarker();
      const applyAuthState = jest.fn();
      const rotateToken = jest.fn(() => {
        throw new Error('token rotation failed');
      });
      expect(() => runRecoveryTransaction(marker, { markerPath, applyAuthState, rotateToken })).toThrow('token rotation failed');
      expect(applyAuthState).toHaveBeenCalledWith(marker);
      expect(fs.existsSync(markerPath)).toBe(true);
      expect(readRecoveryMarker(markerPath)).toEqual(marker);
    });

    test('phase D failure (clearRecoveryMarker) propagates even though the real work already committed', () => {
      const root = tempDir();
      const markerPath = recoveryTransactionPath(root);
      const marker = sampleMarker();
      const { applyAuthState, rotateToken } = trackingPhases();
      const spy = jest.spyOn(fs, 'unlinkSync').mockImplementation(() => {
        const err = new Error('permission denied');
        err.code = 'EACCES';
        throw err;
      });
      try {
        expect(() => runRecoveryTransaction(marker, { markerPath, applyAuthState, rotateToken })).toThrow(
          expect.objectContaining({
            code: RECOVERY_MARKER_CLEANUP_FAILED,
            recoveryCommitted: true
          })
        );
      } finally {
        spy.mockRestore();
      }
      expect(applyAuthState).toHaveBeenCalledWith(marker);
      expect(rotateToken).toHaveBeenCalledWith(marker);
      // The marker is still present (phase D failed) but describes work already fully applied;
      // a later resume replaying B and C against already-applied idempotent callbacks is safe.
      expect(fs.existsSync(markerPath)).toBe(true);
    });
  });

  describe('resumeRecoveryTransaction', () => {
    test('no-ops and returns false when no transaction is pending', () => {
      const root = tempDir();
      const markerPath = recoveryTransactionPath(root);
      const applyAuthState = jest.fn();
      const rotateToken = jest.fn();
      expect(resumeRecoveryTransaction({ markerPath, applyAuthState, rotateToken })).toBe(false);
      expect(applyAuthState).not.toHaveBeenCalled();
      expect(rotateToken).not.toHaveBeenCalled();
    });

    test('fails closed when the marker on disk is invalid, and leaves it untouched', () => {
      const root = tempDir();
      const markerPath = recoveryTransactionPath(root);
      fs.mkdirSync(path.dirname(markerPath), { recursive: true, mode: 0o700 });
      fs.writeFileSync(markerPath, 'not-json', 'utf8');
      const applyAuthState = jest.fn();
      const rotateToken = jest.fn();
      expect(() => resumeRecoveryTransaction({ markerPath, applyAuthState, rotateToken })).toThrow(
        expect.objectContaining({ code: RECOVERY_MARKER_INVALID })
      );
      expect(applyAuthState).not.toHaveBeenCalled();
      expect(rotateToken).not.toHaveBeenCalled();
      expect(fs.readFileSync(markerPath, 'utf8')).toBe('not-json');
    });

    test('completes a transaction that crashed immediately after phase A (before applyAuthState ran)', () => {
      const root = tempDir();
      const markerPath = recoveryTransactionPath(root);
      const marker = sampleMarker();
      writeRecoveryMarker(markerPath, marker);
      const calls = [];
      const applyAuthState = jest.fn(m => calls.push(['applyAuthState', m.userId]));
      const rotateToken = jest.fn(m => calls.push(['rotateToken', m.userId]));
      expect(resumeRecoveryTransaction({ markerPath, applyAuthState, rotateToken })).toBe(true);
      expect(calls).toEqual([['applyAuthState', 'user-1'], ['rotateToken', 'user-1']]);
      expect(fs.existsSync(markerPath)).toBe(false);
    });

    test('completes a transaction that crashed after phase B by idempotently replaying B before C', () => {
      const root = tempDir();
      const markerPath = recoveryTransactionPath(root);
      const marker = sampleMarker();
      writeRecoveryMarker(markerPath, marker);
      // Simulate that applyAuthState's real effect (e.g. writing local-auth.json) already
      // happened in the crashed process; the callback itself is idempotent so replaying it is
      // still safe and is exactly what resume must do without trying to detect prior progress.
      const applyAuthState = jest.fn();
      const rotateToken = jest.fn();
      expect(resumeRecoveryTransaction({ markerPath, applyAuthState, rotateToken })).toBe(true);
      expect(applyAuthState).toHaveBeenCalledTimes(1);
      expect(rotateToken).toHaveBeenCalledTimes(1);
      expect(fs.existsSync(markerPath)).toBe(false);
    });

    test('completes a transaction that crashed after phase C (before the marker was cleared)', () => {
      const root = tempDir();
      const markerPath = recoveryTransactionPath(root);
      const marker = sampleMarker();
      writeRecoveryMarker(markerPath, marker);
      const applyAuthState = jest.fn();
      const rotateToken = jest.fn();
      expect(resumeRecoveryTransaction({ markerPath, applyAuthState, rotateToken })).toBe(true);
      expect(applyAuthState).toHaveBeenCalledWith(marker);
      expect(rotateToken).toHaveBeenCalledWith(marker);
      expect(fs.existsSync(markerPath)).toBe(false);
    });

    test('a second resume after a completed transaction is a deterministic no-op', () => {
      const root = tempDir();
      const markerPath = recoveryTransactionPath(root);
      writeRecoveryMarker(markerPath, sampleMarker());
      resumeRecoveryTransaction({ markerPath, applyAuthState: jest.fn(), rotateToken: jest.fn() });
      const applyAuthState = jest.fn();
      const rotateToken = jest.fn();
      expect(resumeRecoveryTransaction({ markerPath, applyAuthState, rotateToken })).toBe(false);
      expect(applyAuthState).not.toHaveBeenCalled();
      expect(rotateToken).not.toHaveBeenCalled();
    });

    test('propagates a failure if phase D (clear) fails during resume, still leaving underlying work applied', () => {
      const root = tempDir();
      const markerPath = recoveryTransactionPath(root);
      writeRecoveryMarker(markerPath, sampleMarker());
      const applyAuthState = jest.fn();
      const rotateToken = jest.fn();
      const spy = jest.spyOn(fs, 'unlinkSync').mockImplementation(() => {
        const err = new Error('permission denied');
        err.code = 'EACCES';
        throw err;
      });
      try {
        expect(() => resumeRecoveryTransaction({ markerPath, applyAuthState, rotateToken })).toThrow(
          expect.objectContaining({ code: RECOVERY_MARKER_CLEANUP_FAILED })
        );
      } finally {
        spy.mockRestore();
      }
      expect(applyAuthState).toHaveBeenCalledTimes(1);
      expect(rotateToken).toHaveBeenCalledTimes(1);
    });
  });
});
