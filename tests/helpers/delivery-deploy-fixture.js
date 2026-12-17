'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { createImageDeployment } = require('../../scripts/delivery/deploy-image');
const { assertNoPosixAcls } = require('../../scripts/check-compose-env');
const { hash } = require('../../scripts/delivery/deploy-policy');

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

function createDeploymentFixtureContext() {
  const roots = [];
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
  const mediaCacheRoot = path.join(installation, 'data', 'media-quality-cache');
  const retentionAuditRoot = path.join(installation, 'data', 'backup-retention-audit');
  const scheduleStateRoot = path.join(installation, 'data', 'backup-scheduler-state');
  if (options.realCompose) {
    // Compose resolves the named context even for config-only operations.
    execFileSync('/usr/bin/docker', ['context', 'create', input.context,
      '--docker', `host=unix://${path.join(base, 'unused.sock')}`],
    { env: { PATH: '/usr/bin:/bin', HOME: home }, stdio: 'pipe' });
    fs.mkdirSync(mediaCacheRoot, { mode: 0o700 });
    fs.mkdirSync(retentionAuditRoot, { mode: 0o700 });
    fs.mkdirSync(scheduleStateRoot, { mode: 0o700 });
    const injected = Object.create(fs);
    injected.lstatSync = file => {
      const stat = fs.lstatSync(file);
      return (file === mediaCacheRoot || file === retentionAuditRoot || file === scheduleStateRoot)
        ? Object.assign(Object.create(stat), { uid: 10001, gid: 10001 }) : stat;
    };
    state.injectedFs = injected;
  }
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
  const proof = identity => ({ proofVersion: 3, readOnly: true, imageConfig: identity.config, compatible: true, migrationRequired: false, pending: false,
    marker: 'compatible', baseline: 'compatible', database: 'compatible', dataFormat: 2, semanticHash: 'a'.repeat(64), ...state.proof });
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
        const fsInstance = state.injectedFs || fs;
        const st = fsInstance.lstatSync(vol.source);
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
    ...(options.realCompose ? {
      fs: state.injectedFs,
      checkPosixAcls: ({ source }) => {
        // Real filesystem ACL inspection with actual host uid:gid for synthetic 10001:10001 fixture dirs.
        const realStat = fs.lstatSync(source, { bigint: true });
        return assertNoPosixAcls({ source, stat: realStat, uid: Number(realStat.uid), gid: Number(realStat.gid) });
      }
    } : {}),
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

  function cleanupFixtures() {
    roots.splice(0).forEach(root => fs.rmSync(root, { recursive: true, force: true }));
  }
  return { fixture, prepared, cleanupFixtures };
}

module.exports = { createDeploymentFixtureContext, image, media };
