'use strict';

// Normal CI never opens the daemon. A skipped suite is NOT engine acceptance.
// Explicit command (run by the integration owner):
// DELIVERY_ENGINE_TEST=1 npx jest --runInBand --coverage=false tests/delivery-deploy-engine.test.js
const fs = require('fs');
const path = require('path');
const { createEngineRehearsal } = require('../scripts/delivery-rehearsal');
const { replaceImage } = require('../scripts/delivery/deploy-policy');

const engine = process.env.DELIVERY_ENGINE_TEST === '1' ? describe : describe.skip;
engine('opt-in disposable real application engine acceptance', () => {
  jest.setTimeout(600000);
  let harness;
  let evidence;
  beforeAll(async () => {
    harness = await createEngineRehearsal();
    evidence = await harness.preflight();
  });
  afterAll(async () => { if (harness) await harness.cleanup(); });

  test('preflight verifies real locally cached application index/child/config identity without registry or user credentials', () => {
    expect(evidence).toMatchObject({ localApplicationImages: 2, realManifestBytes: true, registryTransport: 'local-OCI-archive' });
    expect(['classic', 'containerd']).toContain(evidence.daemonStore);
  });

  async function planned(item) {
    const result = await item.api.plan(item.request);
    if (!result.ok) throw new Error(`Disposable plan refused: ${result.code}; probes=${item.probes}; boundary=${item.lastBoundary}; childFailed=${!!item.boundaryFailed}; exit=${item.boundaryExit}.`);
    expect(result).toMatchObject({ ok: true });
    expect(item.probes).toBe(2);
    for (const proof of Object.values(result.plan.compatibility)) expect(proof).toMatchObject({
      proofVersion: 2, readOnly: true, compatible: true, migrationRequired: false, pending: false,
      marker: 'compatible', baseline: 'compatible', database: 'compatible', dataFormat: 2
    });
    expect(fs.readFileSync(item.envFile)).toEqual(item.before);
    const approval = await item.api.approve(item.approval(result));
    expect(approval.ok).toBe(true);
    return { result, apply: { ...item.key(result.planHash), approvalId: approval.approvalId } };
  }

  test('real positive application probes, plan, activation and repeated read-only verification preserve the exact candidate render', async () => {
    const item = await harness.installation();
    const { result, apply } = await planned(item);
    const applied = await item.api.apply(apply);
    expect(applied).toMatchObject({ ok: true, phase: 'verified' });
    expect(item.starts).toBe(1);
    expect(fs.readFileSync(item.envFile)).toEqual(replaceImage(item.before, item.request.target.ref));
    expect(harness.renderHash(await item.assertEnvelope())).toBe(result.plan.render.after);
    const journal = fs.readFileSync(path.join(item.stateDir, 'deployment-journal.json'));
    const probes = item.probes;
    expect(await item.api.verify(apply)).toMatchObject({ ok: true, verified: true });
    expect(await item.api.verify(apply)).toMatchObject({ ok: true, verified: true });
    expect(item.starts).toBe(1); expect(item.probes).toBe(probes);
    expect(fs.readFileSync(path.join(item.stateDir, 'deployment-journal.json'))).toEqual(journal);
  });

  test('real writable ACL-backed roots activate with measured mounts and reject ACL-only drift without replay', async () => {
    const item = await harness.installation();
    await item.prepareMutableData();
    const { result, apply } = await planned(item);
    const applied = await item.api.apply(apply);
    expect(applied).toMatchObject({ ok: true, phase: 'verified', actualMountedRootsVerified: true });
    expect(item.starts).toBe(1);
    expect(fs.readFileSync(item.envFile)).toEqual(replaceImage(item.before, item.request.target.ref));
    const journal = fs.readFileSync(path.join(item.stateDir, 'deployment-journal.json'));
    await item.setNotesNamedAccess(5);
    expect(await item.api.verify(apply)).toMatchObject({ ok: false, code: 'DEPLOY_DRIFT' });
    expect(item.starts).toBe(1);
    expect(fs.readFileSync(path.join(item.stateDir, 'deployment-journal.json'))).toEqual(journal);
    await item.setNotesNamedAccess(7);
    expect(await item.api.verify(apply)).toMatchObject({ ok: true, actualMountedRootsVerified: true });
    expect(item.starts).toBe(1);
    expect(result.plan.mounts.snapshotHash).toMatch(/^[a-f0-9]{64}$/);
  });

  test('real retained container bind inode disagrees with a replacement host pathname before plan admission', async () => {
    const item = await harness.installation();
    await item.prepareMutableData();
    await item.replaceNotesRoot();
    const result = await item.api.plan(item.request);
    expect(result).toMatchObject({ ok: false, code: 'DEPLOY_RUNTIME_ENVELOPE' });
    expect(item.starts).toBe(0);
    expect(fs.readFileSync(item.envFile)).toEqual(item.before);
    expect(fs.existsSync(path.join(item.stateDir, 'deployment-plan.json'))).toBe(false);
  });

  test('host replacement during the post-start measurement window cannot seal terminal success', async () => {
    const item = await harness.installation();
    await item.prepareMutableData();
    const { apply } = await planned(item);
    let replaced = false;
    item.afterMeasuredRoots = async () => {
      if (item.starts === 1 && !replaced) { replaced = true; await item.replaceNotesRoot(); }
    };
    expect(await item.api.apply(apply)).toMatchObject({ ok: false, code: 'DEPLOY_DRIFT' });
    expect(replaced).toBe(true);
    expect(item.starts).toBe(1);
    expect(JSON.parse(fs.readFileSync(path.join(item.stateDir, 'deployment-journal.json'), 'utf8')).phase).toBe('started');
    expect(fs.readFileSync(item.envFile)).toEqual(replaceImage(item.before, item.request.target.ref));
  });

  test('lost activation acknowledgement is verified/reconciled without replaying apply or starting the application again', async () => {
    const item = await harness.installation();
    const { result, apply } = await planned(item);
    item.interrupt = true;
    expect(await item.api.apply(apply)).toMatchObject({ ok: false });
    expect(JSON.parse(fs.readFileSync(path.join(item.stateDir, 'deployment-journal.json'), 'utf8')).phase).toBe('start-intent');
    await item.wait();
    expect(await item.api.apply(apply)).toMatchObject({ ok: false, code: 'DEPLOY_EXISTING_STATE' });
    const journal = fs.readFileSync(path.join(item.stateDir, 'deployment-journal.json'));
    expect(await item.api.recover({ ...apply, mode: 'verify' })).toMatchObject({ ok: true });
    expect(fs.readFileSync(path.join(item.stateDir, 'deployment-journal.json'))).toEqual(journal);
    expect(await item.api.recover({ ...apply, mode: 'reconcile' })).toMatchObject({ ok: true, phase: 'verified' });
    expect(item.starts).toBe(1);
    expect(harness.renderHash(await item.assertEnvelope())).toBe(result.plan.render.after);
  });

  test('real completed environment writes interrupted before either start require new exact target/source recovery authorizations', async () => {
    const item = await harness.installation();
    const { result, apply } = await planned(item);
    const injected = Object.create(fs);
    let interruptWrite = true;
    injected.renameSync = (from, to) => {
      fs.renameSync(from, to);
      if (to === item.envFile && interruptWrite) { interruptWrite = false; throw new Error('Synthetic interruption after completed environment replacement.'); }
    };
    const api = item.createApi({ fs: injected });
    expect(await api.apply(apply)).toMatchObject({ ok: false });
    expect(item.starts).toBe(0);
    expect(await api.verify(apply)).toMatchObject({ ok: false });
    expect(await api.apply(apply)).toMatchObject({ ok: false, code: 'DEPLOY_EXISTING_STATE' });
    const resumeTarget = await api.approve(item.approval(result, 'image-resume-target'));
    expect(resumeTarget).toMatchObject({ ok: true });
    expect(await api.recover({ ...apply, approvalId: resumeTarget.approvalId, mode: 'resume-target' })).toMatchObject({ ok: true, phase: 'verified' });
    expect(item.starts).toBe(1);
    expect(harness.renderHash(await item.assertEnvelope())).toBe(result.plan.render.after);
    const rollback = await api.approve(item.approval(result, 'image-rollback-app'));
    expect(rollback).toMatchObject({ ok: true });
    interruptWrite = true;
    expect(await api.recover({ ...apply, approvalId: rollback.approvalId, mode: 'rollback' })).toMatchObject({ ok: false });
    expect(item.starts).toBe(1);
    expect(await api.verify(apply)).toMatchObject({ ok: false });
    const resumeSource = await api.approve(item.approval(result, 'image-resume-source'));
    expect(resumeSource).toMatchObject({ ok: true });
    expect(await api.recover({ ...apply, approvalId: resumeSource.approvalId, mode: 'resume-source' })).toMatchObject({ ok: true, phase: 'rolled-back' });
    expect(item.starts).toBe(2);
    expect(await api.verify(apply)).toMatchObject({ ok: true, phase: 'rolled-back' });
    expect(fs.readFileSync(item.envFile)).toEqual(item.before);
    expect(harness.renderHash(await item.assertEnvelope())).toBe(result.plan.render.before);
  });
});
