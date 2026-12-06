'use strict';

const net = require('net');

const KEYS = Object.freeze(['VISUAL_TEST_PORT', 'ARCADIA_TEST_PORT', 'EVERGREEN_TEST_PORT', 'EVERGREEN_OWNER_TEST_PORT']);
const MAPS = Object.freeze([null, Object.freeze(Object.fromEntries(KEYS.map((key, i) => [key, ['3313', '3315', '3317', '3318'][i]]))),
  Object.freeze(Object.fromEntries(KEYS.map((key, i) => [key, ['3323', '3325', '3327', '3328'][i]])))]);

function portMapForSlot(slot) {
  if (slot !== 1 && slot !== 2) throw new Error('Unknown AE05 slot.');
  return MAPS[slot];
}

function validateSlotPorts(ports) {
  if (!ports || Object.getPrototypeOf(ports) !== Object.prototype ||
      Reflect.ownKeys(ports).length !== KEYS.length ||
      !KEYS.every(key => {
        const descriptor = Object.getOwnPropertyDescriptor(ports, key);
        return descriptor && 'value' in descriptor && descriptor.enumerable;
      }) || !MAPS.slice(1).some(map => KEYS.every(key => ports[key] === map[key]))) {
    throw new Error('Invalid AE05 slot port map.');
  }
  return ports;
}

function probePort(port, host) {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    let done = false;
    const finish = error => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (server.listening) server.close(() => error ? reject(error) : resolve());
      else {
        server.once('listening', () => server.close());
        server.close(() => {});
        reject(error || new Error('Port probe did not bind.'));
      }
    };
    const timer = setTimeout(() => finish(new Error('Port probe timed out.')), 2000);
    server.once('error', finish);
    server.listen({ port, host, exclusive: true }, () => finish());
  });
}

async function assertPortsAvailable(slot, probe = probePort) {
  const ports = portMapForSlot(slot);
  if (typeof probe !== 'function') throw new Error('Invalid port probe.');
  for (const key of KEYS) {
    try { await probe(Number(ports[key]), '127.0.0.1'); }
    catch (error) { throw new Error(`AE05 port ${ports[key]} unavailable or unknown: ${error.message}`); }
  }
}

module.exports = { portMapForSlot, assertPortsAvailable, validateSlotPorts };
