'use strict';

// A2-09.3a real-adapter integration proof (subprocess, like tests/auth-v2-adapter.test.js).
// Drives the REAL @better-auth/passkey adapter + real bridge store and asserts the security
// invariants that unit tests with fakes cannot: registration issues NO Better Auth session, the
// context token is consumed (single-use), the bridged user row backs the passkey FK, and a bogus
// verification fails without creating a session.

const { execFileSync, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');

const adapterUrl = pathToFileURL(path.resolve(__dirname, '../lib/auth-v2/auth-v2-adapter.mjs')).href;
const bridgeUrl = pathToFileURL(path.resolve(__dirname, '../lib/auth-v2/passkey-bridge.js')).href;
const sqliteMain = require.resolve('better-sqlite3');

function buildScript(notesDir) {
  return `
    process.env.BETTER_AUTH_TELEMETRY = 'false';
    import fs from 'node:fs';
    import path from 'node:path';
    const { createAuthV2Adapter } = await import('${adapterUrl}');
    const bridgeMod = await import('${bridgeUrl}');
    const { createPasskeyBridgeStore } = bridgeMod.default ?? bridgeMod;
    const Database = (await import(${JSON.stringify(sqliteMain)})).default;

    const notesDir = ${JSON.stringify(notesDir)};
    const authStoragePaths = (dir) => ({ authDir: path.join(dir, 'auth'), authDbFile: path.join(dir, 'auth', 'auth.db') });
    const store = createPasskeyBridgeStore();
    const auth = createAuthV2Adapter({ env: process.env, authStoragePaths, notesDir, bridgeStore: store });
    await auth.$context;

    const out = {};
    const baUserId = auth.ensurePasskeyBridgeUser({ ownerId: 'owner-1', ownerName: 'admin@example.com' });
    out.baUserId = baUserId;
    out.idempotent = auth.ensurePasskeyBridgeUser({ ownerId: 'owner-1', ownerName: 'admin@example.com' }) === baUserId;

    const token = store.mintContext({ ownerId: 'owner-1', baUserId, ownerName: 'admin@example.com' });
    const gen = await auth.api.generatePasskeyRegistrationOptions({ query: { context: token }, headers: { origin: process.env.BETTER_AUTH_BASE_URL }, returnHeaders: true });
    const body = gen.response ?? gen;
    out.hasChallenge = !!(body && body.challenge);

    const db = new Database(path.join(notesDir, 'auth', 'auth.db'));
    out.sessionRowsAfterGenerate = db.prepare('SELECT COUNT(*) n FROM session').get().n;
    out.userRow = db.prepare("SELECT id FROM user WHERE id = 'localauth:owner-1'").get() || null;

    // Replayed (already-consumed) context token is rejected.
    try { await auth.api.generatePasskeyRegistrationOptions({ query: { context: token }, headers: { origin: process.env.BETTER_AUTH_BASE_URL } }); out.replayRejected = false; }
    catch (e) { out.replayRejected = true; }

    // A bogus attestation fails verification and still creates no session.
    const token2 = store.mintContext({ ownerId: 'owner-1', baUserId, ownerName: 'admin@example.com' });
    const gen2 = await auth.api.generatePasskeyRegistrationOptions({ query: { context: token2 }, headers: { origin: process.env.BETTER_AUTH_BASE_URL }, returnHeaders: true });
    const setCookie = gen2.headers && (gen2.headers.get ? gen2.headers.get('set-cookie') : gen2.headers['set-cookie']);
    const cookiePair = String(Array.isArray(setCookie) ? setCookie[0] : setCookie).split(';', 1)[0];
    try {
      await auth.api.verifyPasskeyRegistration({ body: { id: 'bogus', response: {} }, headers: { origin: process.env.BETTER_AUTH_BASE_URL, cookie: cookiePair }, returnHeaders: true });
      out.bogusVerifyRejected = false;
    } catch (e) { out.bogusVerifyRejected = true; }
    out.sessionRowsAfterVerify = db.prepare('SELECT COUNT(*) n FROM session').get().n;

    console.log(JSON.stringify(out));
  `;
}

function baseEnv() {
  return {
    ...process.env,
    BETTER_AUTH_TELEMETRY: 'false',
    BETTER_AUTH_SECRET: '0123456789abcdef0123456789abcdef',
    BETTER_AUTH_BASE_URL: 'https://terrarium.example.com',
    AUTH_RP_ID: 'terrarium.example.com',
    AUTH_ALLOWED_ORIGINS: 'https://terrarium.example.com'
  };
}

function runCapturingStderr(notesDir) {
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', buildScript(notesDir)], { encoding: 'utf8', env: baseEnv() });
  return { result: JSON.parse(String(res.stdout).trim().split('\n').pop()), stderr: String(res.stderr || '') };
}

describe('A2-09.3a real adapter integration', () => {
  test('registration issues no session, consumes the context, backs the passkey FK, and rejects replay/bogus verify', () => {
    const notesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'passkey-integration-'));
    try {
      const { result: out, stderr } = runCapturingStderr(notesDir);
      expect(out.baUserId).toBe('localauth:owner-1');
      expect(out.idempotent).toBe(true);
      expect(out.hasChallenge).toBe(true);
      // The critical account-access invariant: registration creates NO Better Auth session.
      expect(out.sessionRowsAfterGenerate).toBe(0);
      expect(out.userRow).toEqual({ id: 'localauth:owner-1' });
      // Single-use context token: a replay is rejected.
      expect(out.replayRejected).toBe(true);
      // A bogus attestation cannot register and still issues no session.
      expect(out.bogusVerifyRejected).toBe(true);
      expect(out.sessionRowsAfterVerify).toBe(0);
      // Better Auth's internal logger is disabled: no raw stack/path/secret leaks on stderr.
      expect(stderr).not.toMatch(/at .*\.mjs:/);
      expect(stderr).not.toMatch(/node_modules/);
      expect(stderr).not.toMatch(/Failed to verify registration/i);
    } finally {
      fs.rmSync(notesDir, { recursive: true, force: true });
    }
  }, 15000);
});
