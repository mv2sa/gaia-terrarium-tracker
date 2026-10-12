'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  AUTH_DB_FILE,
  AUTH_DIR,
  SETUP_TOKEN_BYTES,
  SETUP_TOKEN_FILE,
  authStoragePaths,
  ensureAuthStorage,
  fileExists,
  generateSetupToken,
  rotateSetupTokenFile,
  writeSetupTokenFile
} = require('../lib/auth-bootstrap');
const { trackTempDir, cleanupTempDirs } = require('./temp-dir-cleanup')(fs);

afterAll(cleanupTempDirs);

describe('auth-bootstrap', () => {
  function tempDir(prefix = 'auth-bootstrap-') {
    return trackTempDir(path.join(os.tmpdir(), prefix));
  }

  test('resolves auth storage paths under NOTES_DIR', () => {
    const root = tempDir();
    expect(authStoragePaths(root)).toEqual({
      notesDir: path.resolve(root),
      setupTokenFile: path.join(path.resolve(root), SETUP_TOKEN_FILE),
      authDir: path.join(path.resolve(root), AUTH_DIR),
      authDbFile: path.join(path.resolve(root), AUTH_DIR, AUTH_DB_FILE)
    });
    expect(() => authStoragePaths('')).toThrow('NOTES_DIR is required');
    expect(() => authStoragePaths(null)).toThrow('NOTES_DIR is required');
  });

  test('generates high-entropy URL-safe setup tokens', () => {
    const token = generateSetupToken();
    expect(token.length).toBeGreaterThan(SETUP_TOKEN_BYTES);
    expect(token).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(generateSetupToken()).not.toBe(token);
  });

  test('creates auth directory and setup token file without returning the token', () => {
    const root = tempDir();
    const result = ensureAuthStorage(root, { token: 'known-token' });
    expect(result.setupTokenCreated).toBe(true);
    expect(result).not.toHaveProperty('token');
    expect(fs.readFileSync(result.setupTokenFile, 'utf8')).toBe('known-token\n');
    expect(fs.existsSync(result.authDir)).toBe(true);
    expect(result.authDbFile).toBe(path.join(result.authDir, AUTH_DB_FILE));
    const mode = fs.statSync(result.setupTokenFile).mode & 0o777;
    expect(mode & 0o077).toBe(0);
  });

  test('creates a setup token when called with default options', () => {
    const root = tempDir();
    const result = ensureAuthStorage(root);
    const token = fs.readFileSync(result.setupTokenFile, 'utf8').trim();
    expect(result.setupTokenCreated).toBe(true);
    expect(token).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(token.length).toBeGreaterThan(SETUP_TOKEN_BYTES);
  });

  test('does not rotate or overwrite an existing setup token', () => {
    const root = tempDir();
    const first = ensureAuthStorage(root, { token: 'first-token' });
    const second = ensureAuthStorage(root, { token: 'second-token' });
    expect(first.setupTokenCreated).toBe(true);
    expect(second.setupTokenCreated).toBe(false);
    expect(fs.readFileSync(second.setupTokenFile, 'utf8')).toBe('first-token\n');
  });

  test('fileExists distinguishes files, missing paths, directories, and unexpected stat errors', () => {
    const root = tempDir();
    const file = path.join(root, 'file.txt');
    fs.writeFileSync(file, 'x');
    expect(fileExists(file)).toBe(true);
    expect(fileExists(path.join(root, 'missing.txt'))).toBe(false);
    expect(fileExists(root)).toBe(false);
    const spy = jest.spyOn(fs, 'statSync').mockImplementation(() => {
      const err = new Error('permission denied');
      err.code = 'EACCES';
      throw err;
    });
    try {
      expect(() => fileExists(file)).toThrow('permission denied');
    } finally {
      spy.mockRestore();
    }
  });

  test('writeSetupTokenFile refuses to overwrite existing token material', () => {
    const root = tempDir();
    const file = path.join(root, SETUP_TOKEN_FILE);
    writeSetupTokenFile(file, 'first');
    expect(() => writeSetupTokenFile(file, 'second')).toThrow();
    expect(fs.readFileSync(file, 'utf8')).toBe('first\n');
  });

  test('rotateSetupTokenFile overwrites an existing token atomically with mode 0600', () => {
    const root = tempDir();
    const file = path.join(root, SETUP_TOKEN_FILE);
    writeSetupTokenFile(file, 'original-token');
    rotateSetupTokenFile(file, 'rotated-token');
    expect(fs.readFileSync(file, 'utf8')).toBe('rotated-token\n');
    const mode = fs.statSync(file).mode & 0o777;
    expect(mode).toBe(0o600);
    expect(fs.readdirSync(root)).toEqual([SETUP_TOKEN_FILE]);
  });

  test('rotateSetupTokenFile creates the file and its directory when neither exists yet', () => {
    const root = tempDir();
    const file = path.join(root, 'nested', SETUP_TOKEN_FILE);
    rotateSetupTokenFile(file, 'fresh-token');
    expect(fs.readFileSync(file, 'utf8')).toBe('fresh-token\n');
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  test('rotateSetupTokenFile writes to a sibling temp file before renaming into place', () => {
    const root = tempDir();
    const file = path.join(root, SETUP_TOKEN_FILE);
    const renameSpy = jest.spyOn(fs, 'renameSync');
    const fsyncSpy = jest.spyOn(fs, 'fsyncSync');
    rotateSetupTokenFile(file, 'atomic-token');
    expect(renameSpy).toHaveBeenCalledTimes(1);
    const [tmpArg, destArg] = renameSpy.mock.calls[0];
    expect(tmpArg).not.toBe(file);
    expect(tmpArg.startsWith(`${file}.`)).toBe(true);
    expect(destArg).toBe(file);
    expect(fsyncSpy).toHaveBeenCalledTimes(2);
    expect(fsyncSpy.mock.invocationCallOrder[0]).toBeLessThan(renameSpy.mock.invocationCallOrder[0]);
    expect(fsyncSpy.mock.invocationCallOrder[1]).toBeGreaterThan(renameSpy.mock.invocationCallOrder[0]);
    renameSpy.mockRestore();
    fsyncSpy.mockRestore();
  });

  test('rotateSetupTokenFile removes its sensitive temp file when rename fails', () => {
    const root = tempDir();
    const file = path.join(root, SETUP_TOKEN_FILE);
    writeSetupTokenFile(file, 'original-token');
    const renameSpy = jest.spyOn(fs, 'renameSync').mockImplementation(() => {
      throw new Error('rename failed');
    });
    try {
      expect(() => rotateSetupTokenFile(file, 'rotated-token')).toThrow('rename failed');
    } finally {
      renameSpy.mockRestore();
    }
    expect(fs.readFileSync(file, 'utf8')).toBe('original-token\n');
    expect(fs.readdirSync(root)).toEqual([SETUP_TOKEN_FILE]);
  });

  test('rotateSetupTokenFile preserves the rotation failure when its temp file is already absent', () => {
    const root = tempDir();
    const file = path.join(root, SETUP_TOKEN_FILE);
    const renameSpy = jest.spyOn(fs, 'renameSync').mockImplementation(() => {
      throw new Error('rename failed');
    });
    const unlinkSpy = jest.spyOn(fs, 'unlinkSync').mockImplementation(() => {
      const error = new Error('already gone');
      error.code = 'ENOENT';
      throw error;
    });
    try {
      expect(() => rotateSetupTokenFile(file, 'rotated-token')).toThrow('rename failed');
    } finally {
      renameSpy.mockRestore();
      unlinkSpy.mockRestore();
    }
  });

  test('rotateSetupTokenFile preserves the write failure when no temp file was created', () => {
    const root = tempDir();
    const file = path.join(root, SETUP_TOKEN_FILE);
    const writeSpy = jest.spyOn(fs, 'writeFileSync').mockImplementation(() => {
      throw new Error('disk full');
    });
    try {
      expect(() => rotateSetupTokenFile(file, 'rotated-token')).toThrow('disk full');
    } finally {
      writeSpy.mockRestore();
    }
    expect(fs.readdirSync(root)).toEqual([]);
  });

  test('rotateSetupTokenFile surfaces both rotation and temp-cleanup failures', () => {
    const root = tempDir();
    const file = path.join(root, SETUP_TOKEN_FILE);
    const renameSpy = jest.spyOn(fs, 'renameSync').mockImplementation(() => {
      throw new Error('rename failed');
    });
    const unlinkSpy = jest.spyOn(fs, 'unlinkSync').mockImplementation(() => {
      throw new Error('cleanup failed');
    });
    try {
      expect(() => rotateSetupTokenFile(file, 'rotated-token')).toThrow(AggregateError);
    } finally {
      renameSpy.mockRestore();
      unlinkSpy.mockRestore();
    }
  });
});
