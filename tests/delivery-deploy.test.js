'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { createImageDeployment } = require('../scripts/delivery/deploy-image');
const { hash, replaceImage, healthDeadline } = require('../scripts/delivery/deploy-policy');
const { runtimeIdentity, descriptorFields } = require('../scripts/delivery/deploy-images');

jest.setTimeout(60000);
const roots = [];
afterEach(() => roots.splice(0).forEach(root => fs.rmSync(root, { recursive: true, force: true })));
const digest = value => `sha256:${hash(value)}`;
const repository = 'ghcr.io/mv2sa/gaia-terrarium-tracker';
const media = 'application/vnd.oci.image.manifest.v1+json';
const targets = ['notes', 'resident-profile-authority', 'demo-notes', 'timelapse', 'generated-timelapse',
  'sensor-authority', 'backup-export-staging', 'backup-restore-staging', 'evergreen-installation-state'];
const containerTargets = ['/data/notes', '/data/resident-profile-authority', '/data/demo-notes', '/data/timelapse', '/app/public/timelapse',
  '/data/sensor-authority', '/data/backup-export-staging', '/data/backup-restore-staging', '/data/evergreen-installation-state'];

function image(seed) {
  const config = `sha256:${seed.repeat(64)}`;
  const manifest = JSON.stringify({ schemaVersion: 2, mediaType: media, config: { digest: config } });
  const child = digest(manifest);
  const indexRaw = JSON.stringify({ schemaVersion: 2, mediaType: 'application/vnd.oci.image.index.v1+json', manifests: [
    { mediaType: media, digest: child, size: manifest.length, platform: { os: 'linux', architecture: 'amd64' } },
    { mediaType: media, digest: `sha256:${'f'.repeat(64)}`, size: 100, platform: { os: 'linux', architecture: 'arm64' } }
  ] });
  return { ref: `${repository}@${digest(indexRaw)}`, index: digest(indexRaw), child, config, manifest, indexRaw,
    version: `2.2.${seed}`, revision: seed.repeat(40), platform: 'linux/amd64', dataFormat: 2 };
}
function fixture(options = {}) {
  const base = fs.mkdtempSync('/tmp/delivery-deploy-'); roots.push(base);
  fs.chmodSync(base, 0o700);
  const installation = path.join(base, 'installation'), stateDir = path.join(base, 'state');
  fs.mkdirSync(installation, { mode: 0o700 }); fs.mkdirSync(stateDir, { mode: 0o700 });
  for (const name of ['docker-compose.yml', 'docker-compose.internal.yml']) {
    fs.copyFileSync(path.resolve(name), path.join(installation, name));
    fs.chmodSync(path.join(installation, name), 0o600);
  }
  for (const name of targets) fs.mkdirSync(path.join(installation, 'data', name), { recursive: true, mode: 0o700 });
  const source = image('1'), target = image('2');
  const home = path.join(base, 'home'); fs.mkdirSync(home, { mode: 0o700 });
  fs.mkdirSync(path.join(home, '.docker'), { mode: 0o700 }); fs.writeFileSync(path.join(home, '.docker', 'config.json'), '{}', { mode: 0o600 });
  const before = Buffer.from(`# unrelated comment\r\nTERRARIUM_IMAGE_MODE=internal\r\n  export TERRARIUM_IMAGE_REF='${source.ref}'\r\nTERRARIUM_PULL_POLICY=always\r\nTERRARIUM_BUILD_TARGET=runtime\r\nTERRARIUM_UID=10001\r\nTERRARIUM_GID=10001\r\nPORT=3197\r\nUNRELATED='exact # value'\r\n`);
  const envFile = path.join(installation, '.env'); fs.writeFileSync(envFile, before, { mode: 0o600 });
  const input = { installation, stateDir, context: 'disposable-test', projectName: 'synthetic-test',
    composeFiles: ['docker-compose.yml', 'docker-compose.internal.yml'], target: { ref: target.ref, platform: target.platform,
      version: target.version, revision: target.revision, dataFormat: 2 }, healthUrl: 'http://127.0.0.1:3197/api/version' };
  const calls = [], probes = [];
  let running = source, time = 1000;
  let runningEnvironment;
  const state = { startFailure: false, daemon: 'synthetic-daemon', healthFailure: false, proof: {}, descriptor: false,
    indexAsImage: false, apiWrong: false, partialStart: false };
  const env = file => Object.fromEntries(fs.readFileSync(file, 'utf8').split(/\r?\n/).map(line => line.trim().replace(/^export\s+/, '')).filter(line => line.includes('=')).map(line => {
    const split = line.indexOf('='); return [line.slice(0, split), line.slice(split + 1).replace(/ # pin$/, '').replace(/^'|'$/g, '')];
  }));
  function render(file) {
    const environment = { ...env(file), AGY_CLI_PATH: '', COPILOT_CLI_PATH: '', TMPDIR: '/tmp',
      NOTES_DIR: '/data/notes', SENSOR_AUTHORITY_DIR: '/data/sensor-authority', EVERGREEN_INSTALLATION_STATE_DIR: '/data/evergreen-installation-state' };
    return { name: input.projectName, services: { app: { image: environment.TERRARIUM_IMAGE_REF, pull_policy: 'always', build: { target: 'runtime', context: installation },
      user: '10001:10001', environment, volumes: targets.map((name, index) => ({ type: 'bind', source: path.join(installation, 'data', name), target: containerTargets[index] })),
      ports: [{ target: 3197, published: '3197', protocol: 'tcp' }], healthcheck: { test: ['CMD', 'node', '-e', 'const p=process.env.PORT;get(`/api/version/${p}`)'], interval: '30s', timeout: '5s', start_period: '20s', retries: 3 } } },
      networks: { default: { name: `${input.projectName}_default`, driver: 'bridge', driver_opts: { 'com.docker.network.driver.mtu': '1280' } } } };
  }
  const local = identity => ({ Id: state.indexAsImage ? identity.index : identity.config, Os: 'linux', Architecture: 'amd64', RepoDigests: [identity.ref],
    Descriptor: state.indexAsImage ? { Digest: identity.index, MediaType: 'application/vnd.oci.image.index.v1+json' } : { Digest: identity.child, MediaType: media }, Config: { Env: ['APP_DATA_FORMAT_VERSION=2'], Labels: {
      'org.opencontainers.image.version': identity.version, 'org.opencontainers.image.revision': identity.revision } } });
  const proof = identity => ({ readOnly: true, imageConfig: identity.config, compatible: true, migrationRequired: false, pending: false,
    marker: 'compatible', baseline: 'compatible', database: 'compatible', dataFormat: 2, stateHash: 'a'.repeat(64), ...state.proof });
  const probeInstallation = async ({ identity }) => { probes.push(identity); return proof(identity); };
  async function run(command, argv, childOptions) {
    command = path.basename(command);
    calls.push({ command, argv, options: childOptions });
    if (command === 'curl') return JSON.stringify({ version: running.version, revision: running.revision, appDataFormatVersion: 2 });
    if (command === 'python3') {
      const out = execFileSync('/usr/bin/python3', argv, { encoding: 'utf8' });
      const parsed = JSON.parse(out);
      const fsInstance = state.injectedFs || fs;
      for (const r of parsed.roots) {
        const st = fsInstance.lstatSync(r.path);
        r.uid = st.uid;
        r.gid = st.gid;
      }
      return JSON.stringify(parsed);
    }
    const args = argv.slice(2);
    if (args[0] === 'exec') {
      if (state.execFailure) throw Error('secret exec error');
      const targets = args.slice(args.indexOf('container') !== -1 ? args.indexOf('container') + 1 : args.indexOf('-c') + 2);
      let app;
      if (options.realCompose) app = JSON.parse(execFileSync('docker', ['compose', '--project-name', input.projectName, '--project-directory', installation,
        '--env-file', envFile, ...input.composeFiles.flatMap(file => ['-f', path.join(installation, file)]), 'config', '--format', 'json'], { encoding: 'utf8', env: { PATH: process.env.PATH } })).services.app;
      else app = render(envFile).services.app;
      const measured = targets.map(target => {
        const vol = app.volumes.find(v => v.target === target);
        if (!vol) throw Error(`unknown target ${target}`);
        const st = fs.lstatSync(vol.source);
        return {
          target,
          path: target,
          dev: String(st.dev),
          ino: state.mismatchIno && target.includes('notes') ? '999999999' : String(st.ino),
          uid: state.mismatchUid && target.includes('notes') ? 9999 : (vol.source.includes('sensor-recovery') ? 10001 : st.uid),
          gid: vol.source.includes('sensor-recovery') ? 10001 : st.gid,
          mode: state.mismatchMode && target.includes('notes') ? 0o777 : (st.mode & 0o7777),
          setuid: false,
          setgid: false,
          sticky: false,
          aclAccess: state.mismatchAcl && target.includes('notes') ? 'f'.repeat(64) : null,
          aclDefault: null
        };
      });
      return JSON.stringify(measured);
    }
    if (args[0] === 'context') return JSON.stringify([{ Name: input.context, Endpoints: { docker: { Host: 'unix:///synthetic-test.sock' } } }]);
    if (args[0] === 'info') return JSON.stringify({ ID: state.daemon, OSType: 'linux', Architecture: 'x86_64', ClientInfo: { Plugins: state.plugins || [] } });
    if (args[0] === 'version') return JSON.stringify({ Server: { ApiVersion: '1.49' }, Client: { Version: '28.0.0' } });
    if (args[0] === 'buildx') {
      const ref = args.at(-1);
      const identity = [source, target].find(item => item.ref === ref || `${repository}@${item.child}` === ref);
      if (!identity) throw Error('raw secret raw diagnostic');
      return ref === identity.ref ? identity.indexRaw : identity.manifest;
    }
    if (args[0] === 'image') return JSON.stringify([local([source, target].find(item => item.ref === args[2]))]);
    if (args[0] === 'run') {
      const identity = [source, target].find(item => args.includes(item.ref));
      return JSON.stringify(proof(identity));
    }
    if (args[0] === 'network') return JSON.stringify([{ Driver: 'bridge', Options: { 'com.docker.network.driver.mtu': '1280' } }]);
    if (args[0] === 'container') {
      let config;
      if (options.realCompose) config = JSON.parse(execFileSync('docker', ['compose', '--project-name', input.projectName, '--project-directory', installation,
        '--env-file', envFile, ...input.composeFiles.flatMap(file => ['-f', path.join(installation, file)]), 'config', '--format', 'json'], { encoding: 'utf8', env: { PATH: process.env.PATH } }));
      else config = render(envFile);
      const app = config.services.app;
      if (!runningEnvironment) runningEnvironment = app.environment;
      return JSON.stringify([{ Id: 'a'.repeat(64), Image: state.indexAsImage ? running.index : running.config,
        ...(state.descriptor || state.indexAsImage ? { ImageManifestDescriptor: { Digest: running.child, MediaType: media } } : {}),
        State: { Running: !state.stopped, Status: state.stopped ? 'exited' : 'running', Health: { Status: state.healthFailure ? 'unhealthy' : 'healthy' } },
        Config: { Image: running.ref, User: app.user,
          Env: Object.entries({ ...runningEnvironment, IMAGE_VERSION: running.version, IMAGE_REVISION: running.revision, APP_DATA_FORMAT_VERSION: '2' }).map(([key, item]) => `${key}=${item}`),
          Labels: { 'com.docker.compose.project': input.projectName,
          'com.docker.compose.service': 'app', 'com.docker.compose.project.working_dir': installation } },
        HostConfig: { PortBindings: { '3197/tcp': [{ HostIp: '', HostPort: '3197' }] } },
        Mounts: app.volumes.map(volume => ({ Type: 'bind', Source: volume.source, Destination: volume.target, RW: !volume.read_only })),
        NetworkSettings: { Networks: { [`${input.projectName}_default`]: {} } } }]);
    }
    if (args[0] === 'compose') {
      if (args[1] === 'version') return '2.35.1';
      if (args.includes('config')) {
        if (options.realCompose) return execFileSync(command, argv, childOptions);
        return JSON.stringify(render(args[args.indexOf('--env-file') + 1]));
      }
      if (args.includes('ps')) return 'a'.repeat(64);
      if (args.includes('up')) {
        if (state.partialStart) { running = target; runningEnvironment = null; }
        if (state.startFailure) throw Error('secret process error');
        running = env(envFile).TERRARIUM_IMAGE_REF === target.ref ? target : source;
        state.stopped = false;
        runningEnvironment = null;
        return '';
      }
    }
    throw Error(`unexpected boundary ${command}`);
  }
  const deps = { run, home, now: () => time, sleep: async ms => { time += ms; },
    fetchVersion: async () => ({ version: state.apiWrong ? 'wrong' : running.version, revision: running.revision, appDataFormatVersion: 2 }),
    ...(options.defaultProbe ? {} : { probeInstallation }) };
  const api = createImageDeployment(deps);
  const key = plan => ({ stateDir, planHash: plan.planHash });
  const approval = (plan, scope = 'image-only-app') => {
    const saved = JSON.parse(fs.readFileSync(path.join(stateDir, 'deployment-plan.json'), 'utf8'));
    const owner = { name: 'owner', sessionId: 'owner-session', attested: true }, reviewer = { name: 'independent', sessionId: 'reviewer-session', attested: true };
    const report = { schemaVersion: 1, kind: 'deployment-review', status: 'completed', verdict: 'approve',
      provenance: 'operator-attested-independent-session', scope, planHash: plan.planHash, implementationHash: saved.plan.implementationHash,
      operator: owner, reviewer, completedAt: '2026-10-31T00:00:00.000Z', findings: [],
      report: 'Synthetic independent-session terminal report fixture; not real deployment authority.' };
    const bytes = Buffer.from(JSON.stringify(report)), file = path.join(stateDir, `original-review-${hash(bytes)}.json`);
    fs.writeFileSync(file, bytes, { mode: 0o600 });
    return { ...key(plan), scope, owner, reviewer, review: { path: file, sha256: hash(bytes) } };
  };
  return { base, installation, stateDir, source, target, before, envFile, input, calls, probes, state, api, deps, key, approval, render,
    journal: () => JSON.parse(fs.readFileSync(path.join(stateDir, 'deployment-journal.json'), 'utf8')) };
}

async function prepared(value) {
  const planned = await value.api.plan(value.input);
  if (!planned.ok) throw new Error(JSON.stringify(planned));
  expect(planned).toMatchObject({ ok: true });
  const approved = await value.api.approve(value.approval(planned));
  expect(approved).toMatchObject({ ok: true, attestationOnly: true });
  return { ...value.key(planned), approvalId: approved.approvalId };
}

test('one-use image-only lifecycle preserves unrelated bytes; repeated verify is read-only', async () => {
  const value = fixture();
  const input = await prepared(value);
  const result = await value.api.apply(input);
  expect(result).toMatchObject({ ok: true, phase: 'verified' });
  expect(fs.readFileSync(value.envFile)).toEqual(replaceImage(value.before, value.target.ref));
  expect(fs.readFileSync(path.join(value.stateDir, 'environment.preimage'))).toEqual(value.before);
  const snapshot = fs.readFileSync(path.join(value.stateDir, 'deployment-journal.json'));
  const offset = value.calls.length;
  const verifiedResult = await value.api.verify(input);
  expect(verifiedResult).toMatchObject({
    ok: true,
    verified: true,
    index: value.target.ref.split('@')[1],
    child: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
    config: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
    platform: value.target.platform,
    ref: value.target.ref,
    version: value.target.version,
    revision: value.target.revision,
    format: value.target.dataFormat
  });
  expect(await value.api.verify(input)).toMatchObject({ ok: true, verified: true });
  expect(value.calls.slice(offset).some(call => call.argv.includes('up') || call.argv[2] === 'run')).toBe(false);
  expect(fs.readFileSync(path.join(value.stateDir, 'deployment-journal.json'))).toEqual(snapshot);
  expect(await value.api.apply(input)).toMatchObject({ ok: false, code: 'DEPLOY_EXISTING_STATE' });
  const starts = value.calls.filter(call => call.argv.includes('up'));
  expect(starts).toHaveLength(1);
  expect(starts[0].argv.slice(-5)).toEqual(['up', '-d', '--no-build', '--no-deps', 'app']);
});

test.each([
  { compatible: false }, { migrationRequired: true }, { migrationRequired: 'unknown' }, { pending: true },
  { marker: 'unknown' }, { baseline: 'incompatible' }, { database: 'unknown' }, { readOnly: false }, { imageConfig: 'wrong' }
])('positive installation proof is required: %p', async proof => {
  const value = fixture(); value.state.proof = proof;
  expect(await value.api.plan(value.input)).toMatchObject({ ok: false, code: 'DEPLOY_COMPATIBILITY' });
  expect(fs.readFileSync(value.envFile)).toEqual(value.before);
  expect(value.calls.some(call => call.argv.includes('up'))).toBe(false);
});

test('both source and target are probed, format labels alone cannot approve', async () => {
  const value = fixture();
  const result = await value.api.plan(value.input);
  expect(result.ok).toBe(true);
  expect(value.probes.map(item => item.ref)).toEqual([value.source.ref, value.target.ref]);
  const other = fixture();
  const api = createImageDeployment({ ...other.deps, probeInstallation: async () => ({ dataFormat: 2 }) });
  expect(await api.plan(other.input)).toMatchObject({ ok: false, code: 'DEPLOY_COMPATIBILITY' });
});

test.each(['daemon', 'environment', 'compose', 'approval', 'hash'])('drift or spent authority fails before environment mutation: %s', async kind => {
  const value = fixture(), input = await prepared(value);
  if (kind === 'daemon') value.state.daemon = 'changed';
  if (kind === 'environment') fs.appendFileSync(value.envFile, '\nUNRELATED=new');
  if (kind === 'compose') fs.appendFileSync(path.join(value.installation, 'docker-compose.yml'), '\n# drift');
  if (kind === 'approval') input.approvalId = 'not-approved';
  if (kind === 'hash') input.planHash = '0'.repeat(64);
  const before = fs.readFileSync(value.envFile);
  expect(await value.api.apply(input)).toMatchObject({ ok: false });
  expect(fs.readFileSync(value.envFile)).toEqual(before);
  expect(fs.existsSync(path.join(value.stateDir, 'deployment-journal.json'))).toBe(false);
});

test('interrupted start cannot reapply; read-only verify and explicit reconcile can recognize current target', async () => {
  const value = fixture(), input = await prepared(value);
  value.state.startFailure = true; value.state.partialStart = true;
  expect(await value.api.apply(input)).toMatchObject({ ok: false });
  expect(value.journal().phase).toBe('start-intent');
  const before = value.journal();
  expect(await value.api.apply(input)).toMatchObject({ ok: false, code: 'DEPLOY_EXISTING_STATE' });
  expect(value.journal()).toEqual(before);
  expect(await value.api.recover({ ...input, mode: 'verify' })).toMatchObject({ ok: true });
  expect(value.journal()).toEqual(before);
  expect(await value.api.recover({ ...input, mode: 'reconcile' })).toMatchObject({ ok: true });
  expect(value.journal().phase).toBe('verified');
  expect(value.calls.filter(call => call.argv.includes('up'))).toHaveLength(1);
});

test('rollback requires new explicit approval and backward proof after candidate execution; it actually starts and verifies source', async () => {
  const value = fixture(), input = await prepared(value);
  expect(await value.api.apply(input)).toMatchObject({ ok: true });
  expect(await value.api.recover({ ...input, mode: 'rollback' })).toMatchObject({ ok: false });
  value.state.proof = { database: 'incompatible' };
  expect(await value.api.approve(value.approval(input, 'image-rollback-app'))).toMatchObject({ ok: false, code: 'DEPLOY_COMPATIBILITY' });
  value.state.proof = {};
  const approval = await value.api.approve(value.approval(input, 'image-rollback-app'));
  expect(approval.ok).toBe(true);
  expect(await value.api.recover({ ...input, approvalId: approval.approvalId, mode: 'rollback' })).toMatchObject({ ok: true, phase: 'rolled-back' });
  expect(fs.readFileSync(value.envFile)).toEqual(value.before);
  expect(await value.api.verify(input)).toMatchObject({ ok: true, phase: 'rolled-back' });
  expect(value.calls.filter(call => call.argv.includes('up'))).toHaveLength(2);
});

test('unknown interrupted journal is never overwritten', async () => {
  const value = fixture(), input = await prepared(value);
  const file = path.join(value.stateDir, 'deployment-journal.json');
  fs.writeFileSync(file, JSON.stringify({ planHash: input.planHash, phase: 'unknown' }), { mode: 0o600 });
  const bytes = fs.readFileSync(file);
  expect(await value.api.recover({ ...input, mode: 'reconcile' })).toMatchObject({ ok: false, code: 'DEPLOY_RECOVERY_STATE' });
  expect(fs.readFileSync(file)).toEqual(bytes);
});

test.each(['unknown', null, 'apply-intent', 'environment-intent', 'start-intent-with-extra-action'])('verify never promotes healthy runtime with invalid journal state %s', async phase => {
  const value = fixture(), input = await prepared(value);
  expect(await value.api.apply(input)).toMatchObject({ ok: true });
  const file = path.join(value.stateDir, 'deployment-journal.json'), original = value.journal();
  fs.writeFileSync(file, JSON.stringify({ ...original, phase, ...(phase === 'start-intent-with-extra-action' ? { phase: 'verified', nextAction: 'anything' } : {}) }));
  const bytes = fs.readFileSync(file);
  expect(await value.api.verify(input)).toMatchObject({ ok: false, code: 'DEPLOY_RECOVERY_STATE' });
  expect(await value.api.recover({ ...input, mode: 'verify' })).toMatchObject({ ok: false, code: 'DEPLOY_RECOVERY_STATE' });
  expect(await value.api.recover({ ...input, mode: 'reconcile' })).toMatchObject({ ok: false, code: 'DEPLOY_RECOVERY_STATE' });
  expect(fs.readFileSync(file)).toEqual(bytes);
});

test.each(['consumed', 'apply-intent', 'environment-intent', 'environment-written', 'start-intent', 'started', 'verified'])('fresh exact recovery authorization handles durable apply boundary %s without spending original approval twice', async boundary => {
  const value = fixture(), input = await prepared(value);
  const injected = Object.create(fs);
  let faulted = false;
  injected.renameSync = (from, to) => {
    fs.renameSync(from, to);
    if (faulted) return;
    let trigger = boundary === 'environment-written' && to === value.envFile;
    if (boundary === 'consumed' && to === path.join(value.stateDir, 'deployment-approval.json')) trigger = true;
    if (to === path.join(value.stateDir, 'deployment-journal.json') && value.journal().phase === boundary) trigger = true;
    if (trigger) { faulted = true; throw Error('write completed, then synthetic interruption'); }
  };
  // Exclusive apply-intent creation cannot use rename; interrupt immediately
  // after its durable exclusive write using the following backup open boundary.
  injected.openSync = (file, ...args) => {
    if (!faulted && boundary === 'apply-intent' && file === path.join(value.stateDir, 'environment.preimage')) {
      faulted = true; throw Error('interrupted after durable apply-intent');
    }
    return fs.openSync(file, ...args);
  };
  const api = createImageDeployment({ ...value.deps, fs: injected });
  expect(await api.apply(input)).toMatchObject({ ok: false });
  expect(faulted).toBe(true);
  expect(await api.apply(input)).toMatchObject({ ok: false });
  const initialStarts = value.calls.filter(call => call.argv.includes('up')).length;
  expect(await api.recover({ ...input, mode: 'resume-target' })).toMatchObject({ ok: false });
  const approval = await api.approve(value.approval(input, 'image-resume-target'));
  expect(approval).toMatchObject({ ok: true });
  expect(await api.recover({ ...input, approvalId: approval.approvalId, mode: 'resume-target' })).toMatchObject({ ok: true, phase: 'verified' });
  expect(await api.verify(input)).toMatchObject({ ok: true });
  expect(value.calls.filter(call => call.argv.includes('up')).length).toBe(initialStarts || 1);
  expect(await api.apply(input)).toMatchObject({ ok: false, code: 'DEPLOY_EXISTING_STATE' });
});

test.each(['rollback-intent', 'environment-restored', 'source-started'])('rollback interruption at %s requires separately authorized exact source recovery, never an env-only rollback', async boundary => {
  const value = fixture(), input = await prepared(value);
  expect(await value.api.apply(input)).toMatchObject({ ok: true });
  const rollbackApproval = await value.api.approve(value.approval(input, 'image-rollback-app'));
  expect(rollbackApproval.ok).toBe(true);
  const injected = Object.create(fs);
  let faulted = false;
  injected.renameSync = (from, to) => {
    fs.renameSync(from, to);
    if (!faulted && ((boundary === 'environment-restored' && to === value.envFile) ||
      (boundary === 'rollback-intent' && to === path.join(value.stateDir, 'deployment-journal.json') && value.journal().phase === 'rollback-intent'))) {
      faulted = true; throw Error('rollback write completed then interrupted');
    }
  };
  const api = createImageDeployment({ ...value.deps, fs: injected, run: async (...args) => {
    const output = await value.deps.run(...args);
    if (!faulted && boundary === 'source-started' && args[1].includes('up')) { faulted = true; throw Error('lost source start acknowledgement'); }
    return output;
  } });
  expect(await api.recover({ ...input, approvalId: rollbackApproval.approvalId, mode: 'rollback' })).toMatchObject({ ok: false });
  expect(faulted).toBe(true);
  expect(await api.apply(input)).toMatchObject({ ok: false });
  const observed = value.journal();
  if (boundary !== 'source-started') expect(await api.verify(input)).toMatchObject({ ok: false });
  const approval = await api.approve(value.approval(input, 'image-resume-source'));
  expect(approval).toMatchObject({ ok: true });
  expect(await api.recover({ ...input, approvalId: approval.approvalId, mode: 'resume-source' })).toMatchObject({ ok: true, phase: 'rolled-back' });
  expect(await api.verify(input)).toMatchObject({ ok: true, phase: 'rolled-back' });
  expect(fs.readFileSync(value.envFile)).toEqual(value.before);
  expect(value.calls.filter(call => call.argv.includes('up'))).toHaveLength(2);
  expect(observed.phase).toBe('rollback-intent');
});

test('interrupted rollback from an unhealthy known target permits freshly approved source recovery, never unhealthy verification', async () => {
  const value = fixture(), input = await prepared(value);
  expect(await value.api.apply(input)).toMatchObject({ ok: true });
  value.state.healthFailure = true;
  expect(await value.api.verify(input)).toMatchObject({ ok: false });
  const rollback = await value.api.approve(value.approval(input, 'image-rollback-app'));
  expect(rollback.ok).toBe(true);
  const injected = Object.create(fs);
  let interrupted = false;
  injected.renameSync = (from, to) => {
    fs.renameSync(from, to);
    if (to === value.envFile && !interrupted) { interrupted = true; throw Error('completed rollback environment write'); }
  };
  const api = createImageDeployment({ ...value.deps, fs: injected, run: async (...args) => {
    const result = await value.deps.run(...args);
    if (args[1].includes('up')) value.state.healthFailure = false;
    return result;
  } });
  expect(await api.recover({ ...input, approvalId: rollback.approvalId, mode: 'rollback' })).toMatchObject({ ok: false });
  expect(value.journal().phase).toBe('rollback-intent');
  const resume = await api.approve(value.approval(input, 'image-resume-source'));
  expect(resume).toMatchObject({ ok: true });
  expect(await api.verify(input)).toMatchObject({ ok: false });
  expect(await api.recover({ ...input, approvalId: resume.approvalId, mode: 'resume-source' })).toMatchObject({ ok: true, phase: 'rolled-back' });
  expect(await api.verify(input)).toMatchObject({ ok: true });
  expect(value.calls.filter(call => call.argv.includes('up'))).toHaveLength(2);
});

test('explicit fresh recovery can start an exactly identified stopped source; readonly verify never starts it', async () => {
  const value = fixture(), input = await prepared(value);
  value.state.startFailure = true;
  expect(await value.api.apply(input)).toMatchObject({ ok: false });
  value.state.stopped = true;
  expect(await value.api.verify(input)).toMatchObject({ ok: false });
  const approval = await value.api.approve(value.approval(input, 'image-resume-target'));
  expect(approval).toMatchObject({ ok: true });
  value.state.startFailure = false;
  expect(await value.api.recover({ ...input, approvalId: approval.approvalId, mode: 'resume-target' })).toMatchObject({ ok: true });
  expect(await value.api.verify(input)).toMatchObject({ ok: true });
  expect(value.calls.filter(call => call.argv.includes('up'))).toHaveLength(2);
});

test('recovery authorization is bound to exact observed journal/environment/runtime and cannot bypass new backward proof', async () => {
  const value = fixture(), input = await prepared(value);
  value.state.startFailure = true;
  expect(await value.api.apply(input)).toMatchObject({ ok: false });
  const approval = await value.api.approve(value.approval(input, 'image-resume-source'));
  expect(approval.ok).toBe(true);
  value.state.proof = { baseline: 'unknown' };
  expect(await value.api.recover({ ...input, approvalId: approval.approvalId, mode: 'resume-source' })).toMatchObject({ ok: false, code: 'DEPLOY_COMPATIBILITY' });
  value.state.proof = {};
  fs.appendFileSync(value.envFile, '# changed bytes\n');
  expect(await value.api.recover({ ...input, approvalId: approval.approvalId, mode: 'resume-source' })).toMatchObject({ ok: false });
  expect(value.calls.filter(call => call.argv.includes('up'))).toHaveLength(1);
});

test.each(['source', 'target'].flatMap(side => ['consumed', 'intent', 'environment', 'start', 'terminal'].map(boundary => [side, boundary])))('recovery %s preserves spent authorizations across completed-write/command boundary %s', async (side, boundary) => {
  const value = fixture(), input = await prepared(value);
  if (side === 'source') expect(await value.api.apply(input)).toMatchObject({ ok: true });
  else {
    const fault = Object.create(fs);
    fault.renameSync = (from, to) => { if (to === value.envFile) throw Error('before environment replacement'); return fs.renameSync(from, to); };
    expect(await createImageDeployment({ ...value.deps, fs: fault }).apply(input)).toMatchObject({ ok: false });
  }
  const scope = `image-resume-${side}`, mode = `resume-${side}`;
  const approval = await value.api.approve(value.approval(input, scope)); expect(approval.ok).toBe(true);
  const injected = Object.create(fs);
  let faulted = false;
  injected.renameSync = (from, to) => {
    fs.renameSync(from, to);
    if (faulted) return;
    const record = to === path.join(value.stateDir, 'deployment-journal.json') ? value.journal() : null;
    if ((boundary === 'consumed' && to === path.join(value.stateDir, `authorization-${approval.approvalId}.json`)) ||
      (boundary === 'intent' && record?.phase === `${mode}-intent`) || (boundary === 'environment' && to === value.envFile) ||
      (boundary === 'terminal' && record?.phase === (side === 'source' ? 'rolled-back' : 'verified'))) {
      faulted = true; throw Error('durable recovery write completed then interrupted');
    }
  };
  const api = createImageDeployment({ ...value.deps, fs: injected, run: async (...args) => {
    const output = await value.deps.run(...args);
    if (!faulted && boundary === 'start' && args[1].includes('up')) { faulted = true; throw Error('recovery activation acknowledgement lost'); }
    return output;
  } });
  expect(await api.recover({ ...input, mode, approvalId: approval.approvalId })).toMatchObject({ ok: false });
  expect(faulted).toBe(true);
  expect(await api.recover({ ...input, mode, approvalId: approval.approvalId })).toMatchObject({ ok: false });
  const observed = await api.verify(input);
  if (observed.ok && observed.phase === (side === 'source' ? 'rolled-back' : 'verified')) expect(await api.recover({ ...input, mode: 'reconcile' })).toMatchObject({ ok: true });
  else {
    const fresh = await api.approve(value.approval(input, scope)); expect(fresh.ok).toBe(true);
    expect(await api.recover({ ...input, mode, approvalId: fresh.approvalId })).toMatchObject({ ok: true });
  }
  expect(await api.verify(input)).toMatchObject({ ok: true });
  expect(value.calls.filter(call => call.argv.includes('up'))).toHaveLength(side === 'source' ? 2 : 1);
  expect(await api.apply(input)).toMatchObject({ ok: false, code: 'DEPLOY_EXISTING_STATE' });
});

test.each(['missing', 'hash', 'session', 'pending', 'plan', 'implementation', 'symlink', 'unsafe'])('independent terminal review artifact refuses %s evidence', async kind => {
  const value = fixture(), planned = await value.api.plan(value.input);
  expect(planned.ok).toBe(true);
  const input = value.approval(planned);
  if (kind === 'missing') delete input.review;
  else if (kind === 'hash') input.review.sha256 = '0'.repeat(64);
  else if (kind === 'session') input.reviewer.sessionId = input.owner.sessionId;
  else if (kind === 'symlink') {
    const link = path.join(value.stateDir, 'review-link.json'); fs.symlinkSync(input.review.path, link); input.review.path = link;
  } else if (kind === 'unsafe') fs.chmodSync(input.review.path, 0o660);
  else {
    const report = JSON.parse(fs.readFileSync(input.review.path, 'utf8'));
    if (kind === 'pending') report.status = 'running';
    if (kind === 'plan') report.planHash = '0'.repeat(64);
    if (kind === 'implementation') report.implementationHash = '0'.repeat(64);
    const bytes = Buffer.from(JSON.stringify(report)); fs.writeFileSync(input.review.path, bytes); input.review.sha256 = hash(bytes);
  }
  expect(await value.api.approve(input)).toMatchObject({ ok: false });
  expect(fs.existsSync(path.join(value.stateDir, 'deployment-approval.json'))).toBe(false);
});

test.each([false, true])('approval retains original terminal evidence independently; retained tampering=%s', async tamper => {
  const value = fixture(), planned = await value.api.plan(value.input), request = value.approval(planned);
  const original = fs.readFileSync(request.review.path), approved = await value.api.approve(request);
  expect(approved).toMatchObject({ ok: true, attestationOnly: true, reviewSha256: hash(original), reviewerSession: 'reviewer-session', ownerSession: 'owner-session' });
  const retained = path.join(value.stateDir, `review-${hash(original)}.json`);
  expect(fs.readFileSync(retained)).toEqual(original);
  fs.unlinkSync(request.review.path);
  if (tamper) fs.appendFileSync(retained, ' ');
  const result = await value.api.apply({ ...value.key(planned), approvalId: approved.approvalId });
  expect(result.ok).toBe(!tamper);
  if (tamper) expect(fs.readFileSync(value.envFile)).toEqual(value.before);
});

test('mutation intent and spent approval are durable before a failing environment replacement', async () => {
  const value = fixture(), input = await prepared(value);
  const injected = Object.create(fs);
  const observed = [];
  injected.renameSync = (from, to) => {
    if (to === value.envFile) {
      const approval = JSON.parse(fs.readFileSync(path.join(value.stateDir, 'deployment-approval.json'), 'utf8'));
      observed.push({ phase: value.journal().phase, used: approval.used });
      throw Error('synthetic replacement failure');
    }
    return fs.renameSync(from, to);
  };
  const api = createImageDeployment({ ...value.deps, fs: injected });
  expect(await api.apply(input)).toMatchObject({ ok: false });
  expect(observed).toEqual([{ phase: 'environment-intent', used: true }]);
  expect(fs.readFileSync(value.envFile)).toEqual(value.before);
  expect(value.journal().phase).toBe('environment-intent');
  expect(await api.apply(input)).toMatchObject({ ok: false, code: 'DEPLOY_EXISTING_STATE' });
  expect(await api.recover({ ...input, mode: 'rollback' })).toMatchObject({ ok: false, code: 'DEPLOY_RECOVERY_STATE' });
  expect(value.calls.some(call => call.argv.includes('up'))).toBe(false);
});

test('installation lock excludes a different private state directory for the same installation', async () => {
  const value = fixture();
  const first = await value.api.plan(value.input); expect(first.ok).toBe(true);
  const alternate = path.join(value.base, 'other-state'); fs.mkdirSync(alternate, { mode: 0o700 });
  fs.mkdirSync(path.join(value.installation, '.delivery-image.lock'), { mode: 0o700 });
  expect(await value.api.plan({ ...value.input, stateDir: alternate })).toMatchObject({ ok: false, code: 'DEPLOY_LOCKED' });
  expect(fs.readdirSync(alternate)).toEqual([]);
  expect(fs.existsSync(path.join(value.installation, '.delivery-image.lock'))).toBe(true);
});

test('default HTTP verifier disables curl configuration before any other option', async () => {
  const value = fixture();
  const deps = { ...value.deps }; delete deps.fetchVersion;
  const api = createImageDeployment(deps);
  const result = await api.plan(value.input);
  expect(result.ok).toBe(true);
  const call = value.calls.find(item => item.command === 'curl');
  expect(call.argv[0]).toBe('--disable');
  expect(call.argv.slice(-2)).toEqual(['--', value.input.healthUrl]);
});

test.each(['unsafe-state', 'symlink-state', 'inside-care', 'duplicate-env', 'profile', 'same-reviewer'])('adversarial boundary: %s', async kind => {
  const value = fixture();
  if (kind === 'unsafe-state') fs.chmodSync(value.stateDir, 0o770);
  if (kind === 'symlink-state') { value.input.stateDir = path.join(value.base, 'alias'); fs.symlinkSync(value.stateDir, value.input.stateDir); }
  if (kind === 'inside-care') value.input.stateDir = path.join(value.installation, 'data', 'notes');
  if (kind === 'duplicate-env') fs.appendFileSync(value.envFile, `\nTERRARIUM_IMAGE_REF=${value.source.ref}\n`);
  if (kind === 'profile') value.input.composeFiles.reverse();
  if (kind === 'same-reviewer') {
    const plan = await value.api.plan(value.input); expect(plan.ok).toBe(true);
    const input = value.approval(plan); input.reviewer.name = 'owner';
    expect(await value.api.approve(input)).toMatchObject({ ok: false, code: 'DEPLOY_REVIEW' });
  } else expect(await value.api.plan(value.input)).toMatchObject({ ok: false });
  expect(value.calls.some(call => call.argv.includes('up'))).toBe(false);
});

test('default probe command is read-only, networkless and fixed; child environment and errors are sanitized', async () => {
  const value = fixture({ defaultProbe: true });
  expect(await value.api.plan(value.input)).toMatchObject({ ok: true });
  const calls = value.calls.filter(call => call.argv[2] === 'run');
  expect(calls).toHaveLength(2);
  for (const call of calls) {
    expect(call.argv).toEqual(expect.arrayContaining(['--read-only', '--network', 'none', '--pull', 'never', '--entrypoint', 'node']));
    const mounts = call.argv.flatMap((arg, index) => arg === '--mount' ? [call.argv[index + 1]] : []);
    expect(mounts).toHaveLength(9);
    expect(mounts.every(mount => /,readonly$/.test(mount))).toBe(true);
    expect(call.options.env).not.toHaveProperty('DOCKER_HOST');
    expect(call.options.env).not.toHaveProperty('NODE_OPTIONS');
    expect(call.options.shell).toBe(false);
  }
  const other = fixture();
  const api = createImageDeployment({ ...other.deps, run: async () => { throw Error('PRIVATE_SECRET=/host/private'); } });
  const debug = process.env.DEBUG_ERR;
  const log = jest.spyOn(console, 'error').mockImplementation(() => {});
  process.env.DEBUG_ERR = '1';
  try {
    const result = await api.plan(other.input);
    expect(result).toMatchObject({ ok: false, code: 'DEPLOY_FAILED' });
    expect(JSON.stringify(result)).not.toMatch(/PRIVATE_SECRET|\/host\/private/);
    expect(log).not.toHaveBeenCalled();
  } finally {
    if (debug === undefined) delete process.env.DEBUG_ERR;
    else process.env.DEBUG_ERR = debug;
    log.mockRestore();
  }
});

test('classic and containerd identities keep index, selected child and config distinct', async () => {
  const value = fixture(); value.state.descriptor = true; value.state.indexAsImage = true;
  const input = await prepared(value);
  expect(await value.api.apply(input)).toMatchObject({ ok: true });
  const target = value.target;
  const container = { Config: { Image: target.ref }, Image: target.index, State: { Running: true, Health: { Status: 'healthy' } },
    ImageManifestDescriptor: { Digest: target.config, MediaType: media } };
  expect(() => runtimeIdentity(container, { Id: target.index, Descriptor: { Digest: target.child, MediaType: media } }, target)).toThrow();
  container.Image = target.child;
  expect(() => runtimeIdentity(container, { Id: target.config }, target)).toThrow();
});

test('Docker 29 raw descriptor JSON is accepted unchanged; contradictory dual fields and wrong or missing digests fail closed', () => {
  const expected = image('2');
  // Field casing and media type are the actual Docker Engine containerd API
  // representation observed by the disposable-engine preflight (digests synthetic).
  const local = JSON.parse(`{"Id":"${expected.index}","Descriptor":{"mediaType":"application/vnd.oci.image.index.v1+json","digest":"${expected.index}","size":1609}}`);
  const container = JSON.parse(`{"Image":"${expected.index}","ImageManifestDescriptor":{"mediaType":"application/vnd.oci.image.manifest.v1+json","digest":"${expected.child}","size":2048},"Config":{"Image":"${expected.ref}"},"State":{"Running":true,"Health":{"Status":"healthy"}}}`);
  expect(runtimeIdentity(container, local, expected)).toBe(true);
  for (const bad of [
    { mediaType: media }, { digest: expected.index, mediaType: media },
    { digest: expected.child, Digest: expected.config, mediaType: media },
    { digest: expected.child, mediaType: media, MediaType: 'application/vnd.oci.image.index.v1+json' }
  ]) expect(() => runtimeIdentity({ ...container, ImageManifestDescriptor: bad }, local, expected)).toThrow();
  expect(() => descriptorFields({ digest: expected.child, Digest: null, mediaType: media })).toThrow();
  expect(descriptorFields({ digest: expected.child, Digest: expected.child, mediaType: media, MediaType: media })).toEqual({ digest: expected.child, mediaType: media });
});

test.each(['plugin', 'config'])('selected host %s byte drift invalidates the approved plan without exposing configuration', async kind => {
  const value = fixture();
  const plugin = path.join(value.base, 'synthetic-compose'); fs.writeFileSync(plugin, 'synthetic tool bytes', { mode: 0o700 });
  value.state.plugins = [{ Name: 'compose', Path: plugin }];
  const input = await prepared(value);
  if (kind === 'plugin') fs.appendFileSync(plugin, ' drift');
  else fs.appendFileSync(path.join(value.deps.home, '.docker', 'config.json'), ' ');
  expect(await value.api.apply(input)).toMatchObject({ ok: false, code: 'DEPLOY_DRIFT' });
  expect(fs.readFileSync(value.envFile)).toEqual(value.before);
  expect(value.calls.every(call => call.options.env.PATH === '/usr/bin:/bin')).toBe(true);
});

test('health deadline covers configured start period and retry windows, not a fixed 60 seconds', async () => {
  const value = fixture();
  expect(healthDeadline(value.render(value.envFile))).toBe(170000);
  const input = await prepared(value); value.state.apiWrong = true;
  // Source runtime preflight would fail before mutation; inject failure only after start.
  value.state.apiWrong = false;
  const originalRun = value.deps.run;
  const api = createImageDeployment({ ...value.deps, run: async (...args) => {
    const result = await originalRun(...args);
    if (args[1].includes('up')) value.state.healthFailure = true;
    return result;
  } });
  expect(await api.apply(input)).toMatchObject({ ok: false, code: 'DEPLOY_HEALTH' });
  expect(value.journal().phase).toBe('started');
});

test('real docker compose config: preview binds interpolation AND service env_file, equals actual and preserves unrelated env', async () => {
  const value = fixture({ realCompose: true });
  const planned = await value.api.plan(value.input);
  expect(planned).toMatchObject({ ok: true });
  expect(fs.readFileSync(value.envFile)).toEqual(value.before);
  expect(planned.plan.environment.after).toBe(hash(replaceImage(value.before, value.target.ref)));
  const approved = await value.api.approve(value.approval(planned));
  expect(approved.ok).toBe(true);
  const result = await value.api.apply({ ...value.key(planned), approvalId: approved.approvalId });
  expect(result).toMatchObject({ ok: true, phase: 'verified' });
  const rendered = JSON.parse(execFileSync('docker', ['compose', '--project-name', value.input.projectName,
    '--project-directory', value.installation, '--env-file', value.envFile,
    ...value.input.composeFiles.flatMap(file => ['-f', path.join(value.installation, file)]), 'config', '--format', 'json'], { encoding: 'utf8', env: { PATH: process.env.PATH } }));
  expect(rendered.services.app.image).toBe(value.target.ref);
  expect(rendered.services.app.environment.TERRARIUM_IMAGE_REF).toBe(value.target.ref);
  expect(rendered.services.app.environment.UNRELATED).toBe('exact # value');
  expect(fs.readFileSync(value.envFile)).toEqual(replaceImage(value.before, value.target.ref));
  // Only config was delegated to real Docker; every daemon/lifecycle boundary remained synthetic.
  expect(value.calls.filter(call => call.argv.includes('up'))).toHaveLength(1);
});

test('real three-file Compose render reuses the closed recovery-overlay preflight and candidate-bound two-file baseline', async () => {
  const value = fixture({ realCompose: true });
  const overlay = 'docker-compose.sensor-recovery.yml';
  fs.copyFileSync(path.resolve(overlay), path.join(value.installation, overlay));
  fs.chmodSync(path.join(value.installation, overlay), 0o600);
  const recoveryRoot = path.join(value.installation, 'data', 'sensor-recovery');
  fs.mkdirSync(recoveryRoot, { mode: 0o700 });
  fs.appendFileSync(value.envFile, `SENSOR_RECOVERY_HOST_DIR=${recoveryRoot}\r\n`);
  value.input.composeFiles.push(overlay);
  const injected = Object.create(fs);
  // Ownership remains synthetic; no host ownership mutation is authorized.
  injected.lstatSync = file => {
    const stat = fs.lstatSync(file);
    return file === recoveryRoot ? Object.assign(Object.create(stat), { uid: 10001, gid: 10001 }) : stat;
  };
  value.state.injectedFs = injected;
  const api = createImageDeployment({ ...value.deps, fs: injected });
  const planned = await api.plan(value.input);
  expect(planned).toMatchObject({ ok: true });
  expect(planned.plan.profile.map(item => item.file)).toEqual(value.input.composeFiles);
  expect(value.calls.filter(call => call.argv.includes('config') && call.argv.filter(arg => arg === '-f').length === 2).length).toBeGreaterThan(0);
  expect(value.calls.some(call => call.argv.includes('up'))).toBe(false);
});
