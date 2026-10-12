'use strict';

const { createHash } = require('crypto');
const { createHistoricalArchiveFiles, archiveFailure } = require('../historical-archive-files');

const TOKEN = /^[a-f0-9]{64}$/;

function createArchiveService(deps) {
  const { fs, path, notesDir, loadRegistry } = deps;
  const files = createHistoricalArchiveFiles({ fs, path });

  function scope(terrarium, tPaths) {
    // Demo is middleware-owned scope, not an enclosure naming convention. Real
    // registered enclosures may have any valid id, including a demo- prefix.
    if (tPaths?.demo === true) {
      throw archiveFailure(403, 'ARCHIVE_DEMO_UNAVAILABLE');
    }
    if (typeof terrarium !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(terrarium)) {
      throw archiveFailure(400, 'ARCHIVE_TERRARIUM_REQUIRED');
    }
    // Always consult the current strict registry, never a default/fallback resolver.
    const registry = loadRegistry({ strict: true });
    if (!registry.terrariums.some(entry => entry.id === terrarium)) {
      throw archiveFailure(404, 'ARCHIVE_TERRARIUM_NOT_FOUND');
    }
    if (tPaths && tPaths.terrariumId !== terrarium) throw archiveFailure(400, 'ARCHIVE_SCOPE_MISMATCH');
    return path.join(notesDir, terrarium);
  }

  function identifier(terrarium, entry) {
    return createHash('sha256').update(JSON.stringify([terrarium, entry.directory, entry.filename])).digest('hex');
  }

  function execute(operation) {
    try { return operation(); }
    catch (error) {
      const known = typeof error.code === 'string' && error.code.startsWith('ARCHIVE_');
      return {
        status: known ? error.status : 503,
        body: { error: 'Historical archive unavailable.', code: known ? error.code : 'ARCHIVE_UNAVAILABLE' }
      };
    }
  }

  function listArchive({ terrarium, tPaths, cursor, limit }) {
    return execute(() => {
      const root = scope(terrarium, tPaths);
      if (limit !== undefined && (typeof limit !== 'string' || !/^(?:[1-9]\d?|100)$/.test(limit))) {
        throw archiveFailure(400, 'ARCHIVE_INVALID_LIMIT');
      }
      if (cursor !== undefined && (typeof cursor !== 'string' || !TOKEN.test(cursor))) {
        throw archiveFailure(400, 'ARCHIVE_INVALID_CURSOR');
      }
      const count = limit === undefined ? 50 : Number(limit);
      const items = [];
      let cursorFound = cursor === undefined;
      files.scan(root, entry => {
        const id = identifier(terrarium, entry);
        const { fd, size } = files.openFile(entry.file);
        fs.closeSync(fd);
        if (id === cursor) cursorFound = true;
        if (cursor !== undefined && id <= cursor) return;
        items.push({ id, kind: entry.kind, filename: entry.filename, size_bytes: size });
        items.sort((a, b) => a.id.localeCompare(b.id));
        if (items.length > count + 1) items.pop();
      });
      if (!cursorFound) throw archiveFailure(400, 'ARCHIVE_INVALID_CURSOR');
      const more = items.length > count;
      if (more) items.pop();
      return { status: 200, body: { items, next_cursor: more ? items[items.length - 1].id : null } };
    });
  }

  function openDownload({ terrarium, tPaths, id }) {
    return execute(() => {
      const root = scope(terrarium, tPaths);
      if (typeof id !== 'string' || !TOKEN.test(id)) throw archiveFailure(400, 'ARCHIVE_INVALID_ID');
      let download;
      try {
        files.scan(root, entry => {
          if (identifier(terrarium, entry) !== id) return;
          const { stream, size } = files.streamFile(entry.file);
          download = { status: 200, item: { id, kind: entry.kind, filename: entry.filename, size_bytes: size }, stream };
        });
      } catch (error) {
        if (download) download.stream.destroy();
        if (error.code === 'ENOENT') throw archiveFailure(404, 'ARCHIVE_NOT_FOUND');
        throw error;
      }
      if (!download) throw archiveFailure(404, 'ARCHIVE_NOT_FOUND');
      return download;
    });
  }

  return { listArchive, openDownload };
}

module.exports = { createArchiveService };
