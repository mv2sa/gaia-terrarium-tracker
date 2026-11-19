'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const yaml = require('yaml');
const { validateMediaQualityCache, validateInternalRuntimePolicy, validateInternalSources } = require('../scripts/check-compose-env');
const { createMountBoundary, REQUIRED_MOUNT_TARGETS } = require('../scripts/delivery/deploy-mounts');

const TARGET = '/data/media-quality-cache';

describe('isolated Compose quality-cache profile', () => {
  let cwd, source, app, config;
  beforeEach(() => {
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'quality-cache-compose-'));
    source = path.join(cwd, 'cache');
    fs.mkdirSync(source, { mode: 0o700 });
    app = { user: `${process.getuid()}:${process.getgid()}`, environment: { MEDIA_QUALITY_CACHE_DIR: TARGET },
      volumes: [{ type: 'bind', source, target: TARGET }] };
    config = { services: { app } };
  });
  afterEach(() => fs.rmSync(cwd, { recursive: true, force: true }));

  const check = ({ cwd, config }) => validateMediaQualityCache({ cwd, envContent: 'MEDIA_QUALITY_CACHE_HOST_DIR=./cache', composeConfig: config });

  test('base declaration disables implicit provisioning; Compose may omit the false field', () => {
    const declared = yaml.parse(fs.readFileSync(path.join(__dirname, '../docker-compose.yml'), 'utf8'));
    expect(declared.services.app.volumes).toContainEqual({ type: 'bind', source: '${MEDIA_QUALITY_CACHE_HOST_DIR:-./data/media-quality-cache}',
      target: TARGET, bind: { create_host_path: false } });
    expect(check({ cwd, config })).toBe(true);
  });

  test.each([{}, { MEDIA_QUALITY_CACHE_DIR: '/tmp/gaia-media-quality-cache' }])('old render without a durable cache bind is legacy: %j', environment => {
    const volumes = REQUIRED_MOUNT_TARGETS.map(({ role, fallback, suffix = '' }) => ({
      type: 'bind', source: path.join(cwd, role), target: `${fallback}${suffix}`
    }));
    const legacy = { services: { app: { environment, volumes } } };
    expect(validateMediaQualityCache({ cwd, envContent: '', composeConfig: legacy })).toBe(false);
    expect(createMountBoundary().describe(legacy)).toHaveLength(REQUIRED_MOUNT_TARGETS.length);
  });

  test.each([
    ['missing', { volumes: [] }],
    ['missing env', { environment: {} }],
    ['unexpected target', { environment: { MEDIA_QUALITY_CACHE_DIR: '/elsewhere' } }],
    ['owner mismatch', { user: `${process.getuid() + 1}:${process.getgid()}` }],
    ['group mismatch', { user: `${process.getuid()}:${process.getgid() + 1}` }]
  ])('refuses partial or mismatched profile: %s', (_, patch) => {
    Object.assign(app, patch);
    expect(() => check({ cwd, config })).toThrow(/media-quality cache/);
  });

  test.each([{ read_only: true }, { type: 'volume' }, { bind: { create_host_path: true } }])('refuses unsafe volume %j', patch => {
    Object.assign(app.volumes[0], patch);
    expect(() => check({ cwd, config })).toThrow(/reviewed writable bind/);
  });

  test('never provisions missing paths or accepts a permissive cache root', () => {
    fs.chmodSync(source, 0o755);
    expect(() => check({ cwd, config })).toThrow(/0700/);
    fs.rmdirSync(source);
    expect(() => check({ cwd, config })).toThrow(/must exist/);
    expect(fs.existsSync(source)).toBe(false);
  });

  test('rejects a host directory alias even at a different container target', () => {
    const alias = path.join(cwd, 'notes-alias');
    fs.symlinkSync(source, alias);
    app.volumes.push({ type: 'bind', source: alias, target: '/data/notes' });
    expect(() => check({ cwd, config })).toThrow(/aliases another data mount/);
  });

  test('internal mount policy and source check recognize the same explicit cache profile', () => {
    const envContent = 'MEDIA_QUALITY_CACHE_HOST_DIR=./cache';
    Object.assign(app.environment, { AGY_CLI_PATH: '', COPILOT_CLI_PATH: '', TMPDIR: '/tmp' });
    app.ports = [{ target: 3003, published: '3003' }];
    app.volumes.push(...REQUIRED_MOUNT_TARGETS.map(({ role, fallback, suffix = '' }) => ({
      type: 'bind', target: `${fallback}${suffix}`,
      source: path.join(cwd, 'data', role === 'generated-timelapse' ? role : path.basename(fallback))
    })));
    config.networks = { default: { driver_opts: { 'com.docker.network.driver.mtu': '1280' } } };
    expect(check({ cwd, config })).toBe(true);
    expect(() => validateInternalRuntimePolicy(config, { mediaCache: true })).not.toThrow();
    expect(() => validateInternalSources({ cwd, envContent, composeConfig: config })).not.toThrow();
    expect(createMountBoundary().describe(config)).toContainEqual({ role: 'media-quality-cache', source, target: TARGET, readOnly: false });
    app.volumes[0].source = `${app.volumes[1].source}/nested`;
    expect(() => createMountBoundary().describe(config)).toThrow(expect.objectContaining({ deployCode: 'DEPLOY_PATH' }));
  });
});
