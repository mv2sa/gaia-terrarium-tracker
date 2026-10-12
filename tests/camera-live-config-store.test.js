'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  cameraConfigFile,
  cameraCredentialFile,
  writeCameraLiveConfig,
  readCameraLiveConfig,
  deleteCameraLiveConfig,
  cameraLiveConfigExists,
  normalizeFingerprint
} = require('../lib/camera-credentials');
const createTempDirCleanup = require('./temp-dir-cleanup');

const { trackTempDir, cleanupTempDirs } = createTempDirCleanup(fs, { restoreWritable: true });

afterAll(cleanupTempDirs);

describe('camera-live config store (IR-02)', () => {
  let authDir;
  const validHex64 = '112233445566778899aabbccddeeff00112233445566778899aabbccddeeff00';

  beforeEach(() => {
    const root = trackTempDir(path.join(os.tmpdir(), 'camera-config-store-test-'));
    authDir = path.join(root, 'auth');
    fs.mkdirSync(authDir, { recursive: true, mode: 0o700 });
  });

  test('cameraConfigFile returns path matching cameraCredentialFile', () => {
    expect(cameraConfigFile(authDir, 't1')).toBe(cameraCredentialFile(authDir, 't1'));
  });

  test('writes and reads full live camera configuration round-trip', () => {
    const writeRes = writeCameraLiveConfig({
      authDir,
      terrariumId: 't-live',
      host: '192.168.1.50',
      port: 8443,
      channel: 1,
      username: 'admin',
      password: 'secret-pass-123',
      pinnedFingerprint: '11:22:33:44:55:66:77:88:99:aa:bb:cc:dd:ee:ff:00:11:22:33:44:55:66:77:88:99:aa:bb:cc:dd:ee:ff:00'
    });

    expect(writeRes.terrariumId).toBe('t-live');
    expect(writeRes.config).toEqual({
      host: '192.168.1.50',
      port: 8443,
      channel: 1,
      username: 'admin',
      pinnedFingerprint: validHex64,
      snapshotQuality: '720p'
    });
    // Ensure password is never exposed in returned write config view
    expect(writeRes.config).not.toHaveProperty('password');

    const fileStat = fs.lstatSync(writeRes.path);
    expect(fileStat.mode & 0o777).toBe(0o600);

    const readRes = readCameraLiveConfig({ authDir, terrariumId: 't-live' });
    expect(readRes).toEqual({
      host: '192.168.1.50',
      port: 8443,
      channel: 1,
      username: 'admin',
      password: 'secret-pass-123',
      pinnedFingerprint: validHex64,
      snapshotQuality: '720p',
      configured: true
    });
  });

  test('validates host, port, channel, and fingerprint', () => {
    expect(() => writeCameraLiveConfig({
      authDir,
      terrariumId: 't1',
      host: '',
      username: 'u',
      password: 'p'
    })).toThrow(expect.objectContaining({ code: 'CAMERA_CREDENTIAL_INVALID' }));

    expect(() => writeCameraLiveConfig({
      authDir,
      terrariumId: 't1',
      username: 'u',
      password: 'p'
    })).toThrow(expect.objectContaining({ code: 'CAMERA_CREDENTIAL_INVALID' }));

    expect(() => writeCameraLiveConfig({
      authDir,
      terrariumId: 't1',
      host: '192.168.1.1',
      port: 0,
      username: 'u',
      password: 'p'
    })).toThrow(expect.objectContaining({ code: 'CAMERA_CREDENTIAL_INVALID' }));

    expect(() => writeCameraLiveConfig({
      authDir,
      terrariumId: 't1',
      host: '192.168.1.1',
      port: 70000,
      username: 'u',
      password: 'p'
    })).toThrow(expect.objectContaining({ code: 'CAMERA_CREDENTIAL_INVALID' }));

    expect(() => writeCameraLiveConfig({
      authDir,
      terrariumId: 't1',
      host: '192.168.1.1',
      channel: -1,
      username: 'u',
      password: 'p'
    })).toThrow(expect.objectContaining({ code: 'CAMERA_CREDENTIAL_INVALID' }));

    expect(() => writeCameraLiveConfig({
      authDir,
      terrariumId: 't1',
      host: '192.168.1.1',
      pinnedFingerprint: 12345,
      username: 'u',
      password: 'p'
    })).toThrow(expect.objectContaining({ code: 'CAMERA_CREDENTIAL_INVALID' }));

    expect(() => writeCameraLiveConfig({
      authDir,
      terrariumId: 't1',
      host: '192.168.1.1',
      pinnedFingerprint: 'invalid-hex',
      username: 'u',
      password: 'p'
    })).toThrow(expect.objectContaining({ code: 'CAMERA_CREDENTIAL_INVALID' }));
  });

  test('defaults port to 443, channel to 0, and pinnedFingerprint to empty string when omitted', () => {
    writeCameraLiveConfig({
      authDir,
      terrariumId: 't-defaults',
      host: '192.168.1.50',
      username: 'admin',
      password: 'pwd'
    });

    const readRes = readCameraLiveConfig({ authDir, terrariumId: 't-defaults' });
    expect(readRes.port).toBe(443);
    expect(readRes.channel).toBe(0);
    expect(readRes.pinnedFingerprint).toBe('');
    expect(readRes.configured).toBe(true);
  });

  test('safely migrates IR-01 legacy file with only username and password to configured: false without crashing', () => {
    const dir = path.join(authDir, 'camera-credentials');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const target = path.join(dir, 'legacy-enclosure.json');
    fs.writeFileSync(target, JSON.stringify({
      username: 'legacy-admin',
      password: 'legacy-password'
    }), { mode: 0o600 });

    const migrated = readCameraLiveConfig({ authDir, terrariumId: 'legacy-enclosure' });
    expect(migrated).toEqual({
      host: '',
      port: 443,
      channel: 0,
      username: 'legacy-admin',
      password: 'legacy-password',
      pinnedFingerprint: '',
      snapshotQuality: '720p',
      configured: false
    });
  });

  test('cameraLiveConfigExists and deleteCameraLiveConfig manage records cleanly', () => {
    expect(cameraLiveConfigExists({ authDir, terrariumId: 't-lifecycle' })).toBe(false);

    writeCameraLiveConfig({
      authDir,
      terrariumId: 't-lifecycle',
      host: '192.168.1.10',
      username: 'u',
      password: 'p'
    });
    expect(cameraLiveConfigExists({ authDir, terrariumId: 't-lifecycle' })).toBe(true);

    const del1 = deleteCameraLiveConfig({ authDir, terrariumId: 't-lifecycle' });
    expect(del1).toEqual({ terrariumId: 't-lifecycle', deleted: true });
    expect(cameraLiveConfigExists({ authDir, terrariumId: 't-lifecycle' })).toBe(false);

    // Idempotent delete
    const del2 = deleteCameraLiveConfig({ authDir, terrariumId: 't-lifecycle' });
    expect(del2).toEqual({ terrariumId: 't-lifecycle', deleted: false });
  });

  test('handles edge case inputs for normalizeFingerprint, port null, channel null, and fs without constants', () => {
    expect(normalizeFingerprint(null)).toBe('');
    expect(normalizeFingerprint(123)).toBe('');

    writeCameraLiveConfig({
      authDir,
      terrariumId: 't-nulls',
      host: '192.168.1.1',
      port: null,
      channel: null,
      username: 'u',
      password: 'p'
    });
    const res = readCameraLiveConfig({ authDir, terrariumId: 't-nulls' });
    expect(res.port).toBe(443);
    expect(res.channel).toBe(0);

    const noConstantsFs = { ...fs, constants: undefined };
    const readNoConst = readCameraLiveConfig({ authDir, terrariumId: 't-nulls', fs: noConstantsFs });
    expect(readNoConst.configured).toBe(true);
  });
});
