'use strict';

const express = require('express');
const { createArchiveService } = require('../lib/services/archive');

// Mount after central local-auth, terrarium/demo scoping and Owner authorization.
// This router deliberately does not create a second authentication authority.
function createArchiveRouter(deps) {
  const service = deps.archiveService || createArchiveService(deps);
  const router = (deps.createRouter || express.Router)();

  function unavailable(res) {
    res.removeHeader('Content-Disposition');
    res.removeHeader('Content-Type');
    res.status(503).json({ error: 'Historical archive unavailable.', code: 'ARCHIVE_UNAVAILABLE' });
  }

  function handle(download) {
    return (req, res) => {
      res.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      let source;
      try {
        const args = { ...req.query, tPaths: req.tPaths };
        const result = download ? service.openDownload(args) : service.listArchive(args);
        if (!download || result.status !== 200) return res.status(result.status).json(result.body);
        source = result.stream;
        res.set({
          'Content-Type': 'application/octet-stream',
          'Content-Disposition': `attachment; filename="${result.item.filename}"`
        });
        // The service bounds reads to the initial size and rejects short reads
        // before normal completion. Keep chunked framing so errors abort cleanly.
        const failStream = () => {
          source.destroy();
          if (res.headersSent) res.destroy();
          else unavailable(res);
        };
        source.once('error', failStream);
        source.once('close', () => {
          if (!source.readableEnded && !res.destroyed && !res.writableEnded) failStream();
        });
        res.once('close', () => source.destroy());
        return deps.pipeStream ? deps.pipeStream(source, res, failStream) : source.pipe(res);
      } catch (_) {
        if (source) source.destroy();
        if (res.headersSent) res.destroy();
        else unavailable(res);
      }
    };
  }

  router.get('/api/archive', handle(false));
  router.get('/api/archive/download', handle(true));
  return router;
}

module.exports = { createArchiveRouter };
