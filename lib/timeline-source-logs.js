'use strict';

const { TextDecoder } = require('util');
const { sourceFailure, validDate, fileIdentity } = require('./timeline-source-common');

function createSourceLogs({ fs, path, openOriginal, limits }) {
  async function* files(root, matches, spend) {
    let directory;
    try {
      // Refuse symlinked roots/ancestors before enumeration as well as at descriptor open.
      let ancestor = path.resolve(root);
      for (;;) {
        if ((await fs.promises.lstat(ancestor)).isSymbolicLink()) throw sourceFailure('TIMELINE_SOURCE_INVALID_PATH');
        const parent = path.dirname(ancestor);
        if (parent === ancestor) break;
        ancestor = parent;
      }
      directory = await fs.promises.opendir(root);
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
    for await (const entry of directory) {
      await spend('maxEntries');
      const name = entry.name;
      if (typeof name !== 'string' || /[\0\\/]/.test(name) || name === '.' || name === '..') {
        throw sourceFailure('TIMELINE_SOURCE_INVALID_PATH');
      }
      if (!matches(name)) continue;
      const stat = await fs.promises.lstat(path.join(root, name));
      if (stat.isSymbolicLink() || !stat.isFile()) continue;
      yield { name, stat, identity: fileIdentity(stat) };
    }
  }

  function logName(name) {
    return typeof name === 'string' && name.slice(10) === '-observations.jsonl' && validDate(name.slice(0, 10));
  }

  function parseLine(bytes, line) {
    try {
      const row = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
      if (row && typeof row === 'object' && !Array.isArray(row)) return { row, line };
    } catch (_) { /* Invalid UTF-8 and malformed rows are not evidence; originals are untouched. */ }
    return null;
  }

  async function* rows(root, file, spend) {
    let original;
    let received = 0;
    let pending = Buffer.alloc(0);
    let line = 0;
    try {
      original = await openOriginal.open({ root, relativePath: file.name, expectedIdentity: file.identity, lazy: true });
      await spend('maxLogBytes', original.size);
      for await (const chunk of original.stream) {
        await spend('maxLogBytes', 0);
        received += chunk.length;
        if (received > original.size) throw sourceFailure('TIMELINE_SOURCE_CHANGED');
        let start = 0;
        while (start < chunk.length) {
          const newline = chunk.indexOf(10, start);
          const end = newline === -1 ? chunk.length : newline;
          if (pending.length + end - start > limits.maxLineBytes) throw sourceFailure('TIMELINE_SOURCE_LIMIT');
          pending = Buffer.concat([pending, chunk.subarray(start, end)]);
          if (newline === -1) break;
          await spend('maxRecords');
          const parsed = parseLine(pending, ++line);
          pending = Buffer.alloc(0);
          if (parsed) yield parsed;
          start = end + 1;
        }
      }
      if (pending.length) {
        await spend('maxRecords');
        const parsed = parseLine(pending, ++line);
        if (parsed) yield parsed;
      }
      if (received !== original.size) throw sourceFailure('TIMELINE_SOURCE_CHANGED');
      // Reopen through the same safe boundary: size, inode, mtime and ctime must still match.
      const verified = await openOriginal.open({ root, relativePath: file.name,
        expectedIdentity: original.identity, lazy: true });
      await verified.close();
    } catch (error) {
      if (['MEDIA_CHANGED', 'MEDIA_SHORT_READ', 'ENOENT'].includes(error.code)) throw sourceFailure('TIMELINE_SOURCE_CHANGED');
      throw error;
    } finally {
      await original?.close();
    }
  }
  return { files, logName, rows };
}

module.exports = { createSourceLogs };
