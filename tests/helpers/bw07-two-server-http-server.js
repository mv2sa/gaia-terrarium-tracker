'use strict';

const fs = require('fs');
const http = require('http');
const express = require('express');
const Database = require('better-sqlite3');
const {
  createSensorRecoveryReplayHandler,
  createSensorRecoveryR1Router,
  openSensorRecoveryRuntime
} = require('../../lib/sensor-recovery-runtime');
const { RECOVERY_REPLAY_ROUTE } = require('../../lib/sensor-recovery-canonical-constants');

const [, , dbPath, authDir, enabledArg, portArg] = process.argv;
const enabled = enabledArg === 'true';
const requestedPort = Number(portArg);
let r1 = null;
let server = null;

function close() {
  if (server && server.listening) {
    server.close(() => {
      if (r1 && r1.open) r1.close();
      process.exit(0);
    });
  } else {
    if (r1 && r1.open) r1.close();
    process.exit(0);
  }
}

process.on('SIGTERM', close);
process.on('SIGINT', close);

try {
  if (!Number.isInteger(requestedPort) || requestedPort < 0 || requestedPort > 65535) {
    throw new Error('server port argument is invalid');
  }
  const app = express();
  if (enabled) {
    r1 = openSensorRecoveryRuntime({ dbPath, Database, fs });
    app.use(createSensorRecoveryR1Router({ enabled: true, express, r1, authDir, fs, isolatedLoopback: true }));
  } else {
    app.post(RECOVERY_REPLAY_ROUTE, express.raw({ type: 'application/json', limit: '2mb' }),
      createSensorRecoveryReplayHandler({ enabled: false }));
  }
  server = http.createServer(app);
  server.listen(requestedPort, '127.0.0.1', () => {
    process.stdout.write(`READY:${server.address().port}\n`);
  });
} catch (error) {
  process.stderr.write(`${error.name}: ${error.message}\n`);
  process.exitCode = 1;
}
