'use strict';

const { safeResult } = require('../scripts/delivery/cli-results');
const { createReadonlyRemote, REF_ENDPOINT } = require('../scripts/delivery/readonly-remote');
const { toPublicProjection } = require('../scripts/delivery/review-package');

describe('delivery public helper projections and remote boundary', () => {
  const revision = 'a'.repeat(40);
  const validPreview = () => ({
    ok: true,
    version: '1.2.3',
    revision,
    remoteSource: { repository: 'owner/repo', branch: 'master', head: revision, containsRevision: true,
      rawPayload: 'REMOTE SECRET', path: '/private/source' },
    localTracking: { ref: 'refs/remotes/origin/master', head: revision, fresh: true, path: '/private/tracking' },
    liveTarget: { ok: true, version: '1.2.3', revision, appDataFormatVersion: 4, containsRevision: 'unknown',
      healthUrl: 'https://private.example/api/version', payload: 'SECRET' },
    versionAvailability: { ledger: 'available', gitTag: { local: 'available', remote: 'unassessed', path: '/private/tag' },
      gitTagLocal: 'available', gitTagRemote: 'unassessed', registry: 'unassessed', payload: 'SECRET' },
    observedActivity: 'none-observed', comprehensiveActivityAuthority: 'unknown', nextAction: 'inspect-blockers',
    healthUrl: 'https://private.example/api/version', rawPath: '/private/release.json'
  });

  test('release preview public projection includes only validated bounded schema and fixed authority flags', () => {
    const result = safeResult(validPreview(), 'release preview');
    expect(result).toEqual({ ok: true, readOnly: true, authority: false, publicationAuthorization: false,
      deploymentAuthorization: false, version: '1.2.3', revision, remoteSource: { repository: 'owner/repo', branch: 'master',
        head: revision, containsRevision: true }, localTracking: { ref: 'refs/remotes/origin/master', head: revision, fresh: true },
      liveTarget: { ok: true, version: '1.2.3', revision, appDataFormatVersion: 4, containsRevision: 'unknown' },
      versionAvailability: { ledger: 'available', gitTag: { local: 'available', remote: 'unassessed' }, registry: 'unassessed' },
      observedActivity: 'none-observed', comprehensiveActivityAuthority: 'unknown', nextAction: 'inspect-blockers' });
    const serialized = JSON.stringify(result);
    for (const secret of ['SECRET', 'private.example', '/private/', 'rawPayload', 'healthUrl', 'payload']) {
      expect(serialized).not.toContain(secret);
    }
  });

  test.each([
    result => { result.nextAction = 'reserve'; },
    result => { result.remoteSource.head = '/private/path'; },
    result => { result.observedActivity = 'anything'; },
    result => { result.nextAction = 'publish'; },
    result => { result.versionAvailability.ledger = 'write-now'; },
    result => { result.liveTarget.revision = 'not-a-commit'; }
  ])('refuses malformed release-preview schema without exposing private fields', mutate => {
    const value = validPreview(); mutate(value);
    const projected = safeResult(value, 'release preview');
    expect(projected).toMatchObject({ ok: false, code: 'DELIVERY_OPERATION_REFUSED', readOnly: true,
      authority: false, publicationAuthorization: false, deploymentAuthorization: false });
    expect(JSON.stringify(projected)).not.toContain('/private/');
  });

  test('source public failures expose only allowlisted hook codes, never raw errors or paths', () => {
    const allowed = safeResult({ ok: false, error: { category: 'local-state', code: 'HOOK_MISSING',
      message: 'SECRET /private/hook' } }, 'source push');
    expect(allowed).toEqual({ ok: false, code: 'DELIVERY_OPERATION_REFUSED', error: { category: 'local-state', code: 'HOOK_MISSING' } });
    const rejected = safeResult({ ok: false, error: { category: 'local-state', code: 'SECRET_CODE',
      message: 'SECRET /private/hook' } }, 'source push');
    expect(rejected.error).toEqual({ category: 'local-state' });
    expect(JSON.stringify([allowed, rejected])).not.toContain('SECRET');
    expect(JSON.stringify([allowed, rejected])).not.toContain('/private/');
  });

  test('review-package result projection strips local paths and arbitrary payload fields', () => {
    const result = toPublicProjection({ ok: true, artifactPath: '/private/artifact', descriptorPath: '/private/descriptor',
      provenancePath: '/private/provenance', artifactSha256: 'b'.repeat(64), originalTextHash: 'c'.repeat(64),
      reviewerIdentity: 'reviewer', reviewerSession: 'session', messageId: 'message', payload: 'SECRET' });
    expect(result).toEqual({ ok: true, artifactSha256: 'b'.repeat(64), originalTextHash: 'c'.repeat(64),
      reviewerIdentity: 'reviewer', reviewerSession: 'session', messageId: 'message' });
  });

  test('release remote is fixed to trusted GitHub GET and rejects method, fields, and endpoint changes', async () => {
    const runImpl = jest.fn(async (_binary, args) => {
      expect(args).toEqual(['api', '--hostname', 'github.com', '--method', 'GET', 'repos/owner/repo/git/ref/heads/master']);
      return JSON.stringify({ object: { sha: revision } });
    });
    const resolveGithubCliImpl = jest.fn(() => ({ verify: () => '/usr/bin/gh' }));
    const remote = createReadonlyRemote({ cwd: '/repo', resolveGithubCliImpl, runImpl });
    expect(REF_ENDPOINT.test('repos/owner/repo/git/ref/heads/master')).toBe(true);
    expect(await remote({ endpoint: 'repos/owner/repo/git/ref/heads/master', method: 'GET' })).toEqual({ object: { sha: revision } });
    expect(resolveGithubCliImpl).toHaveBeenCalledTimes(1);
    expect(runImpl).toHaveBeenCalledTimes(1);
    for (const request of [
      { endpoint: 'repos/owner/repo/git/ref/heads/master', method: 'POST' },
      { endpoint: 'repos/owner/repo/git/ref/heads/master', fields: {} },
      { endpoint: 'https://github.com/owner/repo' },
      { endpoint: 'repos/owner/repo/pulls/3' },
      { endpoint: 'repos/owner/repo/git/ref/heads/master?token=secret' }
    ]) await expect(remote(request)).rejects.toThrow('Read-only remote request refused.');
    expect(runImpl).toHaveBeenCalledTimes(1);
  });
});
