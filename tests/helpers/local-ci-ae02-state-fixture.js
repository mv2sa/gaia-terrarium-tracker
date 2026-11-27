'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { createAdmissionStore } = require('../../scripts/local-ci/ae02/store');
const { snapshotFixtureDirectory } = require('./local-ci-snapshot-fixture');

function fixture() {
  const { directory: root, cleanup } = snapshotFixtureDirectory();
  try {
    execFileSync('/usr/bin/git', ['init', '-q', root], { env: { PATH: '/usr/bin:/bin', HOME: root, LC_ALL: 'C' } });
    fs.chmodSync(path.join(root, '.git'), 0o700);
    let time = { boot: 'test-boot', monotonic: 1000, wall: 1700000000000 };
    const clock = () => ({ ...time });
    const gitEnv = { PATH: '/usr/bin:/bin', HOME: root, LC_ALL: 'C',
      GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
      GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' };
    return { root, clock, store: createAdmissionStore({ cwd: root, clock }),
      linkedStore() {
        execFileSync('/usr/bin/git', ['-C', root, 'commit', '--quiet', '--allow-empty', '-m', 'fixture'],
          { env: gitEnv });
        const linked = path.join(root, 'linked');
        execFileSync('/usr/bin/git', ['-C', root, 'worktree', 'add', '--quiet', '--detach', linked], { env: gitEnv });
        return createAdmissionStore({ cwd: linked, clock });
      },
      advance(ms) { time.monotonic += ms; time.wall += ms; },
      reboot() { time.boot = 'another-boot'; },
      cleanup,
      leasePath: path.join(root, 'lease') };
  } catch (error) {
    cleanup();
    throw error;
  }
}
module.exports = { fixture };
