'use strict';

const http = require('http');

function piHistory(days, probes) {
  const rows = [];
  for (let d = 1; d <= days; d++) {
    const date = `2026-01-${String(d).padStart(2, '0')}`;
    for (const h of [8, 14, 20]) {
      const p = {};
      for (const [label, base] of Object.entries(probes)) {
        p[label] = { temp_c: base.t + (h - 14) * 0.2, humidity_pct: base.h };
      }
      rows.push({ timestamp: `${date}T${String(h).padStart(2, '0')}:00:00`, heater_active: false, probes: p });
    }
  }
  return rows;
}

function createDiagnosticApiPiServer(options = {}) {
  let currentFetchMode = 'ok';
  const getFetchMode = typeof options.getFetchMode === 'function' ? options.getFetchMode : () => currentFetchMode;
  const observedRequests = [];
  const sockets = new Set();

  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    observedRequests.push({
      method: req.method,
      url: req.url,
      pathname: u.pathname,
      searchParams: Object.fromEntries(u.searchParams.entries())
    });

    const mode = getFetchMode();
    if (mode === 'offline') {
      res.statusCode = 503;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ code: 'PI_OFFLINE', error: 'ECONNREFUSED' }));
      return;
    }

    if (u.pathname === '/api/sensors/history') {
      const terr = u.searchParams.get('terrarium');
      const data = terr === 'ambient'
        ? piHistory(10, { Room: { t: 18, h: 40 } })
        : piHistory(10, { Upper: { t: 24, h: 60 }, Lower: { t: 20, h: 80 } });
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(data));
      return;
    }

    if (u.pathname === '/api/sensors/latest') {
      const terr = u.searchParams.get('terrarium');
      const data = terr === 'ambient'
        ? { timestamp: '2026-01-10T20:00:00', probes: { Room: { temp_c: 18, humidity_pct: 40 } }, computed: {} }
        : {
            timestamp: '2026-01-10T20:00:00',
            heater_active: false,
            probes: {
              Upper: { temp_c: 24, humidity_pct: 60 },
              Lower: { temp_c: 20, humidity_pct: 80 }
            },
            computed: { vertical_temp_gradient_c: 4, humidity_spread_pct: 20 }
          };
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(data));
      return;
    }

    if (u.pathname === '/api/sensors/map') {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        let parsed = {};
        try { parsed = JSON.parse(body); } catch (_) {}
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ probes: parsed.probes || [] }));
      });
      return;
    }

    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({}));
  });

  server.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });

  return {
    server,
    piHistory,
    setFetchMode(mode) {
      currentFetchMode = mode;
    },
    getObservedRequests() {
      return [...observedRequests];
    },
    clearObservedRequests() {
      observedRequests.length = 0;
    },
    async start() {
      await new Promise((resolve, reject) => {
        server.listen(0, '127.0.0.1', err => (err ? reject(err) : resolve()));
      });
      const addr = server.address();
      return `http://127.0.0.1:${addr.port}`;
    },
    async close() {
      if (typeof server.closeAllConnections === 'function') {
        server.closeAllConnections();
      }
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise(resolve => server.close(resolve));
    }
  };
}

module.exports = {
  createDiagnosticApiPiServer,
  piHistory
};
