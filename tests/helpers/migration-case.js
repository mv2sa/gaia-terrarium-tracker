'use strict';

const fs = require('fs');

// Each parameterized scenario owns its fixture and backup. Preserve cleanup on
// assertion/migration failures without changing production transaction behavior.
async function withMigrationCase(createFixture, createBackupDir, run) {
  const fixture = createFixture();
  let backupDir;
  try {
    backupDir = createBackupDir();
    return await run({ ...fixture, backupDir });
  } finally {
    try {
      fs.rmSync(fixture.tempDir, { recursive: true, force: true });
    } finally {
      if (backupDir) fs.rmSync(backupDir, { recursive: true, force: true });
    }
  }
}

module.exports = { withMigrationCase };
