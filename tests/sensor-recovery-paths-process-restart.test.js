'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const MODULE_PATH = path.resolve(__dirname, '../lib/sensor-recovery-paths');
const RECOVERY_ID = 'a'.repeat(32);
const JOB_ID = '11111111-1111-4111-8111-111111111111';
const ARCHIVE_SHA = 'b'.repeat(64);
const CONTENT = 'synthetic-filesystem-proof-not-a-live-database';

// This deliberately proves filesystem process-restart behavior only. The trusted
// DLA validator is mocked here; real SQLite/closure proof belongs to loader tests.
const CHILD = `
const fs = require('fs');
const path = require('path');
const policy = require(process.argv[1]);
const fixtureRoot = process.argv[2];
const action = process.argv[3];
const target = policy.resolveRecoveryTarget({
  recoveryRoot: path.join(fixtureRoot, 'recovery'),
  recoveryId: '${RECOVERY_ID}',
  jobId: '${JOB_ID}',
  archiveSha256: '${ARCHIVE_SHA}',
  protectedRoots: {
    authorityDir: path.join(fixtureRoot, 'authority'),
    notesDir: path.join(fixtureRoot, 'notes'),
    authDir: path.join(fixtureRoot, 'auth')
  }
});
const proof = (_file, expected) => ({ valid: true, ...expected });
const die = () => process.kill(process.pid, 'SIGKILL');
(async () => {
  if (action === 'kill-after-allocation') {
    policy.allocateRecoveryPartial({ target, content: '${CONTENT}' });
    die();
    return;
  }
  if (action.startsWith('kill-after-') && action !== 'kill-after-allocation') {
    const checkpoint = action.slice('kill-after-'.length);
    policy.allocateRecoveryPartial({ target, content: '${CONTENT}' });
    await policy.publishRecoveryTarget({
      target, validatePartial: proof, validateExisting: proof,
      step: name => {
        if ((checkpoint === 'link' && name === 'after-link') ||
            (checkpoint === 'partial-unlink' && name === 'after-partial-unlink') ||
            (checkpoint === 'anchor-unlink' && name === 'after-anchor-unlink')) die();
      }
    });
    throw new Error('Expected publication process to be killed');
  }
  const result = await policy.publishRecoveryTarget({
    target, validatePartial: proof, validateExisting: proof
  });
  const bytes = fs.readFileSync(target.dbPath, 'utf8');
  if (bytes !== '${CONTENT}') throw new Error('Recovered content differs');
  const stat = fs.lstatSync(target.dbPath);
  const inspection = policy.inspectRecoveryTarget({ target });
  console.log(JSON.stringify({
    status: result.status, inspection: inspection.status,
    nlink: stat.nlink, mode: stat.mode & 0o777,
    partialExists: fs.existsSync(target.partialPath),
    allocationExists: fs.existsSync(path.join(target.targetDir, policy.TARGET_ALLOCATION_FILENAME))
  }));
})().catch(error => {
  console.error(error.code || error.name);
  process.exitCode = 1;
});
`;

describe('recovery target real process death and restart', () => {
  let fixtureRoot;

  beforeEach(() => {
    fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'recovery-process-proof-'));
    fs.chmodSync(fixtureRoot, 0o700);
    for (const name of ['recovery', 'authority', 'notes', 'auth']) {
      fs.mkdirSync(path.join(fixtureRoot, name), { mode: 0o700 });
    }
  });

  afterEach(() => fs.rmSync(fixtureRoot, { recursive: true, force: true }));

  function run(action) {
    return spawnSync(process.execPath, ['-e', CHILD, MODULE_PATH, fixtureRoot, action], {
      encoding: 'utf8', timeout: 10000, maxBuffer: 65536
    });
  }

  function expectResumed(result, expectedStatus) {
    expect(result.error).toBeUndefined();
    expect(result.signal).toBeNull();
    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
    expect(JSON.parse(result.stdout)).toEqual({
      status: expectedStatus, inspection: 'published', nlink: 1,
      mode: 0o600, partialExists: false, allocationExists: false
    });
  }

  test('a new process recovers an allocation after its creator is SIGKILLed', () => {
    const killed = run('kill-after-allocation');
    expect(killed.error).toBeUndefined();
    expect(killed.status).toBeNull();
    expect(killed.signal).toBe('SIGKILL');
    expectResumed(run('resume'), 'published');
    expectResumed(run('resume'), 'verified_existing');
  });

  test('a new process reconciles a link pair after SIGKILL before unlink', () => {
    const killed = run('kill-after-link');
    expect(killed.error).toBeUndefined();
    expect(killed.status).toBeNull();
    expect(killed.signal).toBe('SIGKILL');
    const directory = path.join(fixtureRoot, 'recovery', RECOVERY_ID);
    const final = fs.lstatSync(path.join(directory, 'dla.sqlite'));
    const partial = fs.lstatSync(path.join(directory, 'dla.sqlite.partial'));
    expect({ dev: final.dev, ino: final.ino, nlink: final.nlink })
      .toEqual({ dev: partial.dev, ino: partial.ino, nlink: 3 });
    expectResumed(run('resume'), 'verified_existing');
    expectResumed(run('resume'), 'verified_existing');
  });

  test.each(['partial-unlink', 'anchor-unlink'])('new process resumes after SIGKILL at %s', checkpoint => {
    const killed = run(`kill-after-${checkpoint}`);
    expect(killed.signal).toBe('SIGKILL');
    expectResumed(run('resume'), 'verified_existing');
  });
});
