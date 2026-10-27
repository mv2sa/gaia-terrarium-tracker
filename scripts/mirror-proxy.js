'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { assertPlainAncestors } = require('./mirror-snapshot');

// Host-owned transport only. No wildcard binding and no caller-selected host.
function createProxy({ port, socketPath }) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('NUMERIC_PORT_REQUIRED');
  if (typeof socketPath !== 'string' || !socketPath.startsWith('/') || !fs.lstatSync(socketPath).isSocket()) {
    throw new Error('UNIX_SOCKET_REQUIRED');
  }
  assertPlainAncestors(socketPath);
  // sockaddr_un has a short path limit. Pin the actual private directory rather
  // than relying on a truncated long host generation path or a mutable symlink.
  const fd = fs.openSync(path.dirname(socketPath), fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  let closed = false;
  const closeDescriptor = () => { if (!closed) { closed = true; fs.closeSync(fd); } };
  socketPath = `/proc/self/fd/${fd}/${path.basename(socketPath)}`;
  const server = http.createServer((request, response) => {
    const upstream = http.request({ socketPath, path: request.url, method: request.method,
      headers: request.headers }, incoming => {
      response.writeHead(incoming.statusCode, incoming.headers);
      incoming.pipe(response);
    });
    upstream.on('error', () => { response.writeHead(502); response.end(); });
    request.on('aborted', () => upstream.destroy());
    request.pipe(upstream);
  });
  return new Promise((resolve, reject) => {
    server.once('error', error => { closeDescriptor(); reject(error); });
    server.once('close', closeDescriptor);
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

module.exports = { createProxy };

if (require.main === module) {
  createProxy({ port: Number(process.argv[2]), socketPath: process.argv[3] }).then(server => {
    process.on('SIGTERM', () => { server.close(); server.closeAllConnections(); });
    process.on('SIGINT', () => { server.close(); server.closeAllConnections(); });
  }).catch(() => { process.exitCode = 1; });
}
