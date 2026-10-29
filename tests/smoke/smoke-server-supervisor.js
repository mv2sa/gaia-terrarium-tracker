'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const repoRoot = path.resolve(__dirname, '..', '..');

const workspaceArgument = process.argv.slice(2).find(arg => arg.startsWith('--workspace-dir='));
const workspaceDir = workspaceArgument ? workspaceArgument.slice('--workspace-dir='.length) : null;

let isCleaningUp = false;
let serverChild = null;

process.stdout.on('error', err => {
  if (err && err.code === 'EPIPE') return;
});
process.stderr.on('error', err => {
  if (err && err.code === 'EPIPE') return;
});

function removeWorkspace() {
  if (workspaceDir && fs.existsSync(workspaceDir)) {
    try {
      fs.rmSync(workspaceDir, { recursive: true, force: true });
    } catch (_) {}
  }
}

async function cleanup(exitCode = 0) {
  if (isCleaningUp) return;
  isCleaningUp = true;

  process.stdin.removeListener('end', onParentDisconnect);
  process.stdin.removeListener('close', onParentDisconnect);
  process.stdin.removeListener('error', onParentDisconnect);

  if (serverChild) {
    serverChild.stdout.removeAllListeners('data');
    serverChild.stderr.removeAllListeners('data');
    serverChild.stdout.resume();
    serverChild.stderr.resume();

    if (serverChild.exitCode === null && !serverChild.killed) {
      try {
        serverChild.kill('SIGTERM');
      } catch (_) {}

      await new Promise(resolve => {
        let settled = false;
        const onExit = () => {
          if (!settled) {
            settled = true;
            clearTimeout(forceTimer);
            resolve();
          }
        };
        serverChild.once('exit', onExit);

        const forceTimer = setTimeout(() => {
          if (!settled) {
            try {
              serverChild.kill('SIGKILL');
            } catch (_) {}
            setTimeout(onExit, 200);
          }
        }, 3000);
      });
    }
  }

  removeWorkspace();
  process.exit(exitCode);
}

function onParentDisconnect() {
  void cleanup(0);
}

process.stdin.resume();
process.stdin.on('end', onParentDisconnect);
process.stdin.on('close', onParentDisconnect);
process.stdin.on('error', onParentDisconnect);

process.on('SIGTERM', () => { void cleanup(0); });
process.on('SIGINT', () => { void cleanup(0); });
process.on('SIGHUP', () => { void cleanup(0); });

serverChild = spawn(process.execPath, [path.resolve(repoRoot, 'server.js')], {
  cwd: repoRoot,
  env: process.env,
  stdio: ['ignore', 'pipe', 'pipe']
});

process.stdout.write(`[supervisor] spawned server pid=${serverChild.pid}\n`);

serverChild.stdout.on('data', chunk => {
  process.stdout.write(chunk);
});

serverChild.stderr.on('data', chunk => {
  process.stderr.write(chunk);
});

let childExitCode = null;
let childTerminated = false;

function handleServerChildExit(code) {
  if (childTerminated || isCleaningUp) return;
  childTerminated = true;
  removeWorkspace();
  const exitCode = typeof code === 'number' && code !== 0 ? code : (typeof childExitCode === 'number' && childExitCode !== 0 ? childExitCode : 1);
  setImmediate(() => {
    process.exit(exitCode);
  });
}

serverChild.once('exit', (code, _signal) => {
  childExitCode = code;
  const fallback = setTimeout(() => {
    handleServerChildExit(code);
  }, 1000);
  fallback.unref();
});

serverChild.once('close', (code, _signal) => {
  handleServerChildExit(code);
});

serverChild.on('error', (_err) => {
  if (!isCleaningUp) {
    removeWorkspace();
    process.exit(1);
  }
});
