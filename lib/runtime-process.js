'use strict';

const { isIP } = require('node:net');
const {
  formatInitializationDiagnostic
} = require('./runtime-initialization-diagnostic');

function resolveListenTarget({ port, bindHost, restored }) {
  if (restored) return { port, host: '127.0.0.1' };
  if (bindHost === undefined || bindHost === '') return port;
  if (!isIP(bindHost)) {
    throw Object.assign(new Error('BIND_HOST must be an IPv4 or IPv6 address.'), { code: 'BIND_HOST_INVALID' });
  }
  return { port, host: bindHost };
}

// Bind before async initialization. HTTP is the first producer registered, so
// listener admission stops in the same turn as the lifecycle fence.
function createRuntimeProcess({ runtimeLifecycle, processTarget = process, logger = console }) {
  let server, closing;
  let diagnosticEmitted = false;
  const sockets = new Set();
  const afterDrainHooks = [];

  function registerAfterDrain(fn) {
    if (typeof fn === 'function') afterDrainHooks.push(fn);
  }

  function reportInitializationFailure(phase, error) {
    if (diagnosticEmitted) return stop('startup-failure');
    diagnosticEmitted = true;
    logger.log(formatInitializationDiagnostic(phase, error));
    runtimeLifecycle.reportFailure(phase);
    return stop('startup-failure');
  }

  runtimeLifecycle.registerProducer('http-listener', () => {
    if (!server) return;
    closing = new Promise((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
      server.closeIdleConnections();
    });
    return closing;
  });
  runtimeLifecycle.registerCancellation('http-transports', () => {
    for (const socket of sockets) socket.destroy();
  });
  let shutdown;
  function stop(reason) {
    if (shutdown) return shutdown;
    shutdown = runtimeLifecycle.shutdown(reason).then(async result => {
      if (result.status !== 'drained') processTarget.exitCode = 1;
      // No paths, exception messages, tokens, or request-derived labels.
      logger.log(`[runtime] shutdown ${result.status}`);
      // Failed closes can retain referenced handles or leave dependent providers
      // deliberately open. Cleanup has now completed within the original budget;
      // exitCode alone cannot terminate those handles. Never force a good exit.
      if (result.status !== 'drained') processTarget.exit(1);
      for (const hook of afterDrainHooks) {
        try { await hook(); } catch (_err) { /* best-effort post-drain hook */ }
      }
      return result;
    });
    return shutdown;
  }
  processTarget.on('SIGTERM', () => { void stop('SIGTERM'); });
  processTarget.on('SIGINT', () => { void stop('SIGINT'); });
  function listen(app, port, ready) {
    if (!runtimeLifecycle.isAccepting()) return;
    const onListen = error => {
      if (error) {
        reportInitializationFailure('http-listen', error);
        return;
      }
      if (typeof ready === 'function') ready();
    };
    try {
      server = app.listen(port, onListen);
    } catch (error) {
      reportInitializationFailure('http-listen', error);
      throw error;
    }
    server.on('connection', socket => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
    });
    server.on('error', error => {
      reportInitializationFailure('http-listen', error);
    });
    return server;
  }
  function start(initialize) {
    return runtimeLifecycle.run('startup', initialize).catch(error => {
      return reportInitializationFailure('startup', error);
    });
  }
  return { start, listen, stop, reportInitializationFailure, registerAfterDrain };
}

module.exports = { createRuntimeProcess, resolveListenTarget };
