'use strict';

// Give just this writer a view of its injected filesystem. A successful
// rename makes the destination visible before the directory sync can fail.
// This signal is never a durable job checkpoint or permission to replay.
function observeRestoreRename(fs, destination, visible) {
  if (!visible) return fs;
  return Object.create(fs, { renameSync: { value(source, target) {
    const result = fs.renameSync(source, target);
    if (target === destination) visible();
    return result;
  } } });
}

module.exports = { observeRestoreRename };
