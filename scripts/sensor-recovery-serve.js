#!/usr/bin/env node
'use strict';

const path = require('path');
const fs = require('fs');
const http = require('http');
const express = require('express');
const Database = require('better-sqlite3');
const {
  openSensorRecoveryRuntime,
  getRecoveryEpoch,
  recoveryReadiness,
  createSensorRecoveryR1Router
} = require('../lib/sensor-recovery-runtime');
const { loadPinnedOwnerInput, readRecoveryProvenance, getVerifiedMaterializationIdentity,
  assertActivationComplete } = require('../lib/sensor-recovery-runtime/ledger');
const { assertPrivateDirectory } = require('../lib/sensor-recovery-runtime/files');
const { normalizeRecoveryProtectedRoots } = require('../lib/sensor-recovery-paths-guards');

const USAGE = 'Usage: node scripts/sensor-recovery-serve.js --r1-db ABSOLUTE_PATH --auth-dir ABSOLUTE_PATH --protected-roots JSON --isolated-loopback --host 127.0.0.1|::1 --port PINNED_PORT [--apply --confirm=RECOVERY_ID:DLA_ROOT_SHA256:ARCHIVE_SHA256]';
const LOOPBACK_ENDPOINT = /^http:\/\/(127\.0\.0\.1|\[::1\]):([1-9][0-9]{0,4})$/;

function parseArgs(argv) {
  const parsed = { apply: false, confirm: null, r1Db: null, authDir: null, protectedRoots: null,
    isolatedLoopback: false, host: null, port: null };
  const names = new Map([
    ['--confirm', 'confirm'], ['--r1-db', 'r1Db'], ['--auth-dir', 'authDir'],
    ['--protected-roots', 'protectedRoots'], ['--host', 'host'], ['--port', 'port']
  ]);
  const flags = new Set();
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--apply' || arg === '--isolated-loopback') {
      if (flags.has(arg)) throw new Error('invalid_arguments');
      flags.add(arg);
      if (arg === '--apply') parsed.apply = true;
      else parsed.isolatedLoopback = true;
    }
    else {
      const eq = arg.indexOf('=');
      const key = eq === -1 ? arg : arg.slice(0, eq);
      const name = names.get(key);
      if (!name) throw new Error('invalid_arguments');
      const value = eq === -1 ? argv[++index] : arg.slice(eq + 1);
      if (typeof value !== 'string' || !value) throw new Error('invalid_arguments');
      if (parsed[name] !== null) throw new Error('invalid_arguments');
      parsed[name] = value;
    }
  }
  try { parsed.protectedRoots = JSON.parse(parsed.protectedRoots); } catch (_) { throw new Error('invalid_arguments'); }
  if (parsed.port !== null && !/^[1-9][0-9]{0,4}$/.test(parsed.port)) throw new Error('invalid_arguments');
  if (parsed.port !== null) parsed.port = Number(parsed.port);
  if (!parsed.r1Db || !parsed.authDir || !parsed.protectedRoots || !parsed.host || parsed.port === null ||
      parsed.port > 65535 || !parsed.isolatedLoopback) throw new Error('invalid_arguments');
  return parsed;
}

function assertExactConfirmation(apply, confirm, identity) {
  if (!apply) return;
  const expected = `${identity.recoveryId}:${identity.dlaRootSha256}:${identity.archiveSha256}`;
  if (typeof confirm !== 'string' || confirm !== expected) throw new Error('invalid_confirmation');
}

function assertLoopbackBinding(ownerEndpoint, host, port) {
  const match = typeof ownerEndpoint === 'string' ? LOOPBACK_ENDPOINT.exec(ownerEndpoint) : null;
  if (!match) throw new Error('invalid_pinned_endpoint');
  const pinnedHost = match[1] === '[::1]' ? '::1' : '127.0.0.1';
  const pinnedPort = Number(match[2]);
  if (pinnedPort > 65535 || host !== pinnedHost || port !== pinnedPort) throw new Error('endpoint_binding_mismatch');
  return Object.freeze({ host: pinnedHost, port: pinnedPort });
}

function isWithin(parent, candidate) {
  return candidate === parent || candidate.startsWith(`${parent}${path.sep}`);
}

function assertProtectedSeparation(r1Db, authDir, protectedRoots, fsImpl) {
  if (typeof r1Db !== 'string' || !path.isAbsolute(r1Db) || path.normalize(r1Db) !== r1Db ||
      typeof authDir !== 'string' || !path.isAbsolute(authDir) || path.normalize(authDir) !== authDir) {
    throw new Error('invalid_private_paths');
  }
  const roots = normalizeRecoveryProtectedRoots(protectedRoots);
  const auth = roots.find(root => root.name === 'authDir');
  if (fsImpl.realpathSync(auth.path) !== fsImpl.realpathSync(authDir)) throw new Error('auth_root_mismatch');
  assertPrivateDirectory(authDir, fsImpl);
  const dbParent = fsImpl.realpathSync(path.dirname(r1Db));
  const dbCanonical = path.join(dbParent, path.basename(r1Db));
  const authCanonical = fsImpl.realpathSync(authDir);
  if (isWithin(authCanonical, dbCanonical) || isWithin(dbCanonical, authCanonical)) throw new Error('protected_path_overlap');
  const dbStat = fsImpl.lstatSync(r1Db);
  for (const root of roots) {
    const rootBefore = fsImpl.lstatSync(root.path);
    if (!rootBefore.isDirectory() || rootBefore.isSymbolicLink()) throw new Error('invalid_protected_root');
    const rootCanonical = fsImpl.realpathSync(root.path);
    const rootStat = fsImpl.statSync(root.path);
    const rootAfter = fsImpl.lstatSync(root.path);
    if (rootBefore.dev !== rootStat.dev || rootBefore.ino !== rootStat.ino ||
        rootBefore.dev !== rootAfter.dev || rootBefore.ino !== rootAfter.ino) throw new Error('protected_root_changed');
    if (isWithin(rootCanonical, dbCanonical) || isWithin(dbCanonical, rootCanonical) ||
        (dbStat.dev === rootStat.dev && dbStat.ino === rootStat.ino)) {
      throw new Error('protected_path_overlap');
    }
  }
}

function validatePinnedRuntime(r1, args) {
  const source = readRecoveryProvenance(r1);
  getVerifiedMaterializationIdentity(r1);
  const owner = loadPinnedOwnerInput(r1, { isolatedLoopback: true });
  if (owner.value.recovery_id !== source.recoveryId || owner.value.archive_sha256 !== source.archiveSha256 ||
      owner.value.dla_root_sha256 !== source.dlaRootSha256) throw new Error('owner_binding_mismatch');
  const endpoint = assertLoopbackBinding(owner.value.endpoint, args.host, args.port);
  const epoch = getRecoveryEpoch(r1);
  const replayPhase = Boolean(epoch && (epoch.phase === 'activated' || epoch.phase === 'ready'));
  if (replayPhase) assertActivationComplete(r1, { isolatedLoopback: true });
  else if (args.apply) throw new Error('runtime_not_activated');
  const readiness = recoveryReadiness(r1, { isolatedLoopback: true });
  assertExactConfirmation(args.apply, args.confirm, source);
  return Object.freeze({ source, owner, endpoint, epoch: epoch || Object.freeze({ phase: 'uninitialized' }), readiness });
}

function createLauncher(args, deps = {}) {
  const fsImpl = deps.fs || fs;
  const DatabaseConstructor = deps.Database || Database;
  const expressImpl = deps.express || express;
  const httpImpl = deps.http || http;
  assertProtectedSeparation(args.r1Db, args.authDir, args.protectedRoots, fsImpl);
  const binding = assertLoopbackBindingFromArgs(args);
  let r1 = openSensorRecoveryRuntime({ dbPath: args.r1Db, Database: DatabaseConstructor, fs: fsImpl, readonly: !args.apply });
  let proof;
  try {
    proof = validatePinnedRuntime(r1, args);
    if (!args.apply) {
      const summary = Object.freeze({ mode: 'dry-run', phase: proof.epoch.phase,
        nodeCount: proof.owner.value.nodes.length,
        sealCount: r1.prepare('SELECT count(*) AS count FROM sensor_recovery_tail_seals').get().count,
        readiness: Object.freeze({ ready: proof.readiness.ready, status: proof.readiness.status }) });
      r1.close();
      r1 = null;
      return Object.freeze({ summary });
    }
    const app = expressImpl();
    app.disable('x-powered-by');
    app.use(createSensorRecoveryR1Router({ enabled: true, express: expressImpl, r1,
      authDir: args.authDir, fs: fsImpl, isolatedLoopback: true }));
    const server = httpImpl.createServer({ maxHeaderSize: 16 * 1024 }, app);
    server.requestTimeout = 30_000;
    server.headersTimeout = 10_000;
    server.keepAliveTimeout = 5_000;
    let closing = null;
    const close = () => {
      if (closing) return closing;
      closing = new Promise(resolve => {
        const finish = () => {
          if (r1 && r1.open) r1.close();
          r1 = null;
          resolve();
        };
        if (server.listening) server.close(finish);
        else finish();
      });
      return closing;
    };
    const start = () => new Promise((resolve, reject) => {
      const onError = error => reject(error);
      server.once('error', onError);
      server.listen(binding.port, binding.host, () => {
        server.removeListener('error', onError);
        const address = server.address();
        if (!address || address.port !== binding.port || address.address !== binding.host) {
          close().finally(() => reject(new Error('bound_endpoint_mismatch')));
          return;
        }
        resolve(Object.freeze({ mode: 'listening', host: binding.host, port: address.port }));
      });
    });
    return Object.freeze({ start, close, server, binding,
      readiness: Object.freeze({ ready: proof.readiness.ready, status: proof.readiness.status }),
      phase: proof.epoch.phase });
  } catch (error) {
    if (r1 && r1.open) r1.close();
    r1 = null;
    throw error;
  }
}

function assertLoopbackBindingFromArgs(args) {
  if (args.host !== '127.0.0.1' && args.host !== '::1') throw new Error('invalid_bind_host');
  if (!Number.isInteger(args.port) || args.port < 1 || args.port > 65535) throw new Error('invalid_bind_port');
  return Object.freeze({ host: args.host, port: args.port });
}

async function runCli(argv, deps = {}) {
  const args = parseArgs(argv);
  const launcher = createLauncher(args, deps);
  if (!args.apply) {
    (deps.stdout || process.stdout).write(`${JSON.stringify(launcher.summary)}\n`);
    return launcher.summary;
  }
  const stdout = deps.stdout || process.stdout;
  const processImpl = deps.process || process;
  let closing = null;
  const removeSignals = () => {
    processImpl.removeListener('SIGINT', onSignal);
    processImpl.removeListener('SIGTERM', onSignal);
  };
  const close = () => {
    if (!closing) closing = launcher.close().finally(removeSignals);
    return closing;
  };
  const onSignal = () => { close().catch(() => {}); };
  processImpl.once('SIGINT', onSignal);
  processImpl.once('SIGTERM', onSignal);
  try {
    const result = await launcher.start();
    stdout.write(`${JSON.stringify(result)}\n`);
    return Object.freeze({ ...launcher, close });
  } catch (error) {
    await close();
    throw error;
  }
}

function launchCli(isMain, options = {}) {
  if (!isMain) return null;
  const { argv = process.argv.slice(2), run = runCli, stderr = process.stderr, exit = process.exit } = options;
  return run(argv).catch(error => {
    const code = error && ['invalid_arguments', 'invalid_confirmation', 'invalid_pinned_endpoint',
      'endpoint_binding_mismatch', 'invalid_private_paths', 'auth_root_mismatch',
      'protected_path_overlap', 'materialization_provenance_mismatch', 'owner_binding_mismatch',
      'runtime_not_activated', 'invalid_bind_host', 'invalid_bind_port'].includes(error.message)
      ? error.message : 'launcher_failed';
    stderr.write(`${JSON.stringify({ error: code, usage: USAGE })}\n`);
    exit(1);
  });
}

launchCli(require.main === module);

module.exports = { USAGE, parseArgs, assertExactConfirmation, assertLoopbackBinding,
  assertProtectedSeparation, validatePinnedRuntime, createLauncher, runCli, launchCli };
