'use strict';

const os = require('os');
const { spawn } = require('child_process');
const { POLICY, bridgeEnvironment } = require('../local-ci/delivery-supervision');
const { resolveGithubCli } = require('./source-tools');
const { attachCommandDiagnostic, COMMAND_SIGNALS } = require('./source-failure-diagnostic');
// A 1 MiB UTF-8 body may expand sixfold when JSON-escaping control characters.
const MAX_INPUT_BYTES = 6 * 1024 * 1024 + 16384;
function validInput(input) {
  if (input === undefined) return true;
  if (typeof input !== 'string' || Buffer.byteLength(input) > MAX_INPUT_BYTES) return false;
  try {
    const value = JSON.parse(input);
    return value !== null && typeof value === 'object' && !Array.isArray(value)
      && Object.values(value).every(item => item === null || ['string', 'boolean'].includes(typeof item)
        || typeof item === 'number' && Number.isFinite(item));
  } catch (_) { return false; }
}

function sourceEnvironment({ home = os.homedir(), control, designReviewed } = {}) {
  return { PATH: '/usr/bin:/bin', HOME: home, LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0',
    GIT_TERMINAL_PROMPT: '0', GH_PROMPT_DISABLED: '1', GH_PAGER: 'cat',
    ...(designReviewed === true || designReviewed === '1' ? { DESIGN_REVIEWED: '1' } : {}),
    ...(control ? bridgeEnvironment(control) : {}) };
}

// The verified executable is supplied by the closed factory below, not user argv.
function boundedCommand(binary, args, { cwd, env, signal, timeoutMs = POLICY.networkMs,
  spawnImpl = spawn, termMs = POLICY.termMs, killMs = POLICY.killMs, maxBytes = POLICY.outputBytes, input } = {}) {
  if (!require('path').isAbsolute(binary) || !Array.isArray(args) || args.length > 256
      || args.some(arg => typeof arg !== 'string' || arg.includes('\0') || arg.length > 1048576)
       || !Number.isFinite(timeoutMs) || timeoutMs <= 0 || !validInput(input)) return Promise.reject(new Error('Invalid source command.'));
  return new Promise((resolve, reject) => {
    let child, output = '', stderrBytes = 0, outputBytes = 0, failed = false, settled = false, killTimer, closeTimer;
    let commandStop = 'none', commandClose = 'not-started', commandExitCode, commandSignal;
    let inputComplete = input === undefined;
    const abortListener = () => stop('abort');
    function errorOutput() {
      if (input === undefined) return output;
      // Preserve only the numeric API status, never a provider echo of private stdin.
      try {
        const status = Number(JSON.parse(output).status);
        if ([401, 403, 404, 409, 422].includes(status)) return JSON.stringify({ status });
      } catch (_) { /* no structured status */ }
      return '';
    }
    const failure = cleanup => attachCommandDiagnostic(
      Object.assign(new Error('Source command unavailable.'), { cleanup, stdout: errorOutput() }),
      { commandStop, commandClose, commandExitCode, commandSignal });
    const settle = (error, value) => {
      if (settled) return;
      settled = true; clearTimeout(timer); clearTimeout(killTimer); clearTimeout(closeTimer);
      signal?.removeEventListener('abort', abortListener);
      if (error) {
        for (const stream of [child?.stdin, child?.stdout, child?.stderr]) { try { stream?.destroy(); } catch (_) {} }
      }
      if (error) reject(error); else resolve(value);
    };
    const stop = (reason = 'unknown') => {
      if (failed || settled) return;
      if (commandStop === 'none') commandStop = reason;
      failed = true;
      try { child?.stdin?.destroy(); } catch (_) { /* escalation still owns termination */ }
      try { child?.kill('SIGTERM'); } catch (_) { /* Close is still required. */ }
      if (settled) return;
      killTimer = setTimeout(() => {
        try { child?.kill('SIGKILL'); } catch (_) { /* Unknown until close. */ }
        if (settled) return;
        closeTimer = setTimeout(() => {
          commandClose = child ? 'unconfirmed' : 'not-started';
          settle(failure('unknown'));
        }, killMs);
      }, termMs);
    };
    const timer = setTimeout(() => stop('timeout'), timeoutMs);
    if (signal?.aborted) {
      commandStop = 'abort';
      settle(failure('confirmed'));
      return;
    }
    try {
      child = spawnImpl(binary, args, { cwd, env, shell: false, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
      signal?.addEventListener('abort', abortListener, { once: true });
      child.stdout.on('data', data => { outputBytes += data.length; if (outputBytes > maxBytes) stop('stdout-limit'); else output += data.toString('utf8'); });
      child.stderr.on('data', data => { stderrBytes += data.length; if (stderrBytes > maxBytes) stop('stderr-limit'); });
      child.stdout.on('error', () => stop('stdout-error')); child.stderr.on('error', () => stop('stderr-error'));
      child.on('error', () => stop('spawn-error'));
      child.on('close', (code, endedSignal) => {
        commandClose = 'seen';
        if (Number.isInteger(code) && code >= 0 && code <= 255) commandExitCode = code;
        if (typeof endedSignal === 'string' && COMMAND_SIGNALS.includes(endedSignal)) commandSignal = endedSignal;
        if (!inputComplete && commandStop === 'none') commandStop = 'input-incomplete';
        // Close proves this child stopped, not all inherited-group descendants.
        // The foreground supervisor separately establishes group termination.
        if (failed || signal?.aborted || endedSignal || code !== 0 || !inputComplete)
          settle(failure(failed || signal?.aborted || endedSignal || !inputComplete ? 'unknown' : 'confirmed'));
        else settle(null, output.trim());
      });
      if (input !== undefined) {
        child.stdin.on('error', () => stop('input-error'));
        child.stdin.on('finish', () => { inputComplete = true; });
        child.stdin.on('close', () => { if (!inputComplete) stop('input-incomplete'); });
      }
      if (signal?.aborted) stop('abort');
      if (input !== undefined && !failed && !settled) {
        try { child.stdin.end(input, 'utf8', error => { if (error) stop('input-error'); }); }
        catch (_) { stop('input-error'); }
      }
    } catch (_) {
      if (child) stop('spawn-error');
      else {
        if (commandStop === 'none') commandStop = 'spawn-error';
        settle(failure('confirmed'));
      }
    }
  });
}

function createSourceCommand({ cwd, home, signal, control, designReviewed, resolveGithubCliImpl = resolveGithubCli,
  runImpl = boundedCommand } = {}) {
  function fetchObject(sha) {
    if (typeof sha !== 'string' || !/^[a-f0-9]{40}$/.test(sha)) {
      return Promise.reject(new Error('Unsupported immutable Git object fetch.'));
    }
    const args = ['-c', 'core.hooksPath=/dev/null', '-c', 'gc.auto=0', 'fetch', '--no-tags', '--no-prune',
      '--no-write-fetch-head', '--no-recurse-submodules', '--no-auto-maintenance', '--refmap=', 'origin', sha];
    return runImpl('/usr/bin/git', args, { cwd, env: sourceEnvironment({ home }), signal,
      timeoutMs: POLICY.networkMs });
  }
  return {
    fetchObject,
    git(args) {
      if (!Array.isArray(args)) return Promise.reject(new Error('Unsupported network Git command.'));
      const isConfigPush = args[0] === '-c' && typeof args[1] === 'string' && args[1].startsWith('core.hooksPath=')
        && args[1].length > 'core.hooksPath='.length && !args[1].includes('\0') && args[2] === 'push';
      const isPush = args[0] === 'push' || isConfigPush;
      const isLsRemote = args[0] === 'ls-remote';
      if (!isPush && !isLsRemote) return Promise.reject(new Error('Unsupported network Git command.'));
      return runImpl('/usr/bin/git', args, { cwd, env: sourceEnvironment({ home, control: isPush ? control : undefined, designReviewed }),
        signal, timeoutMs: isPush ? POLICY.pushMs : POLICY.networkMs });
    },
    gh(args, { input } = {}) {
      if (!Array.isArray(args) || args[0] !== 'api' || args.some(arg => typeof arg !== 'string'))
        return Promise.reject(new Error('Unsupported source API command.'));
      const methodIndex = args.indexOf('--method'), method = methodIndex < 0 ? 'GET' : args[methodIndex + 1];
      const inputFlags = args.filter(arg => arg === '--input' || arg.startsWith('--input='));
      if (!validInput(input) || args.some(arg => /^-[fFX]|^--(?:raw-field|field|method)=|^--(?:raw-field|field)$/.test(arg))
        || args.filter(arg => arg === '--method').length > 1
        || !['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method)
        || (method === 'GET' ? input !== undefined || inputFlags.length > 0
          : input === undefined || inputFlags.length !== 1 || inputFlags[0] !== '--input' || args[args.indexOf('--input') + 1] !== '-'))
        return Promise.reject(new Error('Invalid source API input.'));
      const binary = resolveGithubCliImpl().verify();
      return runImpl(binary, args, { cwd, env: sourceEnvironment({ home }), signal, timeoutMs: POLICY.networkMs,
        ...(input === undefined ? {} : { input }) });
    }
  };
}

module.exports = { createSourceCommand, boundedCommand, sourceEnvironment, MAX_INPUT_BYTES };
