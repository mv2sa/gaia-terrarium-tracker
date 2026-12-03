'use strict';

const { createHash } = require('node:crypto');
const { tryLockReportDirectory } = require('../report-directory-lock');
const { createJobSpool } = require('./spool');

const JOB = /^job-\d+-[0-9a-f]{16}$/;
const SNAPSHOT = /^sensor-authority-v10-snapshot-[A-Za-z0-9]{6}$/;
const SNAPSHOT_FILES = ['authority.db', 'authority.db-shm', 'authority.db-wal', 'authority.db-journal'];
const MARKER = '.weekly-job';
const REPORT_FILES = ['artifact.bin', 'wire.json'];
const proc = fd => `/proc/self/fd/${fd}`;

function createWeeklySpool({ fs, path, tmpdir, spoolRoot, notesDir }) {
  const installation = createHash('sha256').update(path.resolve(notesDir || '.')).digest('hex');
  const root = path.join(spoolRoot || tmpdir, `keeper-weekly-reports-${process.getuid()}-${installation}`);
  const flags = fs.constants.O_DIRECTORY | fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW;

  function privateDir(name) {
    const fd = fs.openSync(name, flags);
    try {
      const stat = fs.fstatSync(fd);
      if (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0) throw new Error('Unsafe weekly worker directory.');
      return fd;
    } catch (error) { fs.closeSync(fd); throw error; }
  }

  function ownedFile(file) {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    return stat?.isFile() && stat.uid === process.getuid() && stat.nlink === 1 && (stat.mode & 0o077) === 0;
  }

  function removeIfEmpty(name, fd) {
    const actual = fs.fstatSync(fd);
    const named = fs.lstatSync(name, { throwIfNoEntry: false });
    if (named?.dev === actual.dev && named.ino === actual.ino && !fs.readdirSync(proc(fd)).length) fs.rmdirSync(name);
  }

  function removeKnownFiles(fd, names) {
    for (const file of names) {
      const target = `${proc(fd)}/${file}`;
      if (ownedFile(target)) fs.unlinkSync(target);
    }
  }

  function clearJob(name, fd) {
    const directory = proc(fd);
    removeKnownFiles(fd, REPORT_FILES);
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (!entry.isDirectory() || !SNAPSHOT.test(entry.name)) continue;
      const child = `${directory}/${entry.name}`;
      const snapshot = privateDir(child);
      try {
        if (fs.fstatSync(snapshot).dev !== fs.fstatSync(fd).dev) continue;
        removeKnownFiles(snapshot, SNAPSHOT_FILES);
        removeIfEmpty(child, snapshot);
      } finally { fs.closeSync(snapshot); }
    }
    if (fs.readdirSync(directory).every(file => file === MARKER)) removeKnownFiles(fd, [MARKER]);
    removeIfEmpty(name, fd);
  }

  function sweep() {
    if (!fs.existsSync(root)) return;
    if (fs.realpathSync(root) !== root) throw new Error('Unsafe weekly worker root.');
    const rootFd = privateDir(root);
    try {
      for (const entry of fs.readdirSync(proc(rootFd), { withFileTypes: true })) {
        if (!entry.isDirectory() || !JOB.test(entry.name)) continue;
        const name = `${proc(rootFd)}/${entry.name}`;
        let fd;
        try {
          fd = privateDir(name);
          if (fs.fstatSync(fd).dev === fs.fstatSync(rootFd).dev && ownedFile(`${proc(fd)}/${MARKER}`) && tryLockReportDirectory(fd)) clearJob(name, fd);
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        } finally { if (fd !== undefined) fs.closeSync(fd); }
      }
    } finally { fs.closeSync(rootFd); }
  }

  function allocate(jobId) {
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    if (fs.realpathSync(root) !== root) throw new Error('Unsafe weekly worker root.');
    const rootFd = privateDir(root);
    let fd;
    try {
      const spool = createJobSpool({ fs, path, spoolRoot: root, jobId });
      fd = privateDir(spool.jobDir);
      const stat = fs.fstatSync(fd);
      const named = fs.lstatSync(`${proc(rootFd)}/${jobId}`);
      if (stat.dev !== named.dev || stat.ino !== named.ino || stat.dev !== spool.dev || stat.ino !== spool.ino || !tryLockReportDirectory(fd)) {
        throw new Error('Weekly worker allocation changed.');
      }
      // Nothing is written by a worker until the directory is marked under its lifetime lock.
      fs.writeFileSync(`${proc(fd)}/${MARKER}`, '', { flag: 'wx', mode: 0o600 });
      return { ...spool, fd, release() {
        if (fd === undefined) return;
        try { clearJob(spool.jobDir, fd); } finally { fs.closeSync(fd); fd = undefined; }
      } };
    } catch (error) {
      if (fd !== undefined) fs.closeSync(fd);
      throw error;
    } finally { fs.closeSync(rootFd); }
  }

  return { allocate, sweep };
}

module.exports = { createWeeklySpool };
