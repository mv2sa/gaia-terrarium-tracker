'use strict';

const path = require('path');

const ATTEMPT = /^restore-attempt-([1-9]\d*)-[A-Za-z0-9]{6}$/;
const OWNER = '.restore-attempt-owner.json';

function writeRestoreAttemptOwner(root, fs) {
  const file = path.join(root, OWNER);
  fs.writeFileSync(file, JSON.stringify({ version: 1, pid: process.pid, name: path.basename(root) }), { flag: 'wx', mode: 0o600 });
  return fs.lstatSync(file);
}

function removeRestoreAttemptOwner(root, expected, fs) {
  const file = path.join(root, OWNER), actual = fs.lstatSync(file);
  if (!expected || !actual.isFile() || actual.isSymbolicLink() || actual.dev !== expected.dev || actual.ino !== expected.ino) {
    throw new Error('Restore attempt owner changed.');
  }
  fs.unlinkSync(file);
}

function safePrivateTree(root, fs, count = { value: 0 }) {
  const stat = fs.lstatSync(root);
  if (++count.value > 12000 || stat.uid !== process.getuid() || (stat.mode & 0o077) || stat.isSymbolicLink()) return false;
  if (stat.isFile()) return stat.nlink === 1;
  if (!stat.isDirectory()) return false;
  return fs.readdirSync(root).every(name => safePrivateTree(path.join(root, name), fs, count));
}

function sweepRestoreAttempts(stagingDir, fs) {
  const retainedPaths = [];
  for (const name of fs.readdirSync(stagingDir)) {
    const match = ATTEMPT.exec(name);
    if (!match) continue;
    const root = path.join(stagingDir, name);
    try {
      const ownerPath = path.join(root, OWNER), ownerStat = fs.lstatSync(ownerPath);
      if (!ownerStat.isFile() || ownerStat.isSymbolicLink() || ownerStat.size > 512 ||
          ownerStat.uid !== process.getuid() || (ownerStat.mode & 0o077)) throw new Error('Unknown restore attempt owner.');
      const fd = fs.openSync(ownerPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      let owner;
      try {
        const opened = fs.fstatSync(fd);
        if (opened.dev !== ownerStat.dev || opened.ino !== ownerStat.ino) throw new Error('Restore attempt owner changed.');
        owner = JSON.parse(fs.readFileSync(fd, 'utf8'));
      } finally { fs.closeSync(fd); }
      if (owner.version !== 1 || owner.name !== name || owner.pid !== Number(match[1])) throw new Error('Unknown restore attempt owner.');
      let dead = false;
      try { process.kill(owner.pid, 0); }
      catch (error) { dead = error.code === 'ESRCH'; }
      if (!dead || fs.realpathSync(root) !== root || !safePrivateTree(root, fs)) {
        retainedPaths.push(root); continue;
      }
      // Only a private server-marked namespace whose exact owner is proven dead
      // reaches recursive cleanup. Uploads, locks and protected sidecars never do.
      fs.rmSync(root, { recursive: true });
    } catch (_) { retainedPaths.push(root); }
  }
  return { cleanupComplete: retainedPaths.length === 0, retainedPaths };
}

module.exports = { writeRestoreAttemptOwner, removeRestoreAttemptOwner, sweepRestoreAttempts };
