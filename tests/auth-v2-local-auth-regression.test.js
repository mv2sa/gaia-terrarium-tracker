'use strict';

// Regression test required by the A2-06 Auth v2 storage and migration slice. It boots the
// real server (server.js) in a plain Node subprocess with BOTH feature flags enabled and
// isolated temp directories, then proves that the existing Local Auth setup/status/login/logout
// endpoints remain authoritative while the Auth v2 readiness probe initializes a persistent
// auth database and stages legacy migration provenance.
//
// This is a standard Jest test: the parent process asserts on subprocess exit/output and on
// the HTTP responses from the live server. It does not require --experimental-vm-modules.

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const { createServer } = require('net');
const { contextEpoch } = require('../lib/occupancy-authority');

const SERVER_ROOT = path.resolve(__dirname, '..');
const STARTUP_TIMEOUT_MS = 30000;
const REQUEST_TIMEOUT_MS = 10000;

function makeTempRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'auth-v2-local-auth-regression-'));
  const dirs = {
    root,
    notesDir: path.join(root, 'notes'),
    demoNotesDir: path.join(root, 'demo-notes'),
    timelapseDir: path.join(root, 'timelapse'),
    publicDir: path.join(root, 'public')
    ,stateDir: path.join(root, 'evergreen-installation-state')
  };

  fs.mkdirSync(path.join(dirs.notesDir, 'primary'), { recursive: true });
  fs.mkdirSync(dirs.demoNotesDir, { recursive: true });
  fs.mkdirSync(dirs.timelapseDir, { recursive: true });
  fs.mkdirSync(dirs.publicDir, { recursive: true });
  fs.mkdirSync(dirs.stateDir, { mode: 0o700 });
  fs.writeFileSync(
    path.join(dirs.notesDir, 'terrariums.json'),
    JSON.stringify({
      default_terrarium: 'primary',
      terrariums: [
        { id: 'primary', name: 'Primary', species: 'Example species', theme: 'tropical', has_sensors: false, has_camera: false }
      ]
    }),
    'utf8'
  );
  const authority = { schema_version: 2, installation_timezone: 'UTC', residents: [], periods: [], primary_resident_id: null, provenance: { source: 'test' } };
  authority.context_epoch = contextEpoch(authority);
  fs.writeFileSync(path.join(dirs.notesDir, 'primary', 'enclosure_baseline.json'), JSON.stringify(authority));
  fs.writeFileSync(path.join(dirs.stateDir, 'app-data-format.json'), JSON.stringify({ schema_version: 1, app_data_format_version: 2, initialized_from: 'supervised_occupancy_schema_v2', initialized_at: '2026-08-19T00:00:00.000Z', migration_operation_id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', migration_plan_sha256: 'a'.repeat(64) }), { mode: 0o600 });

  return dirs;
}

function makeServerEnv(dirs, port) {
  return {
    AUTH_V2_ENABLED: '1',
    AUTH_V2_PASSKEY_REGISTRATION: '1',
    BETTER_AUTH_BASE_URL: `http://127.0.0.1:${port}`,
    BETTER_AUTH_SECRET: '0123456789abcdef0123456789abcdef',
    BETTER_AUTH_TELEMETRY: 'false',
    LOCAL_AUTH_ENABLED: '1',
    LOCAL_AUTH_COOKIE_SECURE: '0',
    LOCAL_AUTH_STYLEGUIDE_BYPASS: '0',
    NOTES_DIR: dirs.notesDir,
    DEMO_NOTES_DIR: dirs.demoNotesDir,
    TIMELAPSE_DIR: dirs.timelapseDir,
    PUBLIC_DIR: dirs.publicDir,
    EVERGREEN_INSTALLATION_STATE_DIR: dirs.stateDir,
    PI_API_URL: 'http://127.0.0.1:1',
    PORT: String(port),
    TZ: 'UTC',
    // Keep scheduler side effects out of this isolated subprocess, matching the previous
    // in-process test's environment.
    JEST_WORKER_ID: '1'
    ,EVERGREEN_CUTOVER: '1'
  };
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
    server.on('error', reject);
  });
}

function cleanDirs(dirs) {
  if (dirs && dirs.root) {
    try {
      fs.rmSync(dirs.root, { recursive: true, force: true });
    } catch (_err) {
      // ignore cleanup errors
    }
  }
}

function isListenerCollision(err) {
  if (!err) return false;
  if (err.code === 'EADDRINUSE') return true;
  const message = typeof err.message === 'string' ? err.message : '';
  const stderr = typeof err.stderr === 'string' ? err.stderr : '';
  const stdout = typeof err.stdout === 'string' ? err.stdout : '';
  return message.includes('EADDRINUSE') || stderr.includes('EADDRINUSE') || stdout.includes('EADDRINUSE');
}

async function startServerWithRetry(maxAttempts = 5, {
  starter = startServer,
  portGetter = getFreePort,
  sleep = (ms) => new Promise(r => setTimeout(r, ms))
} = {}) {
  let lastErr;
  let currentDirs = null;

  try {
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (currentDirs) {
        cleanDirs(currentDirs);
        currentDirs = null;
      }
      currentDirs = makeTempRoot();

      let port;
      try {
        port = await portGetter();
      } catch (portErr) {
        cleanDirs(currentDirs);
        currentDirs = null;
        throw portErr;
      }

      try {
        const server = await starter(port, currentDirs);
        const result = { port, server, dirs: currentDirs };
        currentDirs = null; // Helper relinquishes ownership upon successful handoff
        return result;
      } catch (err) {
        lastErr = err;
        cleanDirs(currentDirs);
        currentDirs = null;

        if (attempt === maxAttempts || !isListenerCollision(err)) {
          throw err;
        }
        await sleep(100 * attempt);
      }
    }
    throw lastErr;
  } finally {
    if (currentDirs) {
      cleanDirs(currentDirs);
      currentDirs = null;
    }
  }
}

function startServer(port, dirs) {
  return new Promise((resolve, reject) => {
    const env = {
      ...process.env,
      ...makeServerEnv(dirs, port)
    };

    let stdout = '';
    let stderr = '';
    let resolved = false;

    const child = spawn(process.execPath, ['server.js'], {
      cwd: SERVER_ROOT,
      env,
      stdio: ['ignore', 'pipe', 'pipe']
    });

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');

    const startupTimer = setTimeout(() => {
      child.kill('SIGTERM');
      reject(new Error(`Server did not start within ${STARTUP_TIMEOUT_MS}ms. stderr: ${stderr}`));
    }, STARTUP_TIMEOUT_MS);

    function onListen() {
      if (resolved) return;
      resolved = true;
      clearTimeout(startupTimer);
      resolve({ child, stdout: () => stdout, stderr: () => stderr });
    }

    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      if (/listening on port \d+/.test(stdout)) {
        onListen();
      }
    });

    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });

    child.on('error', (err) => {
      clearTimeout(startupTimer);
      reject(err);
    });

    child.on('exit', (code, signal) => {
      if (!resolved) {
        clearTimeout(startupTimer);
        const err = new Error(
          `Server exited before listening (code=${code}, signal=${signal}). stdout: ${stdout}\nstderr: ${stderr}`
        );
        err.exitCode = code;
        err.signal = signal;
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
      }
    });
  });
}

function stopServer(child) {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.killed) {
      resolve({ code: child.exitCode, signal: child.signalCode });
      return;
    }
    // close follows exit and stdout/stderr closure, so the shutdown log is complete.
    child.once('close', (code, signal) => resolve({ code, signal }));
    child.kill('SIGTERM');
  });
}

function request(port, method, path, { body, cookie } = {}) {
  return new Promise((resolve, reject) => {
    const headers = { 'Content-Type': 'application/json' };
    if (cookie) headers.Cookie = cookie;

    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path,
      method,
      headers,
      timeout: REQUEST_TIMEOUT_MS
    }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        let parsed = null;
        try {
          parsed = data ? JSON.parse(data) : null;
        } catch (_err) {
          parsed = data;
        }
        resolve({ status: res.statusCode, headers: res.headers, body: parsed });
      });
    });

    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy();
      reject(new Error(`${method} ${path} timed out`));
    });

    if (body !== undefined) req.write(JSON.stringify(body));
    req.end();
  });
}

function findDb(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const nested = findDb(full);
      if (nested) return nested;
    } else if (/\.(?:db|sqlite|sqlite3)$/i.test(entry.name)) {
      return full;
    }
  }
  return null;
}

describe('Auth v2 + Local Auth regression', () => {
  let dirs;
  let server;
  let port;
  let startup;

  // Real server startup, the business flow, and real shutdown/persistence verification run in
  // separate hook/test phases, each with its own explicit 30s cold-server budget.
  // startServerWithRetry keeps its own partial-setup cleanup contract.
  //
  // Each startup invocation owns a closure-local token. If the hook times out and afterEach has
  // already run, a late-resolving startup must not publish a live child/temp dir to the describe
  // variables (nothing would ever clean it up), so it cleans up what it started and returns.
  beforeEach(async () => {
    dirs = undefined;
    server = undefined;
    port = undefined;
    const run = { cancelled: false };
    startup = run;
    const started = await startServerWithRetry();
    if (run.cancelled) {
      try {
        started.server.child.kill('SIGKILL');
      } catch (_err) {
        // Already exited.
      }
      fs.rmSync(started.dirs.root, { recursive: true, force: true });
      return;
    }
    ({ port, server, dirs } = started);
  }, 30000);

  afterEach(async () => {
    if (startup) startup.cancelled = true;
    startup = undefined;
    const current = server;
    const currentDirs = dirs;
    server = undefined;
    dirs = undefined;
    try {
      if (current) {
        const { child, stdout, stderr } = current;
        const authDbPath = path.join(currentDirs.notesDir, 'auth', 'auth.db');
        const localStatePath = path.join(currentDirs.notesDir, 'auth', 'local-auth.json');
        const stagingPath = path.join(currentDirs.notesDir, 'auth', 'legacy-import-staging.json');
        const localState = fs.existsSync(localStatePath) ? fs.readFileSync(localStatePath) : null;
        const migrationState = fs.existsSync(stagingPath) ? fs.readFileSync(stagingPath) : null;

        // Shut the real server down and assert clean process exit.
        const { code, signal } = await stopServer(child);
        expect({ code, signal }).toEqual({ code: 0, signal: null });
        expect(stdout()).toMatch(/^\[runtime\] shutdown drained$/m);
        expect(stdout()).not.toMatch(/\[runtime\] shutdown (?:failed|timed_out)/);
        // Files captured before shutdown (present whenever the body got that far) must persist byte-exact.
        if (localState) expect(fs.readFileSync(localStatePath)).toEqual(localState);
        if (migrationState) expect(fs.readFileSync(stagingPath)).toEqual(migrationState);
        if (migrationState) expect(fs.statSync(authDbPath).isFile()).toBe(true);
        expect(stderr()).not.toMatch(/AUTH_V2_UNAVAILABLE/);
      }
    } finally {
      if (current) {
        try {
          current.child.kill('SIGKILL');
        } catch (_err) {
          // Already exited.
        }
      }
      if (currentDirs) {
        fs.rmSync(currentDirs.root, { recursive: true, force: true });
      }
    }
  }, 30000);

  test('AUTH_V2_ENABLED=1 with LOCAL_AUTH_ENABLED=1 keeps Local Auth authoritative and v2 probe alive', async () => {
    const { stdout, stderr } = server;

    // The real server process started and announced its listener.
    expect(stdout()).toMatch(/Gaia Terrarium Tracker Backend listening on port \d+/);
    // No unexpected startup errors are emitted on stderr.
    expect(stderr()).not.toMatch(/AUTH_V2_UNAVAILABLE/);

    // Local Auth status remains the authoritative source of auth state.
    const status = await request(port, 'GET', '/api/auth/status');
    expect(status.status).toBe(200);
    expect(status.body).toMatchObject({ enabled: true, configured: false, authenticated: false });
    expect(fs.existsSync(path.join(dirs.notesDir, 'setup-token.txt'))).toBe(true);

    // The full setup flow still works end-to-end.
    const setupToken = fs.readFileSync(path.join(dirs.notesDir, 'setup-token.txt'), 'utf8').trim();
    const setup = await request(port, 'POST', '/api/auth/setup', {
      body: {
        setupToken,
        username: 'Admin',
        email: 'admin@example.com',
        password: 'long-enough-password',
        confirmPassword: 'long-enough-password'
      }
    });
    expect(setup.status).toBe(200);
    expect(setup.body).toMatchObject({
      configured: true,
      user: { username: 'admin', email: 'admin@example.com', role: 'owner' }
    });
    const cookie = setup.headers['set-cookie'][0];
    expect(cookie).toContain('tt_session=');

    const authedStatus = await request(port, 'GET', '/api/auth/status', { cookie });
    expect(authedStatus.status).toBe(200);
    expect(authedStatus.body).toMatchObject({ configured: true, authenticated: true, user: { username: 'admin' } });

    // The login endpoint remains available and authoritative.
    const logout = await request(port, 'POST', '/api/auth/logout', { cookie });
    expect(logout.status).toBe(200);

    const login = await request(port, 'POST', '/api/auth/login', {
      body: { email: 'admin@example.com', password: 'long-enough-password' }
    });
    expect(login.status).toBe(200);
    expect(login.headers['set-cookie'][0]).toContain('tt_session=');
    const freshCookie = login.headers['set-cookie'][0];

    // Auth v2 readiness probe initializes the persistent auth database on first probe, but
    // legacy migration staging is blocked so the probe fails closed with a sanitized 503.
    const authDbPath = path.join(dirs.notesDir, 'auth', 'auth.db');
    expect(fs.existsSync(authDbPath)).toBe(false);
    const probe = await request(port, 'GET', '/api/auth-v2/ok');
    expect(probe.status).toBe(503);
    expect(probe.body).toEqual({ error: 'Auth v2 unavailable', code: 'AUTH_V2_LEGACY_MIGRATION_BLOCKED' });
    expect(probe.headers['cache-control']).toBe('no-store');

    // A2-09.3a route matrix: with BOTH flags enabled, NO Better Auth handler is mounted, so the
    // session-issuing passkey authentication/management routes never reach Better Auth — each
    // (tested with its real HTTP method) is blocked by the authorization gate (403) with no
    // handler behind it. A mounted handler would instead return a Better Auth 200/400 and could
    // mint/verify a session. Local Auth account access is therefore unaffected by the passkey work.
    const rawRoutes = [
      ['GET', '/api/auth-v2/passkey/generate-authenticate-options'],
      ['POST', '/api/auth-v2/passkey/verify-authentication'],
      ['GET', '/api/auth-v2/passkey/list-user-passkeys'],
      ['POST', '/api/auth-v2/passkey/delete-passkey'],
      ['POST', '/api/auth-v2/passkey/update-passkey']
    ];
    for (const [method, rawPath] of rawRoutes) {
      const raw = await request(port, method, rawPath, { cookie: freshCookie });
      expect(raw.status).toBe(403);
    }
    // The Owner-gated registration proxy IS registered (flag on), but never mounts a raw handler;
    // a request without an allow-listed Origin is refused before any Better Auth call.
    const optionsProbe = await request(port, 'POST', '/api/auth-v2/passkey/registration/options', { cookie: freshCookie, body: {} });
    expect(optionsProbe.status).toBe(403);
    expect(optionsProbe.body.code).toBe('PASSKEY_ORIGIN_REJECTED');

    expect(fs.existsSync(authDbPath)).toBe(true);
    const dbStat = fs.lstatSync(authDbPath);
    expect(dbStat.isFile()).toBe(true);
    expect(dbStat.isSymbolicLink()).toBe(false);
    expect((dbStat.mode & 0o777)).toBe(0o600);

    // Local Auth state remains authoritative; legacy migration provenance is staged but
    // migration is explicitly blocked rather than inventing private Better Auth table writes.
    const stagingPath = path.join(dirs.notesDir, 'auth', 'legacy-import-staging.json');
    expect(fs.existsSync(stagingPath)).toBe(true);
    const staging = JSON.parse(fs.readFileSync(stagingPath, 'utf8'));
    expect(staging.format).toBe('terrarium-tracker-auth-v2-legacy-staging');
    expect(staging.users).toHaveLength(1);
    expect(staging.users[0]).toMatchObject({ username: 'admin', migrated: false });
    expect(staging.migration.status).toBe('AUTH_V2_LEGACY_MIGRATION_BLOCKED');

    // A blocked staged migration stays blocked: the probe must remain 503 until a future
    // supported migration completes. There is no unsafe 503 -> 200 transition.
    const retry = await request(port, 'GET', '/api/auth-v2/ok');
    expect(retry.status).toBe(503);
    expect(retry.body).toEqual({ error: 'Auth v2 unavailable', code: 'AUTH_V2_LEGACY_MIGRATION_BLOCKED' });
    expect(retry.headers['cache-control']).toBe('no-store');

    // Local Auth state is persisted with the owner account; shutdown and byte-exact
    // persistence are verified in afterEach through the same stopServer path.
    const localStatePath = path.join(dirs.notesDir, 'auth', 'local-auth.json');
    const localState = fs.readFileSync(localStatePath);
    expect(JSON.parse(localState).users).toEqual([expect.objectContaining({ username: 'admin', role: 'owner' })]);
  }, 30000);
});

describe('startServerWithRetry listener collision classification and lifecycle', () => {
  test('isListenerCollision identifies listener collisions and rejects non-collision failures', () => {
    // Positively identified listener collisions (EADDRINUSE in code, message, or output)
    expect(isListenerCollision(new Error('listen EADDRINUSE: address already in use 127.0.0.1:3000'))).toBe(true);
    expect(isListenerCollision({ code: 'EADDRINUSE', message: 'bind failed' })).toBe(true);
    expect(isListenerCollision(new Error('Server exited before listening (code=1, signal=null). stdout: \nstderr: Error: listen EADDRINUSE 0.0.0.0:4000'))).toBe(true);
    expect(isListenerCollision({ message: 'failed', stderr: "node:events:496 throw er; // Unhandled 'error' event\nError: listen EADDRINUSE: address already in use :::8080" })).toBe(true);
    expect(isListenerCollision({ message: 'failed', stdout: 'EADDRINUSE detected' })).toBe(true);

    // Non-port startup crashes must NOT be classified as collisions
    expect(isListenerCollision(new Error('Server exited before listening (code=1, signal=null). stdout: \nstderr: SyntaxError: Unexpected token'))).toBe(false);
    expect(isListenerCollision(new Error('Server exited before listening (code=1, signal=null). stdout: \nstderr: Error: Cannot find module'))).toBe(false);
    expect(isListenerCollision(new Error('Server did not start within 30000ms. stderr: startup hanging'))).toBe(false);
    expect(isListenerCollision(new Error('startup-failure'))).toBe(false);
    expect(isListenerCollision(null)).toBe(false);
    expect(isListenerCollision(undefined)).toBe(false);
  });

  test('retries on positively identified listener collision (EADDRINUSE) and cleans attempt dirs', async () => {
    let callCount = 0;
    const attemptedDirs = [];
    const collisionError = new Error(
      'Server exited before listening (code=1, signal=null). stdout: \nstderr: Error: listen EADDRINUSE: address already in use 127.0.0.1:54321'
    );

    const starter = jest.fn(async (_port, dirs) => {
      callCount++;
      attemptedDirs.push(dirs.root);
      if (callCount === 1) {
        throw collisionError;
      }
      return { child: { kill: jest.fn() } };
    });

    const sleep = jest.fn(() => Promise.resolve());
    const result = await startServerWithRetry(3, { starter, sleep });

    expect(callCount).toBe(2);
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(sleep).toHaveBeenCalledWith(100);

    // The first attempt's directory was cleaned up during retry
    expect(fs.existsSync(attemptedDirs[0])).toBe(false);

    // The successful attempt's directory was handed off and exists
    expect(fs.existsSync(result.dirs.root)).toBe(true);
    expect(result.dirs.root).toBe(attemptedDirs[1]);

    // Clean up the handed-off directory
    fs.rmSync(result.dirs.root, { recursive: true, force: true });
    expect(fs.existsSync(result.dirs.root)).toBe(false);
  });

  test('does not retry non-port startup crashes, immediately propagates, and cleans up allocated dir', async () => {
    let callCount = 0;
    let allocatedDir = null;
    const crashError = new Error(
      'Server exited before listening (code=1, signal=null). stdout: \nstderr: /server.js:10\nthrow new Error("unrelated crash");'
    );

    const starter = jest.fn(async (_port, dirs) => {
      callCount++;
      allocatedDir = dirs.root;
      throw crashError;
    });

    const sleep = jest.fn(() => Promise.resolve());
    await expect(startServerWithRetry(3, { starter, sleep })).rejects.toThrow(crashError);

    // Propagated immediately without retry
    expect(callCount).toBe(1);
    expect(sleep).not.toHaveBeenCalled();

    // Directory cleaned up immediately on failure path
    expect(allocatedDir).not.toBeNull();
    expect(fs.existsSync(allocatedDir)).toBe(false);
  });

  test('terminal failure on exhausted retries propagates error and leaves no leaked dir', async () => {
    let callCount = 0;
    const attemptedDirs = [];
    const collisionError = new Error('Server exited before listening. stderr: EADDRINUSE');

    const starter = jest.fn(async (_port, dirs) => {
      callCount++;
      attemptedDirs.push(dirs.root);
      throw collisionError;
    });

    const sleep = jest.fn(() => Promise.resolve());
    await expect(startServerWithRetry(2, { starter, sleep })).rejects.toThrow(collisionError);

    expect(callCount).toBe(2);
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(attemptedDirs).toHaveLength(2);
    for (const dir of attemptedDirs) {
      expect(fs.existsSync(dir)).toBe(false);
    }
  });

  test('failure during getFreePort cleans up allocated dir and propagates immediately', async () => {
    const portError = new Error('Failed to acquire port');
    const portGetter = jest.fn(async () => {
      throw portError;
    });
    const starter = jest.fn();

    const beforeDirs = fs.readdirSync(os.tmpdir()).filter(d => d.startsWith('auth-v2-local-auth-regression-'));
    await expect(startServerWithRetry(2, { portGetter, starter })).rejects.toThrow(portError);
    const afterDirs = fs.readdirSync(os.tmpdir()).filter(d => d.startsWith('auth-v2-local-auth-regression-'));

    expect(starter).not.toHaveBeenCalled();
    expect(afterDirs).toEqual(beforeDirs);
  });
});
