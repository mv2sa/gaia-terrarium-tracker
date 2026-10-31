'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { createReleaseDelivery } = require('../scripts/delivery/release-plan');

const revision = 'a'.repeat(40), master = 'b'.repeat(40);
const manifestA = `sha256:${'c'.repeat(64)}`, manifestB = `sha256:${'d'.repeat(64)}`;
const secret = 'arbitrary PRIVATE child message /home/private credential-content';
const hash = raw => `sha256:${crypto.createHash('sha256').update(raw).digest('hex')}`;

describe('read-only published release identity plan', () => {
  let cwd, ledger, bytes, request, state, exec, api;
  beforeEach(() => {
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-release-'));
    ledger = path.join(cwd, 'release-ledger.jsonl');
    bytes = JSON.stringify({ version: '3.12.5', revision, reserved_at: '2026-10-31T00:00:00Z', reserved_by: 'fixture' }) + '\n';
    fs.writeFileSync(ledger, bytes);
    const index = { schemaVersion: 2, mediaType: 'application/vnd.oci.image.index.v1+json', manifests: [
      { digest: manifestA, size: 100, mediaType: 'application/vnd.oci.image.manifest.v1+json', platform: { os: 'linux', architecture: 'amd64' } },
      { digest: manifestB, size: 101, mediaType: 'application/vnd.oci.image.manifest.v1+json', platform: { os: 'linux', architecture: 'arm64' } }
    ] };
    state = { index, raw: JSON.stringify(index), rawCalls: 0, metadataCalls: 0, masterCalls: 0 };
    request = { version: '3.12.5', expectedDigest: hash(state.raw), revision, platform: 'linux/arm64' };
    exec = jest.fn((binary, args, options) => {
      expect(options).toMatchObject({ cwd, shell: false, timeout: 30000, maxBuffer: 4 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'] });
      expect(options.env.PATH).toBe('/usr/bin:/bin');
      expect(options.env.DOCKER_HOST).toBeUndefined();
      expect(options.env.NODE_OPTIONS).toBeUndefined();
      if (state.execError) throw Object.assign(new Error(secret), { stdout: secret, stderr: secret });
      if (binary === '/usr/bin/git') {
        if (args[0] === 'merge-base') {
          if (state.notAncestor) throw new Error(secret);
          return '';
        }
        if (args[1] === '--show-toplevel') return cwd;
        if (args[2] === `${revision}^{commit}`) {
          if (state.unknownRevision) throw new Error(secret);
          return revision;
        }
        if (args[2] === 'refs/remotes/origin/master^{commit}') {
          state.masterCalls++;
          return state.baseMoved && state.masterCalls > 1 ? 'e'.repeat(40) : master;
        }
        throw new Error('Unexpected Git command');
      }
      expect(binary).toBe('/usr/bin/docker');
      expect(args.slice(0, 3)).toEqual(['buildx', 'imagetools', 'inspect']);
      expect(args).not.toContain('pull');
      if (state.registryError) throw new Error(secret);
      if (args[3] === '--raw') {
        state.rawCalls++;
        if (state.divergent && args[4].includes('gaia-')) return `${state.raw}\n`;
        return Buffer.from(state.raw);
      }
      expect(args[3]).toBe('--format');
      expect(args[5]).toMatch(new RegExp(`@${request.expectedDigest}$`));
      state.metadataCalls++;
      if (state.metadataError) throw new Error(secret);
      const architecture = args[4].includes('arm64') ? 'arm64' : 'amd64';
      return JSON.stringify({ os: 'linux', architecture: state.wrongPlatform ? '386' : architecture,
        config: { Labels: { 'org.opencontainers.image.version': state.wrongVersion ? '0.0.0' : request.version,
          'org.opencontainers.image.revision': state.wrongRevision ? 'f'.repeat(40) : revision },
        Env: [`APP_DATA_FORMAT_VERSION=${state.wrongFormat ? 1 : 2}`] } });
    });
    api = createReleaseDelivery({ cwd, execFileSyncImpl: exec,
      env: { HOME: '/fixture/home', DOCKER_HOST: secret, NODE_OPTIONS: secret } });
  });
  afterEach(() => fs.rmSync(cwd, { recursive: true, force: true }));
  test.each(['linux/amd64', 'linux/arm64'])('verifies both namespaces and metadata platforms, selects %s without authorization', async platform => {
    request.platform = platform;
    expect(await api.plan(request)).toEqual({ ok: true, version: request.version, revision,
      indexDigest: request.expectedDigest, platform, manifestDigest: platform.endsWith('amd64') ? manifestA : manifestB,
      imageRef: `ghcr.io/mv2sa/gaia-terrarium-tracker@${request.expectedDigest}`, verified: true,
      publicationAuthorization: false, deploymentAuthorization: false });
    expect(state.rawCalls).toBe(4);
    expect(state.metadataCalls).toBe(4);
    expect(fs.readFileSync(ledger, 'utf8')).toBe(bytes);
    expect(fs.readdirSync(cwd)).toEqual(['release-ledger.jsonl']);
    expect(exec.mock.calls.every(([binary]) => ['/usr/bin/git', '/usr/bin/docker'].includes(binary))).toBe(true);
    expect(exec).toHaveBeenCalledWith('/usr/bin/git', ['merge-base', '--is-ancestor', revision, master], expect.any(Object));
  });
  test.each([
    { version: 'v3.12.5' }, { version: '03.12.5' }, { version: '3.12.5+extra' },
    { expectedDigest: 'sha256:no' }, { expectedDigest: `sha256:${'A'.repeat(64)}` },
    { revision: 'HEAD' }, { revision: 'a'.repeat(39) }, { platform: 'linux/386' },
    { platform: 'linux/arm64/v8' }, { executable: '/evil/docker' }, { ledgerPath: '/private/ledger' },
    { cwd: '/other' }, { shell: true }
  ])('refuses invalid or unknown typed request fields %j before I/O', async override => {
    expect(await api.plan({ ...request, ...override })).toMatchObject({ ok: false, error: { category: 'argument' } });
    expect(exec).not.toHaveBeenCalled();
  });
  test.each([undefined, null, [], 'bad'])('refuses malformed request %j', async bad => {
    expect(await api.plan(bad)).toMatchObject({ ok: false, error: { category: 'argument' } });
  });
  test.each(['unreserved', 'wrong-revision', 'malformed', 'duplicate', 'symlink'])('refuses %s ledger before registry', async mode => {
    if (mode === 'unreserved') request.version = '99.0.0';
    if (mode === 'wrong-revision') request.revision = 'f'.repeat(40);
    if (mode === 'malformed') fs.writeFileSync(ledger, secret);
    if (mode === 'duplicate') fs.writeFileSync(ledger, bytes + bytes);
    if (mode === 'symlink') { fs.renameSync(ledger, path.join(cwd, 'other')); fs.symlinkSync(path.join(cwd, 'other'), ledger); }
    const result = await api.plan(request);
    expect(result).toMatchObject({ ok: false, error: { category: 'ledger' } });
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(exec).not.toHaveBeenCalled();
  });
  test.each(['notAncestor', 'unknownRevision'])('requires known merged ancestor: %s', async mode => {
    state[mode] = true;
    expect(await api.plan(request)).toMatchObject({ ok: false, error: { category: 'source' } });
    expect(state.rawCalls).toBe(0);
  });
  test.each(['digest', 'divergent', 'missing-platform', 'malformed-index'])('existing dual verifier refuses %s', async mode => {
    if (mode === 'digest') request.expectedDigest = `sha256:${'0'.repeat(64)}`;
    if (mode === 'divergent') state.divergent = true;
    if (mode === 'missing-platform') { state.index.manifests.pop(); state.raw = JSON.stringify(state.index); request.expectedDigest = hash(state.raw); }
    if (mode === 'malformed-index') { state.raw = secret; request.expectedDigest = hash(state.raw); }
    const result = await api.plan(request);
    expect(result).toMatchObject({ ok: false, error: { category: 'registry' } });
    expect(state.metadataCalls).toBe(0);
    expect(JSON.stringify(result)).not.toContain(secret);
  });
  test.each(['wrongVersion', 'wrongRevision', 'wrongPlatform', 'wrongFormat'])('existing metadata verifier refuses %s', async mode => {
    state[mode] = true;
    expect(await api.plan(request)).toMatchObject({ ok: false, error: { category: 'metadata' } });
  });
  test.each(['execError', 'registryError', 'metadataError'])('arbitrary %s child errors never escape', async mode => {
    state[mode] = true;
    const result = await api.plan(request);
    expect(result.ok).toBe(false);
    expect(result.publicationAuthorization).toBe(false);
    expect(result.deploymentAuthorization).toBe(false);
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(Object.keys(result.error).sort()).toEqual(['category', 'message']);
  });
  test('origin/master movement during registry verification fails closed', async () => {
    state.baseMoved = true;
    expect(await api.plan(request)).toMatchObject({ ok: false, error: { category: 'changed' } });
  });
});
