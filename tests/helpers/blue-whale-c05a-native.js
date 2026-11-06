'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { C05ProbeError, fail, privateDirectory, safeName, DEFAULT_LIMITS } = require('./blue-whale-c05a-policy');

const META_LIMIT = 64 * 1024;
const DEADLINE_MS = 2000;

function nativeArguments(mode, archivePath, names) {
  const selected = names.map(name => { safeName(name); return name; });
  if (mode === 'create') return ['a', '-tzip', '-mem=AES256', '-mmt=1', '-p', '--', archivePath, ...selected];
  // Unlike creation, extraction/test must OMIT -p: a bare -p defines an empty
  // password instead of requesting the stdin prompt in this pinned 7-Zip release.
  if (mode === 'extract' && selected.length === 1) return ['x', '-so', '-bso0', '-bsp0', '-bse2', '-spd', '--', archivePath, ...selected];
  if (mode === 'extractAll' && selected.length === 0) return ['x', '-so', '-bso0', '-bsp0', '-bse2', '-spd', '--', archivePath];
  if (mode === 'test') return ['t', '-y', '--', archivePath];
  if (mode === 'list') return ['l', '-slt', '-ba', '--', archivePath];
  fail('C05_INVALID_NATIVE_MODE');
}

function secretGuard(password) {
  const secret = password ? Buffer.from(password) : null;
  let tail = Buffer.alloc(0);
  return chunk => {
    if (!secret) return;
    const bytes = Buffer.concat([tail, chunk]);
    if (bytes.includes(secret)) fail('C05_SECRET_EXPOSED');
    tail = bytes.subarray(Math.max(0, bytes.length - secret.length + 1));
  };
}

function checkArchivePath(mode, archivePath) {
  privateDirectory(path.dirname(archivePath));
  if (!path.isAbsolute(archivePath) || path.resolve(archivePath) !== archivePath) fail('C05_UNSAFE_ENTRY');
  try {
    const stat = fs.lstatSync(archivePath);
    if (mode === 'create') fail('C05_OWNERSHIP_CONFLICT');
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.uid !== process.getuid()) fail('C05_UNSAFE_ENTRY');
  } catch (error) {
    if (error instanceof C05ProbeError) throw error;
    if (mode !== 'create' || error.code !== 'ENOENT') fail('C05_PROFILE_BLOCKED');
  }
}

function parseListing(metadata) {
  return metadata.trim().split(/\r?\n\s*\r?\n/).filter(Boolean).map(block => {
    const fields = new Map(block.split(/\r?\n/).map(line => {
      const split = line.indexOf(' = ');
      if (split < 0) fail('C05_NATIVE_REJECTED');
      return [line.slice(0, split), line.slice(split + 3)];
    }));
    const name = safeName(fields.get('Path')), sizeText = fields.get('Size');
    if (!/^\d+$/.test(sizeText) || !Number.isSafeInteger(Number(sizeText))) fail('C05_NATIVE_REJECTED');
    return { name, size: Number(sizeText), directory: fields.get('Folder') === '+',
      aes256: fields.get('Encrypted') === '+' && /^AES-256(?: |$)/.test(fields.get('Method') || '') };
  });
}

function assertNativePayloads(entries, expected) {
  const payloads = entries.filter(entry => !entry.directory), seen = new Set();
  if (payloads.length !== expected.size) fail('C05_FIDELITY_FAILED');
  for (const entry of payloads) {
    const wanted = expected.get(entry.name);
    if (!wanted || seen.has(entry.name) || entry.size !== wanted.size) fail('C05_FIDELITY_FAILED');
    if (!entry.aes256) fail('C05_UNSUPPORTED_ENCRYPTION');
    seen.add(entry.name);
  }
}

async function runSevenZip({ mode, binary, cwd, archivePath, names = [], password,
  onStdout = () => {}, stdoutLimit = META_LIMIT, signal, spawnImpl = spawn,
  deadlineMs = DEADLINE_MS, quiet = false, withholdPassword = false, onSpawn = () => {} }) {
  privateDirectory(cwd); checkArchivePath(mode, archivePath);
  if (signal?.aborted) fail('C05_CANCELLED');
  if (mode !== 'list' && (typeof password !== 'string' || password.length < 16 || /[\r\n\0]/.test(password))) fail('C05_INVALID_PASSWORD_CHANNEL');
  const args = nativeArguments(mode, archivePath, names);
  if (quiet && ['create', 'test'].includes(mode)) args.splice(args.indexOf('--'), 0, '-bso0', '-bsp0');
  const env = { PATH: '/usr/bin:/bin', HOME: cwd, TMPDIR: cwd, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8', TZ: 'Etc/UTC' };
  if (password && [...args, ...Object.values(env)].some(value => value.includes(password))) fail('C05_SECRET_EXPOSED');
  const outputCap = mode === 'extractAll' ? DEFAULT_LIMITS.maxTotalBytes
    : mode === 'list' ? 8 * 1024 * 1024 : DEFAULT_LIMITS.maxFileBytes;
  if (!Number.isSafeInteger(stdoutLimit) || stdoutLimit < 0 || stdoutLimit > outputCap ||
      !Number.isSafeInteger(deadlineMs) || deadlineMs < 1 || deadlineMs > 120000) fail('C05_INVALID_LIMITS');
  if (withholdPassword && mode !== 'test') fail('C05_INVALID_PASSWORD_CHANNEL');
  return new Promise((resolve, reject) => {
    let child;
    try { child = spawnImpl(binary, args, { cwd, env, shell: false, stdio: ['pipe', 'pipe', 'pipe'] }); }
    catch (_) { reject(new C05ProbeError('C05_PROFILE_BLOCKED')); return; }
    let primary = null, stdoutBytes = 0, stderrBytes = 0;
    const captured = [], stdoutGuard = secretGuard(password), stderrGuard = secretGuard(password);
    const stop = code => {
      primary ||= new C05ProbeError(code);
      if (child.exitCode == null && child.signalCode == null) child.kill('SIGKILL');
    };
    const abort = () => stop('C05_CANCELLED');
    const timer = setTimeout(() => stop('C05_NATIVE_TIMEOUT'), deadlineMs);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    child.stdout.on('data', chunk => {
      if (primary) return;
      try {
        stdoutGuard(chunk); stdoutBytes += chunk.length;
        if (stdoutBytes > stdoutLimit) fail('C05_QUOTA_EXCEEDED');
        if (mode === 'extract' || mode === 'extractAll') {
          const result = onStdout(chunk);
          if (result && typeof result.then === 'function') fail('C05_INVALID_NATIVE_SINK');
        } else captured.push(chunk);
      } catch (error) {
        primary = error instanceof C05ProbeError ? error : new C05ProbeError('C05_NATIVE_REJECTED');
        stop(primary.code);
      }
    });
    child.stderr.on('data', chunk => {
      if (primary) return;
      try {
        stderrGuard(chunk); stderrBytes += chunk.length;
        if (stderrBytes > META_LIMIT) fail('C05_QUOTA_EXCEEDED');
      } catch (error) { stop(error instanceof C05ProbeError ? error.code : 'C05_NATIVE_REJECTED'); }
    });
    child.stdin.on('error', () => {}); // EPIPE is settled only by the owned child's close event.
    child.once('spawn', () => {
      try { onSpawn(child); }
      catch (_) { stop('C05_NATIVE_REJECTED'); }
    });
    child.once('error', () => stop('C05_PROFILE_BLOCKED'));
    child.once('close', (code, childSignal) => {
      clearTimeout(timer); signal?.removeEventListener('abort', abort);
      if (!primary && (code !== 0 || childSignal)) primary = new C05ProbeError('C05_NATIVE_REJECTED');
      if (primary) { primary.exitCode = Number.isSafeInteger(code) ? code : null; primary.nativeClosed = true; reject(primary); return; }
      const metadata = Buffer.concat(captured).toString('utf8');
      let entries;
      try { entries = mode === 'list' ? parseListing(metadata) : undefined; }
      catch (error) { reject(error instanceof C05ProbeError ? error : new C05ProbeError('C05_NATIVE_REJECTED')); return; }
      resolve({ nativeClosed: true, exitCode: 0, stdoutBytes,
        entries,
        secretInArgumentsOrEnvironment: false, secretInCapturedOutput: false });
    });
    if (!withholdPassword) child.stdin.end(password ? `${password}\n${password}\n` : '');
  });
}

module.exports = { DEADLINE_MS, nativeArguments, secretGuard, runSevenZip, parseListing, assertNativePayloads };
