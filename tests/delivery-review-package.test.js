'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { packageReview, toPublicProjection } = require('../scripts/delivery/review-package');
const { verifyLocalReview } = require('../scripts/delivery/source-local-review');

describe('delivery review-package', () => {
  let tmpDir, workspaceDir, exportFile;
  let pin, accepted, identities, terminalMsg, reviewTextObj;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-rev-pkg-test-'));
    fs.chmodSync(tmpDir, 0o700);

    workspaceDir = path.join(tmpDir, 'workspace');

    pin = {
      repo: 'owner/project',
      head: 'a'.repeat(40),
      tree: 'b'.repeat(40),
      branch: 'topic',
      base: 'master',
      baseOid: 'c'.repeat(40)
    };

    accepted = {
      fingerprint: 'f'.repeat(64),
      runId: 'gate-run-123'
    };

    identities = {
      reviewerIdentity: 'independent-reviewer',
      reviewerSession: 'session-reviewer-1',
      operatorIdentity: 'operator-alice',
      operatorSession: 'session-operator-2',
      authorIdentity: 'author-bob',
      authorSession: 'session-author-3'
    };

    reviewTextObj = {
      verdict: 'approve',
      head: pin.head,
      tree: pin.tree,
      baseOid: pin.baseOid,
      fingerprint: accepted.fingerprint,
      runId: accepted.runId,
      findings: [],
      report: 'Independent review inspected complete implementation, contracts, and tests. No adverse findings.'
    };

    terminalMsg = {
      version: 1,
      kind: 'terminal-review-message',
      sessionId: identities.reviewerSession,
      messageId: 'msg-terminal-999',
      role: 'assistant',
      state: 'completed',
      text: JSON.stringify(reviewTextObj)
    };

    exportFile = path.join(tmpDir, 'export-message.json');
    fs.writeFileSync(exportFile, JSON.stringify(terminalMsg), { mode: 0o600 });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('packages valid terminal message into immutable private files with EXACT terminalMsg.text as report and creates workspace', () => {
    // Workspace does not exist initially; helper safely creates it with 0700 mode
    expect(fs.existsSync(workspaceDir)).toBe(false);

    const result = packageReview({
      workspace: workspaceDir,
      terminalMessageFile: exportFile,
      pin,
      accepted,
      identities
    });

    expect(result.ok).toBe(true);
    expect(fs.existsSync(workspaceDir)).toBe(true);
    const wsStat = fs.lstatSync(workspaceDir);
    expect(wsStat.mode & 0o7777).toBe(0o700);

    // Verify artifact file permissions and contents
    const artStat = fs.statSync(result.artifactPath);
    expect(artStat.mode & 0o777).toBe(0o600);
    const artObj = JSON.parse(fs.readFileSync(result.artifactPath, 'utf8'));
    expect(artObj.version).toBe(1);
    expect(artObj.policy).toBe('local-independent-v1');
    expect(artObj.disposition).toBe('approve');

    // CONTRACT VERIFICATION: artifact.report MUST be exact terminalMsg.text
    expect(artObj.report).toBe(terminalMsg.text);
    expect(artObj.head).toBe(pin.head);

    // Verify descriptor file permissions and contents
    const descStat = fs.statSync(result.descriptorPath);
    expect(descStat.mode & 0o777).toBe(0o600);
    const descObj = JSON.parse(fs.readFileSync(result.descriptorPath, 'utf8'));
    expect(descObj.artifactSha256).toBe(result.artifactSha256);
    expect(descObj.reviewerIdentity).toBe(identities.reviewerIdentity);

    // Verify provenance file retains exact text and originalTextHash
    const provStat = fs.statSync(result.provenancePath);
    expect(provStat.mode & 0o777).toBe(0o600);
    const provObj = JSON.parse(fs.readFileSync(result.provenancePath, 'utf8'));
    expect(provObj.sessionId).toBe(terminalMsg.sessionId);
    expect(provObj.messageId).toBe(terminalMsg.messageId);
    expect(provObj.originalText).toBe(terminalMsg.text);
    const expectedHash = crypto.createHash('sha256').update(terminalMsg.text).digest('hex');
    expect(provObj.originalTextHash).toBe(expectedHash);
    expect(result.originalTextHash).toBe(expectedHash);

    // Public projection excludes raw report and private paths
    const pub = toPublicProjection(result);
    expect(pub.ok).toBe(true);
    expect(pub.artifactSha256).toBe(result.artifactSha256);
    expect(pub.originalTextHash).toBe(expectedHash);
    expect(pub.reviewerIdentity).toBe(identities.reviewerIdentity);
    expect(pub.messageId).toBe(terminalMsg.messageId);
    expect(pub).not.toHaveProperty('report');
    expect(pub).not.toHaveProperty('artifactPath');
    expect(pub).not.toHaveProperty('workspace');

    // Cross-verify with source-local-review
    const ack = {
      owner: identities.operatorIdentity,
      session: identities.operatorSession,
      authorSession: identities.authorSession
    };
    const verified = verifyLocalReview({
      disk: fs,
      review: descObj,
      pin,
      accepted,
      ack,
      author: identities.authorIdentity,
      uid: process.getuid ? process.getuid() : 0
    });
    expect(verified.sha256).toBe(result.artifactSha256);
  });

  test('rejects terminal message with hardlink (nlink > 1)', () => {
    const hardlinkFile = path.join(tmpDir, 'hardlink-export.json');
    fs.linkSync(exportFile, hardlinkFile);
    expect(() => packageReview({
      workspace: workspaceDir,
      terminalMessageFile: hardlinkFile,
      pin,
      accepted,
      identities
    })).toThrow(/DELIVERY_INPUT/);
  });

  test('rejects malformed accepted binding and performs no filesystem effects', () => {
    const malformedAccepted = {
      fingerprint: 'invalid-fingerprint',
      runId: 'gate-run',
      extra: 'malicious'
    };
    expect(() => packageReview({
      workspace: workspaceDir,
      terminalMessageFile: exportFile,
      pin,
      accepted: malformedAccepted,
      identities
    })).toThrow(/DELIVERY_INPUT/);

    // No workspace directory was created
    expect(fs.existsSync(workspaceDir)).toBe(false);
  });

  test('cleans up written files on verification rollback (partial failure truthfulness)', () => {
    fs.mkdirSync(workspaceDir, 0o700);
    const failingVerifier = jest.fn(() => {
      throw new Error('Verification failed intentionally.');
    });

    expect(() => packageReview({
      workspace: workspaceDir,
      terminalMessageFile: exportFile,
      pin,
      accepted,
      identities,
      verifyLocalReviewImpl: failingVerifier
    })).toThrow(/Verification failed/);

    // Coherent rollback: no partial files left in workspace
    const remainingFiles = fs.readdirSync(workspaceDir);
    expect(remainingFiles).toEqual([]);
  });

  test('never deletes a substituted output while rolling back verification failure', () => {
    const artifact = path.join(workspaceDir, 'review-artifact.json');
    const moved = path.join(tmpDir, 'original-artifact.json');
    let replacementIdentity;
    expect(() => packageReview({ workspace: workspaceDir, terminalMessageFile: exportFile, pin, accepted, identities,
      verifyLocalReviewImpl: () => {
        fs.renameSync(artifact, moved);
        fs.writeFileSync(artifact, 'UNRELATED_REPLACEMENT', { mode: 0o600, flag: 'wx' });
        replacementIdentity = fs.lstatSync(artifact);
        throw new Error('Verification failed intentionally.');
      } })).toThrow('Review package cleanup unconfirmed.');
    expect(fs.readFileSync(artifact, 'utf8')).toBe('UNRELATED_REPLACEMENT');
    expect(fs.lstatSync(artifact).ino).toBe(replacementIdentity.ino);
    expect(fs.existsSync(moved)).toBe(true);
    expect(fs.readdirSync(workspaceDir)).toEqual(['review-artifact.json']);
  });

  test('reports cleanup uncertainty when an owned output cannot be removed', () => {
    const io = Object.create(fs);
    io.unlinkSync = file => {
      if (path.basename(file) === 'review-artifact.json') throw Object.assign(new Error('PRIVATE_UNLINK_ERROR'), { code: 'EACCES' });
      return fs.unlinkSync(file);
    };
    expect(() => packageReview({ workspace: workspaceDir, terminalMessageFile: exportFile, pin, accepted, identities, io,
      verifyLocalReviewImpl: () => { throw new Error('PRIVATE_VERIFICATION_ERROR'); } }))
      .toThrow(expect.objectContaining({ code: 'REVIEW_PACKAGE_CLEANUP_UNKNOWN', cleanupUnknown: true }));
    expect(fs.existsSync(path.join(workspaceDir, 'review-artifact.json'))).toBe(true);
  });

  test('rejects unsafe terminal-export ancestry before creating a workspace', () => {
    fs.chmodSync(tmpDir, 0o770);
    expect(() => packageReview({ workspace: workspaceDir, terminalMessageFile: exportFile, pin, accepted, identities }))
      .toThrow('DELIVERY_INPUT');
    expect(fs.existsSync(workspaceDir)).toBe(false);
  });

  test('rejects output substitution attempt if artifact already exists', () => {
    fs.mkdirSync(workspaceDir, 0o700);
    const artifactPath = path.join(workspaceDir, 'review-artifact.json');
    fs.writeFileSync(artifactPath, '{}', { mode: 0o600 });

    expect(() => packageReview({
      workspace: workspaceDir,
      terminalMessageFile: exportFile,
      pin,
      accepted,
      identities
    })).toThrow(/DELIVERY_INPUT/);
  });

  test('rejects terminal message with extra or invalid schema properties', () => {
    terminalMsg.extraField = 'malicious';
    fs.writeFileSync(exportFile, JSON.stringify(terminalMsg), { mode: 0o600 });
    expect(() => packageReview({
      workspace: workspaceDir,
      terminalMessageFile: exportFile,
      pin,
      accepted,
      identities
    })).toThrow(/DELIVERY_INPUT/);
  });

  test('rejects non-completed state or non-assistant role in terminal export', () => {
    terminalMsg.state = 'in-progress';
    fs.writeFileSync(exportFile, JSON.stringify(terminalMsg), { mode: 0o600 });
    expect(() => packageReview({
      workspace: workspaceDir,
      terminalMessageFile: exportFile,
      pin,
      accepted,
      identities
    })).toThrow(/DELIVERY_INPUT/);

    terminalMsg.state = 'completed';
    terminalMsg.role = 'user';
    fs.writeFileSync(exportFile, JSON.stringify(terminalMsg), { mode: 0o600 });
    expect(() => packageReview({
      workspace: workspaceDir,
      terminalMessageFile: exportFile,
      pin,
      accepted,
      identities
    })).toThrow(/DELIVERY_INPUT/);
  });

  test('rejects request-changes verdict or non-empty findings', () => {
    reviewTextObj.verdict = 'request-changes';
    terminalMsg.text = JSON.stringify(reviewTextObj);
    fs.writeFileSync(exportFile, JSON.stringify(terminalMsg), { mode: 0o600 });
    expect(() => packageReview({
      workspace: workspaceDir,
      terminalMessageFile: exportFile,
      pin,
      accepted,
      identities
    })).toThrow(/DELIVERY_INPUT/);

    reviewTextObj.verdict = 'approve';
    reviewTextObj.findings = ['Needs more tests'];
    terminalMsg.text = JSON.stringify(reviewTextObj);
    fs.writeFileSync(exportFile, JSON.stringify(terminalMsg), { mode: 0o600 });
    expect(() => packageReview({
      workspace: workspaceDir,
      terminalMessageFile: exportFile,
      pin,
      accepted,
      identities
    })).toThrow(/DELIVERY_INPUT/);
  });

  test('requires new final head and rejects rebind of old text even with same tree', () => {
    reviewTextObj.head = 'e'.repeat(40);
    terminalMsg.text = JSON.stringify(reviewTextObj);
    fs.writeFileSync(exportFile, JSON.stringify(terminalMsg), { mode: 0o600 });
    expect(() => packageReview({
      workspace: workspaceDir,
      terminalMessageFile: exportFile,
      pin,
      accepted,
      identities
    })).toThrow(/DELIVERY_INPUT/);
  });

  test('rejects mismatch on tree, baseOid, fingerprint, or runId', () => {
    reviewTextObj.tree = '9'.repeat(40);
    terminalMsg.text = JSON.stringify(reviewTextObj);
    fs.writeFileSync(exportFile, JSON.stringify(terminalMsg), { mode: 0o600 });
    expect(() => packageReview({
      workspace: workspaceDir,
      terminalMessageFile: exportFile,
      pin,
      accepted,
      identities
    })).toThrow(/DELIVERY_INPUT/);
  });

  test('crosschecks reviewer session against export and rejects session mismatch', () => {
    identities.reviewerSession = 'different-session-id';
    expect(() => packageReview({
      workspace: workspaceDir,
      terminalMessageFile: exportFile,
      pin,
      accepted,
      identities
    })).toThrow(/DELIVERY_INPUT/);
  });

  test('rejects non-independent reviewer identity or session', () => {
    identities.reviewerIdentity = identities.operatorIdentity;
    expect(() => packageReview({
      workspace: workspaceDir,
      terminalMessageFile: exportFile,
      pin,
      accepted,
      identities
    })).toThrow(/DELIVERY_INPUT/);

    identities.reviewerIdentity = identities.authorIdentity;
    expect(() => packageReview({
      workspace: workspaceDir,
      terminalMessageFile: exportFile,
      pin,
      accepted,
      identities
    })).toThrow(/DELIVERY_INPUT/);
  });

  test('refuses unsafe workspace mode permissions or unsafe file permissions', () => {
    fs.mkdirSync(workspaceDir, 0o777);
    fs.chmodSync(workspaceDir, 0o777);
    expect(fs.statSync(workspaceDir).mode & 0o777).toBe(0o777);
    expect(() => packageReview({
      workspace: workspaceDir,
      terminalMessageFile: exportFile,
      pin,
      accepted,
      identities
    })).toThrow(/DELIVERY_INPUT/);

    fs.chmodSync(workspaceDir, 0o700);
    expect(fs.statSync(workspaceDir).mode & 0o777).toBe(0o700);
    fs.chmodSync(exportFile, 0o666);
    expect(fs.statSync(exportFile).mode & 0o777).toBe(0o666);
    expect(() => packageReview({
      workspace: workspaceDir,
      terminalMessageFile: exportFile,
      pin,
      accepted,
      identities
    })).toThrow(/DELIVERY_INPUT/);
  });

  test('toPublicProjection handles invalid results gracefully', () => {
    expect(toPublicProjection(null)).toEqual({ ok: false });
    expect(toPublicProjection({ ok: false })).toEqual({ ok: false });
  });
});
