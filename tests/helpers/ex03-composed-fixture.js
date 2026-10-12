'use strict';
const { fork } = require('child_process');
const { once } = require('events');

async function startComposedFixture() {
  const child = fork(require.resolve('./ex03-composed-server.js'), [], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  let diagnostics = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { diagnostics = (diagnostics + chunk).slice(-12000); });
  let sequence = 0;
  const pending = new Map();
  const ready = new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`Composed fixture readiness timed out. ${diagnostics}`)), 20000);
    child.once('exit', code => { clearTimeout(timeout); reject(new Error(`Composed fixture exited ${code}. ${diagnostics}`)); });
    child.on('message', message => {
      if (message.ready) { clearTimeout(timeout); resolve(message); }
      else if (message.id) pending.get(message.id)?.(message);
      else if (message.error) { clearTimeout(timeout); reject(new Error(message.error)); }
    });
  });
  async function stop() {
    if (child.exitCode !== null) return;
    const exited = once(child, 'exit');
    child.send({ action: 'stop' });
    const kill = setTimeout(() => child.kill('SIGKILL'), 10000);
    const [code] = await exited;
    clearTimeout(kill);
    if (code !== 0) throw new Error(`Composed fixture cleanup failed (${code}). ${diagnostics}`);
  }
  try {
    const data = await ready;
    return { ...data, stop, command: action => new Promise((resolve, reject) => {
      const id = ++sequence;
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(`Fixture command ${action} timed out`)); }, 10000);
      pending.set(id, message => { clearTimeout(timer); pending.delete(id); if (message.error) reject(new Error(message.error)); else resolve(message.value); });
      child.send({ action, id });
    }) };
  } catch (error) { await stop(); throw error; }
}

module.exports = { startComposedFixture };
