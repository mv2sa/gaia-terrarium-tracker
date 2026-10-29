'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');
const { spawn } = require('child_process');
const { once } = require('events');
const { baseSandboxArgs, inspectSandboxCapabilities, minimalEnvironment } = require('../scripts/mirror-sandbox');
const { createProxy } = require('../scripts/mirror-proxy');

function isSafeExternalParent(dirPath, repoRoot) {
  try {
    if (!dirPath || typeof dirPath !== 'string' || !fs.existsSync(dirPath)) return false;
    const resolved = path.resolve(dirPath);
    if (resolved === repoRoot || resolved.startsWith(repoRoot + path.sep)) return false;
    const home = os.homedir();
    if (home && (resolved === home || resolved.startsWith(home + path.sep))) return false;
    let curr = resolved;
    while (curr !== path.dirname(curr)) {
      if (fs.existsSync(curr)) {
        const st = fs.lstatSync(curr);
        if (st.isSymbolicLink()) return false;
        if (st.uid !== 0 && (!process.getuid || st.uid !== process.getuid())) return false;
        if ((st.mode & 0o022) && !(st.mode & 0o1000)) return false;
      }
      curr = path.dirname(curr);
    }
    const stat = fs.lstatSync(resolved);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
    if (fs.realpathSync(resolved) !== resolved) return false;
    if ((stat.mode & 0o022) && !(stat.mode & 0o1000)) return false;
    if (stat.uid !== 0 && (!process.getuid || stat.uid !== process.getuid())) return false;
    try { fs.lstatSync(path.join(resolved, 'node_modules')); return false; }
    catch (e) { if (e.code !== 'ENOENT') return false; }
    return true;
  } catch {
    return false;
  }
}

function resolveExternalScratchParent(repoRoot) {
  const candidates = [process.env.EXTERNAL_SCRATCH_PARENT, process.env.TEST_SCRATCH_PARENT, '/tmp', '/var/tmp'].filter(Boolean);
  for (const candidate of candidates) {
    if (isSafeExternalParent(candidate, repoRoot)) {
      return candidate;
    }
  }
  throw new Error('EXTERNAL_SCRATCH_UNAVAILABLE: no safe root-owned sticky /tmp found outside checkout');
}

function createExternalTestDir(prefix) {
  const repoRoot = path.resolve(__dirname, '..');
  const parent = resolveExternalScratchParent(repoRoot);
  const dir = fs.mkdtempSync(path.join(parent, prefix));
  fs.chmodSync(dir, 0o700);
  return dir;
}

function get(options) {
  return new Promise((resolve, reject) => {
    http.get(options, response => {
      let body = '';
      response.on('data', chunk => { body += chunk; });
      response.on('end', () => resolve({ status: response.statusCode, body }));
    }).on('error', reject);
  });
}

function waitForSandboxReady(child) {
  const deadline = AbortSignal.timeout(5000);
  return new Promise((resolve, reject) => {
    let output = '';
    const finish = error => {
      child.stdout.removeListener('data', ready);
      child.removeListener('exit', exited);
      child.removeListener('error', failed);
      deadline.removeEventListener('abort', expired);
      if (error) reject(error); else resolve();
    };
    const ready = chunk => {
      output += chunk;
      if (output.includes('READY\n')) finish();
      else if (output.length > 1024) finish(new Error('Unexpected sandbox readiness output'));
    };
    const exited = code => finish(new Error(`sandbox exited before readiness: ${code}`));
    const failed = error => finish(error);
    const expired = () => finish(new Error('sandbox readiness deadline exceeded'));
    child.stdout.on('data', ready);
    child.once('exit', exited);
    child.once('error', failed);
    deadline.addEventListener('abort', expired, { once: true });
    if (child.exitCode !== null || child.signalCode !== null) exited(child.exitCode);
  });
}

describe('actual sandbox and host-owned numeric loopback transport', () => {
  test('environment is allowlisted, not process.env or fake restored/job flags', () => {
    process.env.MIRROR_TEST_SECRET = 'secret';
    const env = minimalEnvironment('/work/app.sock', 'token');
    delete process.env.MIRROR_TEST_SECRET;
    expect(env.PORT).toBe('/work/app.sock');
    expect(env.MIRROR_TEST_SECRET).toBeUndefined();
    expect(env.JEST_WORKER_ID).toBeUndefined();
    expect(() => minimalEnvironment('3004')).toThrow('ABSOLUTE_UNIX_SOCKET');
  });

  test('capability probe distinguishes unavailable mechanisms without claiming acceptance', () => {
    const result = inspectSandboxCapabilities({ run: () => ({ error: { code: 'ENOENT' }, status: null }) });
    expect(result.mechanism).toBeNull();
    expect(result.complete).toBe(false);
    expect(result.applicationMountPolicyQualified).toBe(false);
    expect(result.bwrap).toMatchObject({ usable: false, reason: 'ENOENT' });
  });

  test('real bwrap denies private host paths/network; Unix socket proxy is loopback only and rejects occupied port', async () => {
    const capabilities = inspectSandboxCapabilities();
    if (!capabilities.bwrap.usable) throw new Error(`BWRAP_REQUIRED_FOR_RUNTIME_ISOLATION: ${capabilities.bwrap.reason}`);
    const root = createExternalTestDir('m-sbx-');
    const state = path.join(root, 'state');
    fs.mkdirSync(state, { mode: 0o700 });
    const secret = path.join(root, 'host-secret');
    fs.writeFileSync(secret, 'never readable');
    const host = net.createServer();
    host.listen(0, '127.0.0.1');
    await once(host, 'listening');
    const port = host.address().port;
    const script = `const fs=require('fs'),net=require('net'),http=require('http');
      const {createRuntimeProcess}=require('/runtime-process.js');
      const runtime=createRuntimeProcess({runtimeLifecycle:{registerProducer(){},registerCancellation(){},isAccepting(){return true;}}});
      const denied=[${JSON.stringify(secret)},'/home','/root','/run/docker.sock','/var/run/docker.sock'];
      if(denied.some(p=>fs.existsSync(p)))process.exit(8);
      if(fs.readFileSync('/proc/net/route','utf8').trim().split('\\n').length!==1)process.exit(10);
      const c=net.connect(${port},'127.0.0.1');
      c.on('connect',()=>process.exit(9));
      c.on('error',()=>runtime.listen({listen:(p,ready)=>http.createServer((q,r)=>r.end('sandbox-denied-host-access')).listen(p,ready)},process.env.PORT,()=>console.log('READY')));`;
    const child = spawn('/usr/bin/bwrap', [...baseSandboxArgs(), '--bind', state, '/work',
      '--ro-bind', path.resolve(__dirname, '../lib/runtime-process.js'), '/runtime-process.js',
      '--ro-bind', path.resolve(__dirname, '../lib/runtime-initialization-diagnostic.js'), '/runtime-initialization-diagnostic.js',
      '--setenv', 'PORT', '/work/app.sock',
      '--ro-bind', process.execPath, '/node', '/node', '-e', script],
    { env: { PATH: '/usr/bin:/bin' }, stdio: ['ignore', 'pipe', 'pipe'] });
    let proxy;
    try {
      await waitForSandboxReady(child);
      const socketPath = path.join(state, 'app.sock');
      expect(fs.lstatSync(socketPath).isSocket()).toBe(true);
      expect((await get({ socketPath, path: '/' })).body).toBe('sandbox-denied-host-access');
      await expect(createProxy({ port, socketPath })).rejects.toMatchObject({ code: 'EADDRINUSE' });
      await new Promise(resolve => host.close(resolve));
      proxy = await createProxy({ port, socketPath });
      expect(proxy.address().address).toBe('127.0.0.1');
      expect((await get({ host: '127.0.0.1', port, path: '/health' })).status).toBe(200);
      expect(() => createProxy({ port: '3004', socketPath })).toThrow('NUMERIC_PORT');
    } finally {
      if (proxy) await new Promise(resolve => proxy.close(resolve));
      if (host.listening) await new Promise(resolve => host.close(resolve));
      if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await once(child, 'exit'); }
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 15000);
});
