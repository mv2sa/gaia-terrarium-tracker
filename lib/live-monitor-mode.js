'use strict';

const nodeFs = require('fs');
const nodePath = require('path');
const crypto = require('crypto');

function liveMonitorModeError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function liveMonitorModeFile(notesDir, pathImpl = nodePath) {
  if (typeof notesDir !== 'string' || !notesDir.trim()) {
    throw liveMonitorModeError('LIVE_MONITOR_MODE_INVALID', 'notesDir is required.');
  }
  return pathImpl.join(notesDir, 'live-monitor-mode.json');
}

function readLiveMonitorMode({ notesDir, fs: fsImpl = nodeFs, path: pathImpl = nodePath } = {}) {
  let file;
  try {
    file = liveMonitorModeFile(notesDir, pathImpl);
  } catch (_) {
    return { enabled: false };
  }

  let content;
  try {
    content = fsImpl.readFileSync(file, 'utf8');
  } catch (_) {
    return { enabled: false };
  }

  try {
    const parsed = JSON.parse(content);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || typeof parsed.enabled !== 'boolean') {
      return { enabled: false };
    }
    return { enabled: parsed.enabled };
  } catch (_) {
    return { enabled: false };
  }
}

function writeLiveMonitorMode({ notesDir, fs: fsImpl = nodeFs, path: pathImpl = nodePath, enabled } = {}) {
  const file = liveMonitorModeFile(notesDir, pathImpl);
  if (typeof enabled !== 'boolean') {
    throw liveMonitorModeError('LIVE_MONITOR_MODE_INVALID', 'enabled must be a boolean.');
  }

  const payload = JSON.stringify({ enabled: Boolean(enabled) }, null, 2) + '\n';
  const dir = pathImpl.dirname(file);
  const nonce = crypto.randomBytes(8).toString('hex');
  const tempFile = pathImpl.join(dir, `.live-monitor-mode.${process.pid}.${Date.now()}.${nonce}.tmp`);

  try {
    fsImpl.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fsImpl.writeFileSync(tempFile, payload, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    fsImpl.renameSync(tempFile, file);
  } catch (err) {
    try { fsImpl.unlinkSync(tempFile); } catch (_) {}
    throw liveMonitorModeError('LIVE_MONITOR_MODE_WRITE_FAILED', 'Failed to write live monitor mode.', err);
  }

  return { enabled };
}

module.exports = {
  liveMonitorModeFile,
  readLiveMonitorMode,
  writeLiveMonitorMode,
  liveMonitorModeError
};
