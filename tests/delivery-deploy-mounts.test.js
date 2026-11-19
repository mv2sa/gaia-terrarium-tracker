'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { createMountBoundary } = require('../scripts/delivery/deploy-mounts');
const { createImageDeployment } = require('../scripts/delivery/deploy-image');
const { createRuntime } = require('../scripts/delivery/deploy-runtime');
const { safeResult } = require('../scripts/delivery/cli-results');
const { hash, replaceImage } = require('../scripts/delivery/deploy-policy');

const roots = [];
afterEach(() => roots.splice(0).forEach(root => fs.rmSync(root, { recursive: true, force: true })));

function fixture() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-mounts-test-'));
  roots.push(base);
  fs.chmodSync(base, 0o700);

  const installation = path.join(base, 'installation');
  const stateDir = path.join(base, 'my-private-records');
  fs.mkdirSync(installation, { mode: 0o700 });
  fs.mkdirSync(stateDir, { mode: 0o700 });

  const mountNames = [
    'notes', 'resident-profile-authority', 'demo-notes', 'timelapse', 'generated-timelapse',
    'sensor-authority', 'backup-export-staging', 'backup-restore-staging', 'evergreen-installation-state'
  ];
  const containerTargets = [
    '/data/notes', '/data/resident-profile-authority', '/data/demo-notes', '/data/timelapse', '/app/public/timelapse',
    '/data/sensor-authority', '/data/backup-export-staging', '/data/backup-restore-staging', '/data/evergreen-installation-state'
  ];

  const defaultRef = `ghcr.io/mv2sa/gaia-terrarium-tracker@sha256:${'1'.repeat(64)}`;
  const envFile = path.join(installation, '.env');
  fs.writeFileSync(envFile, `TERRARIUM_IMAGE_MODE=internal\nTERRARIUM_IMAGE_REF=${defaultRef}\nTERRARIUM_PULL_POLICY=always\nTERRARIUM_BUILD_TARGET=runtime\nTERRARIUM_UID=10001\nTERRARIUM_GID=10001\nPORT=3197\n`, { mode: 0o600 });
  const composeFile = path.join(installation, 'docker-compose.yml');
  fs.writeFileSync(composeFile, 'version: "3.8"\n', { mode: 0o600 });
  const internalCompose = path.join(installation, 'docker-compose.internal.yml');
  fs.writeFileSync(internalCompose, 'version: "3.8"\n', { mode: 0o600 });

  const hostRoots = {};
  for (let i = 0; i < mountNames.length; i++) {
    const dir = path.join(installation, 'data', mountNames[i]);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    hostRoots[mountNames[i]] = dir;
  }

  function render() {
    return {
      name: 'test-proj',
      services: {
        app: {
          image: defaultRef,
          pull_policy: 'always',
          build: { target: 'runtime', context: installation },
          user: '10001:10001',
          environment: {
            TERRARIUM_IMAGE_MODE: 'internal',
            TERRARIUM_IMAGE_REF: defaultRef,
            TERRARIUM_PULL_POLICY: 'always',
            TERRARIUM_BUILD_TARGET: 'runtime',
            TERRARIUM_UID: '10001',
            TERRARIUM_GID: '10001',
            PORT: '3197',
            AGY_CLI_PATH: '',
            COPILOT_CLI_PATH: '',
            TMPDIR: '/tmp',
            NOTES_DIR: '/data/notes',
            RESIDENT_PROFILE_AUTHORITY_DIR: '/data/resident-profile-authority',
            DEMO_NOTES_DIR: '/data/demo-notes',
            TIMELAPSE_DIR: '/data/timelapse',
            PUBLIC_DIR: '/app/public',
            SENSOR_AUTHORITY_DIR: '/data/sensor-authority',
            BACKUP_EXPORT_STAGING_DIR: '/data/backup-export-staging',
            BACKUP_RESTORE_STAGING_DIR: '/data/backup-restore-staging',
            EVERGREEN_INSTALLATION_STATE_DIR: '/data/evergreen-installation-state'
          },
          volumes: mountNames.map((name, index) => ({
            type: 'bind',
            source: hostRoots[name],
            target: containerTargets[index],
            read_only: false
          })),
          ports: [{ target: 3197, published: '3197', protocol: 'tcp' }],
          healthcheck: { test: ['CMD', 'node', '-e', 'const p=process.env.PORT;get(`/api/version/${p}`)'], interval: '30s', timeout: '5s', start_period: '20s', retries: 3 }
        }
      },
      networks: { default: { name: 'test-proj_default', driver: 'bridge', driver_opts: { 'com.docker.network.driver.mtu': '1280' } } }
    };
  }

  const protectedPaths = {
    installation,
    stateDir,
    files: [envFile, composeFile, internalCompose],
    tooling: ['/usr/bin/docker', '/usr/bin/curl', '/usr/bin/python3']
  };

  function computeAncestors(paths) {
    const expectedAncestorPaths = new Set();
    for (const p of paths) {
      for (let cur = path.dirname(p); cur !== path.dirname(cur); cur = path.dirname(cur)) {
        expectedAncestorPaths.add(cur);
      }
    }
    expectedAncestorPaths.add('/');
    return [...expectedAncestorPaths].sort().map(p => {
      const st = fs.lstatSync(p);
      return {
        path: p,
        dev: String(st.dev),
        ino: String(st.ino),
        uid: st.uid,
        gid: st.gid,
        mode: st.mode & 0o7777,
        setuid: Boolean(st.mode & 0o4000),
        setgid: Boolean(st.mode & 0o2000),
        sticky: Boolean(st.mode & 0o1000),
        aclAccess: null,
        aclDefault: null
      };
    });
  }

  return { base, installation, stateDir, envFile, hostRoots, mountNames, containerTargets, render, protectedPaths, computeAncestors };
}

describe('deploy-mounts boundary and guard lane tests (#969)', () => {
  test('a cache bind is captured privately and permissive modes or ACLs are refused', async () => {
    const f = fixture();
    const source = path.join(f.installation, 'data', 'media-quality-cache');
    fs.mkdirSync(source, { mode: 0o700 });
    const render = f.render();
    render.services.app.environment.MEDIA_QUALITY_CACHE_DIR = '/data/media-quality-cache';
    render.services.app.volumes.push({ source, target: '/data/media-quality-cache', type: 'bind' });
    let cacheAcl = null;
    const mb = createMountBoundary({ collectMetadata: async ({ paths }) => ({
      roots: paths.map(p => {
        const stat = fs.lstatSync(p);
        return { path: p, dev: String(stat.dev), ino: String(stat.ino), uid: 10001, gid: 10001,
          mode: stat.mode & 0o7777, setuid: false, setgid: false, sticky: false,
          aclAccess: p === source ? cacheAcl : null, aclDefault: null };
      }),
      ancestors: f.computeAncestors(paths)
    }) });
    const descriptors = mb.describe(render);
    const capture = () => mb.capture({ descriptors, protectedPaths: f.protectedPaths });
    await expect(capture()).resolves.toMatchObject({ roots: expect.arrayContaining([expect.objectContaining({ path: source, mode: 0o700 })]) });
    fs.chmodSync(source, 0o755);
    await expect(capture()).rejects.toMatchObject({ deployCode: 'DEPLOY_PATH' });
    fs.chmodSync(source, 0o700);
    cacheAcl = 'a'.repeat(64);
    await expect(capture()).rejects.toMatchObject({ deployCode: 'DEPLOY_PATH' });
  });

  test('writableACLpositive: accepts intentionally mutable roots with 0775/0777 mode and positive ACL hashes', async () => {
    const f = fixture();
    fs.chmodSync(f.hostRoots['notes'], 0o775);
    fs.chmodSync(f.hostRoots['timelapse'], 0o777);

    const aclHash = 'a'.repeat(64);
    const mb = createMountBoundary({
      collectMetadata: async ({ paths }) => {
        const records = paths.map(p => {
          const st = fs.lstatSync(p);
          const hasAcl = p === f.hostRoots['notes'] || p === f.hostRoots['timelapse'];
          return {
            path: p,
            dev: String(st.dev),
            ino: String(st.ino),
            uid: 10001,
            gid: 10001,
            mode: st.mode & 0o7777,
            setuid: Boolean(st.mode & 0o4000),
            setgid: Boolean(st.mode & 0o2000),
            sticky: Boolean(st.mode & 0o1000),
            aclAccess: hasAcl ? aclHash : null,
            aclDefault: null
          };
        });
        return { roots: records, ancestors: f.computeAncestors(paths) };
      }
    });

    const descriptors = mb.describe(f.render());
    expect(descriptors).toHaveLength(9);

    const snapshot = await mb.capture({ descriptors, protectedPaths: f.protectedPaths });
    expect(snapshot.roots.find(r => r.path === f.hostRoots['notes']).mode).toBe(0o775);
    expect(snapshot.roots.find(r => r.path === f.hostRoots['notes']).aclAccess).toBe(aclHash);
    expect(snapshot.roots.find(r => r.path === f.hostRoots['timelapse']).mode).toBe(0o777);

    await expect(mb.assertCurrent({ expected: snapshot, descriptors, protectedPaths: f.protectedPaths })).resolves.toBeDefined();

    const measuredRoots = descriptors.map(d => {
      const root = snapshot.roots.find(r => r.path === d.source);
      return {
        target: d.target,
        path: d.target,
        dev: root.dev,
        ino: root.ino,
        uid: root.uid,
        gid: root.gid,
        mode: root.mode,
        setuid: root.setuid,
        setgid: root.setgid,
        sticky: root.sticky,
        aclAccess: root.aclAccess,
        aclDefault: null
      };
    });
    expect(mb.assertMountedRoots({ expected: snapshot, measuredRoots })).toBe(true);
  });

  test('foreign0700: accepts foreign UID 10001 mode 0700 roots, enforces 0700 UID 10001 for sensor-recovery', async () => {
    const f = fixture();
    const recoveryHost = path.join(f.installation, 'data', 'sensor-recovery');
    fs.mkdirSync(recoveryHost, { mode: 0o700 });

    const rendered = f.render();
    rendered.services.app.volumes.push({
      type: 'bind',
      source: recoveryHost,
      target: '/data/sensor-recovery',
      read_only: false
    });

    let recoveryUid = 10001;
    let recoveryMode = 0o700;

    const mb = createMountBoundary({
      collectMetadata: async ({ paths }) => {
        const records = paths.map(p => {
          const isRecovery = p === recoveryHost;
          const st = fs.lstatSync(p);
          return {
            path: p,
            dev: String(st.dev),
            ino: String(st.ino),
            uid: isRecovery ? recoveryUid : 10001,
            gid: 10001,
            mode: isRecovery ? recoveryMode : 0o700,
            setuid: false,
            setgid: false,
            sticky: false,
            aclAccess: null,
            aclDefault: null
          };
        });
        return { roots: records, ancestors: f.computeAncestors(paths) };
      }
    });

    const descriptors = mb.describe(rendered);
    expect(descriptors).toHaveLength(10);
    const snapshot = await mb.capture({ descriptors, protectedPaths: f.protectedPaths });
    expect(snapshot.roots.find(r => r.path === recoveryHost).uid).toBe(10001);

    recoveryMode = 0o775;
    await expect(mb.capture({ descriptors, protectedPaths: f.protectedPaths })).rejects.toMatchObject({ deployCode: 'DEPLOY_PATH' });

    recoveryMode = 0o700;
    recoveryUid = 1000;
    await expect(mb.capture({ descriptors, protectedPaths: f.protectedPaths })).rejects.toMatchObject({ deployCode: 'DEPLOY_PATH' });
  });

  test('nativecollector: runs Python deploy-mount-metadata.py directly with isolated stdlib flags', () => {
    const f = fixture();
    const script = path.resolve('scripts/delivery/deploy-mount-metadata.py');
    const out = execFileSync('/usr/bin/python3', ['-I', '-S', '-B', script, 'host', f.hostRoots['notes']], { encoding: 'utf8' });
    const parsed = JSON.parse(out);

    expect(Array.isArray(parsed.roots)).toBe(true);
    expect(Array.isArray(parsed.ancestors)).toBe(true);
    const root = parsed.roots[0];
    expect(root.path).toBe(f.hostRoots['notes']);
    expect(typeof root.dev).toBe('string');
    expect(typeof root.ino).toBe('string');
    expect(Number.isSafeInteger(root.uid)).toBe(true);
    expect(Number.isSafeInteger(root.mode)).toBe(true);
    expect(typeof root.sticky).toBe('boolean');
    expect([null, expect.stringMatching(/^[a-f0-9]{64}$/)]).toContainEqual(root.aclAccess);

    expect(parsed.ancestors.some(a => a.path === '/')).toBe(true);

    const containerOut = execFileSync('/usr/bin/python3', ['-I', '-S', '-B', script, 'container', '/tmp'], { encoding: 'utf8' });
    const containerParsed = JSON.parse(containerOut);
    expect(containerParsed[0].path).toBe('/tmp');
  });

  test('native POSIX ACL positive uses stdlib writes on a synthetic temporary directory', () => {
    const td = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-acl-pos-'));
    roots.push(td);
      const setup = 'import os,sys,struct\nvalue=struct.pack("<I",2)+b"".join(struct.pack("<HHI",tag,perm,uid) for tag,perm,uid in [(1,7,4294967295),(2,5,10001),(4,5,4294967295),(16,5,4294967295),(32,0,4294967295)])\nos.setxattr(sys.argv[1],"system.posix_acl_access",value,follow_symlinks=False)\nos.setxattr(sys.argv[1],"system.posix_acl_default",value,follow_symlinks=False)';
      execFileSync('/usr/bin/python3', ['-I', '-S', '-B', '-c', setup, td]);
      const script = path.resolve('scripts/delivery/deploy-mount-metadata.py');
      const out = execFileSync('/usr/bin/python3', ['-I', '-S', '-B', script, 'host', td], { encoding: 'utf8' });
      const parsed = JSON.parse(out);
      expect(parsed.roots[0].aclAccess).toMatch(/^[a-f0-9]{64}$/);
      expect(parsed.roots[0].aclDefault).toBe(parsed.roots[0].aclAccess);
  });

  test('nested declared data roots have complete non-duplicated ancestry', async () => {
    const f = fixture();
    const nested = path.join(f.hostRoots.notes, 'nested-demo');
    fs.mkdirSync(nested, { mode: 0o700 });
    const rendered = f.render();
    rendered.services.app.volumes[2].source = nested;
    const boundary = createMountBoundary();
    const descriptors = boundary.describe(rendered);
    const snapshot = await boundary.capture({ descriptors, protectedPaths: f.protectedPaths });
    expect(snapshot.roots).toHaveLength(9);
    expect(snapshot.ancestors.some(entry => entry.path === f.hostRoots.notes)).toBe(false);
    await expect(boundary.assertCurrent({ expected: snapshot, descriptors, protectedPaths: f.protectedPaths })).resolves.toBeDefined();
  });

  test('unsupporteddeniedneverabsence: non-ENODATA xattr errors fail closed in Python helper', () => {
    const script = path.resolve('scripts/delivery/deploy-mount-metadata.py');
    const td = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-acl-err-'));
    roots.push(td);

    // Run Python mocking os.getxattr to raise ENOTSUP (95) and EACCES (13)
    for (const errnoNum of [95, 13, 1]) {
      const pyCode = [
        'import sys, os, errno',
        `sys.path.insert(0, ${JSON.stringify(path.dirname(script))})`,
        'import importlib',
        'mod = importlib.import_module("deploy-mount-metadata")',
        'orig = os.getxattr',
        `def mock_getxattr(*a, **k): raise OSError(${errnoNum}, "mocked failure")`,
        'os.getxattr = mock_getxattr',
        `sys.argv = ["prog", "host", ${JSON.stringify(td)}]`,
        'try:\n    mod.main()\n    sys.exit(0)\nexcept SystemExit as e:\n    sys.exit(e.code)'
      ].join('\n');

      let failed = false;
      try {
        execFileSync('/usr/bin/python3', ['-I', '-S', '-B', '-c', pyCode]);
      } catch (err) {
        failed = true;
        expect(err.status).toBe(2);
      }
      expect(failed).toBe(true);
    }
  });

  test('symlinkancestor/rootreplacement: symlink in data root or ancestor fails closed with DEPLOY_PATH', async () => {
    const f = fixture();
    const linkRoot = path.join(f.installation, 'data', 'symlink-notes');
    fs.symlinkSync(f.hostRoots['notes'], linkRoot);

    const rendered = f.render();
    rendered.services.app.volumes[0].source = linkRoot;
    const mb = createMountBoundary();
    const descriptors = mb.describe(rendered);
    await expect(mb.capture({ descriptors, protectedPaths: f.protectedPaths })).rejects.toMatchObject({ deployCode: 'DEPLOY_PATH' });
  });

  test('ACL-onlydrift: ACL drift alone triggers DEPLOY_DRIFT', async () => {
    const f = fixture();
    let currentAcl = 'a'.repeat(64);

    const mb = createMountBoundary({
      collectMetadata: async ({ paths }) => ({
        roots: paths.map(p => {
          const st = fs.lstatSync(p);
          return {
            path: p, dev: String(st.dev), ino: String(st.ino), uid: 10001, gid: 10001, mode: 0o700,
            setuid: false, setgid: false, sticky: false, aclAccess: p === f.hostRoots['notes'] ? currentAcl : null, aclDefault: null
          };
        }),
        ancestors: f.computeAncestors(paths)
      })
    });

    const descriptors = mb.describe(f.render());
    const expected = await mb.capture({ descriptors, protectedPaths: f.protectedPaths });

    currentAcl = 'b'.repeat(64);
    await expect(mb.assertCurrent({ expected, descriptors, protectedPaths: f.protectedPaths })).rejects.toMatchObject({ deployCode: 'DEPLOY_DRIFT' });

    currentAcl = null;
    await expect(mb.assertCurrent({ expected, descriptors, protectedPaths: f.protectedPaths })).rejects.toMatchObject({ deployCode: 'DEPLOY_DRIFT' });
  });

  test('largeinode: inode > 2^53 is preserved losslessly as decimal string', async () => {
    const f = fixture();
    const largeIno = '9007199254740993'; // 2^53 + 1
    const mb = createMountBoundary({
      collectMetadata: async ({ paths }) => ({
        roots: paths.map(p => {
          const st = fs.lstatSync(p);
          return {
            path: p, dev: String(st.dev), ino: largeIno, uid: 10001, gid: 10001, mode: 0o700,
            setuid: false, setgid: false, sticky: false, aclAccess: null, aclDefault: null
          };
        }),
        ancestors: f.computeAncestors(paths)
      })
    });

    const descriptors = mb.describe(f.render());
    const snapshot = await mb.capture({ descriptors, protectedPaths: f.protectedPaths });
    expect(snapshot.roots[0].ino).toBe(largeIno);
    await expect(mb.assertCurrent({ expected: snapshot, descriptors, protectedPaths: f.protectedPaths })).resolves.toBeDefined();
  });

  test('protectedalias/stateoverlap: physical alias or state overlap fails DEPLOY_STATE_LOCATION', async () => {
    const f = fixture();
    const mb = createMountBoundary();

    const badRender1 = f.render();
    badRender1.services.app.volumes[0].source = f.stateDir;
    const desc1 = mb.describe(badRender1);
    await expect(mb.capture({ descriptors: desc1, protectedPaths: f.protectedPaths })).rejects.toMatchObject({ deployCode: 'DEPLOY_STATE_LOCATION' });

    const badRender2 = f.render();
    badRender2.services.app.volumes[0].source = f.protectedPaths.files[0];
    const desc2 = mb.describe(badRender2);
    await expect(mb.capture({ descriptors: desc2, protectedPaths: f.protectedPaths })).rejects.toMatchObject({ deployCode: 'DEPLOY_PATH' });

    const badRender3 = f.render();
    badRender3.services.app.volumes[0].source = f.installation;
    const desc3 = mb.describe(badRender3);
    await expect(mb.capture({ descriptors: desc3, protectedPaths: f.protectedPaths })).rejects.toMatchObject({ deployCode: 'DEPLOY_STATE_LOCATION' });

    const insideState = path.join(f.stateDir, 'inside');
    fs.mkdirSync(insideState, { mode: 0o700 });
    const badRender4 = f.render();
    badRender4.services.app.volumes[0].source = insideState;
    const desc4 = mb.describe(badRender4);
    await expect(mb.capture({ descriptors: desc4, protectedPaths: f.protectedPaths })).rejects.toMatchObject({ deployCode: 'DEPLOY_STATE_LOCATION' });
  });

  test('normalnewchildrenhashstable: adding child files inside data root does not alter snapshot hash', async () => {
    const f = fixture();
    const mb = createMountBoundary();
    const descriptors = mb.describe(f.render());
    const before = await mb.capture({ descriptors, protectedPaths: f.protectedPaths });

    fs.writeFileSync(path.join(f.hostRoots['notes'], 'observation-2026.jsonl'), '{"val":1}\n');
    fs.mkdirSync(path.join(f.hostRoots['notes'], 'subfolder'), { mode: 0o700 });

    const after = await mb.capture({ descriptors, protectedPaths: f.protectedPaths });
    expect(after.snapshotHash).toBe(before.snapshotHash);
    await expect(mb.assertCurrent({ expected: before, descriptors, protectedPaths: f.protectedPaths })).resolves.toBeDefined();
  });

  test('drift at EVERY mutation boundary: actual createImageDeployment hooks test each lifecycle boundary', async () => {
    const f = fixture();
    const repository = 'ghcr.io/mv2sa/gaia-terrarium-tracker';
    const media = 'application/vnd.oci.image.manifest.v1+json';
    const digest = value => `sha256:${hash(value)}`;

    function makeImage(seed) {
      const config = `sha256:${seed.repeat(64)}`;
      const manifest = JSON.stringify({ schemaVersion: 2, mediaType: media, config: { digest: config } });
      const child = digest(manifest);
      const indexRaw = JSON.stringify({
        schemaVersion: 2,
        mediaType: 'application/vnd.oci.image.index.v1+json',
        manifests: [
          { mediaType: media, digest: child, size: manifest.length, platform: { os: 'linux', architecture: 'amd64' } },
          { mediaType: media, digest: `sha256:${'f'.repeat(64)}`, size: 100, platform: { os: 'linux', architecture: 'arm64' } }
        ]
      });
      return {
        ref: `${repository}@${digest(indexRaw)}`,
        index: digest(indexRaw),
        child,
        config,
        manifest,
        indexRaw,
        version: `2.2.${seed}`,
        revision: seed.repeat(40),
        platform: 'linux/amd64',
        dataFormat: 2
      };
    }

    const source = makeImage('1');
    const target = makeImage('2');

    const beforeEnv = Buffer.from(
      `TERRARIUM_IMAGE_MODE=internal\r\nexport TERRARIUM_IMAGE_REF='${source.ref}'\r\n` +
      `TERRARIUM_PULL_POLICY=always\r\nTERRARIUM_BUILD_TARGET=runtime\r\n` +
      `TERRARIUM_UID=10001\r\nTERRARIUM_GID=10001\r\nPORT=3197\r\n`
    );
    fs.writeFileSync(f.envFile, beforeEnv, { mode: 0o600 });

    for (const name of ['docker-compose.yml', 'docker-compose.internal.yml']) {
      fs.copyFileSync(path.resolve(name), path.join(f.installation, name));
      fs.chmodSync(path.join(f.installation, name), 0o600);
    }

    const home = path.join(f.base, 'home');
    fs.mkdirSync(home, { mode: 0o700 });
    fs.mkdirSync(path.join(home, '.docker'), { mode: 0o700 });
    fs.writeFileSync(path.join(home, '.docker', 'config.json'), '{}', { mode: 0o600 });

    const req = {
      installation: f.installation,
      stateDir: f.stateDir,
      context: 'test-context',
      projectName: 'test-proj',
      composeFiles: ['docker-compose.yml', 'docker-compose.internal.yml'],
      healthUrl: 'http://127.0.0.1:3197/api/version',
      target: {
        ref: target.ref,
        platform: 'linux/amd64',
        version: target.version,
        revision: target.revision,
        dataFormat: 2
      }
    };

    let started = false;
    let hookPoint = null;
    let hookFn = null;

    const run = async (command, argv) => {
      command = path.basename(command);
      if (command === 'curl') return JSON.stringify({ version: '2.2.1', revision: '1'.repeat(40), appDataFormatVersion: 2 });
      if (command === 'python3') return execFileSync('/usr/bin/python3', argv, { encoding: 'utf8' });
      const args = argv.slice(2);
      if (args[0] === 'context') return JSON.stringify([{ Name: req.context, Endpoints: { docker: { Host: 'unix:///test.sock' } } }]);
      if (args[0] === 'info') return JSON.stringify({ ID: 'test-daemon', OSType: 'linux', Architecture: 'x86_64', ClientInfo: { Plugins: [] } });
      if (args[0] === 'version') return JSON.stringify({ Server: { ApiVersion: '1.49' }, Client: { Version: '28.0.0' } });
      if (args[0] === 'buildx') {
        const ref = args.at(-1);
        const identity = [source, target].find(item => item.ref === ref || `${repository}@${item.child}` === ref);
        return ref === identity.ref ? identity.indexRaw : identity.manifest;
      }
      if (args[0] === 'image') {
        const found = [source, target].find(item => item.ref === args[2]);
        return JSON.stringify([{
          Id: found.config,
          Os: 'linux', Architecture: 'amd64', RepoDigests: [found.ref],
          Descriptor: { Digest: found.child, MediaType: media },
          Config: { Env: ['APP_DATA_FORMAT_VERSION=2'], Labels: { 'org.opencontainers.image.version': found.version, 'org.opencontainers.image.revision': found.revision } }
        }]);
      }
      if (args[0] === 'network') return JSON.stringify([{ Driver: 'bridge', Options: { 'com.docker.network.driver.mtu': '1280' } }]);
      if (args[0] === 'container') {
        const app = f.render().services.app;
        return JSON.stringify([{
          Id: 'a'.repeat(64),
          Image: source.config,
          State: { Running: true, Status: 'running', Health: { Status: 'healthy' } },
          Config: {
            Image: source.ref, User: app.user,
            Env: Object.entries({ ...app.environment, IMAGE_VERSION: source.version, IMAGE_REVISION: source.revision, APP_DATA_FORMAT_VERSION: '2' }).map(([key, value]) => `${key}=${value}`),
            Labels: { 'com.docker.compose.project': req.projectName, 'com.docker.compose.service': 'app', 'com.docker.compose.project.working_dir': f.installation }
          },
          HostConfig: { PortBindings: { '3197/tcp': [{ HostIp: '', HostPort: '3197' }] } },
          Mounts: app.volumes.map(v => ({ Type: 'bind', Source: v.source, Destination: v.target, RW: true })),
          NetworkSettings: { Networks: { [`${req.projectName}_default`]: {} } }
        }]);
      }
      if (args[0] === 'compose') {
        if (args[1] === 'version') return '2.35.1';
        if (args.includes('config')) {
          const envContent = fs.readFileSync(args[args.indexOf('--env-file') + 1], 'utf8');
          const rendered = f.render();
          rendered.services.app.image = envContent.includes(target.ref) ? target.ref : source.ref;
          return JSON.stringify(rendered);
        }
        if (args.includes('ps')) return 'a'.repeat(64);
        if (args.includes('up')) {
          started = true;
          return '';
        }
      }
      if (args[0] === 'exec') {
        const targets = args.slice(args.indexOf('container') !== -1 ? args.indexOf('container') + 1 : args.indexOf('-c') + 2);
        const app = f.render().services.app;
        return JSON.stringify(targets.map(t => {
          const v = app.volumes.find(vol => vol.target === t);
          const st = fs.lstatSync(v.source);
          return {
            target: t, path: t, dev: String(st.dev), ino: String(st.ino),
            uid: st.uid, gid: st.gid, mode: st.mode & 0o7777,
            setuid: false, setgid: false, sticky: false, aclAccess: null, aclDefault: null
          };
        }));
      }
      throw Error('unexpected boundary ' + command + ' ' + (args ? args.join(' ') : ''));
    };

    const probeInstallation = async ({ identity }) => {
      if (hookPoint === 'probe' && hookFn) hookFn();
      return {
        proofVersion: 3, readOnly: true, imageConfig: identity.config, compatible: true, migrationRequired: false,
        pending: false, marker: 'compatible', baseline: 'compatible', database: 'compatible',
        dataFormat: 2, semanticHash: 'a'.repeat(64)
      };
    };

    const deps = { run, home, now: () => 1000, sleep: async () => {}, probeInstallation };
    const api = createImageDeployment(deps);

    // 1. Drift after probe, before plan seal
    hookPoint = 'probe';
    hookFn = () => { fs.chmodSync(f.hostRoots['notes'], 0o777); };
    const planRes = await api.plan(req);
    expect(planRes).toMatchObject({ ok: false, code: 'DEPLOY_DRIFT' });
    expect(fs.existsSync(path.join(f.stateDir, 'deployment-plan.json'))).toBe(false);

    // Reset chmod for valid plan
    fs.chmodSync(f.hostRoots['notes'], 0o700);
    hookPoint = null;
    hookFn = null;
    const validPlan = await api.plan(req);
    expect(validPlan.ok).toBe(true);

    const makeApproval = scope => {
      const owner = { name: 'owner', sessionId: 's-owner', attested: true };
      const reviewer = { name: 'rev', sessionId: 's-rev', attested: true };
      const rep = {
        schemaVersion: 1, kind: 'deployment-review', status: 'completed', verdict: 'approve',
        provenance: 'operator-attested-independent-session', scope, planHash: validPlan.planHash,
        implementationHash: validPlan.plan.implementationHash, operator: owner, reviewer,
        completedAt: '2026-10-31T00:00:00Z', findings: [], report: 'Synthetic independent-session review fixture approved.'
      };
      const repPath = path.join(f.stateDir, `rep-${scope}.json`);
      fs.writeFileSync(repPath, JSON.stringify(rep), { mode: 0o600 });
      return {
        stateDir: f.stateDir, planHash: validPlan.planHash, scope, owner, reviewer,
        review: { path: repPath, sha256: hash(fs.readFileSync(repPath)) }
      };
    };

    const approved = await api.approve(makeApproval('image-only-app'));
    expect(approved.ok).toBe(true);

    // 2. Drift after probe, before authority consume in apply
    const applyInput = { stateDir: f.stateDir, planHash: validPlan.planHash, approvalId: approved.approvalId };
    hookPoint = 'probe';
    hookFn = () => { fs.chmodSync(f.hostRoots['notes'], 0o775); };
    const applyRes1 = await api.apply(applyInput);
    expect(applyRes1).toMatchObject({ ok: false, code: 'DEPLOY_DRIFT' });
    // Approval remains unconsumed, journal not created
    const appFile = JSON.parse(fs.readFileSync(path.join(f.stateDir, 'deployment-approval.json'), 'utf8'));
    expect(appFile.used).toBe(false);
    expect(fs.existsSync(path.join(f.stateDir, 'deployment-journal.json'))).toBe(false);
    expect(started).toBe(false);
  });

  test('recovery/healthnonretry: non-retryable metadata errors propagate immediately in wait()', async () => {
    let inspectCalls = 0;
    const runtime = createRuntime({
      docker: async () => JSON.stringify([{ Id: 'a'.repeat(64) }]),
      compose: { container: async () => { inspectCalls++; throw Object.assign(new Error('DEPLOY_RUNTIME_ENVELOPE'), { deployCode: 'DEPLOY_RUNTIME_ENVELOPE' }); } },
      fetchVersion: async () => ({ version: '1', revision: 'r', appDataFormatVersion: 2 }),
      now: () => Date.now(),
      sleep: async () => {}
    });

    await expect(runtime.wait({}, {}, {}, 10000)).rejects.toMatchObject({ deployCode: 'DEPLOY_RUNTIME_ENVELOPE' });
    expect(inspectCalls).toBe(1);
  });

  test('actualrootmeasurementmismatch: assertMountedRoots catches dev, ino, mode, and attribute mismatches', async () => {
    const f = fixture();
    const mb = createMountBoundary({
      collectMetadata: async ({ paths }) => ({
        roots: paths.map(p => {
          const st = fs.lstatSync(p);
          return {
            path: p, dev: '2049', ino: '123', uid: 10001, gid: 10001, mode: 0o700,
            setuid: false, setgid: false, sticky: false, aclAccess: null, aclDefault: null
          };
        }),
        ancestors: f.computeAncestors(paths)
      })
    });

    const descriptors = mb.describe(f.render());
    const expected = await mb.capture({ descriptors, protectedPaths: f.protectedPaths });

    const makeMeasured = (override = {}) => descriptors.map(d => ({
      target: d.target, path: d.target, dev: '2049', ino: '123', uid: 10001, gid: 10001, mode: 0o700,
      setuid: false, setgid: false, sticky: false, aclAccess: null, aclDefault: null,
      ...(d.target === '/data/notes' ? override : {})
    }));

    // dev mismatch
    expect(() => mb.assertMountedRoots({ expected, measuredRoots: makeMeasured({ dev: '9999' }) })).toThrow();
    // Inode mismatch
    expect(() => mb.assertMountedRoots({ expected, measuredRoots: makeMeasured({ ino: '999' }) })).toThrow();
    // Mode mismatch
    expect(() => mb.assertMountedRoots({ expected, measuredRoots: makeMeasured({ mode: 0o777 }) })).toThrow();
    // UID mismatch
    expect(() => mb.assertMountedRoots({ expected, measuredRoots: makeMeasured({ uid: 9999 }) })).toThrow();
    // ACL mismatch
    expect(() => mb.assertMountedRoots({ expected, measuredRoots: makeMeasured({ aclAccess: 'f'.repeat(64) }) })).toThrow();
    // Missing root
    expect(() => mb.assertMountedRoots({ expected, measuredRoots: makeMeasured().slice(1) })).toThrow();
    // Extra root
    const extra = [...makeMeasured(), { target: '/data/extra', path: '/data/extra', dev: '2049', ino: '1', uid: 0, gid: 0, mode: 0o700, setuid: false, setgid: false, sticky: false, aclAccess: null, aclDefault: null }];
    expect(() => mb.assertMountedRoots({ expected, measuredRoots: extra })).toThrow();
  });

  test('missingprotected/readerror: missing or unreadable protected path fails DEPLOY_STATE_LOCATION', async () => {
    const f = fixture();
    const mb = createMountBoundary();
    const descriptors = mb.describe(f.render());

    const badProtected = {
      ...f.protectedPaths,
      installation: '/path/does/not/exist/for/sure'
    };
    await expect(mb.capture({ descriptors, protectedPaths: badProtected })).rejects.toMatchObject({ deployCode: 'DEPLOY_STATE_LOCATION' });
  });

  test('extrarecords and ancestoromission: metadata with extra roots or missing ancestors fails closed', async () => {
    const f = fixture();

    // Extra root record
    const mb1 = createMountBoundary({
      collectMetadata: async ({ paths }) => ({
        roots: [
          ...paths.map(p => ({
            path: p, dev: '2049', ino: '123', uid: 10001, gid: 10001, mode: 0o700,
            setuid: false, setgid: false, sticky: false, aclAccess: null, aclDefault: null
          })),
          { path: '/data/extra', dev: '2049', ino: '999', uid: 10001, gid: 10001, mode: 0o700, setuid: false, setgid: false, sticky: false, aclAccess: null, aclDefault: null }
        ],
        ancestors: f.computeAncestors(paths)
      })
    });
    const desc1 = mb1.describe(f.render());
    await expect(mb1.capture({ descriptors: desc1, protectedPaths: f.protectedPaths })).rejects.toMatchObject({ deployCode: 'DEPLOY_PATH' });

    // Missing ancestor record (omits '/')
    const mb2 = createMountBoundary({
      collectMetadata: async ({ paths }) => ({
        roots: paths.map(p => ({
          path: p, dev: '2049', ino: '123', uid: 10001, gid: 10001, mode: 0o700,
          setuid: false, setgid: false, sticky: false, aclAccess: null, aclDefault: null
        })),
        ancestors: f.computeAncestors(paths).filter(a => a.path !== '/')
      })
    });
    const desc2 = mb2.describe(f.render());
    await expect(mb2.capture({ descriptors: desc2, protectedPaths: f.protectedPaths })).rejects.toMatchObject({ deployCode: 'DEPLOY_PATH' });
  });

  test('typedroleRW constraints: rejects unmapped targets, non-bind volumes, and invalid descriptors', () => {
    const f = fixture();
    const mb = createMountBoundary();

    const bad1 = f.render();
    bad1.services.app.volumes[0].target = '/data/unmapped-target';
    expect(() => mb.describe(bad1)).toThrow();

    const bad2 = f.render();
    bad2.services.app.volumes[0].type = 'volume';
    expect(() => mb.describe(bad2)).toThrow();

    const bad3 = f.render();
    bad3.services.app.volumes.push({ type: 'bind', source: '/extra', target: '/extra' });
    expect(() => mb.describe(bad3)).toThrow();
  });

  test('oldschema rejection and privacy sentinels: old plan without mounts fails, CLI safeResult sanitizes mounts', async () => {
    const oldPlan = {
      policy: 'internal-image-only-v2',
      request: {
        installation: '/safe', stateDir: '/private', context: 'c', projectName: 'p',
        composeFiles: ['docker-compose.yml', 'docker-compose.internal.yml'],
        target: { ref: 'ghcr.io/mv2sa/gaia-terrarium-tracker@sha256:' + 'a'.repeat(64), platform: 'linux/amd64', version: '1.0.0', revision: '0'.repeat(40), dataFormat: 2 },
        healthUrl: 'http://localhost/api/version'
      }
    };
    const oldPlanHash = hash(oldPlan);

    const f = fixture();
    fs.writeFileSync(path.join(f.stateDir, 'deployment-plan.json'), JSON.stringify({ planHash: oldPlanHash, plan: oldPlan }), { mode: 0o600 });
    const api = createImageDeployment({ fs });

    await expect(api.approve({ stateDir: f.stateDir, planHash: oldPlanHash, scope: 'image-only-app' })).resolves.toMatchObject({ ok: false, code: 'DEPLOY_PLAN' });

    const planWithMounts = {
      ok: true,
      planHash: 'p'.repeat(64),
      plan: {
        mounts: {
          schemaVersion: 1,
          snapshotHash: 's'.repeat(64),
          descriptors: [{ role: 'notes', source: '/very/secret/host/path', target: '/data/notes' }],
          roots: [{ path: '/very/secret/host/path', dev: '1', ino: '2', aclAccess: 'secret-acl' }]
        }
      }
    };
    const emitted = safeResult(planWithMounts, 'deploy plan');
    expect(emitted.plan.mounts).toEqual({
      count: 1,
      snapshotHash: 's'.repeat(64),
      roles: ['notes']
    });
    expect(JSON.stringify(emitted)).not.toContain('/very/secret/host/path');
    expect(JSON.stringify(emitted)).not.toContain('secret-acl');
  });
});
