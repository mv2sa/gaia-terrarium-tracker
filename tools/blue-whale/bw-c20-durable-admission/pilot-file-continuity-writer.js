'use strict';

const fs = require('fs');
const path = require('path');
const { writeFileAtomicDurable, fsyncDirectory } = require('../../../lib/atomic-write');
const { pinnedBytes } = require('./pilot-recovery-source');

// Callers may construct independent writers, but only the owning protocol supplies a
// retain closure capable of updating its protected, active operation.
function createWitnessedDurableWriter({ authorityRoot, roots, transactionId, version, plans, assertOperation, retain }) {
  const targets = new Map([
    [path.join(roots.N, 'keeper-continuity/events.json'), { role: 'continuity', bytes: plans.events }],
    [path.join(roots.N, 'keeper-continuity/reservations.json'), { role: 'reservations', bytes: plans.sidecar }]
  ]);
  return function write(nativeFs, file, content, options = {}) {
    assertOperation();
    const target = path.resolve(file), plan = targets.get(target);
    const bytes = Buffer.isBuffer(content) ? content : Buffer.from(String(content));
    if (nativeFs !== fs || !plan?.bytes || !bytes.equals(plan.bytes) || options.mode && options.mode !== 0o600) {
      throw new Error('Native durable write is outside its protected canonical plan');
    }
    const facade = Object.create(fs);
    facade.renameSync = (temporary, destination) => {
      assertOperation();
      if (path.resolve(destination) !== target || path.dirname(temporary) !== path.dirname(target)) throw new Error('Native temporary target changed');
      const actual = pinnedBytes(temporary, 1);
      if (!actual.bytes.equals(plan.bytes)) throw new Error('Native temporary inode bytes differ from protected plan');
      const descriptor = fs.openSync(temporary, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      try { fs.fsyncSync(descriptor); } finally { fs.closeSync(descriptor); }
      const directory = path.join(authorityRoot, 'allocations');
      require('./pilot-file-security').privateDirectory(directory);
      const linkPath = path.join(directory, `${plan.role}-${version}-${actual.dev}-${actual.ino}.allocation`);
      fs.linkSync(temporary, linkPath);
      fsyncDirectory(fs, directory);
      const linked = pinnedBytes(linkPath, 2);
      if (linked.dev !== actual.dev || linked.ino !== actual.ino || linked.sha256 !== actual.sha256) throw new Error('Retained native temporary inode changed');
      const witness = Object.freeze({ transactionId, role: plan.role, version, dev: actual.dev, ino: actual.ino,
        size: actual.size, sha256: actual.sha256, linkPath, targetPath: target });
      retain(witness);
      assertOperation();
      fs.renameSync(temporary, destination);
      const published = pinnedBytes(destination, 2);
      if (published.dev !== actual.dev || published.ino !== actual.ino || published.sha256 !== actual.sha256) throw new Error('Native publication allocation changed');
    };
    return writeFileAtomicDurable(facade, target, bytes, { mode: 0o600 });
  };
}

module.exports = { createWitnessedDurableWriter };
