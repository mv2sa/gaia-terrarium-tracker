'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { directoryIdentity } = require('./source-supervision-retirement-view');

const owned = new WeakMap();
const env = { PATH: '/usr/bin:/bin', LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
const fail = () => { throw new Error('Unowned source retention test repository.'); };

function verifySourceRetentionTestRepository(handle, cwd = handle?.cwd) {
  const state = owned.get(handle);
  if (!state || typeof cwd !== 'string' || (cwd !== state.cwd && !cwd.startsWith(state.cwd + path.sep)) ||
      fs.realpathSync(cwd) !== cwd) fail();
  const rootIdentity = directoryIdentity(state.cwd, state.inodes);
  const common = execFileSync('/usr/bin/git', ['rev-parse', '--path-format=absolute', '--git-common-dir'],
    { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).trim();
  if (common !== state.common) fail();
  const commonIdentity = directoryIdentity(common, state.inodes);
  if (rootIdentity.device !== commonIdentity.device) fail();
  return common;
}

function createSourceRetentionTestRepository() {
  const cwd = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'supervision-retirement-'));
  const common = path.join(cwd, '.git'), inodes = new Map();
  directoryIdentity(cwd, inodes);
  execFileSync('/usr/bin/git', ['init', '-q', '--template='], { cwd, env, stdio: 'ignore', timeout: 5000 });
  fs.chmodSync(common, 0o700);
  directoryIdentity(common, inodes);
  const handle = Object.freeze({ cwd, common, verify: selected => verifySourceRetentionTestRepository(handle, selected), cleanup() {
    verifySourceRetentionTestRepository(handle);
    owned.delete(handle);
    fs.rmSync(cwd, { recursive: true });
  } });
  owned.set(handle, { cwd, common, inodes });
  return handle;
}

function verifyOwnedCommon(handle, common) {
  const state = owned.get(handle);
  if (!state || common !== state.common) fail();
  verifySourceRetentionTestRepository(handle);
  const stat = directoryIdentity(state.common, new Map());
  return Object.freeze({ cwd: state.cwd, common: state.common, device: stat.device, inode: stat.inode });
}

module.exports = { createSourceRetentionTestRepository, verifySourceRetentionTestRepository, verifyOwnedCommon };
