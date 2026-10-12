'use strict';

const { cameraOwnersFromRegistry, classifyCameraFrame, cameraOwnershipConfiguration } = require('./camera-filename');
const { createCameraArchiveEnumerator } = require('./camera-archive-enumerator');

function createOverviewTimelineCameras({ fs, path, root, scope, originals }) {
  const fail = () => { throw new Error('Camera enumeration unavailable'); };
  const archive = createCameraArchiveEnumerator({ fs, path });
  function resolve(context, reference) {
    const current = scope.current(context);
    if (current.demo) return fail();
    const relative = reference.relativePath;
    if (typeof relative !== 'string' || !/^\d{4}\/\d{2}\/\d{2}\/[^/]+$/.test(relative)) return fail();
    const expectedDate = relative.slice(0, 10).replaceAll('/', '-');
    const owner = classifyCameraFrame(path.basename(relative), cameraOwnersFromRegistry(current.raw), { expectedDate });
    if (owner.status !== 'owned' || owner.ownerId !== context.id) return fail();
    const source = originals.open({ root, relativePath: relative, lazy: true });
    const identity = source.identity; source.close();
    return { root, relativePath: relative, identity };
  }
  async function* frames(context, query, pending) {
    const current = scope.current(context);
    if (current.demo) return fail();
    for (let ancestor = path.resolve(root);;) {
      if (fs.lstatSync(ancestor).isSymbolicLink()) return fail();
      const parent = path.dirname(ancestor);
      if (parent === ancestor) break;
      ancestor = parent;
    }
    const owners = cameraOwnersFromRegistry(current.raw);
    let entries = 0;
    const started = Date.now();
    const candidates = new Map();
    for (const entry of archive.enumerate({ root, start: query?.start, end: query?.end, rejectSymlinks: true,
      stat: file => {
        const stat = fs.lstatSync(file);
        if (stat.isSymbolicLink()) return fail();
        return stat;
      } })) {
      if (entry.type === 'checkpoint') {
        if (++entries % 32 === 0) await new Promise(resolve => setImmediate(resolve));
        if (Date.now() - started > 4000 || context.signal?.aborted) return fail();
      } else if (entry.type === 'file') {
          const child = entry.relativePath;
          const expectedDate = child.split('/').slice(0, 3).join('-');
          const owner = classifyCameraFrame(entry.filename, owners, { expectedDate });
          if (owner.status !== 'owned') continue;
          if (pending) {
            if (!pending.has(owner.ownerId)) continue;
            const previous = candidates.get(owner.ownerId);
            if (!previous || owner.timestamp > previous.timestamp) candidates.set(owner.ownerId,
              { relativePath: child, filename: entry.filename, ownerId: owner.ownerId, timestamp: owner.timestamp, expectedDate });
            continue;
          }
          try {
            const source = originals.open({ root, relativePath: child, lazy: true });
            const identity = source.identity; source.close();
            yield { ownerId: owner.ownerId, relativePath: child, filename: entry.filename, identity, mtimeMs: identity.mtimeMs, expectedDate };
          } catch (_) { yield { ownerId: owner.ownerId, status: 'unavailable' }; }
      } else {
        for (const candidate of candidates.values()) {
        try {
          const source = originals.open({ root, relativePath: candidate.relativePath, lazy: true });
          const identity = source.identity; source.close();
          yield { ...candidate, identity, mtimeMs: identity.mtimeMs };
        } catch (_) { yield { ownerId: candidate.ownerId, status: 'unavailable' }; }
        pending.delete(candidate.ownerId);
        }
        candidates.clear();
        if (pending && !pending.size) return;
      }
    }
  }
  async function latest(context, ids) {
    const results = Object.fromEntries(ids.map(id => [id, { status: 'missing' }]));
    const configuration = cameraOwnershipConfiguration(cameraOwnersFromRegistry(scope.current(context).raw));
    for (const id of configuration.ambiguousOwnerIds || []) if (Object.hasOwn(results, id)) results[id] = { status: 'unavailable' };
    const pending = new Set(ids.filter(id => results[id].status !== 'unavailable'));
    if (!pending.size) return results;
    try {
      for await (const frame of frames(context, undefined, pending)) {
        results[frame.ownerId] = frame.status === 'unavailable' ? frame : { status: 'available', ...frame };
      }
    } catch (_) {
      // A budget/path failure in older history cannot erase owners already resolved
      // from a fully enumerated newer day. Only unfinished owners are unavailable.
      for (const id of pending) results[id] = { status: 'unavailable' };
    }
    return results;
  }
  return { frames, latest, resolve };
}
module.exports = { createOverviewTimelineCameras };
