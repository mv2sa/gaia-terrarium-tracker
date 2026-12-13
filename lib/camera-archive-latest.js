'use strict';

const { selectOwnedCameraFrames, cameraConfigurationError } = require('./camera-filename');

async function findLatestImagesAsync({ archive, fs, timelapseDir, targets, cameraOwners, strict = true, signal = null, yieldEvery = 32 }) {
  const pathsById = new Map(), errorsById = new Map(), latestById = new Map();
  let aborted = Boolean(signal?.aborted), matchedIds = [], steps = 0;
  if (aborted) return { pathsById, errorsById, aborted };
  if (strict) fs.statSync(timelapseDir);
  else if (!fs.existsSync(timelapseDir)) return { pathsById, errorsById, aborted };
  if (!Array.isArray(cameraOwners)) return { pathsById, errorsById, aborted };
  const pending = new Map(targets.map(target => [target.id, target]));
  if (!pending.size) return { pathsById, errorsById, aborted };
  const eligible = entry => {
    matchedIds = [];
    if (!entry.filename.toLowerCase().endsWith('.jpg') || entry.filename.startsWith('.')) return false;
    const parts = entry.relativePath.split('/');
    const expectedDate = parts.length >= 4 ? parts.slice(0, 3).join('-') : null;
    for (const [id, target] of pending) {
      const selection = selectOwnedCameraFrames([entry.filename], { cameraOwners, cameraPrefix: target.cameraPrefix, expectedDate });
      if (selection.configurationError) {
        errorsById.set(id, cameraConfigurationError(selection.configurationError)); pending.delete(id);
      } else if (selection.selected.length) matchedIds.push(id);
    }
    return matchedIds.length > 0;
  };
  let traversalError = null;
  try {
    for (const entry of archive.enumerate({ root: timelapseDir, eligible })) {
      if (entry.type === 'checkpoint') {
        if (signal?.aborted) { aborted = true; break; }
        if (++steps % yieldEvery === 0) {
          await new Promise(resolve => setImmediate(resolve));
          if (signal?.aborted) { aborted = true; break; }
        }
      } else if (entry.type === 'file') {
        for (const id of matchedIds) {
          const prev = latestById.get(id);
          if (!prev || entry.stat.mtimeMs > prev.stat.mtimeMs ||
              (entry.stat.mtimeMs === prev.stat.mtimeMs && entry.filename < prev.filename)) latestById.set(id, entry);
        }
      } else if (entry.type === 'dayEnd') {
        for (const id of pending.keys()) if (latestById.has(id)) pending.delete(id);
        if (!pending.size) break;
      }
    }
  } catch (error) {
    traversalError = error;
    for (const id of pending.keys()) errorsById.set(id, error);
  }
  for (const [id, entry] of latestById) if ((!aborted && !traversalError) || !pending.has(id)) pathsById.set(id, entry.path);
  return { pathsById, errorsById, aborted };
}

module.exports = { findLatestImagesAsync };
