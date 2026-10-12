'use strict';

// Synthetic mounts through the production composition factories. No test endpoint
// or environment-controlled fault injection is added to the production server.
const { createRuntimeLifecycle } = require('../../lib/runtime-lifecycle');
const { createServerRuntimeApp } = require('../../lib/server-app-runtime');

const scenario = process.argv[2];
const lifecycle = createRuntimeLifecycle({ timeoutMs: scenario === 'timeout' ? 300 : 5000, cancelReserveMs: 100 });
let releaseWork, dispatch, listener, releaseStop, releaseStartup;
const work = new Promise(resolve => { releaseWork = resolve; });
const stopped = new Promise(resolve => { releaseStop = resolve; });
const startup = new Promise(resolve => { releaseStartup = resolve; });
const send = event => process.send({ event });

function mutation(req, res) {
  res.once('close', () => send('response-closed'));
  if (scenario === 'deferred') {
    void lifecycle.defer('export', callback => { dispatch = callback; }, async () => {
      send('dispatched'); await work; send('published');
    });
    res.status(202).end(); send('accepted'); return;
  }
  return (async () => {
    send('accepted'); await work; send('published');
    res.end();
  })();
}

const { app } = createServerRuntimeApp({
  lifecycle, paths: { publicDir: __dirname }, state: {}, services: {}, contracts: {},
  middleware: { localAuthEnabled: () => false, localAuthApiPaths: new Set(),
    localAuthStyleguidePaths: new Set() },
  routeWiring: {
    demoScopeResolver: {},
    mountMachineRoutes: (app, runtime) => app.post('/api/node/v1/sensor-batches', runtime.handlers.handler('mutation', mutation)),
    mountAuthV2PreParser: (app, runtime) => app.use(runtime.handlers.middleware('preparser', (req, res, next) => { send('preparser'); next(); })),
    mountAuthRoutes: (app, runtime) => app.get('/api/version', runtime.handlers.handler('version', (req, res) => res.json({ synthetic: true })))
  }
});

lifecycle.registerProducer('listener', async () => {
  if (scenario === 'admission') await stopped;
  if (listener) await new Promise((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
});
lifecycle.registerResource('resource', () => {
  send('resource-closed');
  return { status: scenario === 'close-failure' ? 503 : 200 };
});

let shuttingDown = false;
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => {
  const result = lifecycle.shutdown(signal);
  send(signal);
  if (shuttingDown) return;
  shuttingDown = true;
  void result.then(outcome => {
    process.send({ event: 'outcome', outcome }, () => process.exit(outcome.status === 'drained' ? 0 : 1));
  });
});

process.on('message', message => {
  if (message === 'release') releaseWork();
  if (message === 'dispatch') dispatch();
  if (message === 'stop-listener') releaseStop();
  if (message === 'startup') releaseStartup();
});

void lifecycle.run('startup', async () => {
  if (scenario === 'startup') { send('starting'); await startup; }
  if (!lifecycle.isAccepting()) { send('listen-skipped'); return; }
  listener = app.listen(0, '127.0.0.1', () => process.send({ event: 'listening', port: listener.address().port }));
});
