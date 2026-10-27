'use strict';

// Bind before async initialization. HTTP is the first producer registered, so
// listener admission stops in the same turn as the lifecycle fence.
function createRuntimeProcess({ runtimeLifecycle, processTarget = process, logger = console }) {
  let server, closing;
  const sockets = new Set();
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
    shutdown = runtimeLifecycle.shutdown(reason).then(result => {
      if (result.status !== 'drained') processTarget.exitCode = 1;
      // No paths, exception messages, tokens, or request-derived labels.
      logger.log(`[runtime] shutdown ${result.status}`);
      // Failed closes can retain referenced handles or leave dependent providers
      // deliberately open. Cleanup has now completed within the original budget;
      // exitCode alone cannot terminate those handles. Never force a good exit.
      if (result.status !== 'drained') processTarget.exit(1);
      return result;
    });
    return shutdown;
  }
  processTarget.on('SIGTERM', () => { void stop('SIGTERM'); });
  processTarget.on('SIGINT', () => { void stop('SIGINT'); });
  function listen(app, port, ready) {
    if (!runtimeLifecycle.isAccepting()) return;
    server = app.listen(port, ready);
    server.on('connection', socket => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
    });
    server.on('error', error => {
      const marker = error && error.code === 'EADDRINUSE' ? 'EADDRINUSE' : 'error';
      // No paths, exception messages, tokens, or request-derived labels.
      logger.log(`[runtime] http-listen ${marker}`);
      runtimeLifecycle.reportFailure('http-listen');
      void stop('startup-failure');
    });
    return server;
  }
  function start(initialize) {
    return runtimeLifecycle.run('startup', initialize).catch(() => {
      runtimeLifecycle.reportFailure('startup');
      return stop('startup-failure');
    });
  }
  return { start, listen, stop };
}

module.exports = { createRuntimeProcess };
