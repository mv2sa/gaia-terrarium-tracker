'use strict';

const os = require('os');
const path = require('path');
const fs = require('fs');
const { trackTempDir, cleanupTempDirs } = require('./temp-dir-cleanup')(fs);

afterAll(cleanupTempDirs);

const {
  AuthProtectedPathError,
  authProtectedPathInfo,
  isAuthProtectedPath,
  filterAuthProtectedPaths,
  assertNotAuthProtectedPath,
  isPathInside,
  isMisplacedSecretPath
} = require('../lib/auth-data-protection');

function tempNotesDir() {
  return trackTempDir(path.join(os.tmpdir(), 'auth-data-protection-'));
}

describe('auth-data-protection', () => {
  test('reports every Local Auth protected path under NOTES_DIR', () => {
    const notesDir = tempNotesDir();
    const info = authProtectedPathInfo(notesDir);
    expect(info.authDir).toBe(path.join(notesDir, 'auth'));
    expect(info.authDbFile).toBe(path.join(notesDir, 'auth', 'auth.db'));
    expect(info.setupTokenFile).toBe(path.join(notesDir, 'setup-token.txt'));
    expect(info.localAuthStateFile).toBe(path.join(notesDir, 'auth', 'local-auth.json'));
    expect(info.safetyAcceptanceFile).toBe(path.join(notesDir, 'safety-acceptance.json'));
    expect(info.onboardingChecklistFile).toBe(path.join(notesDir, 'onboarding-checklist.json'));
    expect(info.betaPrivacyConsentFile).toBe(path.join(notesDir, 'beta-privacy-consent.json'));
  });

  test('classifies setup token and auth directory contents as protected', () => {
    const notesDir = tempNotesDir();
    expect(isAuthProtectedPath(notesDir, path.join(notesDir, 'setup-token.txt'))).toBe(true);
    expect(isAuthProtectedPath(notesDir, path.join(notesDir, 'auth'))).toBe(true);
    expect(isAuthProtectedPath(notesDir, path.join(notesDir, 'auth', 'auth.db'))).toBe(true);
    expect(isAuthProtectedPath(notesDir, path.join(notesDir, 'auth', 'local-auth.json'))).toBe(true);
    expect(isAuthProtectedPath(notesDir, path.join(notesDir, 'auth', 'oracle-providers.json'))).toBe(true);
    expect(isAuthProtectedPath(notesDir, path.join(notesDir, 'auth', 'oracle-ledger.json'))).toBe(true);
    expect(isAuthProtectedPath(notesDir, path.join(notesDir, 'auth', 'nested', 'secret.json'))).toBe(true);
    expect(isAuthProtectedPath(notesDir, path.join(notesDir, 'auth', '..keep'))).toBe(true);
    expect(isAuthProtectedPath(notesDir, path.join(notesDir, 'safety-acceptance.json'))).toBe(true);
    expect(isAuthProtectedPath(notesDir, path.join(notesDir, 'onboarding-checklist.json'))).toBe(true);
    expect(isAuthProtectedPath(notesDir, path.join(notesDir, 'beta-privacy-consent.json'))).toBe(true);
  });

  test('does not over-match sibling paths or ordinary terrarium data', () => {
    const notesDir = tempNotesDir();
    expect(isAuthProtectedPath(notesDir, path.join(notesDir, 'auth-backup', 'auth.db'))).toBe(false);
    expect(isAuthProtectedPath(notesDir, path.join(notesDir, 'setup-token.txt.bak'))).toBe(false);
    expect(isAuthProtectedPath(notesDir, path.join(notesDir, 'beta-privacy-consent.json.bak'))).toBe(false);
    expect(isAuthProtectedPath(notesDir, path.join(notesDir, 'primary', 'observations', 'day.jsonl'))).toBe(false);
    expect(isAuthProtectedPath(notesDir, '')).toBe(false);
    expect(isAuthProtectedPath(notesDir, null)).toBe(false);
  });

  test('filters protected paths from future backup candidate lists', () => {
    const notesDir = tempNotesDir();
    const candidates = [
      path.join(notesDir, 'setup-token.txt'),
      path.join(notesDir, 'auth', 'auth.db'),
      path.join(notesDir, 'auth', 'experimental-smart-plug-sync.json'),
      path.join(notesDir, 'auth', 'experimental-monitoring-incidents.json'),
      path.join(notesDir, 'auth', 'experimental-hardware-cards.json'),
      path.join(notesDir, 'auth', 'buzz-incidents.json'),
      path.join(notesDir, 'auth', 'buzz-monitoring.json'),
      path.join(notesDir, 'auth', 'buzz-push-vapid.json'),
      path.join(notesDir, 'auth', 'buzz-push-subscriptions.json'),
      path.join(notesDir, 'auth', 'smart-plug-sync.json'),
      path.join(notesDir, 'primary', 'terrarium.json')
    ];
    expect(filterAuthProtectedPaths(notesDir, candidates)).toEqual([
      path.join(notesDir, 'primary', 'terrarium.json')
    ]);
    expect(filterAuthProtectedPaths(notesDir, null)).toEqual([]);
  });

  test.each(['smart-plug-sync.json', 'experimental-smart-plug-sync.json', 'buzz-incidents.json', 'buzz-monitoring.json',
    'buzz-push-vapid.json', 'buzz-push-subscriptions.json',
    'experimental-monitoring-incidents.json', 'experimental-hardware-cards.json'])('refuses restore of %s', file => {
    const notesDir = tempNotesDir();
    const target = path.join(notesDir, 'auth', file);
    expect(() => assertNotAuthProtectedPath(notesDir, target)).toThrow(AuthProtectedPathError);
  });

  test('throws a typed error before future restore code overwrites auth data', () => {
    const notesDir = tempNotesDir();
    expect(assertNotAuthProtectedPath(notesDir, path.join(notesDir, 'primary', 'config.json'))).toBe(true);
    try {
      assertNotAuthProtectedPath(notesDir, path.join(notesDir, 'auth', 'local-auth.json'));
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(AuthProtectedPathError);
      expect(err.code).toBe('AUTH_PROTECTED_PATH');
      expect(err.path).toBe(path.join(notesDir, 'auth', 'local-auth.json'));
    }
  });

  test('path containment handles exact paths, children, siblings, and absolute relatives', () => {
    const notesDir = tempNotesDir();
    expect(isPathInside(notesDir, notesDir)).toBe(true);
    expect(isPathInside(notesDir, path.join(notesDir, 'child'))).toBe(true);
    expect(isPathInside(notesDir, `${notesDir}-sibling`)).toBe(false);
    expect(isPathInside(notesDir, path.join(notesDir, '..keep'))).toBe(true);
    expect(isPathInside(notesDir, path.resolve(notesDir, '..', path.basename(notesDir), 'child'))).toBe(true);
    expect(isPathInside(notesDir, path.resolve(notesDir, '..'))).toBe(false);
  });

  describe('isMisplacedSecretPath', () => {
    test('matches exact .env and .env.<variant> case-insensitively', () => {
      expect(isMisplacedSecretPath('.env')).toBe(true);
      expect(isMisplacedSecretPath('.ENV')).toBe(true);
      expect(isMisplacedSecretPath('primary/.env')).toBe(true);
      expect(isMisplacedSecretPath('primary/.ENV')).toBe(true);
      expect(isMisplacedSecretPath('primary/photos/.env.local')).toBe(true);
      expect(isMisplacedSecretPath('primary/photos/.ENV.PRODUCTION')).toBe(true);
      expect(isMisplacedSecretPath('primary/subdir/.env.test')).toBe(true);
    });

    test('does not match .env near-misses such as .environment, .env_backup, or empty suffix', () => {
      expect(isMisplacedSecretPath('.environment')).toBe(false);
      expect(isMisplacedSecretPath('primary/.environment')).toBe(false);
      expect(isMisplacedSecretPath('primary/config/.environment')).toBe(false);
      expect(isMisplacedSecretPath('primary/.env_backup')).toBe(false);
      expect(isMisplacedSecretPath('primary/.env.')).toBe(false);
      expect(isMisplacedSecretPath('primary/.envrc')).toBe(false);
      expect(isMisplacedSecretPath('primary/my.env')).toBe(false);
    });

    test('matches any ending .key and .pem including exact .key and .pem case-insensitively', () => {
      expect(isMisplacedSecretPath('.key')).toBe(true);
      expect(isMisplacedSecretPath('.KEY')).toBe(true);
      expect(isMisplacedSecretPath('.pem')).toBe(true);
      expect(isMisplacedSecretPath('.PEM')).toBe(true);
      expect(isMisplacedSecretPath('primary/server.key')).toBe(true);
      expect(isMisplacedSecretPath('primary/SERVER.KEY')).toBe(true);
      expect(isMisplacedSecretPath('primary/cert.pem')).toBe(true);
      expect(isMisplacedSecretPath('primary/CERT.PEM')).toBe(true);
      expect(isMisplacedSecretPath('primary/nested/path/to/private.key')).toBe(true);
      expect(isMisplacedSecretPath('primary/nested/path/to/chain.pem')).toBe(true);
    });

    test('does not match .key or .pem near-misses without the dot extension or with following suffixes', () => {
      expect(isMisplacedSecretPath('key')).toBe(false);
      expect(isMisplacedSecretPath('primary/key')).toBe(false);
      expect(isMisplacedSecretPath('pem')).toBe(false);
      expect(isMisplacedSecretPath('primary/pem')).toBe(false);
      expect(isMisplacedSecretPath('primary/monkey')).toBe(false);
      expect(isMisplacedSecretPath('primary/donkey')).toBe(false);
      expect(isMisplacedSecretPath('primary/poem')).toBe(false);
      expect(isMisplacedSecretPath('primary/keyboard.json')).toBe(false);
      expect(isMisplacedSecretPath('primary/key.txt')).toBe(false);
      expect(isMisplacedSecretPath('primary/server.key.bak')).toBe(false);
      expect(isMisplacedSecretPath('primary/cert.pem.backup')).toBe(false);
      expect(isMisplacedSecretPath('primary/pem.crt')).toBe(false);
    });

    test('matches support.log exact case-insensitively', () => {
      expect(isMisplacedSecretPath('support.log')).toBe(true);
      expect(isMisplacedSecretPath('SUPPORT.LOG')).toBe(true);
      expect(isMisplacedSecretPath('Support.Log')).toBe(true);
      expect(isMisplacedSecretPath('primary/support.log')).toBe(true);
      expect(isMisplacedSecretPath('primary/subdir/support.log')).toBe(true);
    });

    test('does not match support.log near-misses', () => {
      expect(isMisplacedSecretPath('support.log.txt')).toBe(false);
      expect(isMisplacedSecretPath('primary/support.log.1')).toBe(false);
      expect(isMisplacedSecretPath('primary/support.log.bak')).toBe(false);
      expect(isMisplacedSecretPath('primary/my_support.log')).toBe(false);
      expect(isMisplacedSecretPath('primary/support_log')).toBe(false);
      expect(isMisplacedSecretPath('primary/support.logging')).toBe(false);
      expect(isMisplacedSecretPath('primary/old-support.log')).toBe(false);
    });

    test('denies entire subtree when directory component matches forbidden filename pattern', () => {
      expect(isMisplacedSecretPath('primary/.env/config.json')).toBe(true);
      expect(isMisplacedSecretPath('primary/.ENV/data.txt')).toBe(true);
      expect(isMisplacedSecretPath('primary/.env.local/subfile')).toBe(true);
      expect(isMisplacedSecretPath('primary/.key/id_rsa')).toBe(true);
      expect(isMisplacedSecretPath('primary/keys.pem/cert.crt')).toBe(true);
      expect(isMisplacedSecretPath('primary/support.log/trace.txt')).toBe(true);
      expect(isMisplacedSecretPath('primary/deep/.key/sub/nested/file.txt')).toBe(true);
    });

    test('accepts array candidate paths and normalizes backslashes', () => {
      expect(isMisplacedSecretPath(['primary', '.env'])).toBe(true);
      expect(isMisplacedSecretPath(['primary', 'photos', 'camera.jpg'])).toBe(false);
      expect(isMisplacedSecretPath(['primary', 'nested/.key/secret'])).toBe(true);
      expect(isMisplacedSecretPath('primary\\.env.local\\file')).toBe(true);
      expect(isMisplacedSecretPath('primary\\certs\\host.key')).toBe(true);
    });

    test('handles invalid inputs, empty strings, whitespace, and resolves notesDir', () => {
      expect(isMisplacedSecretPath('')).toBe(false);
      expect(isMisplacedSecretPath('   ')).toBe(false);
      expect(isMisplacedSecretPath(null)).toBe(false);
      expect(isMisplacedSecretPath(undefined)).toBe(false);
      expect(isMisplacedSecretPath(123)).toBe(false);
      expect(isMisplacedSecretPath({})).toBe(false);
      expect(isMisplacedSecretPath([])).toBe(false);
      expect(isMisplacedSecretPath([''])).toBe(false);

      const notesDir = tempNotesDir();
      const secretFile = path.join(notesDir, 'primary', '.env');
      const cleanFile = path.join(notesDir, 'primary', 'config.json');
      expect(isMisplacedSecretPath(secretFile, notesDir)).toBe(true);
      expect(isMisplacedSecretPath(cleanFile, notesDir)).toBe(false);
      expect(isMisplacedSecretPath('primary/.env', notesDir)).toBe(true);
      expect(isMisplacedSecretPath('primary/config.json', notesDir)).toBe(false);
      expect(isMisplacedSecretPath('../outside/.env', notesDir)).toBe(true);
    });

    test('preserves existing isAuthProtectedPath contract untouched for terrarium files', () => {
      const notesDir = tempNotesDir();
      // isAuthProtectedPath only protects auth/ and root auth files, NOT misplaced secrets in terrariums
      expect(isAuthProtectedPath(notesDir, path.join(notesDir, 'primary', '.env'))).toBe(false);
      expect(isAuthProtectedPath(notesDir, path.join(notesDir, 'primary', 'server.key'))).toBe(false);
      expect(isAuthProtectedPath(notesDir, path.join(notesDir, 'primary', 'support.log'))).toBe(false);
    });
  });
});
