'use strict';

const fs = require('node:fs');

// Resolve the live descriptor only to target a fault. Always pass the original
// argument through to writeFileSync, including for non-restore writes.
module.exports = file => typeof file === 'number' ? fs.readlinkSync(`/proc/self/fd/${file}`) : String(file);
