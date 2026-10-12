'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const { runPhase1 } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap-worker');
const {
  bootstrapContinuityComponent,
  commitContinuityHandoff,
  assertContinuityCadence
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap-continuity');
const { bootstrapColdComponent } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap');
const { continuityLockPath } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-continuity');
const { withFileMutationLock } = require('../lib/fs-mutation-lock');

const TID = 'forest-1';

describe('BW-C20:F continuity-enabled bootstrap/handoff cadence', () => {
  let tmpDir;
  let baseConfig;
  let p1Result;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-continuity-bootstrap-'));
    fs.chmodSync(tmpDir, 0o700);
    baseConfig = {
      authorityRoot: path.join(tmpDir, 'authority'),
      dbDir: path.join(tmpDir, 'db'),
      filesRoot: path.join(tmpDir, 'files'),
      stagingRoot: path.join(tmpDir, 'staging'),
      terrariumId: TID
    };
    p1Result = await runPhase1(baseConfig);
  });

  afterEach(() => {
    if (tmpDir && fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('bootstrapContinuityComponent refuses an enrollment that does not declare continuity', async () => {
    await expect(bootstrapContinuityComponent({
      authorityRoot: baseConfig.authorityRoot,
      trustedPin: p1Result.trustedPin,
      expectedTerrariumId: TID
    })).rejects.toThrow(/does not declare continuity/);
  });

  test('ordinary bootstrap still admits the non-continuity enrollment and exposes a null installation context', () => {
    const b = bootstrapColdComponent({
      authorityRoot: baseConfig.authorityRoot,
      trustedPin: p1Result.trustedPin,
      expectedTerrariumId: TID
    });
    expect(b.installationContext).toBeNull();
    expect(b.base).toBeDefined();
    b.close();
  });

  test('a forged continuity cadence is rejected by the bootstrap core', () => {
    expect(() => bootstrapColdComponent({
      authorityRoot: baseConfig.authorityRoot,
      trustedPin: p1Result.trustedPin,
      expectedTerrariumId: TID,
      continuity: { kind: 'pilot-continuity-cadence' }
    })).toThrow(/installation-lock cadence/);
    expect(() => assertContinuityCadence({ kind: 'pilot-continuity-cadence' }))
      .toThrow(/installation-lock cadence/);
  });

  test('commitContinuityHandoff requires a verified cut source binding and acquires the real installation lock', async () => {
    await expect(commitContinuityHandoff({})).rejects.toThrow(/verified cut .*installation source binding/);

    const b = bootstrapColdComponent({
      authorityRoot: baseConfig.authorityRoot,
      trustedPin: p1Result.trustedPin,
      expectedTerrariumId: TID
    });
    const lockPath = continuityLockPath(b.state.roots);
    await withFileMutationLock(lockPath, async () => {
      await expect(commitContinuityHandoff({
        authority: b.authority,
        enrollment: b.enrollment,
        verifiedCut: b.base,
        source: b.source,
        stagingRoot: path.join(baseConfig.stagingRoot, 'cut-1'),
        expectedHead: b.state.headSha256,
        session: b.session
      })).rejects.toThrow(/lock|busy|held/i);
    });
    b.close();
  });
});
