'use strict';

// Neutral filesystem traversal only. Callers own classification, source identity,
// error policy and mtime/timestamp selection. Checkpoints let asynchronous callers
// yield without maintaining a second walker; synchronous legacy APIs stay synchronous.
function createCameraArchiveEnumerator({ fs, path }) {
  function* enumerate({ root, mode = 'dated', start = '', end = '', stat = file => fs.statSync(file),
    rejectSymlinks = false, maxEntries = 100000, maxDepth = 128, eligible }) {
    let visited = 0;
    function* walk(directory, relative, depth) {
      if (depth > maxDepth) throw new Error('Camera archive depth exceeded');
      const directoryStat = stat(directory);
      if (!directoryStat) return;
      if (!directoryStat.isDirectory()) throw new Error('Camera archive directory unavailable');
      const handle = fs.opendirSync(directory, { bufferSize: 32 });
      const children = [], recursive = [];
      try {
        let entry;
        while ((entry = handle.readSync()) !== null) {
          if (++visited > maxEntries) throw new Error('Camera archive entry budget exceeded');
          yield { type: 'checkpoint' };
          if (rejectSymlinks && entry.isSymbolicLink()) throw new Error('Camera archive symlink unavailable');
          const file = path.join(directory, entry.name), child = relative ? `${relative}/${entry.name}` : entry.name;
          // Prune only canonical date-tree prefixes. Legacy undated trees retain
          // recursive behavior; callers still apply exact filename/time filtering.
          if (/^\d{4}(?:\/\d{2}){0,2}$/.test(child)) {
            const date = child.replaceAll('/', '-');
            if ((start && date < start.slice(0, date.length)) || (end && date > end.slice(0, date.length))) continue;
          }
          if (mode === 'recursive') {
            if (!entry.isDirectory() && eligible && !eligible({ path: file, relativePath: child, filename: entry.name })) continue;
            recursive.push({ file, child, filename: entry.name }); continue;
          }
          if (mode === 'dated' && depth < 3) {
            if (!(depth === 0 ? /^\d{4}$/ : /^\d{2}$/).test(entry.name)) continue;
            const info = stat(file);
            if (!info || !info.isDirectory()) continue;
            children.push({ file, child });
          } else {
            if (eligible && !eligible({ path: file, relativePath: child, filename: entry.name })) continue;
            const info = stat(file);
            if (!info) continue;
            if (!info.isDirectory() && info.isFile()) yield { type: 'file', path: file, relativePath: child, filename: entry.name, stat: info };
          }
        }
      } finally { handle.closeSync(); }
      // Preserve legacy readdirSync's lexical DFS ordering, bounded by maxEntries.
      for (const entry of recursive.sort((a, b) => a.filename < b.filename ? -1 : 1)) {
        const info = stat(entry.file);
        if (!info) continue;
        if (info.isDirectory()) yield* walk(entry.file, entry.child, depth + 1);
        else if (info.isFile()) yield { type: 'file', path: entry.file, relativePath: entry.child, filename: entry.filename, stat: info };
      }
      for (const child of children.sort((a, b) => b.child.localeCompare(a.child))) {
        yield* walk(child.file, child.child, depth + 1);
      }
      if (mode === 'day' || (mode === 'dated' && depth === 3)) {
        yield { type: 'dayEnd', relativePath: relative };
      }
    }
    yield* walk(root, '', 0);
  }
  return { enumerate };
}

module.exports = { createCameraArchiveEnumerator };
