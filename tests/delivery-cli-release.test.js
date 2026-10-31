'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { runDelivery } = require('../scripts/delivery/cli');
const { createReleaseDelivery } = require('../scripts/delivery/release-plan');

describe('CLI published release identity-only seam', () => {
  let cwd, request, requestFile, expected, factory, plan;
  beforeEach(() => {
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-cli-release-')); fs.chmodSync(cwd, 0o700);
    request = { version: '3.12.5', expectedDigest: `sha256:${'a'.repeat(64)}`, revision: 'b'.repeat(40), platform: 'linux/arm64' };
    requestFile = path.join(cwd, 'request.json');
    fs.writeFileSync(requestFile, JSON.stringify(request), { mode: 0o600 });
    expected = { ok: true, version: request.version, revision: request.revision, indexDigest: request.expectedDigest,
      platform: request.platform, manifestDigest: `sha256:${'c'.repeat(64)}`,
      imageRef: `ghcr.io/mv2sa/gaia-terrarium-tracker@${request.expectedDigest}`, verified: true,
      publicationAuthorization: false, deploymentAuthorization: false };
    plan = jest.fn(async () => expected); factory = jest.fn(() => ({ plan }));
  });
  afterEach(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const command = (cwd, requestFile) => ['release', 'plan', '--cwd', cwd, '--request', requestFile];
  test('maps exactly the typed request into a lazy injected factory and allowlists identity only', async () => {
    plan.mockResolvedValue({ ...expected, publicationAuthorization: true, deploymentAuthorization: true,
      labels: { private: 'SECRET' }, env: { TOKEN: 'SECRET' }, stdout: 'SECRET' });
    expect(await runDelivery(command(cwd, requestFile), { createReleaseDelivery: factory })).toEqual({ exitCode: 0, result: expected });
    expect(factory).toHaveBeenCalledWith({ cwd }); expect(plan).toHaveBeenCalledWith(request);
  });
  test.each([['release', 'plan', '--help'], ['--help']])('help is explicit about no publication authority and does not load an operation', async (...args) => {
    const result = await runDelivery(args, { createReleaseDelivery: factory });
    expect(result.exitCode).toBe(0); expect(result.result.help).toContain('identity only');
    expect(result.result.help).toContain('separately authorized'); expect(factory).not.toHaveBeenCalled();
  });
  test.each([
    { version: 'v3.12.5' }, { version: '03.12.5' }, { version: '3.12.5+extra' },
    { expectedDigest: `sha256:${'A'.repeat(64)}` }, { expectedDigest: 'mutable:tag' },
    { revision: 'HEAD' }, { revision: 'a'.repeat(39) }, { platform: 'linux/386' },
    { platform: 'linux/arm64/v8' }, { executable: 'SECRET' }, { ledgerPath: '/private' },
    { cwd: '/other' }, { publicationAuthorization: true }, { shell: true }
  ])('rejects malformed or extra request fields before factory: %j', async changes => {
    fs.writeFileSync(requestFile, JSON.stringify({ ...request, ...changes }));
    const result = await runDelivery(command(cwd, requestFile), { createReleaseDelivery: factory });
    expect(result.exitCode).toBe(2); expect(factory).not.toHaveBeenCalled(); expect(JSON.stringify(result)).not.toContain('SECRET');
  });
  test.each(['version', 'expectedDigest', 'revision', 'platform'])('rejects missing %s before operation', async key => {
    delete request[key]; fs.writeFileSync(requestFile, JSON.stringify(request));
    expect((await runDelivery(command(cwd, requestFile), { createReleaseDelivery: factory })).exitCode).toBe(2);
    expect(factory).not.toHaveBeenCalled();
  });
  test.each([['release'], ['release', 'publish'], ['release', 'plan'], ['release', 'plan', '--force'], ['release', 'plan', '--request', '/unused', '--exec', 'SECRET']])('rejects unknown actions/flags and missing inputs', async (...args) => {
    expect((await runDelivery(args, { createReleaseDelivery: factory })).exitCode).toBe(2); expect(factory).not.toHaveBeenCalled();
  });
  test('private file boundary applies before lazy factory', async () => {
    fs.chmodSync(requestFile, 0o644);
    expect((await runDelivery(command(cwd, requestFile), { createReleaseDelivery: factory })).exitCode).toBe(2);
    expect(factory).not.toHaveBeenCalled();
  });
  test.each(['argument', 'ledger', 'source', 'registry', 'metadata', 'changed'])('retains only fixed refusal category %s and never authority', async category => {
    plan.mockResolvedValue({ ok: false, error: { category, message: 'SECRET CHILD' }, stdout: 'SECRET', labels: 'SECRET', publicationAuthorization: true });
    expect(await runDelivery(command(cwd, requestFile), { createReleaseDelivery: factory })).toEqual({ exitCode: 1, result: {
      ok: false, code: 'DELIVERY_OPERATION_REFUSED', error: { category }, publicationAuthorization: false, deploymentAuthorization: false } });
  });
  test('unknown category and arbitrary exceptions cannot escape or grant authority', async () => {
    plan.mockResolvedValue({ ok: false, error: { category: 'SECRET', message: 'SECRET' } });
    expect(JSON.stringify(await runDelivery(command(cwd, requestFile), { createReleaseDelivery: factory }))).not.toContain('SECRET');
    plan.mockRejectedValue(Object.assign(new Error('SECRET'), { stdout: 'SECRET', env: { TOKEN: 'SECRET' } }));
    const result = await runDelivery(command(cwd, requestFile), { createReleaseDelivery: factory });
    expect(result).toMatchObject({ exitCode: 1, result: { publicationAuthorization: false, deploymentAuthorization: false } });
    expect(JSON.stringify(result)).not.toContain('SECRET');
  });
  test('actual release factory reuses both verifiers over fake transport without writes or network', async () => {
    const manifestA = `sha256:${'c'.repeat(64)}`, manifestB = `sha256:${'d'.repeat(64)}`, master = 'e'.repeat(40);
    const raw = JSON.stringify({ schemaVersion: 2, mediaType: 'application/vnd.oci.image.index.v1+json', manifests: [
      { digest: manifestA, size: 100, mediaType: 'application/vnd.oci.image.manifest.v1+json', platform: { os: 'linux', architecture: 'amd64' } },
      { digest: manifestB, size: 101, mediaType: 'application/vnd.oci.image.manifest.v1+json', platform: { os: 'linux', architecture: 'arm64' } }
    ] });
    request.expectedDigest = `sha256:${crypto.createHash('sha256').update(raw).digest('hex')}`;
    fs.writeFileSync(requestFile, JSON.stringify(request));
    const ledger = path.join(cwd, 'release-ledger.jsonl');
    const ledgerBytes = JSON.stringify({ version: request.version, revision: request.revision, reserved_at: '2026-10-31T00:00:00Z', reserved_by: 'fixture' }) + '\n';
    fs.writeFileSync(ledger, ledgerBytes, { mode: 0o600 });
    const exec = jest.fn((binary, args) => {
      if (binary === '/usr/bin/git') {
        if (args[0] === 'merge-base') return '';
        if (args[1] === '--show-toplevel') return cwd;
        return args[2].includes(request.revision) ? request.revision : master;
      }
      expect(binary).toBe('/usr/bin/docker');
      expect(args.slice(0, 3)).toEqual(['buildx', 'imagetools', 'inspect']);
      if (args[3] === '--raw') return Buffer.from(raw);
      expect(args[3]).toBe('--format'); expect(args[5]).toContain(`@${request.expectedDigest}`);
      return JSON.stringify({ os: 'linux', architecture: args[4].includes('arm64') ? 'arm64' : 'amd64',
        config: { Labels: { 'org.opencontainers.image.version': request.version, 'org.opencontainers.image.revision': request.revision },
          Env: ['APP_DATA_FORMAT_VERSION=2'] } });
    });
    const actualFactory = jest.fn(options => createReleaseDelivery({ ...options, execFileSyncImpl: exec }));
    const writes = ['writeFileSync', 'renameSync', 'mkdirSync', 'unlinkSync'].map(name => jest.spyOn(fs, name));
    try {
      expect(await runDelivery(command(cwd, requestFile), { createReleaseDelivery: actualFactory })).toEqual({ exitCode: 0, result: {
        ...expected, indexDigest: request.expectedDigest, manifestDigest: manifestB,
        imageRef: `ghcr.io/mv2sa/gaia-terrarium-tracker@${request.expectedDigest}` } });
      expect(actualFactory).toHaveBeenCalledWith({ cwd });
      expect(exec.mock.calls.filter(([binary, args]) => binary === '/usr/bin/docker' && args[3] === '--raw')).toHaveLength(4);
      expect(exec.mock.calls.filter(([binary, args]) => binary === '/usr/bin/docker' && args[3] === '--format')).toHaveLength(4);
      for (const write of writes) expect(write).not.toHaveBeenCalled();
      expect(fs.readFileSync(ledger, 'utf8')).toBe(ledgerBytes);
    } finally { writes.forEach(spy => spy.mockRestore()); }
  });
});
