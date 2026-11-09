'use strict';

const fs = require('fs');
const { makeFixture } = require('./helpers/release-reservation-v2-fixture');
const { readHistoricalReservationRoot } = require('../scripts/delivery/release-reservation-v2-provenance');
const { bootId } = require('../scripts/local-ci/gate-receipt');

describe('inactive release-reservation-v2 historical provenance', () => {
  let fixture;
  afterEach(() => { if (fixture) fs.rmSync(fixture.root, { recursive: true, force: true }); });

  test('joins registered full acceptance, independent review, native source operation and exact local F squash', () => {
    fixture = makeFixture();
    const native = readHistoricalReservationRoot({ cwd: fixture.cwd, anchorId: fixture.anchor.anchorId });
    expect(native.root).toMatchObject({
      kind: 'release-reservation-v2-historical-root',
      anchorId: fixture.anchor.anchorId,
      sourceOperationId: fixture.anchor.mergeOperationId,
      repository: 'owner/repo',
      sourceCommit: fixture.sourceCommit,
      sourceTree: fixture.sourceTree,
      baseOid: fixture.baseCommit,
      sourceRunId: fixture.rootRunId,
      sourceFingerprint: fixture.anchor.rootReceipt.fingerprint,
      receiptSha256: fixture.anchor.rootReceipt.receiptSha256,
      reviewArtifactSha256: fixture.anchor.review.artifactSha256,
      proof: { mergedCommit: fixture.sourceCommit, mergedTree: fixture.sourceTree, parent: fixture.baseCommit }
    });
    expect(Object.isFrozen(native)).toBe(true);
    expect(Object.isFrozen(native.root)).toBe(true);
    expect(native.operation.phases.at(-1).data).toMatchObject({
      mergedCommit: fixture.sourceCommit, mergedTree: fixture.sourceTree, parent: fixture.baseCommit
    });
  });

  test('does not revive root TTL, current boot, receipt path or retired origin checkout as current permission', () => {
    fixture = makeFixture({ historicalAgeMs: 2 * 24 * 60 * 60 * 1000 });
    expect(fs.existsSync(fixture.anchor.originContext.cwd)).toBe(false);
    const native = readHistoricalReservationRoot({ cwd: fixture.cwd, anchorId: fixture.anchor.anchorId });
    expect(native.root.sourceCommit).toBe(fixture.sourceCommit);
    expect(native.anchor.originContext.cwd).not.toBe(fixture.cwd);
    expect(native.anchor.rootReceipt.bootId).not.toBe(bootId());
  });

  test('does not accept a contradictory native source-merge identity even when anchor bytes are rehashed', () => {
    fixture = makeFixture();
    const operation = fixture.journal.begin('merge', {
      repo: 'owner/repo', head: fixture.sourceHead, tree: fixture.sourceTree,
      branch: 'source-feature', base: 'master', baseOid: fixture.baseCommit
    }, 40, 'contradictory-root-operation', {
      runId: fixture.rootRunId,
      fingerprint: 'f'.repeat(64),
      candidateTree: fixture.sourceTree,
      comparisonBase: fixture.baseCommit
    }, { policy: 'local-independent-v1', artifactDigest: fixture.anchor.review.artifactSha256 });
    operation.intent();
    operation.response({ number: 40 });
    operation.verification({ mergedTree: fixture.sourceTree });
    operation.finish('verified', { mergedCommit: fixture.sourceCommit, mergedTree: fixture.sourceTree, parent: fixture.baseCommit });
    operation.close();
    const body = structuredClone(fixture.anchor);
    delete body.anchorId;
    body.mergeOperationId = operation.operationId;
    const { contentHash } = require('../scripts/delivery/admin-store');
    const forged = { anchorId: contentHash(body), ...body };
    fixture.store.writeAnchor(forged);
    let error;
    try { readHistoricalReservationRoot({ cwd: fixture.cwd, anchorId: forged.anchorId }); }
    catch (caught) { error = caught; }
    expect(error).toBeInstanceOf(Error);
    expect(error.category).toBe('historical-root-unavailable');
  });

  test('ignores caller proof objects and follows only the registered anchor ID', () => {
    fixture = makeFixture();
    const forged = { sourceCommit: 'f'.repeat(40), repository: 'attacker/repo' };
    const native = readHistoricalReservationRoot({ cwd: fixture.cwd, anchorId: fixture.anchor.anchorId, root: forged });
    expect(native.root.sourceCommit).toBe(fixture.sourceCommit);
    expect(native.root.repository).toBe('owner/repo');
  });
});
