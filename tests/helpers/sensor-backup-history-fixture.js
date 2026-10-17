'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createExportRestoreMaterialization } = require('./bw07-two-server-dla');

const SAMPLE_REGISTRY = Object.freeze({
  version: 1,
  terrariums: Object.freeze([
    Object.freeze({ id: 'terra', name: 'Terrarium terra' }),
    Object.freeze({ id: 'desert-2', name: 'Desert Vivarium' })
  ])
});

async function createBackupHistoryTestFixture(prefix = 'sensor-backup-hist-') {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.chmodSync(tmpRoot, 0o700);

  const materialization = await createExportRestoreMaterialization(tmpRoot);
  if (materialization.dla && materialization.dla.open) materialization.dla.close();
  if (materialization.r1 && materialization.r1.open) materialization.r1.close();
  if (materialization.source && materialization.source.open) materialization.source.close();

  const dlaPath = materialization.dlaPath;

  function cleanup() {
    if (tmpRoot && fs.existsSync(tmpRoot)) {
      try {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      } catch (_) {}
    }
  }

  return {
    tmpRoot,
    dlaPath,
    sampleRegistry: SAMPLE_REGISTRY,
    cleanup
  };
}

module.exports = {
  createBackupHistoryTestFixture
};
