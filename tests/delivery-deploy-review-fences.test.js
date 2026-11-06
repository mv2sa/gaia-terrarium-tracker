'use strict';

const fs = require('fs');
const path = require('path');
const { createImageDeployment } = require('../scripts/delivery/deploy-image');
const { createDeploymentFixtureContext } = require('./helpers/delivery-deploy-fixture');
const { fixture, cleanupFixtures } = createDeploymentFixtureContext();

jest.setTimeout(60000);
afterEach(cleanupFixtures);

function collectSyntheticMountMetadata(paths) {
  const record = file => {
    const stat = fs.lstatSync(file);
    return { path: file, dev: String(stat.dev), ino: String(stat.ino), uid: stat.uid, gid: stat.gid, mode: stat.mode & 0o7777,
      setuid: Boolean(stat.mode & 0o4000), setgid: Boolean(stat.mode & 0o2000), sticky: Boolean(stat.mode & 0o1000),
      aclAccess: null, aclDefault: null };
  };
  const ancestorPaths = new Set(['/']);
  for (const file of paths) {
    for (let directory = path.dirname(file); directory !== path.dirname(directory); directory = path.dirname(directory)) {
      ancestorPaths.add(directory);
    }
  }
  for (const file of paths) ancestorPaths.delete(file);
  return { roots: paths.map(record), ancestors: [...ancestorPaths].sort().map(record) };
}

test.each([
  ['rollback', 'image-rollback-app', 4],
  ['resume-source', 'image-resume-source', 7],
  ['resume-target', 'image-resume-target', 7]
])('%s final implementation fence refuses virtual helper drift before spending its recovery approval', async (mode, scope, finalMetadataCall) => {
  const value = fixture(), drift = { active: false }, injected = Object.create(fs);
  const helperFile = path.resolve('scripts/delivery/deploy-sqlite-snapshot.js');
  const helperBefore = fs.readFileSync(helperFile);
  injected.readFileSync = (file, ...args) => {
    const bytes = fs.readFileSync(file, ...args);
    return drift.active && typeof file === 'string' && path.resolve(file) === helperFile ?
      Buffer.concat([bytes, Buffer.from('synthetic virtual helper drift')]) : bytes;
  };
  const boundary = { armed: false, calls: 0, triggeredAt: null };
  const api = createImageDeployment({ ...value.deps, fs: injected, collectMetadata: async ({ paths }) => {
    const metadata = collectSyntheticMountMetadata(paths);
    if (boundary.armed && ++boundary.calls === finalMetadataCall) {
      drift.active = true;
      boundary.triggeredAt = boundary.calls;
    }
    return metadata;
  } });
  const planned = await api.plan(value.input);
  expect(planned.ok).toBe(true);
  const plannedKey = value.key(planned);

  let recoveryApproval;
  if (mode === 'rollback') {
    const imageApproval = await api.approve(value.approval(planned));
    expect(await api.apply({ ...plannedKey, approvalId: imageApproval.approvalId })).toMatchObject({ ok: true, phase: 'verified' });
    recoveryApproval = await api.approve(value.approval(planned, scope));
  } else {
    const imageApproval = await api.approve(value.approval(planned));
    value.state.startFailure = true;
    value.state.partialStart = true;
    expect(await api.apply({ ...plannedKey, approvalId: imageApproval.approvalId })).toMatchObject({ ok: false });
    value.state.startFailure = false;
    value.state.stopped = true;
    recoveryApproval = await api.approve(value.approval(planned, scope));
  }
  expect(recoveryApproval.ok).toBe(true);

  const approvalFile = path.join(value.stateDir, `authorization-${recoveryApproval.approvalId}.json`);
  const approvalBefore = fs.readFileSync(approvalFile);
  const journalFile = path.join(value.stateDir, 'deployment-journal.json');
  const journalBefore = fs.readFileSync(journalFile), environmentBefore = fs.readFileSync(value.envFile);
  const startsBefore = value.calls.filter(call => call.argv.includes('up')).length;
  boundary.armed = true;
  const result = await api.recover({ ...plannedKey, approvalId: recoveryApproval.approvalId, mode });

  expect(result).toMatchObject({ ok: false, code: 'DEPLOY_DRIFT' });
  expect(boundary.triggeredAt).toBe(finalMetadataCall);
  expect(fs.readFileSync(approvalFile)).toEqual(approvalBefore);
  expect(JSON.parse(fs.readFileSync(approvalFile, 'utf8')).used).toBe(false);
  expect(fs.readFileSync(journalFile)).toEqual(journalBefore);
  expect(fs.readFileSync(value.envFile)).toEqual(environmentBefore);
  expect(value.calls.filter(call => call.argv.includes('up'))).toHaveLength(startsBefore);
  expect(fs.readFileSync(helperFile)).toEqual(helperBefore);
});
