'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

// Explicit allowlist: no npm script-shell/config, Node preload/options, Git config/alternate
// index injection, or loader variables reach context-check subprocesses.
function hookEnvironment(input = process.env) {
  return Object.fromEntries(['PATH', 'HOME', 'DESIGN_REVIEWED'].filter(key => input[key] !== undefined)
    .map(key => [key, input[key]]).concat([['LC_ALL', 'C'], ['GIT_OPTIONAL_LOCKS', '0']]));
}

function safeIndexPath(cwd, file) {
  if (typeof file !== 'string' || !file || file.includes('\0') || file.split(path.sep).includes('..')) {
    throw new Error('Unsafe index path');
  }
  const absolute = path.resolve(cwd, file);
  // Do not accept symlink aliases (including a symlink in a parent directory), directories,
  // missing files, or lexical traversal even when they appear to reach the ordinary index.
  if (fs.realpathSync(absolute) !== absolute || !fs.lstatSync(absolute).isFile()) {
    throw new Error('Unsafe index path');
  }
  return absolute;
}

function assertCanonicalIndex({ cwd, execImpl, inputEnv }) {
  if (inputEnv.GIT_INDEX_FILE === undefined) return;
  try {
    const root = fs.realpathSync(cwd);
    // Git supplies GIT_INDEX_FILE even for ordinary commits. Resolve the repository's own
    // index without that override or inherited config injection, including linked worktrees.
    const canonical = execImpl('git', ['rev-parse', '--git-path', 'index'], {
      cwd: root, encoding: 'utf8',
      env: { ...hookEnvironment(inputEnv), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: os.devNull }
    }).replace(/\n$/, '');
    if (safeIndexPath(root, inputEnv.GIT_INDEX_FILE) === safeIndexPath(root, canonical)) return;
  } catch (_) {
    // An unresolvable or unsafe supplied index must never fall back to the ordinary index.
  }
  throw new Error('Alternate or unsafe GIT_INDEX_FILE is unsupported (including git commit --only). ' +
    'Stage the intended full candidate, then run a normal git commit without path arguments or an index override.');
}

module.exports = { hookEnvironment, assertCanonicalIndex };
