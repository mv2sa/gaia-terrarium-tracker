'use strict';

const fs = require('fs');
const path = require('path');

const LOCATIONS = Object.freeze(['/usr/bin/gh', '/usr/local/bin/gh', '/snap/bin/gh']);
function refused(code) {
  throw Object.assign(new Error('Trusted GitHub CLI unavailable; inspect delivery doctor prerequisites.'), { code });
}

// Validate the full symlink chain, not just realpath's final inode. Symlink mode
// bits are not access control on Linux; their ownership and parent directories are.
function provenance(file, io) {
  const records = [];
  let links = 0;
  function visit(absolute) {
    const parts = absolute.split('/').filter(Boolean);
    let current = '/';
    for (let index = -1; index < parts.length; index++) {
      if (index >= 0) current = path.join(current, parts[index]);
      const stat = io.lstatSync(current);
      if (stat.uid !== 0) refused('TOOL_UNTRUSTED');
      const link = stat.isSymbolicLink();
      if (!link && (stat.mode & 0o022)) refused('TOOL_UNTRUSTED');
      const target = link ? io.readlinkSync(current) : null;
      records.push([current, stat.dev, stat.ino, stat.mode, stat.uid, stat.size, stat.mtimeMs, stat.ctimeMs, target]);
      if (link) {
        if (++links > 40) refused('TOOL_UNTRUSTED');
        // Do not lexically normalize parent traversal across an uninspected link.
        if (target.split('/').includes('..')) refused('TOOL_UNTRUSTED');
        return visit(path.resolve(path.dirname(current), target, ...parts.slice(index + 1)));
      }
      if (index < parts.length - 1) {
        if (!stat.isDirectory()) refused('TOOL_UNTRUSTED');
      } else if (!stat.isFile() || !(stat.mode & 0o111)) refused('TOOL_UNTRUSTED');
    }
    return current;
  }
  const canonical = visit(file);
  io.accessSync(file, fs.constants.X_OK);
  return JSON.stringify({ canonical, records });
}

/** Fixed locations only: never inherited PATH, user scripts, or caller argv.
 * Returns {executable,verify()->executable}. Revalidate immediately before launch.
 * Preserve the invocation alias (not realpath) for snap's argv[0] dispatch.
 * fsImpl is a programmatic test seam, not a command-line path override.
 */
function resolveGithubCli({ fsImpl = fs } = {}) {
  for (const executable of LOCATIONS) {
    let pinned;
    try { pinned = provenance(executable, fsImpl); }
    catch (error) {
      if (error.code === 'ENOENT') continue;
      refused('TOOL_UNTRUSTED');
    }
    return Object.freeze({ executable, verify() {
      try {
        if (provenance(executable, fsImpl) !== pinned) refused('TOOL_CHANGED');
        return executable;
      } catch (_) { refused('TOOL_CHANGED'); }
    } });
  }
  refused('TOOL_UNAVAILABLE');
}
module.exports = { resolveGithubCli, provenance };
