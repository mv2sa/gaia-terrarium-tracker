'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const repoRoot = path.resolve(__dirname, '..', '..');

function parseArg(flag) {
  for (const arg of process.argv.slice(2)) {
    if (arg.startsWith(`${flag}=`)) {
      let val = arg.slice(flag.length + 1);
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      return val;
    }
  }
  return null;
}

const workspaceDir = parseArg('--workspace-dir') || process.env.SMOKE_WORKSPACE_DIR || null;
const serverEntry = parseArg('--server-entry') || path.resolve(repoRoot, 'server.js');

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

serverChild = spawn(process.execPath, [serverEntry], {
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

serverChild.once('exit', (code, _signal) => {
  if (!isCleaningUp) {
    removeWorkspace();
    const exitCode = typeof code === 'number' && code !== 0 ? code : 1;
    process.exit(exitCode);
  }
});

serverChild.on('error', (_err) => {
  if (!isCleaningUp) {
    removeWorkspace();
    process.exit(1);
  }
});
