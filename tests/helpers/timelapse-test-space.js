'use strict';

// Keep real filesystem operations and production budget arithmetic. Success-path
// fixtures supply capacity independently of unrelated host filesystem usage.
function spaciousStatfs() {
  return { bsize: 4096, blocks: 16 * 1024 * 1024, bavail: 8 * 1024 * 1024 };
}

module.exports = { spaciousStatfs };
