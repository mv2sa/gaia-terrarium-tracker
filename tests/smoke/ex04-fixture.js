const { fork } = require('child_process');
const { once } = require('events');

async function startWeightFixture({ sensorMap = false } = {}) {
  const child = fork(require.resolve('./ex04-server'), [], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'], env: { ...process.env, EX04_LOCAL_SENSOR_MAP: sensorMap ? '1' : '0' } });
  let output = '', sequence = 0;
  for (const stream of [child.stdout, child.stderr]) stream.on('data', data => { output = (output + data).slice(-8000); });
  const requests = new Map();
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('EX04 fixture startup timeout: ' + output)), 20000);
    child.once('exit', code => { clearTimeout(timer); reject(new Error(`EX04 fixture exit ${code}: ${output}`)); });
    child.on('message', message => {
      if (message.ready) { clearTimeout(timer); resolve(message); }
      else if (message.id) requests.get(message.id)?.(message);
      else if (message.error) { clearTimeout(timer); reject(new Error(message.error)); }
    });
  });
  const stop = async () => {
    if (child.exitCode !== null) return;
    const exited = once(child, 'exit'); child.send({ action: 'stop' });
    const timer = setTimeout(() => child.kill('SIGKILL'), 10000);
    const [code] = await exited; clearTimeout(timer);
    if (code !== 0) throw new Error(`EX04 cleanup failed: ${output}`);
  };
  try {
    return { ...await ready, stop, command: action => new Promise((resolve, reject) => {
      const id = ++sequence;
      const timer = setTimeout(() => { requests.delete(id); reject(new Error('EX04 fixture command timed out')); }, 10000);
      requests.set(id, message => { clearTimeout(timer); requests.delete(id); if (message.error) reject(new Error(message.error)); else resolve(message.value); });
      child.send({ action, id });
    }) };
  } catch (error) { await stop(); throw error; }
}
module.exports = { startWeightFixture };
