'use strict';

const { createSourceAcceptance, verifyAdminEvidence, adminSelection, validateAdminSelection } = require('../scripts/delivery/source-acceptance');
const { safeResult } = require('../scripts/delivery/cli-results');
const { contentHash } = require('../scripts/delivery/admin-store');
const { adminProfileCommandTokens } = require('../scripts/local-ci/admin-profile');
const { createReadonlyRemote } = require('../scripts/delivery/readonly-remote');
const { DUAL_IMAGE_REPOSITORIES } = require('../lib/services/release-ledger');

const evidenceId = 'a'.repeat(64);
const anchorId = 'b'.repeat(64);
const candidate = { head: 'c'.repeat(40), candidateTree: 'd'.repeat(40), comparisonBase: 'e'.repeat(40),
  fingerprint: 'f'.repeat(64), sourceDigest: '1'.repeat(64), policyDigest: '2'.repeat(64),
  dependencyDigest: '3'.repeat(64), toolchainDigest: '4'.repeat(64), environmentDigest: '5'.repeat(64) };

function verified(acceptanceClass = 'release-reservation-v1') {
  return { valid: true, verifiedCandidate: candidate, anchor: { anchorId }, evidence: { evidenceId, anchorId, validationRunId: '01234567-89ab-4cde-8f01-23456789abcd',
    acceptanceClass, head: candidate.head, tree: candidate.candidateTree, comparisonBase: candidate.comparisonBase,
    fingerprint: candidate.fingerprint } };
}

describe('closed source acceptance adapter', () => {
  test('unselected mode retains ordinary full-receipt validation and exact identity shape', () => {
    const receipt = { runId: 'full-run', fingerprint: candidate.fingerprint, candidateTree: candidate.candidateTree,
      comparisonBase: candidate.comparisonBase };
    const read = jest.fn(() => receipt);
    const lock = jest.fn();
    const reusableReceipt = jest.fn(() => true);
    const verifyAdminAcceptanceImpl = jest.fn();
    const accept = createSourceAcceptance({ cwd: '/repo', captureCandidate: () => candidate,
      receiptStore: jest.fn(() => ({ read, lock })), reusableReceipt, now: () => 10, bootId: () => 'boot',
      commands: ['canonical-full'], verifyAdminAcceptanceImpl });
    expect(accept(candidate)).toEqual({ candidateTree: candidate.candidateTree, fingerprint: candidate.fingerprint,
      comparisonBase: candidate.comparisonBase, runId: 'full-run' });
    expect(reusableReceipt).toHaveBeenCalledWith(receipt, candidate, { now: 10, boot: 'boot', commands: ['canonical-full'] });
    expect(read).toHaveBeenCalledTimes(1);
    expect(lock).not.toHaveBeenCalled();
    expect(verifyAdminAcceptanceImpl).not.toHaveBeenCalled();
  });

  test('explicit evidence uses non-reclaiming worktree exclusion, never reads or mutates a full receipt', () => {
    const unlock = jest.fn();
    const read = jest.fn(() => { throw new Error('must not read full receipt'); });
    const lock = jest.fn(options => { expect(options).toEqual({ reclaim: false }); return unlock; });
    const verifyAdminAcceptanceImpl = jest.fn(() => {
      const unlock = lock({ reclaim: false });
      try { return verified(); } finally { unlock(); }
    });
    const accept = createSourceAcceptance({ cwd: '/repo', captureCandidate: () => candidate,
      receiptStore: jest.fn(() => ({ lock, read })), reusableReceipt: jest.fn(() => true),
      now: () => 11, bootId: () => 'boot', commands: [], verifyAdminAcceptanceImpl });
    expect(accept(candidate, evidenceId)).toEqual({ runId: verified().evidence.validationRunId,
      fingerprint: candidate.fingerprint, candidateTree: candidate.candidateTree,
      comparisonBase: candidate.comparisonBase, policy: 'release-reservation-v1', receiptId: evidenceId });
    expect(verifyAdminAcceptanceImpl).toHaveBeenCalledWith(expect.objectContaining({ cwd: '/repo', candidate, evidenceId,
      now: expect.any(Function), fsImpl: undefined, gitImpl: undefined, commonDir: undefined, bootIdImpl: expect.any(Function) }));
    expect(read).not.toHaveBeenCalled();
    expect(lock).toHaveBeenCalledTimes(1);
    expect(unlock).toHaveBeenCalledTimes(1);
  });

  test('invalid explicit evidence and wrong class fail closed without switching to full receipt', () => {
    const read = jest.fn();
    const verifier = jest.fn(() => verified('project-closeout-v1'));
    const accept = createSourceAcceptance({ cwd: '/repo', captureCandidate: () => candidate,
      receiptStore: () => ({ lock: () => jest.fn(), read }), reusableReceipt: () => true,
      now: () => 11, bootId: () => 'boot', commands: [], verifyAdminAcceptanceImpl: verifier });
    expect(() => accept(candidate, 'short-id')).toThrow('Source acceptance refused.');
    expect(() => verifyAdminEvidence({ cwd: '/repo', candidate, evidenceId, expectedClass: 'release-reservation-v1',
      verifyAdminAcceptanceImpl: verifier })).toThrow('Source acceptance refused.');
    expect(verifier).toHaveBeenCalledTimes(1);
    expect(read).not.toHaveBeenCalled();
  });

  test('typed hook selection has a closed kind/class/evidence schema', () => {
    const selection = adminSelection({ policy: 'project-closeout-v1', receiptId: evidenceId });
    expect(selection).toEqual({ kind: 'admin', acceptanceClass: 'project-closeout-v1', evidenceId });
    expect(validateAdminSelection(selection)).toEqual(selection);
    for (const bad of [
      { ...selection, acceptanceClass: 'other' },
      { ...selection, evidenceId: 'short' },
      { ...selection, anchorId },
      { ...selection, kind: 'full' }
    ]) expect(() => validateAdminSelection(bad)).toThrow('Source acceptance refused.');
  });

  test('public administrative result projection exposes validated identifiers and digests only', () => {
    const body = { version: 1, kind: 'administrative-acceptance', validationRunId: '01234567-89ab-4cde-8f01-23456789abcd',
      anchorId, acceptanceClass: 'release-reservation-v1', predecessorOperationId: null,
      predecessorEvidenceId: null, predecessorProof: null,
      head: candidate.head, tree: candidate.candidateTree, comparisonBase: candidate.comparisonBase,
      fingerprint: candidate.fingerprint, componentDigests: { sourceDigest: candidate.sourceDigest,
        policyDigest: candidate.policyDigest, dependencyDigest: candidate.dependencyDigest,
        toolchainDigest: candidate.toolchainDigest, environmentDigest: candidate.environmentDigest },
      commands: adminProfileCommandTokens('release-reservation-v1'),
      outcomes: adminProfileCommandTokens('release-reservation-v1').map(id => ({ id, status: 'pass', exitCode: 0,
        signal: null, durationMs: 1 })), status: 'passed',
      classification: { version: 1, acceptanceClass: 'release-reservation-v1', baseTree: '7'.repeat(40),
        candidateTree: candidate.candidateTree, changedPaths: ['release-ledger.jsonl'] },
      availability: { version: 1, releaseVersion: '1.2.3', releaseRevision: candidate.comparisonBase, checkedAt: 1050,
        boot: '01234567-89ab-4cde-8f01-23456789abcd', gitTagExists: false,
        imageResults: DUAL_IMAGE_REPOSITORIES.map(repository => ({ repository, exists: false })) },
      times: { startedAt: 1000, endedAt: 1100, durationMs: 100, expiresAt: 3601000 },
      boot: '01234567-89ab-4cde-8f01-23456789abcd' };
    const evidence = { evidenceId: contentHash(body), ...body, rawReport: 'PRIVATE REPORT', path: '/private/admin.json' };
    // The test input deliberately carries untrusted extras; the strict evidence validator must refuse it.
    const refused = safeResult({ ok: true, evidence }, 'admin validate');
    expect(refused).toMatchObject({ ok: false, code: 'DELIVERY_OPERATION_REFUSED', authority: false,
      readOnly: false, fullRun: false, receiptPublished: false });
    delete evidence.rawReport; delete evidence.path;
    const projected = safeResult({ ok: true, evidence }, 'admin validate');
    expect(projected).toMatchObject({ ok: true, authority: false, readOnly: false, fullRun: false,
      receiptPublished: false, acceptanceClass: 'release-reservation-v1', anchorId,
      evidenceId: contentHash(body), validationRunId: body.validationRunId, commandCount: body.commands.length });
    for (const hidden of ['/private/', 'PRIVATE REPORT', 'commands', 'predecessorOperationId']) {
      expect(JSON.stringify(projected)).not.toContain(hidden);
    }
  });

  test('anchor result projection returns only a valid anchor identity and fixed flags', () => {
    expect(safeResult({ ok: true, anchorId, authority: false, outputPath: '/private/anchor.json', anchor: { raw: 'SECRET' } },
      'admin anchor-export')).toEqual({ ok: true, readOnly: false, authority: false, anchorId });
  });

  test('historical remote adapter is bound to the local repository and exact pull/commit GET families', async () => {
    const calls = [];
    const remote = createReadonlyRemote({ cwd: '/repo', repository: 'owner/repo', allowHistorical: true,
      resolveGithubCliImpl: () => ({ verify: () => '/usr/bin/gh' }),
      runImpl: async (_binary, args) => { calls.push(args); return '{}'; } });
    await remote({ endpoint: 'repos/owner/repo/pulls/42', method: 'GET' });
    await remote({ endpoint: `repos/owner/repo/git/commits/${'a'.repeat(40)}`, method: 'GET' });
    await expect(remote({ endpoint: 'repos/other/repo/pulls/42', method: 'GET' })).rejects.toThrow('Read-only remote request refused.');
    await expect(remote({ endpoint: 'repos/owner/repo/pulls/42?per_page=1', method: 'GET' })).rejects.toThrow('Read-only remote request refused.');
    await expect(remote({ endpoint: 'repos/owner/repo/pulls/42', method: 'POST', fields: {} })).rejects.toThrow('Read-only remote request refused.');
    expect(calls).toHaveLength(2);
    expect(calls.every(args => args[args.indexOf('--method') + 1] === 'GET')).toBe(true);
  });
});
