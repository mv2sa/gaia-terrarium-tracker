'use strict';

const { randomUUID } = require('crypto');
const { fault } = require('./timeline-index-contract');

function createTimelineStorage({ fs, path, Database, cacheRoot }) {
  function directory(target) {
    if (typeof target !== 'string' || !path.isAbsolute(target) || path.resolve(target) !== target) {
      throw fault('TIMELINE_CACHE_UNSAFE');
    }
    let current = path.parse(target).root;
    for (const part of target.slice(current.length).split(path.sep).filter(Boolean)) {
      current = path.join(current, part);
      const stat = fs.lstatSync(current);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw fault('TIMELINE_CACHE_UNSAFE');
    }
    const stat = fs.lstatSync(target);
    if ((stat.mode & 0o077) !== 0 || stat.uid !== process.getuid()) throw fault('TIMELINE_CACHE_UNSAFE');
    return stat;
  }
  function same(target, expected, dir = false) {
    const stat = dir ? directory(target) : fs.lstatSync(target);
    if (stat.dev !== expected.dev || stat.ino !== expected.ino ||
        (!dir && (!stat.isFile() || stat.nlink !== 1))) throw fault('TIMELINE_CACHE_UNSAFE');
  }
  const rootStat = directory(cacheRoot);
  const home = path.join(cacheRoot, `timeline-${randomUUID()}`);
  fs.mkdirSync(home, { mode: 0o700 });
  const homeStat = directory(home);

  function verifyHome() {
    same(cacheRoot, rootStat, true);
    same(home, homeStat, true);
  }
  function allocate(entry) {
    verifyHome();
    entry.directory = path.join(home, randomUUID());
    fs.mkdirSync(entry.directory, { mode: 0o700 });
    entry.directoryStat = directory(entry.directory);
    entry.filename = path.join(entry.directory, 'snapshot.db');
    const fd = fs.openSync(entry.filename, fs.constants.O_CREAT | fs.constants.O_EXCL |
      fs.constants.O_RDWR | fs.constants.O_NOFOLLOW, 0o600);
    try {
      entry.fileStat = fs.fstatSync(fd);
      same(entry.filename, entry.fileStat);
    } finally { fs.closeSync(fd); }
    // better-sqlite3 opens by pathname. A fresh exclusive private directory, a precreated
    // O_NOFOLLOW file and verified ancestry are the boundary; no source/client path enters it.
    verify(entry);
    entry.db = new Database(entry.filename);
    entry.db.pragma('page_size = 4096');
    entry.db.pragma('journal_mode = DELETE');
    entry.db.pragma('cache_size = -1024');
    entry.db.pragma('temp_store = MEMORY');
    entry.db.pragma('synchronous = OFF');
  }
  function verify(entry) {
    verifyHome();
    same(entry.directory, entry.directoryStat, true);
    same(entry.filename, entry.fileStat);
  }
  function dispose(entry) {
    if (entry.db) { entry.db.close(); entry.db = null; }
    if (!entry.directoryStat) return;
    verifyHome();
    same(entry.directory, entry.directoryStat, true);
    if (entry.fileStat) {
      same(entry.filename, entry.fileStat);
      fs.unlinkSync(entry.filename);
      entry.fileStat = null;
    }
    // Never recursively remove directories or adopt unknown files, even under our home.
    fs.rmdirSync(entry.directory);
    entry.directoryStat = null;
  }
  function close() {
    verifyHome();
    fs.rmdirSync(home);
  }
  return { allocate, verify, dispose, close };
}

module.exports = { createTimelineStorage };
