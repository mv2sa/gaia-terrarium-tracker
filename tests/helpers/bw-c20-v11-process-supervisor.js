'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const retainedSourcePreload = require.resolve('./bw-c20-v11-retained-source-preload');

function readProcIdentity(pid) {
  const bootId = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  const raw = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
  const startTicks = raw.slice(raw.lastIndexOf(')') + 2).split(' ')[19];
  if (!Number.isSafeInteger(pid) || pid <= 0 || !/^[0-9a-f-]{36}$/.test(bootId) || !/^\d+$/.test(startTicks)) {
    throw new Error('Supervisor could not establish a process incarnation');
  }
  return Object.freeze({ pid, bootId, startTicks });
}

function createProcessSupervisor(workerPath, { retainedSourceView = false } = {}) {
  return function launchSupervised(phase, root, config, tag = phase, engineToolsDir = undefined) {
    const configFile = path.join(root, `${tag}.json`);
    fs.writeFileSync(configFile, JSON.stringify(config), { mode: 0o600 });
    const env = { PATH: process.env.PATH, NODE_PATH: process.env.NODE_PATH,
      TMPDIR: process.env.TMPDIR, NODE_ENV: 'test' };
    if (engineToolsDir !== undefined) env.BW_C20_TEST_ENGINE_DIR = engineToolsDir;
    const args = retainedSourceView && engineToolsDir === undefined
      ? ['--require', retainedSourcePreload, workerPath, phase, configFile]
      : [workerPath, phase, configFile];
    const child = spawn(process.execPath, args, {
      cwd: root, env, stdio: ['ignore', 'pipe', 'pipe']
    });
    return new Promise((resolve, reject) => {
      let hostIdentity;
      let failure;
      let exit;
      let stdout = '';
      let stderr = '';
      let bytes = 0;
      const stopOwnedChild = error => {
        failure = failure || error;
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      };
      const timeout = setTimeout(() => stopOwnedChild(new Error(`Supervisor timeout at ${phase}`)), 240000);
      child.once('spawn', () => {
        try { hostIdentity = readProcIdentity(child.pid); }
        catch (error) { stopOwnedChild(error); }
      });
      const receive = (which, chunk) => {
        bytes += chunk.length;
        if (bytes > 32 * 1024 * 1024) {
          stopOwnedChild(new Error(`Supervisor output limit at ${phase}`));
          return;
        }
        if (which === 'stdout') stdout += chunk.toString('utf8');
        else stderr += chunk.toString('utf8');
      };
      child.stdout.on('data', chunk => receive('stdout', chunk));
      child.stderr.on('data', chunk => receive('stderr', chunk));
      child.once('error', error => { failure = error; });
      child.once('exit', (code, signal) => { exit = { code, signal }; });
      child.once('close', (code, signal) => {
        clearTimeout(timeout);
        if (failure || !hostIdentity || !exit || exit.code !== code || exit.signal !== signal) {
          reject(failure || new Error(`Missing/inconsistent host supervision at ${phase}`));
          return;
        }
        resolve({ status: code, signal, stdout, stderr, pid: child.pid, hostIdentity,
          exitCode: exit.code, exitSignal: exit.signal, closeCode: code, closeSignal: signal });
      });
    });
  };
}

module.exports = { readProcIdentity, createProcessSupervisor };
