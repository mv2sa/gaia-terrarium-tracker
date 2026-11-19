'use strict';

const crypto = require('crypto');

function ancestorIdentities(fs, path, value) {
  const identities = new Map();
  for (let cursor = value; ; cursor = path.dirname(cursor)) {
    const stat = fs.lstatSync(cursor, { bigint: true, throwIfNoEntry: false });
    if (stat) identities.set(cursor, `${stat.dev}:${stat.ino}`);
    if (cursor === path.dirname(cursor)) return identities;
  }
}

function rootsAlias(fs, path, root, rootEntries, other) {
  const otherEntries = ancestorIdentities(fs, path, other);
  const rootIdentity = rootEntries.get(root);
  const otherIdentity = otherEntries.get(other);
  return (rootIdentity && [...otherEntries.values()].includes(rootIdentity)) ||
    (otherIdentity && [...rootEntries.values()].includes(otherIdentity));
}

function mediaQualityCacheLocation({ fs, path, os, notesDir, env = {}, protectedRoots = [], dbPath }) {
  const configured = env.MEDIA_QUALITY_CACHE_DIR;
  let root;
  if (configured !== undefined && configured !== '') {
    if (!path.isAbsolute(configured) || path.resolve(configured) !== configured) {
      throw new Error('MEDIA_QUALITY_CACHE_DIR must be an absolute normalized path.');
    }
    root = configured;
  } else if (notesDir && path.isAbsolute(notesDir)) {
    const installation = crypto.createHash('sha256').update(path.resolve(notesDir)).digest('hex').slice(0, 16);
    root = path.join(path.dirname(path.resolve(notesDir)), `.gaia-media-quality-cache-${installation}`);
  } else {
    root = path.join(os.tmpdir(), 'gaia-media-quality-cache');
  }
  if (dbPath) root = path.dirname(dbPath);
  const target = dbPath || path.join(root, 'media-quality.sqlite3');
  if (!path.isAbsolute(target) || path.resolve(target) !== target) throw new Error('Media quality cache database path must be absolute and normalized.');
  if (path.dirname(target) !== root) throw new Error('Media quality cache database must be directly inside its dedicated root.');
  const inside = (a, b) => {
    const relative = path.relative(a, b);
    return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
  };
  const overlaps = (a, b) => inside(a, b) || inside(b, a);
  function resolveExistingPrefix(value, requireCanonical = false) {
    for (let cursor = value; ; cursor = path.dirname(cursor)) {
      try {
        const stat = fs.lstatSync(cursor);
        const resolved = fs.realpathSync(cursor);
        if (requireCanonical && (!stat.isDirectory() || resolved !== cursor)) {
          throw new Error('Media quality cache root cannot have a symlinked ancestor.');
        }
        return path.resolve(resolved, path.relative(cursor, value));
      } catch (error) {
        if (error.code !== 'ENOENT' || cursor === path.dirname(cursor)) throw error;
        // ENOENT on a dangling symlink is not permission to create through it.
        if (requireCanonical && fs.lstatSync(cursor, { throwIfNoEntry: false })?.isSymbolicLink()) {
          throw new Error('Media quality cache root cannot have a symlinked ancestor.');
        }
      }
    }
  }
  resolveExistingPrefix(root, true);
  const rootEntries = ancestorIdentities(fs, path, root);
  for (const protectedPath of protectedRoots) {
    if (!protectedPath) continue;
    if (!path.isAbsolute(protectedPath)) throw new Error('Protected storage path must be absolute.');
    const realProtected = resolveExistingPrefix(path.resolve(protectedPath));
    if (overlaps(root, protectedPath) || overlaps(root, realProtected) || rootsAlias(fs, path, root, rootEntries, realProtected)) {
      throw new Error('Media quality cache must be separate from protected application storage.');
    }
  }
  return { root, dbPath: target };
}

module.exports = { mediaQualityCacheLocation };
