'use strict';

const http = require('node:http');

// Transport-only barrier: the real isolated server and supervised worker finish
// normally. Capture their complete bytes before withholding only browser EOF.
async function createReportsLiveTransport(baseURL) {
  const records = [];
  const upstreams = new Set();
  let armed = false;
  const server = http.createServer((request, response) => {
    const url = new URL(request.url, baseURL);
    const post = request.method === 'POST' && url.pathname === '/api/reports';
    const latest = request.method === 'GET' && url.pathname === '/api/reports/latest';
    const progress = url.pathname === '/api/reports/progress';
    const capture = post || latest || progress;
    const held = armed && (post || latest);
    const record = { method: request.method, path: url.pathname, reportId: url.searchParams.get('reportId'),
      captured: false, released: false, response };
    if (capture) records.push(record);
    const upstream = http.request(url, { method: request.method, headers: request.headers }, incoming => {
      const chunks = [];
      if (!held) {
        response.writeHead(incoming.statusCode, incoming.headers);
        incoming.pipe(response);
      }
      incoming.on('data', chunk => { if (capture) chunks.push(chunk); });
      incoming.on('end', () => {
        upstreams.delete(upstream);
        if (!capture) return;
        const body = Buffer.concat(chunks);
        record.status = incoming.statusCode;
        record.payload = JSON.parse(body.toString('utf8'));
        if (held) {
          response.writeHead(incoming.statusCode, incoming.headers);
          response.write(body.subarray(0, -1));
          record.release = () => {
            if (record.released) return;
            record.released = true;
            if (!response.destroyed && !response.writableEnded) response.end(body.subarray(-1));
          };
        }
        record.captured = true;
      });
      incoming.on('error', () => response.destroy());
    });
    upstreams.add(upstream);
    upstream.on('error', () => { upstreams.delete(upstream); response.destroy(); });
    request.pipe(upstream);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    baseURL: `http://127.0.0.1:${server.address().port}`,
    records,
    arm() { armed = true; },
    async close() {
      armed = false;
      records.forEach(record => record.release?.());
      upstreams.forEach(request => request.destroy());
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
  };
}

module.exports = { createReportsLiveTransport };
