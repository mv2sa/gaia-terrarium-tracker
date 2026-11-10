'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  BASE_COMPOSE_FILE,
  INTERNAL_COMPOSE_FILE,
  QUARANTINED_INTERNAL_RELEASES,
  SENSOR_RECOVERY_COMPOSE_FILE,
  expectedVolumeSources,
  parseArgs,
  run,
  validateInternalComposeFiles,
  validateInternalSources,
  validateInternalRuntimePolicy,
  validateImagePolicy,
  validateComposeFiles,
  validateResidentProfileHostBase,
  parseEnvValue,
  volumeTargets,
  runCli
} = require('../scripts/check-compose-env');
const { validateSensorRecoveryProfile } = require('../scripts/compose-sensor-recovery-profile');
const { OLD_IMAGE_REPOSITORY } = require('../lib/image-repository-policy');

const DIGEST = 'a'.repeat(64);
const RECOVERY_TARGET = '/data/sensor-recovery';
const REVIEWED_OVERLAY = [
  'services:',
  '  app:',
  '    environment:',
  '      SENSOR_RECOVERY_ROOT: ${SENSOR_RECOVERY_ROOT:-/data/sensor-recovery}',
  '    volumes:',
  '      - type: bind',
  '        source: ${SENSOR_RECOVERY_HOST_DIR:?Set the approved private sensor recovery host directory}',
  '        target: /data/sensor-recovery',
  '        bind:',
  '          create_host_path: false',
  ''
].join('\n');

function internalEnv(hostRoot, archiveFlag) {
  return [
    'TERRARIUM_IMAGE_MODE=internal',
    `TERRARIUM_IMAGE_REF=ghcr.io/mv2sa/terrarium-tracker@sha256:${DIGEST}`,
    'TERRARIUM_PULL_POLICY=always',
    'TERRARIUM_BUILD_TARGET=runtime',
    'TERRARIUM_UID=10001',
    'TERRARIUM_GID=10001',
    `SENSOR_RECOVERY_HOST_DIR=${hostRoot}`,
    ...(archiveFlag === undefined ? [] : [`SENSOR_AUTHORITY_ARCHIVE_ENABLED=${archiveFlag}`])
  ].join('\n') + '\n';
}

function backupEnv(hostRoot, overrides = {}) {
  const values = {
    SENSOR_AUTHORITY_ARCHIVE_ENABLED: '1',
    SENSOR_AUTHORITY_ENABLED: '1',
    SENSOR_AUTHORITY_RUNTIME_SCHEMA: 'v10',
    SENSOR_HISTORY_SOURCE: 'pi',
    ...overrides
  };
  return [
    internalEnv(hostRoot).trimEnd(),
    ...Object.entries(values)
      .filter(([, value]) => value !== undefined)
      .map(([key, value]) => `${key}=${value}`)
  ].join('\n') + '\n';
}

function baseConfig(cwd, archiveFlag, hostRoot = path.join(path.dirname(cwd), 'approved-recovery-root')) {
  const envContent = internalEnv(hostRoot, archiveFlag);
  const sourceMap = expectedVolumeSources({ cwd, envContent, composeConfig: { services: { app: { environment: {} } } } });
  const targets = [
    '/data/notes', '/data/resident-profile-authority', '/data/demo-notes', '/data/timelapse',
    '/app/public/timelapse', '/data/sensor-authority', '/data/backup-export-staging',
    '/data/backup-restore-staging', '/data/evergreen-installation-state'
  ];
  const environment = {
    AGY_CLI_PATH: '', COPILOT_CLI_PATH: '', TMPDIR: '/tmp', PORT: '3003',
    NOTES_DIR: '/data/notes', RESIDENT_PROFILE_AUTHORITY_DIR: '/data/resident-profile-authority',
    DEMO_NOTES_DIR: '/data/demo-notes', TIMELAPSE_DIR: '/data/timelapse',
    PUBLIC_DIR: '/app/public', SENSOR_AUTHORITY_DIR: '/data/sensor-authority',
    BACKUP_EXPORT_STAGING_DIR: '/data/backup-export-staging',
    BACKUP_RESTORE_STAGING_DIR: '/data/backup-restore-staging',
    EVERGREEN_INSTALLATION_STATE_DIR: '/data/evergreen-installation-state',
    SENSOR_RECOVERY_HOST_DIR: hostRoot
  };
  if (archiveFlag !== undefined) environment.SENSOR_AUTHORITY_ARCHIVE_ENABLED = archiveFlag;
  return {
    services: {
      app: {
        image: `ghcr.io/mv2sa/terrarium-tracker@sha256:${DIGEST}`,
        pull_policy: 'always', build: { target: 'runtime' }, user: '10001:10001',
        environment,
        healthcheck: { test: ['CMD', 'node', '-e', 'http.get(`http://127.0.0.1:${p}/api/version`)'] },
        volumes: targets.map(target => ({
          type: 'bind', source: sourceMap.get(target), target,
          bind: { create_host_path: true }
        })),
        ports: [{ target: 3003, published: '3003' }], tmpfs: []
      }
    },
    networks: { default: { driver_opts: { 'com.docker.network.driver.mtu': '1280' } } }
  };
}

function recoveryVolume(hostRoot, overrides = {}) {
  return {
    type: 'bind', source: hostRoot, target: RECOVERY_TARGET,
    bind: { create_host_path: false },
    ...overrides
  };
}

function recoveryConfig(base, hostRoot) {
  const config = JSON.parse(JSON.stringify(base));
  config.services.app.environment.SENSOR_RECOVERY_ROOT = RECOVERY_TARGET;
  config.services.app.volumes.push(recoveryVolume(hostRoot));
  return config;
}

function fakeHostStat(source, patch = {}) {
  const actual = fs.lstatSync(source);
  return {
    mode: actual.mode,
    uid: 10001,
    gid: 10001,
    dev: actual.dev,
    ino: actual.ino,
    isDirectory: () => actual.isDirectory(),
    isSymbolicLink: () => actual.isSymbolicLink(),
    ...patch
  };
}

describe('internal sensor-recovery compose profile', () => {
  let parent;
  let cwd;
  let dataDir;
  let hostRoot;
  let externalRoot;

  beforeEach(() => {
    parent = fs.mkdtempSync(path.join(os.tmpdir(), 'compose-sensor-recovery-'));
    fs.chmodSync(parent, 0o700);
    cwd = path.join(parent, 'checkout');
    fs.mkdirSync(cwd, { mode: 0o700 });
    for (const name of [BASE_COMPOSE_FILE, INTERNAL_COMPOSE_FILE, SENSOR_RECOVERY_COMPOSE_FILE]) {
      fs.writeFileSync(path.join(cwd, name), name === SENSOR_RECOVERY_COMPOSE_FILE ? REVIEWED_OVERLAY : 'fixture');
    }
    dataDir = path.join(cwd, 'data');
    fs.mkdirSync(dataDir, { mode: 0o755 });
    fs.chmodSync(dataDir, 0o755);
    hostRoot = path.join(dataDir, 'sensor-recovery');
    fs.mkdirSync(hostRoot, { mode: 0o700 });
    fs.chmodSync(hostRoot, 0o700);
    fs.writeFileSync(path.join(hostRoot, 'retained-dormant-state'), 'fixture');
    externalRoot = path.join(parent, 'isolated-external-recovery');
    fs.mkdirSync(externalRoot, { mode: 0o700 });
    fs.chmodSync(externalRoot, 0o700);
    fs.writeFileSync(path.join(cwd, '.env'), internalEnv(hostRoot));
  });

  afterEach(() => {
    if (parent && fs.existsSync(parent)) fs.rmSync(parent, { recursive: true, force: true });
  });

  function lstatSync(value) {
    return [hostRoot, externalRoot].includes(path.resolve(value)) ? fakeHostStat(value) : fs.lstatSync(value);
  }

  function profileArgs(sensorHistoryProfile) {
    return [
      ...(sensorHistoryProfile ? ['--sensor-history-profile', sensorHistoryProfile] : []),
      '--compose-file', BASE_COMPOSE_FILE,
      '--compose-file', INTERNAL_COMPOSE_FILE,
      '--compose-file', SENSOR_RECOVERY_COMPOSE_FILE
    ];
  }

  function backupProfileOptions({
    envOverrides = {},
    baselineOverrides = {},
    renderedOverrides = {},
    sensorHistoryProfile = 'backup'
  } = {}) {
    const base = baseConfig(cwd, '1');
    const baselineEnvironment = base.services.app.environment;
    Object.assign(baselineEnvironment, {
      SENSOR_AUTHORITY_ENABLED: '1',
      SENSOR_AUTHORITY_RUNTIME_SCHEMA: 'v10',
      SENSOR_HISTORY_SOURCE: 'pi'
    });
    for (const [key, value] of Object.entries(baselineOverrides)) {
      if (value === undefined) delete baselineEnvironment[key];
      else baselineEnvironment[key] = value;
    }
    const rendered = recoveryConfig(base, hostRoot);
    for (const [key, value] of Object.entries(renderedOverrides)) {
      if (value === undefined) delete rendered.services.app.environment[key];
      else rendered.services.app.environment[key] = value;
    }
    return helperOptions({
      base,
      rendered,
      envContent: backupEnv(hostRoot, envOverrides),
      sensorHistoryProfile
    });
  }

  function helperOptions({
    base = baseConfig(cwd),
    rendered = recoveryConfig(base, hostRoot),
    envContent = internalEnv(hostRoot),
    rawOverlay = REVIEWED_OVERLAY,
    protectedRoots = [],
    sensorHistoryProfile = 'dormant',
    lstat = lstatSync,
    realpath = fs.realpathSync
  } = {}) {
    return {
      cwd,
      envContent,
      rawOverlay,
      baselineConfig: base,
      composeConfig: rendered,
      protectedRoots,
      parseEnvValue,
      sensorHistoryProfile,
      lstatSync: lstat,
      realpathSync: realpath
    };
  }

  test('accepts exactly the existing two-file profile or its one reviewed recovery extension', () => {
    const basePair = [path.join(cwd, BASE_COMPOSE_FILE), path.join(cwd, INTERNAL_COMPOSE_FILE)];
    expect(validateInternalComposeFiles(cwd, 'internal', basePair)).toBe(false);
    expect(validateInternalComposeFiles(cwd, 'internal', [...basePair, path.join(cwd, SENSOR_RECOVERY_COMPOSE_FILE)])).toBe(true);
    expect(validateInternalComposeFiles(cwd, 'development', [])).toBe(false);
    expect(validateInternalComposeFiles(cwd, 'development', [path.join(cwd, 'custom-dev.yml')])).toBe(false);
    expect(() => validateInternalComposeFiles(cwd, 'development', [...basePair, path.join(cwd, SENSOR_RECOVERY_COMPOSE_FILE)]))
      .toThrow('restricted to the internal deployment profile');
    for (const files of [
      [basePair[1], basePair[0]],
      [...basePair, path.join(cwd, 'unexpected.yml')],
      [...basePair, path.join(cwd, SENSOR_RECOVERY_COMPOSE_FILE), path.join(cwd, 'extra.yml')]
    ]) {
      expect(() => validateInternalComposeFiles(cwd, 'internal', files)).toThrow('requires exactly');
    }
  });

  test('renders and validates the exact three-file profile while binding the actual render hash', () => {
    const base = baseConfig(cwd);
    const rendered = recoveryConfig(base, hostRoot);
    rendered.services.app.volumes.at(-1).bind = {};
    const actualText = JSON.stringify(rendered);
    const renderedCalls = [];
    const execFile = jest.fn((_command, args) => {
      renderedCalls.push(args);
      return args.includes(path.join(cwd, SENSOR_RECOVERY_COMPOSE_FILE)) ? actualText : JSON.stringify(base);
    });
    const logger = { log: jest.fn() };
    const sourceReads = [];
    const result = run({
      argv: profileArgs(), cwd,
      readFileSync: (file, encoding) => {
        sourceReads.push(file);
        return fs.readFileSync(file, encoding);
      },
      existsSync: fs.existsSync,
      lstatSync,
      realpathSync: fs.realpathSync,
      execFile,
      logger
    });
    expect(execFile).toHaveBeenCalledTimes(2);
    expect(renderedCalls[0]).toEqual([
      'compose', '-f', path.join(cwd, BASE_COMPOSE_FILE), '-f', path.join(cwd, INTERNAL_COMPOSE_FILE),
      '-f', path.join(cwd, SENSOR_RECOVERY_COMPOSE_FILE), 'config', '--format', 'json'
    ]);
    expect(renderedCalls[1]).toEqual([
      'compose', '-f', path.join(cwd, BASE_COMPOSE_FILE), '-f', path.join(cwd, INTERNAL_COMPOSE_FILE),
      'config', '--format', 'json'
    ]);
    expect(result.composeFiles).toEqual([
      path.join(cwd, BASE_COMPOSE_FILE), path.join(cwd, INTERNAL_COMPOSE_FILE),
      path.join(cwd, SENSOR_RECOVERY_COMPOSE_FILE)
    ]);
    expect(result.sensorHistoryProfile).toBe('dormant');
    expect(result.renderedHash).toBe(crypto.createHash('sha256').update(actualText).digest('hex'));
    expect(result.renderedHash).not.toBe(crypto.createHash('sha256').update(JSON.stringify(base)).digest('hex'));
    expect(logger.log).toHaveBeenCalledWith('Compose sensor history profile selected: dormant.');
    expect(JSON.stringify(logger.log.mock.calls)).not.toContain(hostRoot);
    expect(sourceReads).toEqual([path.join(cwd, '.env'), path.join(cwd, SENSOR_RECOVERY_COMPOSE_FILE)]);
  });

  test('selects the named backup posture only on the exact internal recovery profile', () => {
    const base = baseConfig(cwd, '1');
    Object.assign(base.services.app.environment, {
      SENSOR_AUTHORITY_ENABLED: '1',
      SENSOR_AUTHORITY_RUNTIME_SCHEMA: 'v10',
      SENSOR_HISTORY_SOURCE: 'pi'
    });
    const rendered = recoveryConfig(base, hostRoot);
    fs.writeFileSync(path.join(cwd, '.env'), backupEnv(hostRoot));
    const execFile = jest.fn((_command, args) =>
      args.includes(path.join(cwd, SENSOR_RECOVERY_COMPOSE_FILE))
        ? JSON.stringify(rendered)
        : JSON.stringify(base));
    const logger = { log: jest.fn() };
    const result = run({
      argv: profileArgs('backup'), cwd,
      readFileSync: fs.readFileSync,
      existsSync: fs.existsSync,
      lstatSync,
      realpathSync: fs.realpathSync,
      execFile,
      logger
    });
    expect(result.sensorHistoryProfile).toBe('backup');
    expect(result.composeFiles).toHaveLength(3);
    expect(execFile).toHaveBeenCalledTimes(2);
    expect(logger.log).toHaveBeenCalledWith('Compose sensor history profile selected: backup.');
  });

  test('keeps two-file internal render on one ordinary path without adding a baseline render', () => {
    const base = baseConfig(cwd);
    const execFile = jest.fn(() => JSON.stringify(base));
    const result = run({
      argv: ['--compose-file', BASE_COMPOSE_FILE, '--compose-file', INTERNAL_COMPOSE_FILE],
      cwd, readFileSync: fs.readFileSync, existsSync: fs.existsSync, lstatSync,
      realpathSync: fs.realpathSync, execFile, logger: { log: jest.fn() }
    });
    expect(execFile).toHaveBeenCalledTimes(1);
    expect(result.composeFiles).toHaveLength(2);
  });

  test('fails without exposing paths when the approved overlay source cannot be reread', () => {
    const base = baseConfig(cwd);
    const rendered = recoveryConfig(base, hostRoot);
    const execFile = jest.fn((_command, args) =>
      args.includes(path.join(cwd, SENSOR_RECOVERY_COMPOSE_FILE)) ? JSON.stringify(rendered) : JSON.stringify(base));
    expect(() => run({
      argv: profileArgs(), cwd,
      existsSync: fs.existsSync,
      readFileSync: (file, encoding) => {
        if (file === path.join(cwd, SENSOR_RECOVERY_COMPOSE_FILE)) throw new Error(`/private/${hostRoot}`);
        return fs.readFileSync(file, encoding);
      },
      lstatSync,
      realpathSync: fs.realpathSync,
      execFile,
      logger: { log: jest.fn() }
    })).toThrow('reviewed sensor recovery overlay source could not be read');
  });

  test('rejects image-owned metadata overrides before rendering', () => {
    for (const name of ['IMAGE_VERSION', 'IMAGE_REVISION', 'APP_DATA_FORMAT_VERSION']) {
      fs.writeFileSync(path.join(cwd, '.env'), `${internalEnv(hostRoot)}${name}=private-value\n`);
      expect(() => run({ cwd, existsSync: fs.existsSync, readFileSync: fs.readFileSync }))
        .toThrow(`must not override image-owned ${name}`);
    }
  });

  test('covers legacy image-policy fallbacks and the quarantine rendered-image branch', () => {
    expect(() => validateImagePolicy('TERRARIUM_IMAGE_MODE=development\n', {}))
      .toThrow('rendered image reference differs');
    const quarantine = `${OLD_IMAGE_REPOSITORY}@sha256:${QUARANTINED_INTERNAL_RELEASES['2.1.0'].digests[0]}`;
    const configured = `TERRARIUM_IMAGE_MODE=internal\nTERRARIUM_IMAGE_REF=${OLD_IMAGE_REPOSITORY}@sha256:${DIGEST}\nTERRARIUM_PULL_POLICY=always\nTERRARIUM_BUILD_TARGET=runtime\nTERRARIUM_UID=10001\nTERRARIUM_GID=10001\n`;
    const composeConfig = baseConfig(cwd);
    composeConfig.services.app.image = quarantine;
    expect(() => validateImagePolicy(configured, composeConfig))
      .toThrow('release 2.1.0 is quarantined');
  });

  test('validates all original internal mount sources, structure, writability and port on the rendered profile', () => {
    const config = baseConfig(cwd);
    const envContent = internalEnv(hostRoot);
    expect(() => validateInternalSources({ cwd, envContent, composeConfig: config })).not.toThrow();
    const badStructured = JSON.parse(JSON.stringify(config));
    badStructured.services.app.volumes[0] = '/not-structured';
    expect(() => validateInternalSources({ cwd, envContent, composeConfig: badStructured }))
      .toThrow('must be structured');
    badStructured.services.app.volumes[0] = null;
    expect(() => validateInternalSources({ cwd, envContent, composeConfig: badStructured }))
      .toThrow('must be structured');
    for (const patch of [
      volume => { volume.source = '/wrong'; },
      volume => { volume.read_only = true; }
    ]) {
      const badSource = JSON.parse(JSON.stringify(config));
      patch(badSource.services.app.volumes[0]);
      expect(() => validateInternalSources({ cwd, envContent, composeConfig: badSource }))
        .toThrow('source or mode');
    }
    const badPort = JSON.parse(JSON.stringify(config));
    badPort.services.app.ports[0].published = '3004';
    expect(() => validateInternalSources({ cwd, envContent, composeConfig: badPort })).toThrow('port differs');
    expect(() => validateInternalSources({
      cwd, envContent, composeConfig: { services: { app: { environment: {}, volumes: null, ports: [{ target: 3003, published: 3003 }] } } }
    })).not.toThrow();
  });

  test('covers default compose argument, file metadata, mount target and expected source values', () => {
    expect(parseArgs()).toEqual([]);
    expect(volumeTargets()).toEqual(new Set());
    expect(volumeTargets({ volumes: ['/host:/container', { target: '/structured' }, null] }))
      .toEqual(new Set(['/container', '/structured']));
    const configFiles = [BASE_COMPOSE_FILE, INTERNAL_COMPOSE_FILE, SENSOR_RECOVERY_COMPOSE_FILE];
    expect(validateComposeFiles({ cwd, composeFiles: configFiles })).toEqual(configFiles.map(file => path.join(cwd, file)));
    const defaults = expectedVolumeSources({ cwd, envContent: '', composeConfig: { services: { app: { environment: null } } } });
    expect(defaults.get('/data/notes')).toBe(path.join(cwd, 'data/notes'));
    expect(() => validateInternalRuntimePolicy({})).toThrow('disable personal');
    const base = baseConfig(cwd);
    base.services.app.volumes.push({ ...base.services.app.volumes[0] });
    expect(() => validateInternalRuntimePolicy(base)).toThrow('unexpected extra mounts');
    base.services.app.volumes.pop();
    const missingArray = baseConfig(cwd);
    missingArray.services.app.volumes = null;
    expect(() => validateInternalRuntimePolicy(missingArray)).toThrow('missing required');
    base.services.app.ports = 'not-an-array';
    expect(() => validateInternalRuntimePolicy(base)).toThrow('exactly one app port');
  });

  test('default run refuses without reading local deployment configuration', () => {
    const exists = jest.spyOn(fs, 'existsSync').mockReturnValue(false);
    try {
      expect(() => run()).toThrow('.env is missing');
    } finally {
      exists.mockRestore();
    }
  });

  test('checks mixed-path base-directory error boundaries without exposing paths', () => {
    const envContent = `NOTES_HOST_DIR=./data/notes\nBACKUP_EXPORT_STAGING_HOST_DIR=/external/backup\nRESIDENT_PROFILE_AUTHORITY_HOST_BASE_DIR=${cwd}\n`;
    const validConfig = baseConfig(cwd);
    validConfig.services.app.environment.RESIDENT_PROFILE_AUTHORITY_HOST_BASE_DIR = cwd;
    expect(() => validateResidentProfileHostBase({
      cwd, envContent, composeConfig: validConfig,
      lstatSync: fs.lstatSync, realpathSync: fs.realpathSync
    })).not.toThrow();
    expect(() => validateResidentProfileHostBase({ cwd, envContent, composeConfig: validConfig })).not.toThrow();
    expect(() => validateResidentProfileHostBase({
      cwd, envContent,
      composeConfig: { services: { app: { environment: { RESIDENT_PROFILE_AUTHORITY_HOST_BASE_DIR: cwd } } } },
      lstatSync: () => ({ isSymbolicLink: () => true, isDirectory: () => false }),
      realpathSync: fs.realpathSync
    })).toThrow('canonical checkout directory is unsafe');
    expect(() => validateResidentProfileHostBase({
      cwd, envContent, composeConfig: validConfig,
      lstatSync: () => { throw new Error('private filesystem detail'); },
      realpathSync: fs.realpathSync
    })).toThrow('canonical checkout directory is unsafe');
    expect(() => validateResidentProfileHostBase({
      cwd, envContent: 'NOTES_HOST_DIR=./data/notes\n',
      composeConfig: { services: { app: { environment: { RESIDENT_PROFILE_AUTHORITY_HOST_BASE_DIR: cwd } } } },
      lstatSync: fs.lstatSync, realpathSync: fs.realpathSync
    })).toThrow('differs from .env');
  });

  test('CLI entry boundary can be exercised without accessing deployment state', () => {
    const processLike = { exitCode: 0 };
    const noOp = jest.fn();
    expect(runCli(false, noOp, [], { error: jest.fn() }, processLike)).toBe(false);
    expect(noOp).not.toHaveBeenCalled();
  });

  test('CLI error path reports a safe error and sets a non-zero exit status', () => {
    const logger = { error: jest.fn() };
    const processLike = { exitCode: 0 };
    expect(runCli(true, () => { throw new Error('synthetic preflight failure'); }, [], logger, processLike)).toBe(false);
    expect(logger.error).toHaveBeenCalledWith('synthetic preflight failure');
    expect(processLike.exitCode).toBe(1);
    expect(runCli(true, () => undefined, [], logger, processLike)).toBe(true);
  });

  test('accepts archive capability unset or disabled and a non-empty root without inspecting contents', () => {
    for (const flag of [undefined, '0', '']) {
      const base = baseConfig(cwd, flag);
      const options = helperOptions({
        base,
        rendered: recoveryConfig(base, hostRoot),
        envContent: internalEnv(hostRoot, flag)
      });
      expect(() => validateSensorRecoveryProfile(options)).not.toThrow();
    }
    const nullBase = baseConfig(cwd);
    const nullConfig = recoveryConfig(nullBase, hostRoot);
    nullBase.services.app.environment.SENSOR_AUTHORITY_ARCHIVE_ENABLED = null;
    nullConfig.services.app.environment.SENSOR_AUTHORITY_ARCHIVE_ENABLED = null;
    expect(() => validateSensorRecoveryProfile(helperOptions({ base: nullBase, rendered: nullConfig }))).not.toThrow();
  });

  test('rejects sensor-history profile names outside the narrow dormant/backup enum', () => {
    expect(() => validateSensorRecoveryProfile(helperOptions({ sensorHistoryProfile: 'unknown' })))
      .toThrow('sensor history profile must be dormant or backup');
  });

  test.each(['pi', 'server'])('accepts a named backup posture with an existing %s history source', source => {
    expect(() => validateSensorRecoveryProfile(backupProfileOptions({
      envOverrides: { SENSOR_HISTORY_SOURCE: source },
      baselineOverrides: { SENSOR_HISTORY_SOURCE: source }
    }))).not.toThrow();
  });

  test('accepts off assignment and Purpose controls as unset, empty, or exact string zero', () => {
    for (const value of [undefined, '', '0']) {
      const envOverrides = {};
      const baselineOverrides = {};
      const renderedOverrides = {};
      for (const key of [
        'SENSOR_ASSIGNMENT_CONTROLS_ENABLED',
        'SENSOR_ASSIGNMENT_PUBLISH_ENABLED',
        'SENSOR_PURPOSE_EDIT_ENABLED'
      ]) {
        envOverrides[key] = value;
        baselineOverrides[key] = value;
        renderedOverrides[key] = value;
      }
      expect(() => validateSensorRecoveryProfile(backupProfileOptions({
        envOverrides, baselineOverrides, renderedOverrides
      }))).not.toThrow();
    }
  });

  test.each([
    ['archive flag missing from .env', { envOverrides: { SENSOR_AUTHORITY_ARCHIVE_ENABLED: undefined } }],
    ['archive flag off in .env', { envOverrides: { SENSOR_AUTHORITY_ARCHIVE_ENABLED: '0' } }],
    ['archive flag off in baseline render', { baselineOverrides: { SENSOR_AUTHORITY_ARCHIVE_ENABLED: '0' } }],
    ['archive flag off in final render', { renderedOverrides: { SENSOR_AUTHORITY_ARCHIVE_ENABLED: '0' } }],
    ['authority source missing from .env', { envOverrides: { SENSOR_AUTHORITY_ENABLED: undefined } }],
    ['authority source off in .env', { envOverrides: { SENSOR_AUTHORITY_ENABLED: '0' } }],
    ['authority source off in baseline render', { baselineOverrides: { SENSOR_AUTHORITY_ENABLED: '0' } }],
    ['authority source off in final render', { renderedOverrides: { SENSOR_AUTHORITY_ENABLED: '0' } }],
    ['runtime schema missing from .env', { envOverrides: { SENSOR_AUTHORITY_RUNTIME_SCHEMA: undefined } }],
    ['runtime schema wrong in .env', { envOverrides: { SENSOR_AUTHORITY_RUNTIME_SCHEMA: 'v9' } }],
    ['runtime schema wrong in baseline render', { baselineOverrides: { SENSOR_AUTHORITY_RUNTIME_SCHEMA: 'v9' } }],
    ['runtime schema wrong in final render', { renderedOverrides: { SENSOR_AUTHORITY_RUNTIME_SCHEMA: 'v9' } }]
  ])('requires the exact configured and rendered backup prerequisite (%s)', (_name, overrides) => {
    expect(() => validateSensorRecoveryProfile(backupProfileOptions(overrides)))
      .toThrow();
  });

  test.each([
    ['configured enabled flag', { envOverrides: { SENSOR_ASSIGNMENT_CONTROLS_ENABLED: '1' } }],
    ['identical enabled baseline and overlay', {
      envOverrides: { SENSOR_ASSIGNMENT_CONTROLS_ENABLED: '1' },
      baselineOverrides: { SENSOR_ASSIGNMENT_CONTROLS_ENABLED: '1' }
    }],
    ['enabled baseline against safe configured env', {
      envOverrides: { SENSOR_ASSIGNMENT_PUBLISH_ENABLED: '0' },
      baselineOverrides: { SENSOR_ASSIGNMENT_PUBLISH_ENABLED: '1' }
    }],
    ['enabled final render', { renderedOverrides: { SENSOR_PURPOSE_EDIT_ENABLED: '1' } }],
    ['malformed configured value', { envOverrides: { SENSOR_ASSIGNMENT_CONTROLS_ENABLED: 'false' } }],
    ['malformed baseline value', { baselineOverrides: { SENSOR_ASSIGNMENT_PUBLISH_ENABLED: false } }],
    ['malformed final value', { renderedOverrides: { SENSOR_PURPOSE_EDIT_ENABLED: 0 } }]
  ])('rejects enabled or malformed control posture (%s)', (_name, overrides) => {
    expect(() => validateSensorRecoveryProfile(backupProfileOptions(overrides)))
      .toThrow();
  });

  test('checks the effective history source without changing it', () => {
    for (const source of ['', undefined]) {
      expect(() => validateSensorRecoveryProfile(backupProfileOptions({
        envOverrides: { SENSOR_HISTORY_SOURCE: source },
        baselineOverrides: { SENSOR_HISTORY_SOURCE: source }
      }))).not.toThrow();
    }
    expect(() => validateSensorRecoveryProfile(backupProfileOptions({
      envOverrides: { SENSOR_HISTORY_SOURCE: undefined },
      baselineOverrides: { SENSOR_HISTORY_SOURCE: null }
    }))).not.toThrow();
    expect(() => validateSensorRecoveryProfile(backupProfileOptions({
      envOverrides: { SENSOR_HISTORY_SOURCE: 'pi' },
      baselineOverrides: { SENSOR_HISTORY_SOURCE: 'server' }
    }))).toThrow('must match its configured effective source');
    expect(() => validateSensorRecoveryProfile(backupProfileOptions({
      renderedOverrides: { SENSOR_HISTORY_SOURCE: 'server' }
    }))).toThrow('changes settings outside its reviewed environment root and bind mount');
    for (const value of ['invalid', '  ', 0, false]) {
      const overrides = typeof value === 'string'
        ? { envOverrides: { SENSOR_HISTORY_SOURCE: value }, baselineOverrides: { SENSOR_HISTORY_SOURCE: value } }
        : { baselineOverrides: { SENSOR_HISTORY_SOURCE: value } };
      expect(() => validateSensorRecoveryProfile(backupProfileOptions(overrides)))
        .toThrow('SENSOR_HISTORY_SOURCE must be pi or server');
    }
  });

  test('requires a canonical checkout and only accepts its exact non-symlink data leaf', () => {
    const externalBase = baseConfig(cwd, undefined, externalRoot);
    const external = helperOptions({
      base: externalBase,
      rendered: recoveryConfig(externalBase, externalRoot),
      envContent: internalEnv(externalRoot)
    });
    expect(() => validateSensorRecoveryProfile({
      ...external,
      lstatSync: value => path.resolve(value) === cwd ? (() => { throw new Error('hidden checkout error'); })() : lstatSync(value)
    })).toThrow('canonical checkout directory could not be safely inspected');
    expect(() => validateSensorRecoveryProfile({
      ...external,
      lstatSync: value => path.resolve(value) === cwd
        ? { ...fs.lstatSync(value), isSymbolicLink: () => true }
        : lstatSync(value)
    })).toThrow('canonical checkout directory is unsafe');
    expect(() => validateSensorRecoveryProfile({
      ...external,
      realpathSync: value => path.resolve(value) === cwd ? `${cwd}-alias` : fs.realpathSync(value)
    })).toThrow('canonical checkout directory is unsafe');

    const absentData = value => {
      if (path.resolve(value) === dataDir) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      return lstatSync(value);
    };
    expect(() => validateSensorRecoveryProfile({ ...external, lstatSync: absentData })).not.toThrow();
    expect(() => validateSensorRecoveryProfile({
      ...external,
      lstatSync: value => path.resolve(value) === dataDir ? (() => { throw new Error('denied'); })() : lstatSync(value)
    })).toThrow('checkout data directory could not be safely inspected');
    expect(() => validateSensorRecoveryProfile({
      ...external,
      lstatSync: value => path.resolve(value) === dataDir ? (() => { throw null; })() : lstatSync(value)
    })).toThrow('checkout data directory could not be safely inspected');

    const approvedBase = baseConfig(cwd);
    expect(() => validateSensorRecoveryProfile({
      ...helperOptions({ base: approvedBase }),
      lstatSync: absentData
    })).toThrow('checkout data directory could not be safely inspected');

    const symlinkDataLstat = value => path.resolve(value) === dataDir
      ? { ...fs.lstatSync(value), isSymbolicLink: () => true }
      : lstatSync(value);
    const symlinkDataRealpath = value => path.resolve(value) === dataDir ? externalRoot : fs.realpathSync(value);
    expect(() => validateSensorRecoveryProfile({
      ...external, lstatSync: symlinkDataLstat, realpathSync: symlinkDataRealpath
    })).toThrow('isolated from checkout data');
    expect(() => validateSensorRecoveryProfile({
      ...helperOptions({ base: approvedBase }),
      lstatSync: symlinkDataLstat,
      realpathSync: symlinkDataRealpath
    })).toThrow('approved sensor recovery root requires the canonical checkout data directory');
  });

  test('retains acceptance for an already isolated external recovery root', () => {
    const base = baseConfig(cwd, undefined, externalRoot);
    expect(() => validateSensorRecoveryProfile(helperOptions({
      base,
      rendered: recoveryConfig(base, externalRoot),
      envContent: internalEnv(externalRoot)
    }))).not.toThrow();
  });

  test('preflight performs no filesystem mutation while validating a non-empty private root', () => {
    const methods = [
      'mkdirSync', 'chmodSync', 'chownSync', 'unlinkSync', 'rmSync', 'renameSync',
      'writeFileSync', 'openSync', 'writeSync', 'readdirSync', 'readFileSync'
    ];
    const spies = methods.map(method => jest.spyOn(fs, method).mockImplementation(() => {
      throw new Error(`forbidden filesystem access: ${method}`);
    }));
    try {
      expect(() => validateSensorRecoveryProfile(helperOptions())).not.toThrow();
      for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  test('accepts an explicit read_only false mount without weakening its other bind constraints', () => {
    const base = baseConfig(cwd);
    const rendered = recoveryConfig(base, hostRoot);
    rendered.services.app.volumes.at(-1).read_only = false;
    expect(() => validateSensorRecoveryProfile(helperOptions({ base, rendered }))).not.toThrow();
  });

  test('accepts Docker-normalized empty bind object only when raw YAML explicitly disables creation', () => {
    const base = baseConfig(cwd);
    const rendered = recoveryConfig(base, hostRoot);
    rendered.services.app.volumes.at(-1).bind = {};
    expect(() => validateSensorRecoveryProfile(helperOptions({ base, rendered, rawOverlay: REVIEWED_OVERLAY }))).not.toThrow();
    expect(() => validateSensorRecoveryProfile(helperOptions({
      base, rendered, rawOverlay: REVIEWED_OVERLAY.replace('          create_host_path: false\n', '')
    }))).toThrow();
  });

  test.each([
    ['missing create_host_path', REVIEWED_OVERLAY.replace('          create_host_path: false\n', '')],
    ['enabled create_host_path', REVIEWED_OVERLAY.replace('create_host_path: false', 'create_host_path: true')],
    ['null create_host_path', REVIEWED_OVERLAY.replace('create_host_path: false', 'create_host_path: null')],
    ['string create_host_path', REVIEWED_OVERLAY.replace('create_host_path: false', "create_host_path: 'false'")],
    ['numeric create_host_path', REVIEWED_OVERLAY.replace('create_host_path: false', 'create_host_path: 0')],
    ['extra bind option', REVIEWED_OVERLAY.replace('create_host_path: false', 'create_host_path: false\n          propagation: rshared')],
    ['extra volume option', REVIEWED_OVERLAY.replace('        target: /data/sensor-recovery', '        target: /data/sensor-recovery\n        read_only: true')],
    ['duplicate key', REVIEWED_OVERLAY.replace('          create_host_path: false', '          create_host_path: false\n          create_host_path: true')],
    ['wrong source variable', REVIEWED_OVERLAY.replace('SENSOR_RECOVERY_HOST_DIR', 'RECOVERY_ROOT_FALLBACK')],
    ['wrong target', REVIEWED_OVERLAY.replace('target: /data/sensor-recovery', 'target: /data/other')],
    ['extra app setting', REVIEWED_OVERLAY.replace('    volumes:', '    command: [sh]\n    volumes:')],
    ['extra service', REVIEWED_OVERLAY.replace('  app:', '  sidecar: {}\n  app:')],
    ['YAML alias', REVIEWED_OVERLAY.replace('create_host_path: false', 'create_host_path: &no false')],
    ['malformed YAML', `${REVIEWED_OVERLAY}broken: [\n`],
    ['empty document', ''],
    ['null top level', 'null\n'],
    ['null services', 'services: null\n'],
    ['null app', 'services:\n  app: null\n'],
    ['null environment', 'services:\n  app:\n    environment: null\n    volumes: []\n'],
    ['missing volume array', 'services:\n  app:\n    environment:\n      SENSOR_RECOVERY_ROOT: ${SENSOR_RECOVERY_ROOT:-/data/sensor-recovery}\n    volumes: null\n'],
    ['empty volume array', REVIEWED_OVERLAY.replace('      - type: bind\n', '')],
    ['null volume item', REVIEWED_OVERLAY.replace('      - type: bind', '      - null')],
    ['null bind object', REVIEWED_OVERLAY.replace('        bind:\n          create_host_path: false', '        bind: null')]
  ])('rejects raw overlay with %s even if Docker render normalizes it', (_name, rawOverlay) => {
    const base = baseConfig(cwd);
    const rendered = recoveryConfig(base, hostRoot);
    rendered.services.app.volumes.at(-1).bind = {};
    expect(() => validateSensorRecoveryProfile(helperOptions({ base, rendered, rawOverlay }))).toThrow();
  });

  test('sanitizes YAML parser exceptions without echoing invalid source', () => {
    const base = baseConfig(cwd);
    const rendered = recoveryConfig(base, hostRoot);
    expect(() => validateSensorRecoveryProfile(helperOptions({ base, rendered, rawOverlay: null })))
      .toThrow('sensor recovery overlay source could not be safely parsed');
  });

  test('accepts changed baseline recovery-root key as the one allowlisted environment delta', () => {
    const base = baseConfig(cwd);
    base.services.app.environment.SENSOR_RECOVERY_ROOT = '/previously-rendered-value';
    expect(() => validateSensorRecoveryProfile(helperOptions({
      base,
      rendered: recoveryConfig(base, hostRoot)
    }))).not.toThrow();
  });

  test('fails closed for malformed render shapes and an array masquerading as a bind', () => {
    const base = baseConfig(cwd);
    const invalidBase = { services: {} };
    expect(() => validateSensorRecoveryProfile(helperOptions({ base: invalidBase, rendered: recoveryConfig(base, hostRoot) })))
      .toThrow('invalid app service');
    const invalidRendered = recoveryConfig(base, hostRoot);
    delete invalidRendered.services.app.environment;
    expect(() => validateSensorRecoveryProfile(helperOptions({ base, rendered: invalidRendered })))
      .toThrow('invalid app service');
    const arrayVolume = recoveryConfig(base, hostRoot);
    arrayVolume.services.app.volumes[arrayVolume.services.app.volumes.length - 1] = [];
    expect(() => validateSensorRecoveryProfile(helperOptions({ base, rendered: arrayVolume }))).toThrow('recovery mount');
  });

  test.each([
    ['wrong recovery root', config => { config.services.app.environment.SENSOR_RECOVERY_ROOT = '/wrong'; }],
    ['changed unrelated environment', config => { config.services.app.environment.EXTRA = 'changed'; }],
    ['changed service list', config => { config.services.other = {}; }],
    ['changed command', config => { config.services.app.command = ['sh']; }],
    ['changed ports', config => { config.services.app.ports[0].published = '3004'; }],
    ['changed network', config => { config.networks.default.driver_opts['com.docker.network.driver.mtu'] = '1500'; }],
    ['changed existing volume', config => { config.services.app.volumes[0].source = '/elsewhere'; }],
    ['extra app mount', config => { config.services.app.volumes.push({ target: '/extra' }); }]
  ])('rejects an overlay that changes %s beyond its two reviewed entries', (_name, change) => {
    const base = baseConfig(cwd);
    const rendered = recoveryConfig(base, hostRoot);
    change(rendered);
    expect(() => validateSensorRecoveryProfile(helperOptions({ base, rendered }))).toThrow();
  });

  test.each([
    ['missing mount', config => { config.services.app.volumes.pop(); }],
    ['duplicate mount', config => { config.services.app.volumes.push(recoveryVolume(hostRoot)); }],
    ['wrong target', config => { config.services.app.volumes.at(-1).target = '/wrong'; }],
    ['wrong type', config => { config.services.app.volumes.at(-1).type = 'volume'; }],
    ['wrong source', config => { config.services.app.volumes.at(-1).source = '/wrong'; }],
    ['read-only', config => { config.services.app.volumes.at(-1).read_only = true; }],
    ['auto-create enabled', config => { config.services.app.volumes.at(-1).bind.create_host_path = true; }],
    ['extra bind option', config => { config.services.app.volumes.at(-1).bind.propagation = 'rshared'; }],
    ['extra mount option', config => { config.services.app.volumes.at(-1).consistency = 'cached'; }]
  ])('rejects a recovery mount with %s', (_name, change) => {
    const base = baseConfig(cwd);
    const rendered = recoveryConfig(base, hostRoot);
    change(rendered);
    expect(() => validateSensorRecoveryProfile(helperOptions({ base, rendered }))).toThrow();
  });

  test.each([
    ['null', null],
    ['array', []],
    ['empty string', ''],
    ['string false', 'false'],
    ['number zero', 0],
    ['boolean false', false],
    ['undefined', undefined]
  ])('rejects normalized bind value with invalid %s type', (_name, bind) => {
    const base = baseConfig(cwd);
    const rendered = recoveryConfig(base, hostRoot);
    rendered.services.app.volumes.at(-1).bind = bind;
    expect(() => validateSensorRecoveryProfile(helperOptions({ base, rendered }))).toThrow('recovery mount');
  });

  test.each(['1', 'true', 'yes', 'false', '2'])('rejects SENSOR_AUTHORITY_ARCHIVE_ENABLED=%s', flag => {
    const base = baseConfig(cwd, flag);
    expect(() => validateSensorRecoveryProfile(helperOptions({
      base, rendered: recoveryConfig(base, hostRoot), envContent: internalEnv(hostRoot, flag)
    }))).toThrow('must remain disabled');
  });

  test('rejects missing, relative, and non-normalized recovery host sources', () => {
    for (const source of ['', './relative', `${hostRoot}/..`]) {
      const base = baseConfig(cwd);
      const envContent = `SENSOR_RECOVERY_HOST_DIR=${source}\n`;
      const rendered = recoveryConfig(base, source);
      expect(() => validateSensorRecoveryProfile(helperOptions({ base, rendered, envContent }))).toThrow('explicit normalized absolute path');
    }
  });

  test('fails closed for missing, non-directory, symlink, unsafe mode and wrong owner roots', () => {
    const missing = path.join(parent, 'missing-recovery');
    const file = path.join(parent, 'recovery-file');
    fs.writeFileSync(file, 'not a directory');
    const link = path.join(parent, 'recovery-link');
    fs.symlinkSync(hostRoot, link);
    const cases = [
      { source: missing, expected: /must already exist/ },
      { source: file, expected: /canonical, non-symlink/ },
      { source: link, expected: /canonical, non-symlink/ },
      { source: hostRoot, lstat: value => fakeHostStat(value, { mode: 0o40755 }), expected: /mode 0700/ },
      { source: hostRoot, lstat: value => fakeHostStat(value, { uid: 0 }), expected: /owned by uid\/gid 10001/ },
      { source: hostRoot, lstat: value => fakeHostStat(value, { gid: 0 }), expected: /owned by uid\/gid 10001/ }
    ];
    for (const item of cases) {
      const base = baseConfig(cwd);
      const rendered = recoveryConfig(base, item.source);
      const options = helperOptions({
        base, rendered, envContent: internalEnv(item.source),
        lstat: item.lstat || lstatSync
      });
      expect(() => validateSensorRecoveryProfile(options)).toThrow(item.expected);
    }
    const sensitivePath = path.join(parent, 'credential-private-root');
    let rootFailure;
    try {
      validateSensorRecoveryProfile({
        ...helperOptions(),
        lstatSync: value => {
          if (path.resolve(value) === hostRoot) throw new Error(`EACCES ${sensitivePath}`);
          return fs.lstatSync(value);
        }
      });
    } catch (error) {
      rootFailure = error;
    }
    expect(rootFailure.message).toBe('Compose preflight failed: sensor recovery host root must already exist as a private directory.');
    expect(rootFailure.message).not.toContain(sensitivePath);
  });

  test('rejects a root overlapping checkout or protected roots lexically, canonically, or by identity', () => {
    const base = baseConfig(cwd);
    const rendered = recoveryConfig(base, hostRoot);
    const options = helperOptions({ base, rendered });
    expect(() => validateSensorRecoveryProfile({ ...options, protectedRoots: [dataDir] }))
      .toThrow('isolated');
    expect(() => validateSensorRecoveryProfile({ ...options, protectedRoots: [path.join(hostRoot, 'media')] }))
      .toThrow('isolated');
    for (const source of [
      cwd,
      dataDir,
      path.join(cwd, 'data', 'other'),
      path.join(cwd, 'public', 'sensor-recovery'),
      path.join(hostRoot, 'nested'),
      path.dirname(cwd)
    ]) {
      const invalidBase = baseConfig(cwd, undefined, source);
      expect(() => validateSensorRecoveryProfile(helperOptions({
        base: invalidBase,
        rendered: recoveryConfig(invalidBase, source),
        envContent: internalEnv(source)
      }))).toThrow('isolated');
    }

    const recoveryStat = fs.lstatSync(hostRoot);
    const checkoutAliasStat = value => {
      if (path.resolve(value) !== cwd) return lstatSync(value);
      const actual = fs.lstatSync(value);
      return {
        mode: actual.mode, uid: actual.uid, gid: actual.gid,
        dev: recoveryStat.dev, ino: recoveryStat.ino,
        isSymbolicLink: () => actual.isSymbolicLink(),
        isDirectory: () => actual.isDirectory()
      };
    };
    expect(() => validateSensorRecoveryProfile({ ...options, lstatSync: checkoutAliasStat })).toThrow('alias the checkout');

    const dataIdentityStat = value => path.resolve(value) === hostRoot
      ? fakeHostStat(value, { dev: fs.lstatSync(dataDir).dev, ino: fs.lstatSync(dataDir).ino })
      : lstatSync(value);
    expect(() => validateSensorRecoveryProfile({ ...options, lstatSync: dataIdentityStat }))
      .toThrow('alias the checkout data directory');

    expect(() => validateSensorRecoveryProfile({
      ...options,
      lstatSync: value => path.resolve(value) === dataDir
        ? { ...fakeHostStat(value), isSymbolicLink: () => true }
        : lstatSync(value)
    })).toThrow('approved sensor recovery root requires the canonical checkout data directory');

    const alias = path.join(parent, 'recovery-alias');
    fs.symlinkSync(hostRoot, alias);
    expect(() => validateSensorRecoveryProfile({ ...options, protectedRoots: [alias] })).toThrow('isolated');

    const other = path.join(parent, 'other-root');
    fs.mkdirSync(other, { mode: 0o700 });
    const aliasStat = fs.lstatSync(other);
    const sameIdentityLstat = value => path.resolve(value) === other
      ? { ...aliasStat, isSymbolicLink: () => false, isDirectory: () => true, dev: fs.lstatSync(hostRoot).dev, ino: fs.lstatSync(hostRoot).ino }
      : lstatSync(value);
    expect(() => validateSensorRecoveryProfile({
      ...options, protectedRoots: [other], lstatSync: sameIdentityLstat
    })).toThrow('isolated');
  });

  test('skips absent protected roots and rejects metadata failures or invalid mapped roots', () => {
    const base = baseConfig(cwd);
    const rendered = recoveryConfig(base, hostRoot);
    const options = helperOptions({ base, rendered });
    const missing = path.join(parent, 'absent-protected-root');
    expect(() => validateSensorRecoveryProfile({ ...options, protectedRoots: [missing] })).not.toThrow();

    const unrelated = path.join(parent, 'unrelated-protected-root');
    fs.mkdirSync(unrelated, { mode: 0o700 });
    expect(() => validateSensorRecoveryProfile({ ...options, protectedRoots: [unrelated] })).not.toThrow();

    const protectedRoot = path.join(parent, 'protected-root');
    fs.mkdirSync(protectedRoot, { mode: 0o700 });
    const failProtectedStat = value => {
      if (path.resolve(value) === protectedRoot) throw new Error('private protected root');
      return lstatSync(value);
    };
    expect(() => validateSensorRecoveryProfile({
      ...options, protectedRoots: [protectedRoot], lstatSync: failProtectedStat
    })).toThrow('mapped application data roots could not be safely inspected');
    expect(() => validateSensorRecoveryProfile({
      ...options,
      protectedRoots: [protectedRoot],
      realpathSync: value => {
        if (path.resolve(value) === protectedRoot) throw new Error('private canonical-path error');
        return fs.realpathSync(value);
      }
    })).toThrow('mapped application data roots could not be safely inspected');
    const notDirectoryStat = value => path.resolve(value) === protectedRoot
      ? { ...fakeHostStat(value), isDirectory: () => false }
      : lstatSync(value);
    expect(() => validateSensorRecoveryProfile({
      ...options, protectedRoots: [protectedRoot], lstatSync: notDirectoryStat
    })).toThrow('mapped application data roots could not be safely inspected');
    const symbolicStat = value => path.resolve(value) === protectedRoot
      ? { ...fakeHostStat(value), isSymbolicLink: () => true }
      : lstatSync(value);
    expect(() => validateSensorRecoveryProfile({
      ...options, protectedRoots: [protectedRoot], lstatSync: symbolicStat
    })).toThrow('mapped application data roots could not be safely inspected');
    const absentRoot = path.join(parent, 'mapped-absent');
    expect(() => validateSensorRecoveryProfile({
      ...options,
      protectedRoots: [absentRoot],
      realpathSync: value => {
        if (path.resolve(value) === absentRoot) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
        return fs.realpathSync(value);
      }
    })).not.toThrow();
    const futureNotes = path.join(unrelated, 'future-notes');
    expect(() => validateSensorRecoveryProfile({ ...options, protectedRoots: [futureNotes] })).not.toThrow();
    const inaccessibleFuture = path.join(parent, 'inaccessible-future-root');
    expect(() => validateSensorRecoveryProfile({
      ...options,
      protectedRoots: [inaccessibleFuture],
      realpathSync: value => {
        if (path.resolve(value) === inaccessibleFuture) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
        return fs.realpathSync(value);
      },
      lstatSync: value => {
        if (path.resolve(value) === inaccessibleFuture) throw Object.assign(new Error('denied'), { code: 'EACCES' });
        return lstatSync(value);
      }
    })).toThrow('mapped application data roots could not be safely inspected');
    expect(() => validateSensorRecoveryProfile({
      ...options,
      protectedRoots: ['/'],
      realpathSync: value => {
        if (path.resolve(value) === '/') throw Object.assign(new Error('missing root'), { code: 'ENOENT' });
        return fs.realpathSync(value);
      },
      lstatSync: value => {
        if (path.resolve(value) === '/') throw Object.assign(new Error('missing root'), { code: 'ENOENT' });
        return lstatSync(value);
      }
    })).toThrow('mapped application data roots could not be safely inspected');

    const alias = path.join(parent, 'outside-protected-alias');
    fs.symlinkSync(hostRoot, alias);
    const futureViaAlias = path.join(alias, 'future-notes');
    expect(() => validateSensorRecoveryProfile({ ...options, protectedRoots: [futureViaAlias] })).toThrow('isolated');
    const brokenAlias = path.join(parent, 'broken-protected-alias');
    fs.symlinkSync(path.join(parent, 'missing-symlink-target'), brokenAlias);
    expect(() => validateSensorRecoveryProfile({
      ...options, protectedRoots: [path.join(brokenAlias, 'future-notes')]
    })).toThrow('mapped application data roots could not be safely inspected');
  });

  test('rejects canonical drift and a host root replaced during preflight', () => {
    const base = baseConfig(cwd);
    const rendered = recoveryConfig(base, hostRoot);
    const options = helperOptions({ base, rendered });
    expect(() => validateSensorRecoveryProfile({
      ...options, realpathSync: value => value === hostRoot ? `${hostRoot}-alias` : fs.realpathSync(value)
    })).toThrow('canonical, non-symlink');
    let calls = 0;
    expect(() => validateSensorRecoveryProfile({
      ...options,
      lstatSync: value => {
        if (path.resolve(value) !== hostRoot) return fs.lstatSync(value);
        calls += 1;
        return fakeHostStat(value, calls > 1 ? { ino: fs.lstatSync(value).ino + 1 } : {});
      }
    })).toThrow('changed during preflight');
    let failures = 0;
    expect(() => validateSensorRecoveryProfile({
      ...options,
      lstatSync: value => {
        if (path.resolve(value) !== hostRoot) return fs.lstatSync(value);
        failures += 1;
        if (failures > 1) throw new Error('synthetic lstat failure');
        return fakeHostStat(value);
      }
    })).toThrow('changed during preflight');
  });

  test('uses default filesystem metadata operations when the caller does not inject them', () => {
    const originalLstat = fs.lstatSync;
    const actual = fs.lstatSync(hostRoot);
    const stat = {
      mode: actual.mode, uid: 10001, gid: 10001, dev: actual.dev, ino: actual.ino,
      isDirectory: () => actual.isDirectory(), isSymbolicLink: () => actual.isSymbolicLink()
    };
    const lstat = jest.spyOn(fs, 'lstatSync').mockImplementation(value =>
      path.resolve(value) === hostRoot ? stat : originalLstat(value));
    const realpath = jest.spyOn(fs, 'realpathSync').mockImplementation(value => value);
    try {
      expect(() => validateSensorRecoveryProfile({
        cwd,
        envContent: internalEnv(hostRoot),
        rawOverlay: REVIEWED_OVERLAY,
        baselineConfig: baseConfig(cwd),
        composeConfig: recoveryConfig(baseConfig(cwd), hostRoot),
        protectedRoots: [],
        parseEnvValue
      })).not.toThrow();
    } finally {
      lstat.mockRestore();
      realpath.mockRestore();
    }
  });
});
