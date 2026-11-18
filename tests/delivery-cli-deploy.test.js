'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { runDelivery } = require('../scripts/delivery/cli');
const { createImageDeployment } = require('../scripts/delivery/deploy-image');
const { hash } = require('../scripts/delivery/deploy-policy');

const repository = 'ghcr.io/mv2sa/gaia-terrarium-tracker', media = 'application/vnd.oci.image.manifest.v1+json';
const digest = bytes => `sha256:${hash(bytes)}`;
function image(seed) {
  const config = `sha256:${seed.repeat(64)}`;
  const manifest = JSON.stringify({ schemaVersion: 2, mediaType: media, config: { digest: config } });
  const child = digest(manifest);
  const raw = JSON.stringify({ schemaVersion: 2, mediaType: 'application/vnd.oci.image.index.v1+json', manifests: [
    { mediaType: media, digest: child, size: manifest.length, platform: { os: 'linux', architecture: 'amd64' } },
    { mediaType: media, digest: `sha256:${'f'.repeat(64)}`, size: 100, platform: { os: 'linux', architecture: 'arm64' } }
  ] });
  return { config, manifest, child, raw, ref: `${repository}@${digest(raw)}`, version: `2.2.${seed}`, revision: seed.repeat(40) };
}
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-cli-deploy-')); fs.chmodSync(root, 0o700);
  const installation = path.join(root, 'installation'), stateDir = path.join(root, 'state'), home = path.join(root, 'home');
  for (const dir of [installation, stateDir, home]) fs.mkdirSync(dir, { mode: 0o700 });
  const save = (name, value) => { const file = path.join(stateDir, name); fs.writeFileSync(file, JSON.stringify(value), { mode: 0o600 }); return file; };
  const mounts = { notes: '/data/notes', 'resident-profile-authority': '/data/resident-profile-authority', 'demo-notes': '/data/demo-notes',
    timelapse: '/data/timelapse', 'generated-timelapse': '/app/public/timelapse', 'sensor-authority': '/data/sensor-authority',
    'backup-export-staging': '/data/backup-export-staging', 'backup-restore-staging': '/data/backup-restore-staging',
    'evergreen-installation-state': '/data/evergreen-installation-state' };
  for (const name of Object.keys(mounts)) fs.mkdirSync(path.join(installation, 'data', name), { recursive: true, mode: 0o700 });
  for (const name of ['docker-compose.yml', 'docker-compose.internal.yml']) {
    fs.copyFileSync(path.resolve(name), path.join(installation, name)); fs.chmodSync(path.join(installation, name), 0o600);
  }
  const source = image('1'), target = image('2'), envFile = path.join(installation, '.env');
  fs.writeFileSync(envFile, `TERRARIUM_IMAGE_MODE=internal\nTERRARIUM_IMAGE_REF=${source.ref}\nTERRARIUM_PULL_POLICY=always\nTERRARIUM_BUILD_TARGET=runtime\nTERRARIUM_UID=10001\nTERRARIUM_GID=10001\nPORT=3197\n`, { mode: 0o600 });
  let running = source, runningEnvironment;
  const request = { installation, stateDir, context: 'synthetic', projectName: 'synthetic', composeFiles: ['docker-compose.yml', 'docker-compose.internal.yml'],
    healthUrl: 'http://127.0.0.1:3197/api/version', target: { ref: target.ref, platform: 'linux/amd64', version: target.version, revision: target.revision, dataFormat: 2 } };
  function render(file) {
    const environment = Object.fromEntries(fs.readFileSync(file, 'utf8').trim().split('\n').map(line => { const split = line.indexOf('='); return [line.slice(0, split), line.slice(split + 1)]; }));
    Object.assign(environment, { AGY_CLI_PATH: '', COPILOT_CLI_PATH: '', TMPDIR: '/tmp', NOTES_DIR: '/data/notes', SENSOR_AUTHORITY_DIR: '/data/sensor-authority', EVERGREEN_INSTALLATION_STATE_DIR: '/data/evergreen-installation-state' });
    return { name: request.projectName, services: { app: { image: environment.TERRARIUM_IMAGE_REF, pull_policy: 'always', build: { target: 'runtime', context: installation },
      user: '10001:10001', environment, volumes: Object.entries(mounts).map(([name, destination]) => ({ type: 'bind', source: path.join(installation, 'data', name), target: destination })),
      ports: [{ target: 3197, published: '3197', protocol: 'tcp' }], healthcheck: { test: ['CMD', 'node', '-e', 'const p=process.env.PORT;get(`/api/version/${p}`)'], interval: '30s', timeout: '5s', start_period: '20s', retries: 3 } } },
    networks: { default: { name: 'synthetic_default', driver: 'bridge', driver_opts: { 'com.docker.network.driver.mtu': '1280' } } } };
  }
  const proof = identity => ({ proofVersion: 3, readOnly: true, imageConfig: identity.config, compatible: true, migrationRequired: false, pending: false,
    marker: 'compatible', baseline: 'compatible', database: 'compatible', dataFormat: 2, semanticHash: 'a'.repeat(64) });
  const run = jest.fn(async (command, argv) => {
    if (path.basename(command) === 'curl') return JSON.stringify({ version: running.version, revision: running.revision, appDataFormatVersion: 2 });
    if (path.basename(command) === 'python3') {
      const { execFileSync } = require('child_process');
      return execFileSync('/usr/bin/python3', argv, { encoding: 'utf8' });
    }
    const args = argv.slice(2);
    if (args[0] === 'exec') {
      const targets = args.slice(args.indexOf('container') !== -1 ? args.indexOf('container') + 1 : args.indexOf('-c') + 2);
      const app = render(envFile).services.app;
      const measured = targets.map(target => {
        const vol = app.volumes.find(v => v.target === target);
        const st = fs.lstatSync(vol.source);
        return {
          target,
          path: target,
          dev: String(st.dev),
          ino: String(st.ino),
          uid: st.uid,
          gid: st.gid,
          mode: st.mode & 0o7777,
          setuid: false,
          setgid: false,
          sticky: false,
          aclAccess: null,
          aclDefault: null
        };
      });
      return JSON.stringify(measured);
    }
    if (args[0] === 'context') return JSON.stringify([{ Name: request.context, Endpoints: { docker: { Host: 'unix:///synthetic.sock' } } }]);
    if (args[0] === 'info') return JSON.stringify({ ID: 'synthetic-daemon', OSType: 'linux', Architecture: 'x86_64', ClientInfo: { Plugins: [] } });
    if (args[0] === 'version') return JSON.stringify({ Server: { ApiVersion: '1.49' }, Client: { Version: '28.0.0' } });
    if (args[0] === 'buildx') { const found = [source, target].find(item => [item.ref, `${repository}@${item.child}`].includes(args.at(-1))); return args.at(-1) === found.ref ? found.raw : found.manifest; }
    if (args[0] === 'image') {
      const found = [source, target].find(item => item.ref === args[2]);
      return JSON.stringify([{ Id: found.config, Os: 'linux', Architecture: 'amd64', RepoDigests: [found.ref], Descriptor: { Digest: found.child, MediaType: media },
        Config: { Env: ['APP_DATA_FORMAT_VERSION=2'], Labels: { 'org.opencontainers.image.version': found.version, 'org.opencontainers.image.revision': found.revision } } }]);
    }
    if (args[0] === 'network') return JSON.stringify([{ Driver: 'bridge', Options: { 'com.docker.network.driver.mtu': '1280' } }]);
    if (args[0] === 'container') {
      const app = render(envFile).services.app; if (!runningEnvironment) runningEnvironment = app.environment;
      return JSON.stringify([{ Id: 'a'.repeat(64), Image: running.config, State: { Running: true, Status: 'running', Health: { Status: 'healthy' } },
        Config: { Image: running.ref, User: app.user, Env: Object.entries({ ...runningEnvironment, IMAGE_VERSION: running.version, IMAGE_REVISION: running.revision, APP_DATA_FORMAT_VERSION: '2' }).map(([key, value]) => `${key}=${value}`),
          Labels: { 'com.docker.compose.project': request.projectName, 'com.docker.compose.service': 'app', 'com.docker.compose.project.working_dir': installation } },
        HostConfig: { PortBindings: { '3197/tcp': [{ HostIp: '', HostPort: '3197' }] } },
        Mounts: app.volumes.map(volume => ({ Type: 'bind', Source: volume.source, Destination: volume.target, RW: true })),
        NetworkSettings: { Networks: { synthetic_default: {} } } }]);
    }
    if (args[0] === 'compose') {
      if (args[1] === 'version') return '2.35.1';
      if (args.includes('config')) return JSON.stringify(render(args[args.indexOf('--env-file') + 1]));
      if (args.includes('ps')) return 'a'.repeat(64);
      if (args.includes('up')) { running = render(envFile).services.app.image === target.ref ? target : source; runningEnvironment = null; return ''; }
    }
    throw new Error('SECRET unexpected fake transport operation');
  });
  const deps = { home, run, now: () => 1000, probeInstallation: async ({ identity }) => proof(identity) };
  const api = createImageDeployment(deps);
  const factory = jest.fn(() => createImageDeployment(deps));
  return { root, request, api, factory, stateDir, save, run };
}

describe('CLI actual deployment-core review and recovery mapping', () => {
  let f, plan, binding, planFile, descriptor, report;
  beforeEach(async () => {
    f = fixture(); plan = await f.api.plan(f.request); expect(plan.ok).toBe(true);
    binding = { stateDir: f.stateDir, planHash: plan.planHash }; planFile = f.save('binding.json', binding);
  });
  afterEach(() => fs.rmSync(f.root, { recursive: true, force: true }));
  function review(scope = 'image-only-app') {
    const owner = { name: 'owner', sessionId: 'owner-session', attested: true }, reviewer = { name: 'independent', sessionId: 'review-session', attested: true };
    report = { schemaVersion: 1, kind: 'deployment-review', status: 'completed', verdict: 'approve', provenance: 'operator-attested-independent-session',
      planHash: plan.planHash, implementationHash: plan.plan.implementationHash, scope, operator: owner, reviewer,
      report: 'Retained independent review of exact deployment identity and adverse recovery boundaries; approved.', findings: [], completedAt: '2026-10-31T00:00:00Z' };
    const reportPath = f.save(`report-${scope}.json`, report);
    descriptor = { scope, owner, reviewer, review: { path: reportPath, sha256: hash(fs.readFileSync(reportPath)) } };
    return f.save('owner-ack.json', descriptor);
  }
  const cli = (args, f) => runDelivery(['deploy', ...args], { createImageDeployment: f.factory });
  async function approve(scope = 'image-only-app') {
    const result = await cli(['approve', '--plan', planFile, '--owner-ack', review(scope)], f);
    expect(result.exitCode).toBe(0); return result.result;
  }
  async function activate() {
    const authorization = await approve();
    const token = f.save('token.json', { approvalId: authorization.approvalId });
    expect((await cli(['apply', '--plan', planFile, '--approval', token], f)).exitCode).toBe(0);
  }
  test('actual approval retains exact reviewed bytes and returns truthful session/provenance metadata', async () => {
    const result = await approve();
    expect(result).toMatchObject({ ok: true, scope: 'image-only-app', reviewSha256: descriptor.review.sha256,
      ownerSession: descriptor.owner.sessionId, reviewerSession: descriptor.reviewer.sessionId, attestationOnly: true,
      trust: expect.stringContaining('not cryptographic authentication') });
    expect(fs.readFileSync(path.join(f.stateDir, `review-${descriptor.review.sha256}.json`))).toEqual(fs.readFileSync(descriptor.review.path));
  });
  test.each([['resume-target', 'verified', false], ['resume-source', 'rolled-back', true]])('actual %s recovery consumes a matching authorization', async (mode, phase, runtimeStarted) => {
    await activate();
    const authorization = await approve(`image-${mode}`), token = f.save('recovery-token.json', { approvalId: authorization.approvalId });
    expect(await cli(['recover', '--plan', planFile, '--mode', mode, '--approval', token], f)).toMatchObject({ exitCode: 0,
      result: { ok: true, phase, verified: true, runtimeStarted } });
    expect(JSON.parse(fs.readFileSync(path.join(f.stateDir, `authorization-${authorization.approvalId}.json`))).used).toBe(true);
  });
  test.each(['scope', 'session-missing', 'session-equal', 'artifact-missing', 'hash', 'report-scope', 'implementation', 'plan',
    'nonterminal', 'findings', 'report-session', 'completed-at', 'report-extra', 'descriptor-extra', 'person-extra', 'review-extra',
    'symlink', 'public', 'hardlink'])('invalid %s review fails before factory execution', async variant => {
    const ackFile = review();
    if (variant === 'scope') descriptor.scope = 'image-anything';
    if (variant === 'session-missing') delete descriptor.owner.sessionId;
    if (variant === 'session-equal') descriptor.reviewer.sessionId = descriptor.owner.sessionId;
    if (variant === 'report-scope') report.scope = 'image-resume-source';
    if (variant === 'implementation') report.implementationHash = '0'.repeat(64);
    if (variant === 'plan') report.planHash = '0'.repeat(64);
    if (variant === 'nonterminal') report.status = 'pending';
    if (variant === 'findings') report.findings.push('unresolved');
    if (variant === 'report-session') report.reviewer = { ...report.reviewer, sessionId: 'other-session' };
    if (variant === 'completed-at') report.completedAt = 'not-a-date';
    if (variant === 'report-extra') report.exec = 'SECRET';
    if (variant === 'descriptor-extra') descriptor.exec = 'SECRET';
    if (variant === 'person-extra') descriptor.reviewer.exec = 'SECRET';
    if (variant === 'review-extra') descriptor.review.exec = 'SECRET';
    fs.writeFileSync(descriptor.review.path, JSON.stringify(report)); descriptor.review.sha256 = hash(fs.readFileSync(descriptor.review.path));
    if (variant === 'hash') descriptor.review.sha256 = '0'.repeat(64);
    if (variant === 'artifact-missing') fs.unlinkSync(descriptor.review.path);
    if (variant === 'public') fs.chmodSync(descriptor.review.path, 0o644);
    if (variant === 'hardlink') fs.linkSync(descriptor.review.path, path.join(f.stateDir, 'other-link'));
    if (variant === 'symlink') { const link = path.join(f.stateDir, 'link.json'); fs.symlinkSync(descriptor.review.path, link); descriptor.review.path = link; }
    fs.writeFileSync(ackFile, JSON.stringify(descriptor));
    const result = await cli(['approve', '--plan', planFile, '--owner-ack', ackFile], f);
    expect(result.exitCode).toBe(2); expect(f.factory).not.toHaveBeenCalled(); expect(JSON.stringify(result)).not.toContain('SECRET');
  });
  test('incompatible authorization scopes cannot reach the deployment factory', async () => {
    const authorization = await approve(), token = f.save('wrong-token.json', { approvalId: authorization.approvalId });
    f.factory.mockClear();
    expect((await cli(['recover', '--plan', planFile, '--mode', 'resume-target', '--approval', token], f)).exitCode).toBe(2);
    expect(f.factory).not.toHaveBeenCalled();
  });
  test.each(['resume-target', 'resume-source', 'rollback'])('%s requires an explicit approval before reading inputs', async mode => {
    expect((await cli(['recover', '--plan', planFile, '--mode', mode], f)).exitCode).toBe(2);
    expect(f.factory).not.toHaveBeenCalled();
  });
});
