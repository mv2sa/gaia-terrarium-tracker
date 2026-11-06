'use strict';

const { registerPublicationR1R2Tests } = require('./backup-key-material-r1-r2-regressions');
const { registerFilesystemRepairTests } = require('./backup-key-material-r4-r6-regressions');

function registerFixtureFilesystemRegressions(dependencies) {
  registerPublicationR1R2Tests(dependencies);
  registerFilesystemRepairTests(dependencies);
}

module.exports = { registerFixtureFilesystemRegressions };
