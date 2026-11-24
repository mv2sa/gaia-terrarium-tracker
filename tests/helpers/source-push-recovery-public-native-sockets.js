'use strict';

const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

// Stay below the AF_UNIX sun_path limit even on platforms with the smaller common bound.
const UNIX_SOCKET_PATH_SAFE_BYTES = 100;
const DEADLINE = Symbol('fixture deadline');

function raceWithDeadline(event, timeoutMs) {
  let resolveDeadline;
  const deadline = new Promise(resolve => { resolveDeadline = resolve; });
  const timer = setTimeout(() => resolveDeadline(DEADLINE), timeoutMs);
  return Promise.race([event, deadline]).finally(() => clearTimeout(timer));
}

function shortSocketParent() {
  const tmp = os.tmpdir();
  try {
    const stat = fs.lstatSync(tmp);
    if (stat.isDirectory() && !stat.isSymbolicLink() && stat.uid === process.getuid() &&
        (stat.mode & 0o077) === 0 && fs.realpathSync(tmp) === tmp &&
        Buffer.byteLength(path.join(tmp, 'spn-socket-XXXXXX', 'before-guard.sock')) <= UNIX_SOCKET_PATH_SAFE_BYTES) return tmp;
  } catch (_) { /* Fall back to the sticky system temporary directory below. */ }
  const sharedTmp = '/tmp';
  const stat = fs.lstatSync(sharedTmp);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o1000) === 0 ||
      fs.realpathSync(sharedTmp) !== sharedTmp) {
    throw new Error('No safe short parent is available for owned Unix-domain fixture sockets.');
  }
  return sharedTmp;
}

function createPrivateSocketDirectory() {
  const directory = fs.mkdtempSync(path.join(shortSocketParent(), 'spn-socket-'));
  fs.chmodSync(directory, 0o700);
  const stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0 ||
      fs.realpathSync(directory) !== directory) {
    fs.rmSync(directory, { recursive: true, force: true });
    throw new Error('Owned Unix-domain fixture socket directory is not private.');
  }
  return directory;
}

function assertSocketPath(socketPath, socketDirectory) {
  const bytes = Buffer.byteLength(socketPath);
  if (!path.isAbsolute(socketPath) || !socketPath.startsWith(`${socketDirectory}${path.sep}`) ||
      bytes > UNIX_SOCKET_PATH_SAFE_BYTES) {
    throw new Error(`Unsafe fixture Unix socket path (${bytes} bytes; limit ${UNIX_SOCKET_PATH_SAFE_BYTES}).`);
  }
}

function closeUnixServer(server) {
  if (!server.listening) return Promise.resolve();
  return new Promise((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
  });
}

function listenUnixServer(server, socketPath) {
  return new Promise((resolve, reject) => {
    const listening = () => { server.removeListener('error', failed); resolve(); };
    const failed = error => { server.removeListener('listening', listening); reject(error); };
    server.once('listening', listening);
    server.once('error', failed);
    try { server.listen(socketPath); }
    catch (error) { server.removeListener('listening', listening); server.removeListener('error', failed); reject(error); }
  }).catch(async error => {
    const ownedListener = server.listening;
    await closeUnixServer(server);
    if (ownedListener) {
      try { fs.unlinkSync(socketPath); }
      catch (unlinkError) { if (unlinkError.code !== 'ENOENT') throw unlinkError; }
    }
    throw error;
  });
}

async function createEffectBarrier(socketPath, socketDirectory) {
  assertSocketPath(socketPath, socketDirectory);
  let resolveEffect, rejectEffect, connection, closed = false;
  const observed = new Promise((resolve, reject) => { resolveEffect = resolve; rejectEffect = reject; });
  observed.catch(() => {});
  const server = net.createServer(socket => {
    if (closed) { socket.destroy(); return; }
    if (connection) { socket.destroy(); rejectEffect(new Error('Duplicate push reached the barrier.')); return; }
    connection = socket;
    let bytes = '';
    socket.on('data', chunk => {
      bytes += chunk.toString('utf8');
      const newline = bytes.indexOf('\n');
      if (newline >= 0) {
        try { resolveEffect(JSON.parse(bytes.slice(0, newline))); } catch (error) { rejectEffect(error); }
      }
    });
    socket.once('error', rejectEffect);
  });
  server.on('error', rejectEffect);
  await listenUnixServer(server, socketPath);
  return { socketPath,
    async wait(timeoutMs = 20000) {
      const event = await raceWithDeadline(observed, timeoutMs);
      if (event === DEADLINE) throw new Error('Push effect barrier deadline.');
      return event;
    },
    release() { if (connection && !closed) connection.write('release\n'); },
    abort() { if (connection && !closed) connection.write('abort\n'); },
    async close() {
      closed = true;
      // No-op after a real event. Otherwise settle every waiter and release its arrival deadline.
      rejectEffect(new Error('Push effect barrier closed before observation.'));
      connection?.destroy();
      await closeUnixServer(server); // net.Server removes its Unix socket; don't unlink a later owner.
      server.removeListener('error', rejectEffect);
    }
  };
}

async function createAuthorizationBarrierServer(socketPath, socketDirectory, participants = 2) {
  assertSocketPath(socketPath, socketDirectory);
  let resolveReady, rejectReady, complete = false;
  const connections = [], arrivals = [];
  const ready = new Promise((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
  ready.catch(() => {});
  const server = net.createServer(socket => {
    if (connections.length >= participants) { socket.destroy(); return; }
    connections.push(socket);
    let bytes = '';
    socket.on('data', chunk => {
      bytes += chunk.toString('utf8');
      const newline = bytes.indexOf('\n');
      if (newline < 0) return;
      try {
        arrivals.push(JSON.parse(bytes.slice(0, newline)));
        if (arrivals.length === participants && !complete) {
          complete = true;
          resolveReady([...arrivals]);
        }
      } catch (error) { rejectReady(error); }
    });
    socket.once('error', error => { if (!complete) rejectReady(error); });
  });
  const serverError = error => { if (!complete) rejectReady(error); };
  server.on('error', serverError);
  await listenUnixServer(server, socketPath);
  return { socketPath,
    async wait(timeoutMs = 20000) {
      const event = await raceWithDeadline(ready, timeoutMs);
      if (event === DEADLINE) throw new Error('Before-guard authorization deadline.');
      return event;
    },
    release() { for (const socket of connections) socket.write('release\n'); },
    abort() { for (const socket of connections) socket.write('abort\n'); },
    async close() {
      for (const socket of connections) socket.destroy();
      await closeUnixServer(server);
      server.removeListener('error', serverError);
      try { fs.unlinkSync(socketPath); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
  };
}

module.exports = { UNIX_SOCKET_PATH_SAFE_BYTES, DEADLINE, raceWithDeadline, createPrivateSocketDirectory,
  assertSocketPath, createEffectBarrier, createAuthorizationBarrierServer };
