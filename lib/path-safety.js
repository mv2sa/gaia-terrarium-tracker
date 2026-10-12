'use strict';

const path = require('path');

function isWithinPath(parentPath, childPath) {
  const relative = path.relative(parentPath, childPath);
  return relative === '' || (!!relative && !relative.startsWith('..') && !path.isAbsolute(relative));
}

function pathInsideDir(candidatePath, dir) {
  const resolved = path.resolve(candidatePath);
  const resolvedDir = path.resolve(dir);
  return resolved === resolvedDir || resolved.startsWith(resolvedDir + path.sep);
}

module.exports = {
  isWithinPath,
  pathInsideDir
};
