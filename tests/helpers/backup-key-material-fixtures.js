'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createFixtureKeyAdapter } = require('../../lib/backup-key-material');

function uuid(number) { return `00000000-0000-4000-8000-${number.toString(16).padStart(12, '0')}`; }

function fixtureFs(overrides = {}) {
  return Object.assign(Object.create(fs), overrides);
}

function makeMaterialFixture({ assertAuthority = () => true, fsImpl, extraDataRoots = [], extraDataRootNames = [] } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'c07b-key-material-'));
  fs.chmodSync(root, 0o700);
  const notesDir = path.join(root, 'notes');
  const authDir = path.join(notesDir, 'auth');
  const protectedRoot = path.join(authDir, 'backup-keys');
  const recoveryRoot = path.join(root, 'recovery');
  const resolvedExtraRoots = [...extraDataRoots, ...extraDataRootNames.map(name => path.join(root, name))];
  for (const directory of [notesDir, authDir, protectedRoot, recoveryRoot, ...resolvedExtraRoots]) {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    fs.chmodSync(directory, 0o700);
  }
  const dataRoots = Object.freeze([notesDir, ...resolvedExtraRoots]);
  const options = { modelId: uuid(1), notesDir, protectedRoot, recoveryRoot, dataRoots, assertAuthority };
  if (fsImpl) options.fsImpl = fsImpl;
  const adapter = createFixtureKeyAdapter(options);
  return { root, notesDir, authDir, protectedRoot, recoveryRoot, dataRoots, options, adapter,
    close() { fs.rmSync(root, { recursive: true, force: true }); } };
}

module.exports = { uuid, fixtureFs, makeMaterialFixture };
