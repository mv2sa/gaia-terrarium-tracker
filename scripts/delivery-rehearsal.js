'use strict';

// Opt-in engine acceptance support. This never publishes, pulls, builds, tags,
// deletes images, reads live mounts, or loads the user's Docker configuration.
const fs = require('fs');
const path = require('path');
const os = require('os');
const net = require('net');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { promisify } = require('util');
const YAML = require('yaml');
const { createImageDeployment } = require('./delivery/deploy-image');
const { createImages } = require('./delivery/deploy-images');
const { hash, canonical } = require('./delivery/deploy-policy');
const { canonicalizeBaseline } = require('../lib/legacy-baseline-classifier');
const { contextEpoch } = require('../lib/occupancy-authority');

const LABEL = 'org.gaia.delivery-engine-rehearsal';
const REPOSITORY = 'ghcr.io/mv2sa/gaia-terrarium-tracker';
const DATA = ['notes', 'resident-profile-authority', 'demo-notes', 'timelapse', 'generated-timelapse',
  'sensor-authority', 'backup-export-staging', 'backup-restore-staging', 'backup-retention-audit',
  'backup-scheduler-state', 'evergreen-installation-state'];
const own = (value, message) => { if (!value) throw new Error(message); };
const execute = promisify(execFile);
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function reservePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const port = server.address().port;
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}

async function createEngineRehearsal() {
  own(process.env.DELIVERY_ENGINE_TEST === '1', 'DELIVERY_ENGINE_TEST=1 is required.');
  own(process.platform === 'linux' && typeof process.getuid === 'function', 'Linux caller identity is required.');
  // /tmp/opencode is group-writable on some hosts; production path policy
  // intentionally refuses that ancestor. mkdtemp creates a private sibling.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gaia-delivery-engine-'));
  fs.chmodSync(root, 0o700);
  const home = path.join(root, 'home'); fs.mkdirSync(home, { mode: 0o700 });
  fs.mkdirSync(path.join(home, '.docker'), { mode: 0o700 });
  fs.writeFileSync(path.join(home, '.docker', 'config.json'), '{}\n', { mode: 0o600 });
  const environment = { PATH: '/usr/bin:/bin', HOME: home, DOCKER_CONFIG: path.join(home, '.docker'), LANG: 'C.UTF-8' };
  async function command(binary, args, options = {}) {
    try {
      return (await execute(['docker', 'curl', 'python3'].includes(binary) ? `/usr/bin/${binary}` : binary, args, { cwd: root, env: environment, encoding: 'utf8',
        timeout: 120000, maxBuffer: 8 * 1024 * 1024, shell: false, ...options })).stdout;
    } catch (error) { throw Object.assign(new Error('Disposable rehearsal command failed (raw output suppressed).'), { safeExit: Number.isInteger(error.code) ? error.code : null }); }
  }
  const docker = args => command('docker', ['--context', 'default', ...args]);
  const raw = new Map();
  const installations = [];
  let images;
  async function localTransport(args) {
    if (args[0] === 'buildx') {
      own(args.length === 5 && args.slice(0, 4).join(' ') === 'buildx imagetools inspect --raw', 'Unexpected registry command refused.');
      own(raw.has(args[4]), 'Requested immutable manifest is not present in the read-only local archive.');
      return raw.get(args[4]);
    }
    return docker(args);
  }
  async function archive(identity, index) {
    const file = path.join(root, `image-${index}.tar`);
    await docker(['image', 'save', '--output', file, identity.ref]);
    const blob = async digest => {
      own(/^sha256:[a-f0-9]{64}$/.test(digest), 'Unsafe OCI digest refused.');
      const bytes = await command('tar', ['-xOf', file, `blobs/sha256/${digest.slice(7)}`]);
      own(`sha256:${hash(bytes)}` === digest, 'Saved OCI bytes do not match their immutable digest.');
      return bytes;
    };
    const indexRaw = await blob(identity.ref.split('@')[1]);
    const parsed = JSON.parse(indexRaw);
    own(Array.isArray(parsed.manifests), 'Locally available image must have an OCI image index.');
    raw.set(identity.ref, indexRaw);
    const child = parsed.manifests.find(item => `${item.platform?.os}/${item.platform?.architecture}` === identity.platform);
    own(child, 'Native platform manifest is absent.');
    raw.set(`${REPOSITORY}@${child.digest}`, await blob(child.digest));
    fs.unlinkSync(file);
  }
  async function preflight() {
    const contexts = JSON.parse(await docker(['context', 'inspect', 'default']));
    own(contexts.length === 1 && contexts[0].Endpoints?.docker?.Host?.startsWith('unix://'), 'Only the isolated default local Unix-socket context is permitted.');
    const info = JSON.parse(await docker(['info', '--format', '{{json .}}']));
    const arch = ({ x86_64: 'amd64', aarch64: 'arm64', amd64: 'amd64', arm64: 'arm64' })[info.Architecture];
    own(info.OSType === 'linux' && arch, 'A supported native Linux engine is required.');
    const ids = [...new Set((await docker(['image', 'ls', '--filter', `reference=${REPOSITORY}*`, '--format', '{{.ID}}'])).trim().split(/\s+/).filter(Boolean))];
    const candidates = [];
    for (const id of ids) {
      own(/^[a-f0-9]{12,64}$/.test(id), 'Unexpected local image identifier.');
      const image = JSON.parse(await docker(['image', 'inspect', id]))[0];
      const labels = image.Config?.Labels || {};
      const format = (image.Config?.Env || []).find(item => item.startsWith('APP_DATA_FORMAT_VERSION='));
      const ref = (image.RepoDigests || []).find(item => new RegExp(`^${REPOSITORY}@sha256:[a-f0-9]{64}$`).test(item));
      if (ref && image.Os === 'linux' && image.Architecture === arch && format === 'APP_DATA_FORMAT_VERSION=2' &&
          /^\d+\.\d+\.\d+$/.test(labels['org.opencontainers.image.version']) && /^[a-f0-9]{40}$/.test(labels['org.opencontainers.image.revision'])) {
        candidates.push({ ref, platform: `linux/${arch}`, version: labels['org.opencontainers.image.version'],
          revision: labels['org.opencontainers.image.revision'], dataFormat: 2, size: image.Size });
      }
    }
    candidates.sort((a, b) => b.version.localeCompare(a.version, 'en', { numeric: true }));
    const distinct = candidates.filter((item, index) => candidates.findIndex(other => other.ref === item.ref) === index).slice(0, 2);
    own(distinct.length === 2, 'Two locally cached native application release indexes are required; no pull/build fallback is authorized.');
    const space = fs.statfsSync(root);
    own(Number(space.bavail) * Number(space.bsize) > 2 * distinct.reduce((sum, item) => sum + item.size, 0) + 512 * 1024 * 1024,
      'Insufficient private scratch space for read-only local OCI archives.');
    for (let index = 0; index < distinct.length; index++) await archive(distinct[index], index);
    images = { source: distinct[1], target: distinct[0] };
    // Real engine JSON goes through production identity verification unchanged.
    // In particular, never uppercase/normalize containerd descriptor fields here.
    try {
      for (const image of Object.values(images)) await createImages(localTransport).inspect(image);
    } catch (error) {
      const code = /^DEPLOY_[A-Z_]+$/.test(error.deployCode) ? error.deployCode : 'DEPLOY_FAILED';
      throw new Error(`DEPLOY_ENGINE_PREFLIGHT_IDENTITY_REFUSED:${code}; real engine descriptors were not normalized; lifecycle acceptance has not run.`);
    }
    return { localApplicationImages: 2, realManifestBytes: true, registryTransport: 'local-OCI-archive',
      daemonStore: (info.DriverStatus || []).some(pair => pair.join(' ').includes('containerd')) ? 'containerd' : 'classic' };
  }
  async function installation() {
    own(images, 'Run read-only engine preflight first.');
    const token = crypto.randomBytes(12).toString('hex'), project = `delivery-engine-${token}`;
    const directory = path.join(root, project), stateDir = path.join(root, `${project}-state`);
    fs.mkdirSync(directory, { mode: 0o700 }); fs.mkdirSync(stateDir, { mode: 0o700 });
    const data = path.join(directory, 'data'); fs.mkdirSync(data, { mode: 0o700 });
    for (const name of DATA) fs.mkdirSync(path.join(data, name), { mode: 0o700 });
    const write = (file, value) => fs.writeFileSync(file, JSON.stringify(value, null, 2), { mode: 0o600 });
    const authority = { schema_version: 1, installation_timezone: 'Etc/UTC', residents: [], periods: [], primary_resident_id: null, provenance: { source: 'synthetic-engine-rehearsal' } };
    authority.context_epoch = contextEpoch(authority);
    const baseline = canonicalizeBaseline(authority, { targetSchemaVersion: 2, installationTimezone: 'Etc/UTC', migrationInstant: '2026-01-01T00:00:00.000Z' });
    const notes = path.join(data, 'notes'); fs.mkdirSync(path.join(notes, 'synthetic'), { mode: 0o700 });
    write(path.join(notes, 'terrariums.json'), { default_terrarium: 'synthetic', terrariums: [{ id: 'synthetic', name: 'Synthetic acceptance fixture', role: 'animal' }] });
    write(path.join(notes, 'synthetic', 'enclosure_baseline.json'), baseline);
    write(path.join(notes, 'synthetic', 'config.json'), {});
    write(path.join(data, 'evergreen-installation-state', 'app-data-format.json'), { schema_version: 1, app_data_format_version: 2,
      initialized_from: 'verified_isolated_backup_restore', initialized_at: '2026-01-01T00:00:00.000Z',
      restore_operation_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', restore_point_binding: 'a'.repeat(64) });
    const port = await reservePort();
    for (const file of ['docker-compose.yml', 'docker-compose.internal.yml']) {
      const parsed = YAML.parse(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'));
      parsed.services.app.labels = { [LABEL]: token };
      if (file === 'docker-compose.yml') {
        parsed.services.app.ports = [{ target: '${PORT}', published: '${PORT}', host_ip: '127.0.0.1', protocol: 'tcp' }];
        // Internal bridges on this engine suppress published ports entirely.
        // Keep a dedicated bridge with outbound masquerading disabled so the
        // actual loopback-published HTTP verification remains exercisable.
        parsed.networks.default.driver_opts['com.docker.network.bridge.enable_ip_masquerade'] = 'false';
        parsed.networks.default.labels = { [LABEL]: token };
      }
      fs.writeFileSync(path.join(directory, file), YAML.stringify(parsed), { mode: 0o600 });
    }
    const envFile = path.join(directory, '.env');
    const before = Buffer.from(`# synthetic only\nTERRARIUM_IMAGE_MODE=internal\nTERRARIUM_IMAGE_REF=${images.source.ref}\nTERRARIUM_PULL_POLICY=always\nTERRARIUM_BUILD_TARGET=runtime\nTERRARIUM_UID=10001\nTERRARIUM_GID=10001\nTERRARIUM_CONTAINER_NAME=${project}-app\nPORT=${port}\nSENSOR_AUTHORITY_ENABLED=0\nBACKUP_SCHEDULE_STATE_MIGRATION_ACKNOWLEDGED=1\nUNRELATED_REHEARSAL_VALUE='preserve # exact'\n`);
    fs.writeFileSync(envFile, before, { mode: 0o600 });
    const request = { installation: directory, stateDir, context: 'default', projectName: project,
      composeFiles: ['docker-compose.yml', 'docker-compose.internal.yml'], target: images.target, healthUrl: `http://127.0.0.1:${port}/api/version` };
    const item = { token, project, directory, stateDir, data, envFile, before, request, starts: 0, probes: 0, interrupt: false };
    installations.push(item);
    const baseCompose = ['compose', '--project-directory', directory, '--project-name', project, '--env-file', envFile,
      ...request.composeFiles.flatMap(file => ['-f', path.join(directory, file)])];
    async function helper(uid, gid) {
      own(path.dirname(directory) === root && path.dirname(data) === directory, 'Unsafe synthetic ownership root.');
      const script = "const fs=require('fs'),path=require('path'),uid=Number(process.argv[1]),gid=Number(process.argv[2]);function walk(p){const s=fs.lstatSync(p);if(s.isSymbolicLink())throw Error('symlink');if(s.isDirectory())for(const name of fs.readdirSync(p))walk(path.join(p,name));fs.chownSync(p,uid,gid)}for(const name of fs.readdirSync('/fixture'))walk(path.join('/fixture',name))";
      await docker(['run', '--rm', '--pull', 'never', '--network', 'none', '--read-only', '--label', `${LABEL}=${token}`,
        '--name', `${project}-ownership`, '--user', '0:0', '--mount', `type=bind,src=${data},dst=/fixture`, '--entrypoint', 'node', images.source.ref, '-e', script, String(uid), String(gid)]);
    }
    item.helper = helper;
    await helper(10001, 10001);
    item.prepareMutableData = async () => {
      own(path.dirname(directory) === root && path.dirname(data) === directory, 'Unsafe synthetic ACL root.');
      const script = [
        'import os,struct',
        'def acl(other):',
        ' return struct.pack("<I",2)+b"".join(struct.pack("<HHI",tag,perm,uid) for tag,perm,uid in [(1,7,4294967295),(2,7,10001),(4,7,4294967295),(16,7,4294967295),(32,other,4294967295)])',
        'for name in ("notes","demo-notes","generated-timelapse","timelapse"):',
        ' p="/fixture/"+name; raw=name=="timelapse"',
        ' os.chown(p,997 if raw else 1000,973 if raw else 1000)',
        ' os.chmod(p,0o777 if raw else 0o775)',
        ' for key in ("system.posix_acl_access","system.posix_acl_default"): os.setxattr(p,key,acl(7 if raw else 5),follow_symlinks=False)',
      ].join('\n');
      await docker(['run', '--rm', '--pull', 'never', '--network', 'none', '--read-only', '--label', `${LABEL}=${token}`,
        '--name', `${project}-acl`, '--user', '0:0', '--mount', `type=bind,src=${data},dst=/fixture`, '--entrypoint', '/usr/bin/python3', images.source.ref, '-I', '-S', '-B', '-c', script]);
    };
    item.replaceNotesRoot = async () => {
      const original = path.join(data, 'notes'), retained = path.join(data, 'notes-original');
      own(path.dirname(directory) === root && path.dirname(original) === data && !fs.existsSync(retained), 'Unsafe synthetic replacement.');
      const mode = fs.lstatSync(original).mode & 0o7777;
      fs.renameSync(original, retained); fs.mkdirSync(original, { mode }); fs.chmodSync(original, mode);
      const script = 'import os,sys,errno\nfor key in ("system.posix_acl_access","system.posix_acl_default"):\n try: value=os.getxattr(sys.argv[1],key,follow_symlinks=False)\n except OSError as e:\n  if e.errno==errno.ENODATA: continue\n  raise\n os.setxattr(sys.argv[2],key,value,follow_symlinks=False)';
      await command('/usr/bin/python3', ['-I', '-S', '-B', '-c', script, retained, original]);
    };
    item.setNotesNamedAccess = async permission => {
      own(Number.isInteger(permission) && permission >= 0 && permission <= 7 && path.dirname(directory) === root, 'Unsafe synthetic ACL request.');
      const script = 'import os,sys,struct\np=sys.argv[1];value=bytearray(os.getxattr(p,"system.posix_acl_access",follow_symlinks=False))\nfor offset in range(4,len(value),8):\n tag,perm,uid=struct.unpack_from("<HHI",value,offset)\n if tag==2 and uid==10001: struct.pack_into("<H",value,offset+2,int(sys.argv[2]))\nos.setxattr(p,"system.posix_acl_access",bytes(value),follow_symlinks=False)';
      await command('/usr/bin/python3', ['-I', '-S', '-B', '-c', script, path.join(data, 'notes'), String(permission)]);
    };
    const run = async (binary, argv, options) => {
      own(binary === '/usr/bin/docker' || binary === '/usr/bin/curl' || binary === '/usr/bin/python3', 'Unpinned executable refused.');
      own((options.cwd === directory || options.cwd === '/' || options.cwd === root) && options.env.HOME === home, 'Process escaped the private synthetic envelope.');
      if (binary === '/usr/bin/python3') {
        item.lastBoundary = 'python3-metadata';
        own(argv[0] === '-I' && argv[1] === '-S' && argv[2] === '-B', 'Unexpected Python invocation flags.');
        own(argv[3] === path.join(__dirname, 'delivery', 'deploy-mount-metadata.py'), 'Unexpected Python script.');
        own(argv[4] === 'host', 'Unexpected metadata collector mode.');
        for (const p of argv.slice(5)) {
          const relative = path.relative(root, p);
          own(path.isAbsolute(p) && path.resolve(p) === p && (relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))), 'Path escaped the rehearsal scratch root.');
        }
        try { return await command('python3', argv, { cwd: options.cwd || directory }); }
        catch (error) { item.boundaryExit = error.safeExit; throw error; }
      }
      binary = path.basename(binary);
      if (binary === 'curl') {
        item.lastBoundary = 'curl-version';
        own(argv[0] === '--disable' && argv.at(-1) === request.healthUrl, 'Nonfixture HTTP request refused.');
        try { return await command(binary, argv, { cwd: directory }); }
        catch (error) { item.boundaryExit = error.safeExit; throw error; }
      }
      own(binary === 'docker' && argv[0] === '--context' && argv[1] === 'default', 'Unexpected tool/context refused.');
      item.lastBoundary = `docker-${argv[2] || 'unknown'}`;
      let args = argv.slice(2);
      if (args[0] === 'buildx') return localTransport(args);
      if (args[0] === 'run') {
        own(args.includes('--read-only') && args.includes('none') && args.includes('never'), 'Unsafe compatibility probe refused.');
        for (let index = 0; index < args.length; index++) if (args[index] === '--mount') {
          own(args[index + 1].startsWith(`type=bind,src=${data}/`) && args[index + 1].endsWith(',readonly'), 'Probe escaped synthetic care roots.');
        }
        item.probes++;
        args = ['run', '--label', `${LABEL}=${token}`, '--name', `${project}-probe-${item.probes}`, ...args.slice(1)];
      }
      if (args[0] === 'compose') {
        if (args[1] === 'version') {
          own(args.join(' ') === 'compose version --short', 'Unexpected Compose version operation.');
        } else {
          own(args.slice(0, 6).join('\0') === ['compose', '--project-directory', directory, '--project-name', project, '--env-file'].join('\0') &&
            args[7] === '-f' && args[9] === '-f', 'Compose escaped the unique project.');
          const profileDirectory = path.dirname(args[8]);
          own(args[8] === path.join(profileDirectory, 'docker-compose.yml') && args[10] === path.join(profileDirectory, 'docker-compose.internal.yml'), 'Unexpected Compose profile.');
          own(profileDirectory === directory ? args[6] === envFile : path.dirname(profileDirectory) === stateDir &&
            path.basename(profileDirectory).startsWith('render-') && args[6] === path.join(profileDirectory, 'candidate.env'), 'Compose escaped candidate/live fixture bytes.');
          own(['config --format json', 'ps -q app', 'ps --all -q app', 'up -d --no-build --no-deps app'].includes(args.slice(11).join(' ')), 'Unexpected Compose operation.');
          if (args.includes('up')) own(profileDirectory === directory, 'Activation from preview files refused.');
        }
        if (args.includes('up')) {
          own(args.slice(-5).join(' ') === 'up -d --no-build --no-deps app', 'Unexpected production lifecycle command.');
          item.starts++;
          // Explicit offline rehearsal transport: production currently configures
          // pull_policy=always. Never permit that to fetch from a real registry.
          args = [...args.slice(0, -1), '--pull', 'never', 'app'];
        }
      } else if (args[0] === 'image') {
        own(args[1] === 'inspect' && args.length === 3 && Object.values(images).some(image => image.ref === args[2]), 'Nonfixture image operation refused.');
      } else if (args[0] === 'container') {
        own(args[1] === 'inspect' && args.length === 3 && /^[a-f0-9]{12,64}$/.test(args[2]), 'Unexpected container operation.');
        const label = (await docker(['container', 'inspect', '--format', `{{index .Config.Labels "${LABEL}"}}`, args[2]])).trim();
        own(label === token, 'Nonfixture container inspection refused.');
      } else if (args[0] === 'network') {
        own(args[1] === 'inspect' && args.length === 3 && args[2] === `${project}_default`, 'Nonfixture network operation refused.');
      } else if (args[0] === 'context') own(args.join(' ') === 'context inspect default', 'Unexpected context operation.');
      else if (args[0] === 'info' || args[0] === 'version') own(args.slice(1).join(' ') === '--format {{json .}}', 'Unexpected daemon operation.');
      else if (args[0] === 'exec') {
        item.lastBoundary = 'docker-exec';
        own(args.includes('-u') && (args[args.indexOf('-u') + 1] === '10001:10001' || args[args.indexOf('-u') + 1] === '10001'), 'Container execution must run as reviewed app UID 10001.');
        const containerId = args[args.indexOf('-u') + 2];
        own(/^[a-f0-9]{12,64}$/.test(containerId) || containerId === `${project}-app` || containerId === 'app', 'Unexpected container ID for exec.');
        const label = (await docker(['container', 'inspect', '--format', `{{index .Config.Labels "${LABEL}"}}`, containerId])).trim();
        own(label === token, 'Nonfixture container execution refused.');
        const pyIndex = args.findIndex(arg => arg === '/usr/bin/python3' || arg === 'python3');
        own(pyIndex !== -1, 'Executable inside container must be python3.');
        own(args[pyIndex + 1] === '-I' && args[pyIndex + 2] === '-S' && args[pyIndex + 3] === '-B', 'Unexpected container Python flags.');
        own(args[pyIndex + 4] === '-c', 'Unexpected container Python invocation.');
      } else own(args[0] === 'run', 'Unexpected Docker operation.');
      let output;
      try { output = await command('docker', ['--context', 'default', ...args], { cwd: directory }); }
      catch (error) { item.boundaryFailed = true; throw error; }
      if (item.interrupt && args.includes('up')) throw new Error('Synthetic interruption after real app activation.');
      if (args[0] === 'exec' && item.afterMeasuredRoots) await item.afterMeasuredRoots();
      return output;
    };
    item.createApi = overrides => createImageDeployment({
      run,
      home,
      collectMetadata: overrides?.collectMetadata || (async ({ paths }) => {
        const raw = await run('/usr/bin/python3', ['-I', '-S', '-B', path.join(__dirname, 'delivery', 'deploy-mount-metadata.py'), 'host', ...paths], { cwd: '/', env: { HOME: home } });
        return JSON.parse(raw);
      }),
      ...overrides
    });
    item.api = item.createApi();
    item.key = planHash => ({ stateDir, planHash });
    item.approval = (planned, scope = 'image-only-app') => {
      const owner = { name: 'synthetic-owner', sessionId: 'synthetic-owner-session', attested: true };
      const reviewer = { name: 'synthetic-reviewer', sessionId: 'synthetic-reviewer-session', attested: true };
      const bytes = Buffer.from(JSON.stringify({ schemaVersion: 1, kind: 'deployment-review', status: 'completed', verdict: 'approve',
        provenance: 'operator-attested-independent-session', scope, operator: owner, reviewer, planHash: planned.planHash,
        implementationHash: planned.plan.implementationHash, completedAt: '2026-10-31T00:00:00.000Z', findings: [],
        report: 'Synthetic terminal independent-review fixture for disposable acceptance ONLY; not actual production deployment authorization.' }));
      const file = path.join(stateDir, `original-review-${hash(bytes)}.json`); fs.writeFileSync(file, bytes, { mode: 0o600 });
      return { ...item.key(planned.planHash), scope, owner, reviewer, review: { path: file, sha256: hash(bytes) } };
    };
    item.render = async () => JSON.parse(await docker([...baseCompose, 'config', '--format', 'json']));
    item.wait = async () => {
      for (let attempt = 0; attempt < 180; attempt++) {
        const ids = (await docker(['container', 'ls', '-aq', '--filter', `label=${LABEL}=${token}`, '--filter', 'label=com.docker.compose.service=app'])).trim().split(/\s+/).filter(Boolean);
        if (ids.length === 1) {
          const status = JSON.parse(await docker(['container', 'inspect', '--format', '{{json .State}}', ids[0]]));
          if (status.Running && status.Health?.Status === 'healthy') return;
        }
        await delay(1000);
      }
      throw new Error('Disposable application health deadline exceeded; logs/environment suppressed.');
    };
    item.assertEnvelope = async () => {
      const render = await item.render(), app = render.services.app;
      own(app.container_name === `${project}-app`, 'Unexpected container name.');
      own(app.ports.length === 1 && app.ports[0].host_ip === '127.0.0.1' && String(app.ports[0].published) === String(port), 'Port is not isolated loopback.');
      own(app.volumes.every(volume => volume.type === 'bind' && path.dirname(volume.source) === data), 'Nonfixture care mount refused.');
      own(render.networks.default.driver_opts['com.docker.network.bridge.enable_ip_masquerade'] === 'false' && render.networks.default.driver_opts['com.docker.network.driver.mtu'] === '1280', 'Unsafe network envelope.');
      own(app.labels[LABEL] === token && render.networks.default.labels[LABEL] === token, 'Missing cleanup authority labels.');
      return render;
    };
    await item.assertEnvelope();
    await docker([...baseCompose, 'up', '-d', '--no-build', '--no-deps', '--pull', 'never', 'app']);
    await item.wait();
    return item;
  }
  async function cleanup() {
    for (const item of installations.reverse()) {
      const ids = (await docker(['container', 'ls', '-aq', '--filter', `label=${LABEL}=${item.token}`])).trim().split(/\s+/).filter(Boolean);
      for (const id of ids) {
        own(/^[a-f0-9]{12,64}$/.test(id), 'Unsafe cleanup container ID.');
        const inspected = JSON.parse(await docker(['container', 'inspect', id]))[0];
        own(inspected.Config?.Labels?.[LABEL] === item.token && inspected.Name.startsWith(`/${item.project}-`) &&
          inspected.Mounts.every(mount => mount.Source.startsWith(`${item.data}/`) || mount.Source === item.data), 'Cleanup container ownership mismatch.');
        await docker(['container', 'rm', '--force', id]);
      }
      const networks = (await docker(['network', 'ls', '-q', '--filter', `label=${LABEL}=${item.token}`])).trim().split(/\s+/).filter(Boolean);
      for (const id of networks) {
        own(/^[a-f0-9]{12,64}$/.test(id), 'Unsafe cleanup network ID.');
        const network = JSON.parse(await docker(['network', 'inspect', id]))[0];
        own(network.Labels?.[LABEL] === item.token && network.Name === `${item.project}_default` && Object.keys(network.Containers || {}).length === 0, 'Cleanup network ownership mismatch.');
        await docker(['network', 'rm', id]);
      }
      if (item.helper) await item.helper(process.getuid(), process.getgid());
    }
    own(path.dirname(root) === os.tmpdir() && path.basename(root).startsWith('gaia-delivery-engine-'), 'Unsafe scratch cleanup root.');
    fs.rmSync(root, { recursive: true });
  }
  return { preflight, installation, cleanup, renderHash: rendered => hash(canonical(rendered)) };
}

module.exports = { createEngineRehearsal };
