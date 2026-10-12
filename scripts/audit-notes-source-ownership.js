#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const { createSourceOwnershipDiagnostic } = require('../lib/source-ownership');

function optionValue(argv, name) {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : null;
}

function main({
  argv = process.argv.slice(2),
  env = process.env,
  logger = console
} = {}) {
  const notesDir = optionValue(argv, '--notes-dir') || env.NOTES_DIR;
  if (!notesDir) {
    logger.error('Usage: audit-notes-source-ownership.js --notes-dir <configured-notes-root>');
    return 2;
  }
  const report = createSourceOwnershipDiagnostic({ fs, path }).auditNotesRoot(notesDir);
  logger.log(JSON.stringify(report, null, 2));
  return report.clean ? 0 : 1;
}

if (require.main === module) {
  process.exitCode = main();
}

module.exports = { optionValue, main };
