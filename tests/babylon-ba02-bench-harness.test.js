'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const { execFileSync, spawnSync } = require('node:child_process');

const { runCli, parseCliArgs } = require('../tools/babylon/ba02-bench-harness/cli');
const { runBenchQualification } = require('../tools/babylon/ba02-bench-harness/runner');
const { defaultHttpRequest } = require('../tools/babylon/ba02-bench-harness/transport');

const CANARY_HOST = '192.168.213.77';
const CANARY_WRONG_HOST = '192.168.213.88';
const CANARY_PASSWORD = 'Canary-Shelly-Pass-9876!';
const CANARY_DEVICE_ID = 'shellyplugusg4-aabbccddeeff';
const CANARY_MAC = 'AA:BB:CC:DD:EE:FF';
const CANARY_SERIAL = 'SN-BA02-CANARY-7741';

const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');

function parseDigestHeader(header) {
  if (typeof header !== 'string' || !/^Digest\s+/i.test(header)) return null;
  const fields = {};
  const text = header.replace(/^Digest\s+/i, '');
  for (const match of text.matchAll(/([a-z]+)\s*=\s*(?:"([^"]*)"|([^,\s]+))/gi)) {
    fields[match[1].toLowerCase()] = match[2] ?? match[3];
  }
  return fields;
}

function formatLocalHhMm(ms, timezone) {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23'
  }).format(new Date(ms));
}

function createLoopbackMockShellyServer(config = {}) {
  const state = {
    deviceId: config.deviceId ?? CANARY_DEVICE_ID,
    mac: config.mac ?? CANARY_MAC,
    serial: config.serial ?? CANARY_SERIAL,
    model: config.model ?? 'S4PL-00116US',
    gen: config.gen ?? 4,
    ver: config.ver ?? '1.5.0',
    fwId: config.fwId ?? '20261201-120000/1.5.0-g1234abc',
    authEn: config.authEn ?? true,
    password: config.password ?? CANARY_PASSWORD,
    initialState: config.initialState ?? 'off',
    autoOn: config.autoOn ?? false,
    autoOff: config.autoOff ?? false,
    timezone: config.timezone ?? 'America/New_York',
    output: config.output ?? false,
    source: 'init',
    apower: config.apower ?? 0.4,
    aenergyTotal: config.aenergyTotal ?? 12.345,
    voltage: config.voltage ?? 120.4,
    current: config.current ?? 0.005,
    pf: config.pf ?? 0.96,
    freq: config.freq ?? 60.0,
    internalTempC: config.internalTempC ?? 31.2,
    errors: [...(config.errors || [])],
    timerDuration: null,
    timerStartedAt: null,
    timerType: null,
    clockSynced: true,
    online: true,
    nonce: 'bench-nonce-0001',
    rev: 1,
    nextJobId: 1,
    jobs: structuredClone(config.initialJobs || [
      { id: 900, enable: false, timespec: '0 0 3 * * *', calls: [{ method: 'Switch.Set', params: { id: 0, on: false } }] }
    ]),
    requests: []
  };

  let currentNowMs = config.initialNowMs ?? Date.parse('2026-06-18T14:00:00Z');
  const getNowMs = () => currentNowMs;

  function applyTimerExpiry() {
    if (state.timerStartedAt != null && state.timerDuration != null) {
      const endMs = (state.timerStartedAt + state.timerDuration) * 1000;
      if (currentNowMs >= endMs) {
        state.output = !state.output;
        state.timerDuration = null;
        state.timerStartedAt = null;
        state.timerType = null;
        state.source = 'timer';
        state.apower = state.output ? 9.5 : 0.4;
      }
    }
  }

  function verifyAuth(authHeader) {
    const fields = parseDigestHeader(authHeader);
    if (!fields) return false;
    if (fields.username !== 'admin' || fields.realm !== state.deviceId || fields.nonce !== state.nonce ||
        fields.uri !== '/rpc' || fields.qop !== 'auth' || (fields.algorithm || '').toUpperCase() !== 'SHA-256') {
      return false;
    }
    const ha1 = sha256(`admin:${state.deviceId}:${state.password}`);
    const ha2 = sha256('POST:/rpc');
    const expected = sha256(`${ha1}:${fields.nonce}:${fields.nc}:${fields.cnonce}:auth:${ha2}`);
    return fields.response === expected;
  }

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      if (!state.online) {
        req.socket.destroy();
        return;
      }
      applyTimerExpiry();
      const rawBody = Buffer.concat(chunks).toString('utf8');
      let frame;
      try {
        frame = JSON.parse(rawBody);
      } catch (_) {
        res.writeHead(400);
        res.end('bad json');
        return;
      }
      state.requests.push({ method: frame.method, params: frame.params, authenticated: Boolean(req.headers.authorization) });

      if (frame.method === 'Shelly.GetDeviceInfo') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          id: frame.id,
          src: state.deviceId,
          result: {
            id: state.deviceId,
            mac: state.mac,
            sn: state.serial,
            model: state.model,
            gen: state.gen,
            ver: state.ver,
            fw_id: state.fwId,
            auth_en: state.authEn,
            auth_domain: state.deviceId
          }
        }));
        return;
      }

      if (!req.headers.authorization || !verifyAuth(req.headers.authorization)) {
        res.writeHead(401, {
          'www-authenticate': `Digest qop="auth", realm="${state.deviceId}", nonce="${state.nonce}", algorithm=SHA-256`
        });
        res.end('');
        return;
      }

      let result = null;
      switch (frame.method) {
        case 'Switch.GetStatus':
          result = {
            id: 0,
            output: state.output,
            source: state.source,
            apower: state.apower,
            voltage: state.voltage,
            current: state.current,
            pf: state.pf,
            freq: state.freq,
            aenergy: { total: state.aenergyTotal },
            temperature: { tC: state.internalTempC, tF: Math.round((state.internalTempC * 9 / 5 + 32) * 10) / 10 },
            ...(state.errors.length ? { errors: [...state.errors] } : {}),
            ...(state.timerDuration != null ? {
              timer_duration: state.timerDuration,
              timer_started_at: state.timerStartedAt,
              timer_type: state.timerType
            } : {})
          };
          break;
        case 'Switch.GetConfig':
          result = { id: 0, initial_state: state.initialState, auto_on: state.autoOn, auto_off: state.autoOff };
          break;
        case 'Sys.GetConfig':
          result = { location: { tz: state.timezone } };
          break;
        case 'Sys.GetStatus':
          result = state.clockSynced
            ? { time: formatLocalHhMm(currentNowMs, state.timezone), unixtime: Math.floor(currentNowMs / 1000) }
            : { time: null, unixtime: null };
          break;
        case 'Schedule.List':
          result = { jobs: structuredClone(state.jobs), rev: state.rev };
          break;
        case 'Schedule.Create': {
          const id = state.nextJobId++;
          state.jobs.push({ id, ...structuredClone(frame.params) });
          state.rev += 1;
          result = { id, rev: state.rev };
          break;
        }
        case 'Schedule.Update': {
          const target = state.jobs.find(j => j.id === frame.params.id);
          if (!target) {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ id: frame.id, src: state.deviceId, error: { code: -105, message: 'not found' } }));
            return;
          }
          target.enable = frame.params.enable;
          state.rev += 1;
          result = { rev: state.rev };
          break;
        }
        case 'Schedule.Delete':
          state.jobs = state.jobs.filter(j => j.id !== frame.params.id);
          state.rev += 1;
          result = { rev: state.rev };
          break;
        case 'Switch.Set': {
          const wasOn = state.output;
          state.output = frame.params.on;
          state.source = 'http';
          state.apower = state.output ? 9.5 : 0.4;
          if (frame.params.toggle_after != null) {
            state.timerDuration = frame.params.toggle_after;
            state.timerStartedAt = Math.floor(currentNowMs / 1000);
            state.timerType = 'toggle_after';
          } else {
            state.timerDuration = null;
            state.timerStartedAt = null;
            state.timerType = null;
          }
          result = { was_on: wasOn };
          break;
        }
        default:
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ id: frame.id, src: state.deviceId, error: { code: 404, message: 'unknown method' } }));
          return;
      }

      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: frame.id, src: state.deviceId, result }));
    });
  });

  return {
    state,
    getNowMs,
    advanceMs(deltaMs) {
      currentNowMs += deltaMs;
      applyTimerExpiry();
    },
    simulateColdBoot() {
      state.output = state.initialState === 'on';
      state.timerDuration = null;
      state.timerStartedAt = null;
      state.timerType = null;
      state.source = 'init';
      state.clockSynced = false;
      state.apower = state.output ? 9.5 : 0.4;
    },
    restoreClock() {
      state.clockSynced = true;
    },
    pressPhysicalButtonOff() {
      state.output = false;
      state.timerDuration = null;
      state.timerStartedAt = null;
      state.timerType = null;
      state.source = 'button';
      state.apower = 0.4;
    },
    setOnline(online) {
      state.online = online;
    },
    start() {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
          server.off('error', reject);
          resolve(server.address().port);
        });
      });
    },
    stop() {
      return new Promise(resolve => server.close(() => resolve()));
    }
  };
}

function createLoopbackRequestRouter(portByHost) {
  return function loopbackHttpRequest({ address, body, headers, timeoutMs, maxBytes }) {
    const port = portByHost[address];
    if (!port) {
      return Promise.reject(new Error('unmapped-test-host'));
    }
    return new Promise((resolve, reject) => {
      const req = http.request({
        hostname: '127.0.0.1',
        port,
        path: '/rpc',
        method: 'POST',
        timeout: timeoutMs,
        headers: {
          ...headers,
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body)
        },
        agent: false
      }, res => {
        let size = 0;
        const chunks = [];
        res.on('data', chunk => {
          size += chunk.length;
          if (size > maxBytes) req.destroy(new Error('limit'));
          else chunks.push(chunk);
        });
        res.on('end', () => resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8')
        }));
        res.on('error', reject);
      });
      req.on('timeout', () => req.destroy(new Error('deadline')));
      req.on('error', reject);
      req.end(body);
    });
  };
}

function captureStreams() {
  let out = '';
  let err = '';
  return {
    stdout: { write: chunk => { out += String(chunk); } },
    stderr: { write: chunk => { err += String(chunk); } },
    getStdout: () => out,
    getStderr: () => err
  };
}

describe('BA-02 bench qualification CLI guards and dry-run defaults', () => {
  test('defaults to dry-run plan without contacting any plug and supports --help', async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ba02-dryrun-'));
    const outDir = path.join(tempRoot, 'reports');
    const requestSpy = jest.fn();
    const streams = captureStreams();
    try {
      const res = await runCli(['--output-dir', outDir, '--regional-listing', 'UL 120V 15A label inspected'], {
        stdout: streams.stdout,
        stderr: streams.stderr,
        request: requestSpy
      });
      expect(res.exitCode).toBe(0);
      expect(res.report.mode).toBe('dry-run');
      expect(res.report.verdict).toBe('dry-run');
      expect(res.report.checks).toHaveLength(9);
      expect(res.report.checks.every(c => c.status === 'planned')).toBe(true);
      expect(res.report.safetyChecklist.length).toBeGreaterThanOrEqual(5);
      expect(requestSpy).not.toHaveBeenCalled();
      expect(fs.statSync(outDir).mode & 0o777).toBe(0o700);
      expect(fs.statSync(res.files.jsonPath).mode & 0o777).toBe(0o600);
      expect(fs.statSync(res.files.markdownPath).mode & 0o777).toBe(0o600);
      expect(streams.getStdout()).toContain('verdict: DRY-RUN');
      expect(streams.getStdout()).toContain('Pre-bench safety checklist:');
      expect(streams.getStdout()).toContain('WAN traffic blocked');

      const helpStreams = captureStreams();
      const helpRes = await runCli(['--help'], { stdout: helpStreams.stdout, stderr: helpStreams.stderr });
      expect(helpRes.exitCode).toBe(0);
      expect(helpStreams.getStdout()).toContain('SHELLY_BENCH_PASSWORD');
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  }, 15000);

  test('spawns real cli.js subprocess cleanly in default dry-run mode and refuses CLI password flags at process boundary', () => {
    const cliPath = path.resolve(__dirname, '../tools/babylon/ba02-bench-harness/cli.js');
    const stdout = execFileSync(process.execPath, [cliPath, '--json'], { encoding: 'utf8' });
    const parsed = JSON.parse(stdout);
    expect(parsed.mode).toBe('dry-run');
    expect(parsed.verdict).toBe('dry-run');
    expect(parsed.checks).toHaveLength(9);
    expect(parsed.holds.isolatedTestBulbOnly).toBe(true);
    expect(parsed.holds.enclosureEquipmentPermitted).toBe(false);

    const refused = spawnSync(process.execPath, [cliPath, '--password', CANARY_PASSWORD], { encoding: 'utf8' });
    expect(refused.status).toBe(2);
    expect(refused.stderr).toContain('must not be passed as a CLI flag');
    expect(refused.stderr).not.toContain(CANARY_PASSWORD);
    expect(refused.stdout).not.toContain(CANARY_PASSWORD);
  }, 15000);

  test('defaultHttpRequest refuses non-RFC1918 addresses directly as defense-in-depth', async () => {
    for (const addr of ['127.0.0.1', '8.8.8.8', '169.254.1.1', '100.64.0.1']) {
      await expect(defaultHttpRequest({
        address: addr,
        body: '{}',
        headers: {},
        timeoutMs: 1000,
        maxBytes: 1024
      })).rejects.toMatchObject({ code: 'address' });
    }
  });

  test.each([
    [['--password', CANARY_PASSWORD]],
    [[`--password=${CANARY_PASSWORD}`]],
    [['-p', CANARY_PASSWORD]],
    [[`-p${CANARY_PASSWORD}`]],
    [['--regional-listing', `-p${CANARY_PASSWORD}`]],
    [[`--pass=${CANARY_PASSWORD}`]],
    [['--secret', CANARY_PASSWORD]],
    [['--shelly-password', CANARY_PASSWORD]],
    [['--token', CANARY_PASSWORD]]
  ])('refuses CLI password flag %j without echoing password value', async argv => {
    const requestSpy = jest.fn();
    const streams = captureStreams();
    const res = await runCli(argv, {
      stdout: streams.stdout,
      stderr: streams.stderr,
      request: requestSpy
    });
    expect(res.exitCode).toBe(2);
    expect(requestSpy).not.toHaveBeenCalled();
    expect(streams.getStderr()).toContain('must not be passed as a CLI flag');
    expect(streams.getStderr()).not.toContain(CANARY_PASSWORD);
    expect(streams.getStdout()).not.toContain(CANARY_PASSWORD);
  });

  test('refuses --apply without --confirm-isolated-test-bulb, contradictory flags, or non-RFC1918 hosts', async () => {
    const requestSpy = jest.fn();
    const cases = [
      ['--apply', '--host', CANARY_HOST],
      ['--apply=false', '--confirm-isolated-test-bulb=false', '--host', CANARY_HOST],
      ['--apply', '--confirm-isolated-test-bulb=false', '--host', CANARY_HOST],
      ['--apply', '--dry-run', '--confirm-isolated-test-bulb', '--host', CANARY_HOST],
      ['--apply', '--confirm-isolated-test-bulb', '--host', '127.0.0.1'],
      ['--apply', '--confirm-isolated-test-bulb', '--host', '8.8.8.8'],
      ['--apply', '--confirm-isolated-test-bulb', '--host', '169.254.1.1'],
      ['--apply', '--confirm-isolated-test-bulb', '--host', '100.64.0.1'],
      ['--apply', '--confirm-isolated-test-bulb', '--host', 'http://192.168.1.5'],
      ['--apply', '--confirm-isolated-test-bulb', '--host', 'shelly.local']
    ];
    for (const argv of cases) {
      const streams = captureStreams();
      const res = await runCli(argv, {
        env: { SHELLY_BENCH_PASSWORD: CANARY_PASSWORD },
        stdout: streams.stdout,
        stderr: streams.stderr,
        request: requestSpy
      });
      expect(res.exitCode).toBe(2);
      expect(streams.getStderr()).not.toContain(CANARY_PASSWORD);
    }
    expect(requestSpy).not.toHaveBeenCalled();
    expect(() => parseCliArgs([`--unknown-typo-${CANARY_PASSWORD}`])).toThrow(/Unknown CLI option/);
    expect(() => parseCliArgs([`--unknown-typo-${CANARY_PASSWORD}`])).not.toThrow(CANARY_PASSWORD);
    expect(() => parseCliArgs(['unexpected-positional'])).toThrow(/Unexpected positional/);
  });

  test('refuses --apply when no password env var or stdin is supplied in non-TTY mode', async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ba02-nopw-'));
    const outDir = path.join(tempRoot, 'out');
    const streams = captureStreams();
    const requestSpy = jest.fn();
    try {
      const res = await runCli([
        '--apply', '--confirm-isolated-test-bulb', '--host', CANARY_HOST, '--output-dir', outDir
      ], {
        env: {},
        stdin: Object.assign(new PassThrough(), { isTTY: false }),
        stdout: streams.stdout,
        stderr: streams.stderr,
        request: requestSpy
      });
      expect(res.exitCode).toBe(2);
      expect(streams.getStderr()).toContain('Password required');
      expect(requestSpy).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  test('refuses --apply --password-stdin without a controlling TTY unless --skip-manual-checkpoints is passed', async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ba02-notty-'));
    const outDir = path.join(tempRoot, 'out');
    const streams = captureStreams();
    const requestSpy = jest.fn();
    const stdinStream = Object.assign(new PassThrough(), { isTTY: false });
    stdinStream.end(`${CANARY_PASSWORD}\n`);
    try {
      const res = await runCli([
        '--apply', '--confirm-isolated-test-bulb', '--host', CANARY_HOST, '--output-dir', outDir, '--password-stdin'
      ], {
        env: {},
        stdin: stdinStream,
        stdout: streams.stdout,
        stderr: streams.stderr,
        openTtyInput: () => null,
        request: requestSpy
      });
      expect(res.exitCode).toBe(2);
      expect(streams.getStderr()).toContain('controlling TTY');
      expect(streams.getStderr()).not.toContain(CANARY_PASSWORD);
      expect(requestSpy).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});

describe('BA-02 full 9-check qualification suite over real loopback mock Shelly Gen4 HTTP servers', () => {
  test('passes all 9 qualification checks, preserves foreign jobs, writes 0700/0600 reports, and leaks zero canaries', async () => {
    const primary = createLoopbackMockShellyServer();
    const wrongDevice = createLoopbackMockShellyServer({
      deviceId: 'shellyplugs-112233445566',
      mac: '11:22:33:44:55:66',
      serial: 'SN-WRONG-9999',
      model: 'S3PL-00112EU',
      gen: 3
    });
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ba02-happy-'));
    const outDir = path.join(tempRoot, 'evidence');
    const scratchParent = path.join(tempRoot, 'scratch');
    fs.mkdirSync(scratchParent, { mode: 0o700 });

    const primaryPort = await primary.start();
    const wrongPort = await wrongDevice.start();
    const request = createLoopbackRequestRouter({
      [CANARY_HOST]: primaryPort,
      [CANARY_WRONG_HOST]: wrongPort
    });

    const streams = captureStreams();
    const stdinStream = new PassThrough();
    stdinStream.isTTY = false;
    stdinStream.end(`${CANARY_PASSWORD}\n`);

    try {
      const res = await runCli([
        '--apply',
        '--confirm-isolated-test-bulb',
        '--host', CANARY_HOST,
        '--wrong-device-host', CANARY_WRONG_HOST,
        '--timezone', 'America/New_York',
        '--regional-listing', 'UL E12345 120V 15A label inspected',
        '--output-dir', outDir,
        '--password-stdin'
      ], {
        env: {},
        stdin: stdinStream,
        stdout: streams.stdout,
        stderr: streams.stderr,
        nowMs: primary.getNowMs,
        request,
        scratchParent,
        operator: {
          autonomyCheckpoint: async ({ expectedOnTime, expectedOffTime }) => {
            primary.advanceMs(6 * 3600 * 1000);
            return {
            status: 'confirmed',
            observedOnTime: expectedOnTime,
            observedOffTime: expectedOffTime,
            note: 'Bulb followed device schedule while Gaia silent.'
            };
          },
          coldBootCheckpoint: async () => {
            primary.simulateColdBoot();
            return { status: 'confirmed' };
          },
          restoreClockCheckpoint: async () => {
            primary.restoreClock();
            return { status: 'confirmed' };
          },
          waitForOverrideExpiry: async ({ expiresAtMs }) => {
            // Advance deterministic mock clock past hardware toggle_after completion and deadline.
            const delta = Math.max(1000, expiresAtMs - primary.getNowMs() + 1000);
            primary.advanceMs(delta);
          },
          physicalShutoffCheckpoint: async () => {
            primary.pressPhysicalButtonOff();
            return { status: 'confirmed' };
          },
          offlineCheckpoint: async () => {
            primary.setOnline(false);
            return { status: 'confirmed' };
          },
          reconnectCheckpoint: async () => {
            primary.setOnline(true);
            return { status: 'confirmed' };
          }
        }
      });

      expect(res.exitCode).toBe(0);
      expect(res.report.mode).toBe('bench-apply');
      expect(res.report.verdict).toBe('pass');
      expect(res.report.summary).toEqual({ total: 9, passed: 9, failed: 0, skipped: 0, planned: 0 });
      expect(res.report.checks.map(c => c.status)).toEqual(Array(9).fill('pass'));
      expect(res.report.device).toEqual({
        model: 'S4PL-00116US',
        gen: 4,
        firmwareVersion: '1.5.0',
        firmwareId: '20261201-120000/1.5.0-g1234abc',
        regionalListing: 'UL E12345 120V 15A label inspected',
        timezone: 'America/New_York'
      });

      // Verify Check 2 wire-level cutover ordering proof.
      const check2 = res.report.checks.find(c => c.id === 'schedule-sync-and-cutover');
      expect(check2.details.cutoverProof).toMatchObject({
        ok: true,
        allPrevOnDisabled: true,
        allNewOffEnabled: true,
        allNewOnEnabled: true,
        prevOnDisabledBeforeNewOn: true,
        relayOffAfterOldOnBeforeNewOn: true,
        switchSetOffBeforeNewOn: true,
        newOffEnabledBeforeNewOn: true
      });

      // Verify Check 4 real HTTP cold-boot time=null fail-closed proof.
      const check4 = res.report.checks.find(c => c.id === 'cold-boot-clock-fail-closed');
      expect(check4.details).toMatchObject({
        physicalColdBootObserved: true,
        relayOffAfterBoot: true,
        liveClockUnsynced: true,
        liveFailClosed: { ok: true, writeRpcCount: 0 }
      });

      // Verify Check 9 wrong-device server received zero authenticated requests and zero write RPCs.
      expect(wrongDevice.state.requests.every(r => !r.authenticated)).toBe(true);
      expect(wrongDevice.state.requests.map(r => r.method)).toEqual(['Shelly.GetDeviceInfo']);

      // Verify plug ended completely disarmed with foreign disabled job 900 preserved verbatim.
      expect(primary.state.output).toBe(false);
      expect(primary.state.jobs).toEqual([
        { id: 900, enable: false, timespec: '0 0 3 * * *', calls: [{ method: 'Switch.Set', params: { id: 0, on: false } }] }
      ]);

      // Verify scratch dir containing smart-plug-sync.json was completely removed.
      expect(fs.readdirSync(scratchParent)).toEqual([]);

      // Verify strict 0700 output dir and 0600 report files.
      expect(fs.statSync(outDir).mode & 0o777).toBe(0o700);
      expect(fs.statSync(res.files.jsonPath).mode & 0o777).toBe(0o600);
      expect(fs.statSync(res.files.markdownPath).mode & 0o777).toBe(0o600);

      // Strict canary redaction proof across JSON report, Markdown report, stdout, and stderr.
      const jsonText = fs.readFileSync(res.files.jsonPath, 'utf8');
      const mdText = fs.readFileSync(res.files.markdownPath, 'utf8');
      const combinedOutputs = [jsonText, mdText, streams.getStdout(), streams.getStderr()];
      const canaries = [
        CANARY_HOST,
        CANARY_WRONG_HOST,
        CANARY_PASSWORD,
        CANARY_DEVICE_ID,
        CANARY_MAC,
        CANARY_MAC.toLowerCase(),
        'aabbccddeeff',
        'AABBCCDDEEFF',
        'aa-bb-cc-dd-ee-ff',
        CANARY_SERIAL,
        'shellyplugs-112233445566',
        '11:22:33:44:55:66',
        'SN-WRONG-9999'
      ];
      for (const blob of combinedOutputs) {
        for (const canary of canaries) {
          expect(blob).not.toContain(canary);
        }
        expect(blob).not.toMatch(/\b\d{1,3}(?:\.\d{1,3}){3}\b/);
        expect(blob).not.toMatch(/(?:[0-9a-f]{2}[:-]){5}[0-9a-f]{2}/i);
        expect(blob).not.toContain('—');
      }
      expect(mdText).toContain('S4PL-00116US');
      expect(mdText).toContain('1.5.0');
      expect(mdText).toContain('UL E12345 120V 15A label inspected');
    } finally {
      await primary.stop();
      await wrongDevice.stop();
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  }, 15000);

  test('marks verdict incomplete (never pass) when --skip-manual-checkpoints is used while still disarming cleanly', async () => {
    const primary = createLoopbackMockShellyServer();
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ba02-skip-'));
    const outDir = path.join(tempRoot, 'evidence');
    const port = await primary.start();
    const request = createLoopbackRequestRouter({ [CANARY_HOST]: port });

    try {
      const result = await runBenchQualification({
        apply: true,
        confirmIsolatedTestBulb: true,
        host: CANARY_HOST,
        password: CANARY_PASSWORD,
        outputDir: outDir,
        skipManualCheckpoints: true,
        nowMs: primary.getNowMs,
        request,
        operator: {
          waitForOverrideExpiry: async ({ expiresAtMs }) => {
            primary.advanceMs(Math.max(1000, expiresAtMs - primary.getNowMs() + 1000));
          }
        }
      });

      expect(result.report.verdict).toBe('incomplete');
      expect(result.report.summary.failed).toBe(0);
      expect(result.report.summary.skipped).toBeGreaterThanOrEqual(4);
      expect(primary.state.output).toBe(false);
      expect(primary.state.jobs).toHaveLength(1);
      expect(primary.state.jobs[0].id).toBe(900);
    } finally {
      await primary.stop();
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  }, 15000);
});
