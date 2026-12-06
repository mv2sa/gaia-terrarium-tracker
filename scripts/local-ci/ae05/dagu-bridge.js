'use strict';

const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');
const { safeArgument } = require('../ae02/profile');

const ID = /^[0-9a-f]{32}$/;
const OUTCOMES = new Set(['passed', 'failed', 'refused', 'aborted', 'unknown']);
const MAX_CLIENTS = 16;
const MAX_WAIT_MS = 26 * 60 * 60 * 1000 + 180000;

function checkAddress(address) {
  safeArgument(address);
  if (Buffer.byteLength(address) > 100) throw new Error('AE05_BRIDGE_ADDRESS');
}

// The coordinator must authenticate its durable grant in onRun before starting work.
// The socket's private parent directory is the access boundary, not the run ID.
function createIngress({ address, onRun }) {
  checkAddress(address);
  if (typeof onRun !== 'function') throw new Error('AE05_BRIDGE_HANDLER');
  const parent = fs.lstatSync(path.dirname(address));
  if (!parent.isDirectory() || parent.isSymbolicLink() || parent.uid !== process.getuid() ||
      (parent.mode & 0o077)) throw new Error('AE05_BRIDGE_DIRECTORY');
  const active = new Set();
  const sockets = new Set();
  const server = net.createServer(socket => {
    if (sockets.size >= MAX_CLIENTS) return socket.destroy();
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    socket.setTimeout(10000, () => socket.destroy());
    let input = '';
    let received = false;
    socket.on('data', chunk => {
      if (received) return socket.destroy();
      input += chunk.toString('utf8');
      if (input.length > 33 || (input.includes('\n') && !/^[0-9a-f]{32}\n$/.test(input))) {
        return socket.destroy();
      }
      if (!input.endsWith('\n')) return;
      received = true;
      const id = input.slice(0, -1);
      if (!ID.test(id) || active.has(id)) return socket.end('refused\n');
      active.add(id);
      // Work may outlive a disconnected worker; never permit a duplicate while pending.
      socket.setTimeout(0);
      Promise.resolve().then(() => onRun(id)).then(outcome => {
        socket.end(`${OUTCOMES.has(outcome) ? outcome : 'unknown'}\n`);
      }, () => socket.end('unknown\n')).finally(() => active.delete(id));
    });
  });
  return {
    listen: () => new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(address, () => {
        server.removeListener('error', reject);
        try { fs.chmodSync(address, 0o600); resolve(); } catch (error) { reject(error); }
      });
    }),
    close: () => new Promise(resolve => {
      for (const socket of sockets) socket.destroy();
      server.close(() => resolve());
    }),
  };
}

function requestOutcome(address, id) {
  checkAddress(address);
  if (!ID.test(id)) return Promise.reject(new Error('AE05_BRIDGE_ID'));
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(address);
    socket.setTimeout(MAX_WAIT_MS, () => socket.destroy(new Error('AE05_BRIDGE_DEADLINE')));
    let response = '';
    socket.on('connect', () => socket.write(`${id}\n`));
    socket.on('data', chunk => {
      response += chunk.toString('utf8');
      if (response.length > 16) socket.destroy(new Error('AE05_BRIDGE_RESPONSE'));
    });
    socket.on('error', reject);
    socket.on('end', () => {
      const outcome = response.endsWith('\n') ? response.slice(0, -1) : '';
      if (!OUTCOMES.has(outcome)) return reject(new Error('AE05_BRIDGE_RESPONSE'));
      resolve(outcome);
    });
  });
}

module.exports = { createIngress, requestOutcome };
