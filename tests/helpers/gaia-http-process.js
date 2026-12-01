'use strict';

const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');

function makeServerFixtureRoot(prefix) {
  if (!/^[a-z0-9-]+-$/.test(prefix)) throw new Error('Invalid server fixture prefix');
  const repository = fs.realpathSync(path.resolve(__dirname, '../..'));
  const temporary = fs.realpathSync(os.tmpdir());
  const insideRepository = candidate => {
    const relative = path.relative(repository, candidate);
    return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`));
  };
  let parent = temporary;
  if (insideRepository(parent)) {
    parent = fs.realpathSync(path.dirname(repository));
    const stat = fs.lstatSync(parent);
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid() ||
        (stat.mode & 0o022) !== 0 || insideRepository(parent)) {
      throw new Error('Server fixture parent is not private and outside the repository');
    }
  }
  const root = fs.mkdtempSync(path.join(parent, prefix));
  const stat = fs.lstatSync(root);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid() ||
      (stat.mode & 0o7777) !== 0o700 || fs.realpathSync(root) !== root || insideRepository(root)) {
    throw new Error('Server fixture root is not private and outside the repository');
  }
  return root;
}

async function unusedPort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const port = server.address().port;
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}

async function launchServer(env, session = null) {
  const options = {
    cwd: path.resolve(__dirname, '../..'), env, stdio: ['ignore', 'pipe', 'pipe']
  };
  const script = path.resolve(options.cwd, 'server.js');
  const child = session ? session.launchWriter('server', [script], options) : spawn(process.execPath, [script], options);
  let outputBytes = 0;
  let tail = '';
  const port = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(new Error('Real Gaia startup timed out')), 15000);
    function finish(error, boundPort) {
      clearTimeout(timer);
      child.removeListener('exit', exited);
      child.removeListener('error', failed);
      child.stdout.removeListener('data', data);
      child.stderr.removeListener('data', data);
      if (error) {
        child.stdout.resume();
        child.stderr.resume();
        const closed = child.exitCode !== null || child.signalCode !== null ? Promise.resolve() : once(child, 'close');
        child.kill('SIGKILL');
        closed.then(() => reject(error), () => reject(error));
      } else resolve(boundPort);
    }
    function exited(code) {
      finish(Object.assign(new Error(`Real Gaia exited before readiness (${code})`), { exitCode: code }));
    }
    function failed() { finish(new Error('Real Gaia process could not start')); }
    function data(bytes) {
      outputBytes += bytes.length;
      if (outputBytes > 65536) return finish(new Error('Real Gaia startup output exceeded its bound'));
      tail = (tail + bytes.toString()).slice(-4096);
      const ready = tail.match(/(?:^|\n)Gaia Terrarium Tracker Backend listening on port ([^\r\n]+)\r?\n/);
      if (ready) finish(null, /^\d+$/.test(ready[1]) ? Number(ready[1]) : null);
    }
    child.once('exit', exited);
    child.once('error', failed);
    child.stdout.on('data', data);
    child.stderr.on('data', data);
  });
  child.stdout.resume();
  child.stderr.resume();
  return { child, port };
}

async function stopServer(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const closed = once(child, 'close');
  const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
  child.kill('SIGTERM');
  try { return await closed; } finally { clearTimeout(timer); }
}

function assertLoopbackListener(child, port) {
  const portHex = Number(port).toString(16).toUpperCase().padStart(4, '0');
  const addresses = [];
  for (const table of ['tcp', 'tcp6']) {
    const rows = fs.readFileSync(`/proc/${child.pid}/net/${table}`, 'utf8').trim().split('\n').slice(1);
    for (const row of rows) {
      const fields = row.trim().split(/\s+/);
      const [address, localPort] = fields[1].split(':');
      if (localPort === portHex && fields[3] === '0A') addresses.push(address);
    }
  }
  expect(addresses).toEqual(['0100007F']);
}

module.exports = { unusedPort, launchServer, stopServer, assertLoopbackListener, makeServerFixtureRoot };
