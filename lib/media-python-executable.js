'use strict';

const fs = require('fs');
const path = require('path');

// Configuration and startup PATH are operator authority, never request input. Resolve once
// before constructing the restricted child environment. Keep the lexical venv executable:
// realpath may point to system Python and silently discard that venv's site packages.
function resolveMediaPython({ python = 'python3', startupPath = process.env.PATH, fsImpl = fs, pathImpl = path } = {}) {
  if (typeof python !== 'string' || !python || /[\0\r\n]/.test(python)) throw new TypeError('Invalid configured media interpreter');
  const absolute = pathImpl.isAbsolute(python);
  if (!absolute && /[\\/]/.test(python)) throw new TypeError('Media interpreter must be absolute or a simple command name');
  const directories = absolute ? [] : typeof startupPath === 'string' ? startupPath.split(pathImpl.delimiter) : [];
  if (!absolute && (!directories.length || directories.some(directory => !pathImpl.isAbsolute(directory)))) throw new TypeError('Media startup PATH must contain only absolute directories');
  const candidates = absolute ? [python] : directories.map(directory => pathImpl.join(directory, python));
  for (const candidate of candidates) {
    try {
      if (!fsImpl.statSync(candidate).isFile()) continue;
      fsImpl.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR', 'EACCES'].includes(error.code)) throw error;
    }
  }
  throw new Error('Configured media Python interpreter is unavailable');
}

module.exports = { resolveMediaPython };
