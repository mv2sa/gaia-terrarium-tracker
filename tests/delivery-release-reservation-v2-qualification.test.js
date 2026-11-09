'use strict';

const fs = require('fs');
const path = require('path');
const { makeFixture } = require('./helpers/release-reservation-v2-fixture');
const { ensureReservationCheckerQualification, verifyReservationCheckerQualification,
  buildReservationQualification } = require('../scripts/delivery/release-reservation-v2-qualification');
const { deriveReservationCheckerClosure } = require('../scripts/delivery/release-reservation-v2-dependencies');
const { createReleaseReservationV2Store, domainHash } = require('../scripts/delivery/release-reservation-v2-store');
const { readHistoricalReservationRoot } = require('../scripts/delivery/release-reservation-v2-provenance');

describe('inactive release-reservation-v2 native checker qualification', () => {
  let fixture;
  afterEach(() => { if (fixture) fs.rmSync(fixture.root, { recursive: true, force: true }); });

  test('issues only from an actual registered full-acceptance, independent-review and merged checker root', () => {
    fixture = makeFixture({ historicalAgeMs: 2 * 24 * 60 * 60 * 1000 });
    const closure = deriveReservationCheckerClosure({ git: fixture.makeGit(), tree: fixture.sourceTree }).closure;
    const qualified = ensureReservationCheckerQualification({
      repository: 'owner/repo', cwd: fixture.cwd, baseCommit: fixture.sourceCommit,
      baseTree: fixture.sourceTree, closureDigest: closure.digest, git: fixture.makeGit(),
      commonDir: fixture.commonDir, fsImpl: fs
    });
    expect(qualified.qualification).toMatchObject({
      acceptanceClass: 'release-reservation-v2',
      sourceAnchorId: fixture.anchor.anchorId,
      sourceOperationId: fixture.anchor.mergeOperationId,
      repository: 'owner/repo',
      sourceCommit: fixture.sourceCommit,
      sourceTree: fixture.sourceTree,
      checkerClosureDigest: closure.digest
    });
    expect(qualified.root.sourceCommit).toBe(fixture.sourceCommit);
    expect(qualified.operation.outcome).toBe('verified');
    const reread = verifyReservationCheckerQualification({
      qualification: qualified.qualification, repository: 'owner/repo', cwd: fixture.cwd,
      baseCommit: fixture.sourceCommit, baseTree: fixture.sourceTree,
      git: fixture.makeGit(), commonDir: fixture.commonDir, fsImpl: fs
    });
    expect(reread.qualification.qualificationId).toBe(qualified.qualification.qualificationId);
  });

  test('refuses current implementation bytes not present in the genuinely merged root closure', () => {
    fixture = makeFixture();
    const file = path.join(fixture.cwd, 'scripts/delivery/release-reservation-v2-provenance.js');
    fs.appendFileSync(file, '\n// current but not present in the accepted historical source commit\n');
    fixture.git(['add', 'scripts/delivery/release-reservation-v2-provenance.js']);
    fixture.git(['commit', '-m', 'change unqualified reservation checker']);
    const baseCommit = fixture.git(['rev-parse', 'HEAD']);
    const baseTree = fixture.git(['rev-parse', 'HEAD^{tree}']);
    const closure = deriveReservationCheckerClosure({ git: fixture.makeGit(), tree: baseTree }).closure;
    let error;
    try {
      ensureReservationCheckerQualification({ repository: 'owner/repo', cwd: fixture.cwd, baseCommit,
        baseTree, closureDigest: closure.digest, git: fixture.makeGit(), commonDir: fixture.commonDir, fsImpl: fs });
    } catch (caught) { error = caught; }
    expect(error).toBeInstanceOf(Error);
    expect(error.category).toBe('checker-qualification-unavailable');
    expect(fixture.store.listAnchors()).toEqual([fixture.anchor.anchorId]);
  });

  test('a self-consistent but contradictory qualification cannot override native registered root facts', () => {
    fixture = makeFixture();
    const closure = deriveReservationCheckerClosure({ git: fixture.makeGit(), tree: fixture.sourceTree }).closure;
    const native = readHistoricalReservationRoot({ cwd: fixture.cwd, anchorId: fixture.anchor.anchorId });
    const record = buildReservationQualification(native.root, closure);
    const body = { ...record, sourceFingerprint: 'f'.repeat(64) };
    body.qualificationId = domainHash('qualification', body, 'qualificationId');
    const store = createReleaseReservationV2Store({ commonDir: fixture.commonDir, fsImpl: fs });
    store.writeQualification(body);
    let error;
    try {
      verifyReservationCheckerQualification({ qualification: body, repository: 'owner/repo',
        cwd: fixture.cwd, baseCommit: fixture.sourceCommit, baseTree: fixture.sourceTree,
        git: fixture.makeGit(), commonDir: fixture.commonDir, fsImpl: fs });
    } catch (caught) { error = caught; }
    expect(error).toBeInstanceOf(Error);
    expect(error.category).toBe('checker-qualification-unavailable');
  });

  test('does not use a local qualification record as authority when native registration is absent', () => {
    fixture = makeFixture();
    const closure = deriveReservationCheckerClosure({ git: fixture.makeGit(), tree: fixture.sourceTree }).closure;
    const native = readHistoricalReservationRoot({ cwd: fixture.cwd, anchorId: fixture.anchor.anchorId });
    const record = buildReservationQualification(native.root, closure);
    const store = createReleaseReservationV2Store({ commonDir: fixture.commonDir, fsImpl: fs });
    store.writeQualification(record);
    const anchorPath = path.join(fixture.store.anchorsDir, `${fixture.anchor.anchorId}.json`);
    fs.unlinkSync(anchorPath);
    let error;
    try {
      verifyReservationCheckerQualification({ qualification: record, repository: 'owner/repo',
        cwd: fixture.cwd, baseCommit: fixture.sourceCommit, baseTree: fixture.sourceTree,
        git: fixture.makeGit(), commonDir: fixture.commonDir, fsImpl: fs });
    } catch (caught) { error = caught; }
    expect(error).toBeInstanceOf(Error);
    expect(error.category).toBe('checker-qualification-unavailable');
  });
});
