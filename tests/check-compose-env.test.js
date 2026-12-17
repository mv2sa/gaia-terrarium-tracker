'use strict';

const {
  DEFAULT_DEVELOPMENT_IMAGE,
  INTERNAL_IMAGE_RE,
  OFFLINE_IMAGE_RE,
  DEVELOPMENT_IMAGE_RE,
  QUARANTINED_RELEASE_2_1_0_DIGESTS,
  QUARANTINED_RELEASE_2_1_0_ERROR,
  QUARANTINED_INTERNAL_RELEASES,
  isQuarantinedInternalImage,
  imageModeConfig,
  expectedModePolicy,
  parseEnvValue,
  parseArgs,
  run,
  validateComposeFiles,
  validateInternalComposeFiles,
  validateInternalRuntimePolicy,
  validatePiApiUrl,
  validateImagePolicy,
  validateVersionHealthcheck,
  validateResidentProfileHostBase
} = require('../scripts/check-compose-env');
const {
  OLD_IMAGE_REPOSITORY,
  GAIA_IMAGE_REPOSITORY
} = require('../lib/image-repository-policy');

function developmentComposeConfig(overrides = {}) {
  return {
    services: {
      app: {
        image: DEFAULT_DEVELOPMENT_IMAGE,
        pull_policy: 'build',
        build: { target: 'development' },
        user: '0:0',
        environment: { PORT: '3003' },
        healthcheck: {
          test: ['CMD', 'node', '-e', 'const p=process.env.PORT||3003;get(`http://127.0.0.1:${p}/api/version`)']
        },
        ...overrides
      }
    }
  };
}

describe('Compose environment preflight', () => {
  test('parses plain and quoted environment values', () => {
    expect(parseEnvValue('PI_API_URL=http://pi:8080\n', 'PI_API_URL')).toBe('http://pi:8080');
    expect(parseEnvValue('PI_API_URL="http://pi:8080"\n', 'PI_API_URL')).toBe('http://pi:8080');
    expect(parseEnvValue("PI_API_URL='http://pi:8080'\n", 'PI_API_URL')).toBe('http://pi:8080');
    expect(parseEnvValue('export PI_API_URL=http://pi:8080\n', 'PI_API_URL')).toBe('http://pi:8080');
    expect(parseEnvValue('PI_API_URL=\nPI_API_URL=http://pi:8080\n', 'PI_API_URL'))
      .toBe('http://pi:8080');
    expect(parseEnvValue('PORT=3003\n', 'PI_API_URL')).toBe('');
  });

  test('allows intentional sensorless mode', () => {
    expect(() => validatePiApiUrl('', { services: { app: { environment: {} } } })).not.toThrow();
  });

  test('rejects a missing or changed rendered Pi URL without exposing either value', () => {
    expect(() => validatePiApiUrl('http://private-pi:8080', {
      services: { app: { environment: {} } }
    })).toThrow('app container environment omits it');
    expect(() => validatePiApiUrl('http://private-pi:8080', {
      services: { app: { environment: { PI_API_URL: 'http://wrong-pi:8080' } } }
    })).toThrow('differs from the value configured in .env');
  });

  test('normalizes development image defaults from a legacy env file', () => {
    expect(imageModeConfig('PI_API_URL=\n')).toEqual({
      mode: 'development',
      image: DEFAULT_DEVELOPMENT_IMAGE,
      pullPolicy: 'build',
      buildTarget: 'development',
      uid: '0',
      gid: '0'
    });
  });

  test.each([
    [
      'development',
      'TERRARIUM_IMAGE_MODE=development\nTERRARIUM_IMAGE_REF=terrarium-tracker-dev:feature\nTERRARIUM_PULL_POLICY=build\nTERRARIUM_BUILD_TARGET=development\nTERRARIUM_UID=0\nTERRARIUM_GID=0\n',
      developmentComposeConfig({ image: 'terrarium-tracker-dev:feature' })
    ],
    [
      'internal',
      `TERRARIUM_IMAGE_MODE=internal\nTERRARIUM_IMAGE_REF=ghcr.io/mv2sa/terrarium-tracker@sha256:${'a'.repeat(64)}\nTERRARIUM_PULL_POLICY=always\nTERRARIUM_BUILD_TARGET=runtime\nTERRARIUM_UID=10001\nTERRARIUM_GID=10001\n`,
      developmentComposeConfig({
        image: `ghcr.io/mv2sa/terrarium-tracker@sha256:${'a'.repeat(64)}`,
        pull_policy: 'always',
        build: { target: 'runtime' },
        user: '10001:10001'
      })
    ],
    [
      'internal (gaia)',
      `TERRARIUM_IMAGE_MODE=internal\nTERRARIUM_IMAGE_REF=${GAIA_IMAGE_REPOSITORY}@sha256:${'b'.repeat(64)}\nTERRARIUM_PULL_POLICY=always\nTERRARIUM_BUILD_TARGET=runtime\nTERRARIUM_UID=10001\nTERRARIUM_GID=10001\n`,
      developmentComposeConfig({
        image: `${GAIA_IMAGE_REPOSITORY}@sha256:${'b'.repeat(64)}`,
        pull_policy: 'always',
        build: { target: 'runtime' },
        user: '10001:10001'
      })
    ],
    [
      'offline',
      'TERRARIUM_IMAGE_MODE=offline\nTERRARIUM_IMAGE_REF=terrarium-tracker-beta:2.1.0-beta.1-arm64\nTERRARIUM_PULL_POLICY=never\nTERRARIUM_BUILD_TARGET=runtime\nTERRARIUM_UID=10001\nTERRARIUM_GID=10001\n',
      developmentComposeConfig({
        image: 'terrarium-tracker-beta:2.1.0-beta.1-arm64',
        pull_policy: 'never',
        build: { target: 'runtime' },
        user: '10001:10001'
      })
    ]
  ])('accepts fail-closed %s image policy', (mode, envContent, composeConfig) => {
    const expectedMode = mode.startsWith('internal') ? 'internal' : mode;
    expect(validateImagePolicy(envContent, composeConfig)).toBe(expectedMode);
  });

  test('accepts a development container running as the configured non-root host user', () => {
    const env = 'TERRARIUM_IMAGE_MODE=development\nTERRARIUM_UID=1000\nTERRARIUM_GID=1000\n';
    expect(validateImagePolicy(env, developmentComposeConfig({ user: '1000:1000' }))).toBe('development');
  });

  test('rejects a development user that is not a numeric uid:gid', () => {
    const env = 'TERRARIUM_IMAGE_MODE=development\nTERRARIUM_UID=notnumeric\nTERRARIUM_GID=0\n';
    expect(() => validateImagePolicy(env, developmentComposeConfig({ user: 'notnumeric:0' })))
      .toThrow('must be a numeric uid:gid');
  });

  test('rejects a development user whose rendered value disagrees with .env', () => {
    const env = 'TERRARIUM_IMAGE_MODE=development\nTERRARIUM_UID=1000\nTERRARIUM_GID=1000\n';
    expect(() => validateImagePolicy(env, developmentComposeConfig({ user: '0:0' })))
      .toThrow('container user is not allowed');
  });

  test('rejects unknown modes and mutable or mismatched image policy fields', () => {
    expect(() => expectedModePolicy('unknown')).toThrow('must be development, internal, or offline');
    expect(() => validateImagePolicy(
      'TERRARIUM_IMAGE_MODE=internal\nTERRARIUM_IMAGE_REF=ghcr.io/mv2sa/terrarium-tracker:latest\n',
      developmentComposeConfig()
    )).toThrow('immutable allowlist');
    expect(() => validateImagePolicy('', developmentComposeConfig({ image: 'other:tag' })))
      .toThrow('rendered image reference differs');
    expect(() => validateImagePolicy(
      'TERRARIUM_PULL_POLICY=never\n',
      developmentComposeConfig()
    )).toThrow('pull policy');
    expect(() => validateImagePolicy('', developmentComposeConfig({ pull_policy: 'never' })))
      .toThrow('pull policy');
    expect(() => validateImagePolicy(
      'TERRARIUM_BUILD_TARGET=runtime\n',
      developmentComposeConfig()
    )).toThrow('build target');
    expect(() => validateImagePolicy('', developmentComposeConfig({ build: null })))
      .toThrow('build target');
    expect(() => validateImagePolicy(
      'TERRARIUM_UID=10001\n',
      developmentComposeConfig()
    )).toThrow('container user');
    expect(() => validateImagePolicy('', developmentComposeConfig({ user: '' })))
      .toThrow('container user');
  });

  describe('INTERNAL_IMAGE_RE allowlist', () => {
    const validDigest = 'abcdef0123456789'.repeat(4);

    test('accepts valid digest-addressed references for old and gaia repositories', () => {
      expect(INTERNAL_IMAGE_RE.test(`${OLD_IMAGE_REPOSITORY}@sha256:${validDigest}`)).toBe(true);
      expect(INTERNAL_IMAGE_RE.test(`${GAIA_IMAGE_REPOSITORY}@sha256:${validDigest}`)).toBe(true);
    });

    test('rejects uppercase hex in digest', () => {
      const upperDigest = 'ABCDEF0123456789'.repeat(4);
      expect(INTERNAL_IMAGE_RE.test(`${OLD_IMAGE_REPOSITORY}@sha256:${upperDigest}`)).toBe(false);
      expect(INTERNAL_IMAGE_RE.test(`${GAIA_IMAGE_REPOSITORY}@sha256:${upperDigest}`)).toBe(false);
    });

    test('rejects malformed digests with non-hex, short, or long digests', () => {
      expect(INTERNAL_IMAGE_RE.test(`${OLD_IMAGE_REPOSITORY}@sha256:${'a'.repeat(63)}`)).toBe(false);
      expect(INTERNAL_IMAGE_RE.test(`${OLD_IMAGE_REPOSITORY}@sha256:${'a'.repeat(65)}`)).toBe(false);
      expect(INTERNAL_IMAGE_RE.test(`${OLD_IMAGE_REPOSITORY}@sha256:${'g'.repeat(64)}`)).toBe(false);
      expect(INTERNAL_IMAGE_RE.test(`${OLD_IMAGE_REPOSITORY}@sha512:${'a'.repeat(64)}`)).toBe(false);
      expect(INTERNAL_IMAGE_RE.test(`${GAIA_IMAGE_REPOSITORY}@sha256:${'a'.repeat(63)}`)).toBe(false);
      expect(INTERNAL_IMAGE_RE.test(`${GAIA_IMAGE_REPOSITORY}@sha256:${'a'.repeat(65)}`)).toBe(false);
      expect(INTERNAL_IMAGE_RE.test(`${GAIA_IMAGE_REPOSITORY}@sha256:${'z'.repeat(64)}`)).toBe(false);
    });

    test('rejects tags on both repositories', () => {
      expect(INTERNAL_IMAGE_RE.test(`${OLD_IMAGE_REPOSITORY}:latest`)).toBe(false);
      expect(INTERNAL_IMAGE_RE.test(`${OLD_IMAGE_REPOSITORY}:1.0.0`)).toBe(false);
      expect(INTERNAL_IMAGE_RE.test(`${GAIA_IMAGE_REPOSITORY}:latest`)).toBe(false);
      expect(INTERNAL_IMAGE_RE.test(`${GAIA_IMAGE_REPOSITORY}:1.0.0`)).toBe(false);
    });

    test('rejects alternate registries, owners, and repositories', () => {
      expect(INTERNAL_IMAGE_RE.test(OLD_IMAGE_REPOSITORY.replace('ghcr.io', 'docker.io') + `@sha256:${validDigest}`)).toBe(false);
      expect(INTERNAL_IMAGE_RE.test(OLD_IMAGE_REPOSITORY.replace('mv2sa', 'otherowner') + `@sha256:${validDigest}`)).toBe(false);
      expect(INTERNAL_IMAGE_RE.test(`ghcr.io/mv2sa/unrecognized-app@sha256:${validDigest}`)).toBe(false);
      expect(INTERNAL_IMAGE_RE.test(`docker.io/mv2sa/gaia-terrarium-tracker@sha256:${validDigest}`)).toBe(false);
      expect(INTERNAL_IMAGE_RE.test(`ghcr.io/otherowner/gaia-terrarium-tracker@sha256:${validDigest}`)).toBe(false);
    });
  });

  describe('immutable release quarantine', () => {
    const internalEnv = image => `TERRARIUM_IMAGE_MODE=internal\nTERRARIUM_IMAGE_REF=${image}\nTERRARIUM_PULL_POLICY=always\nTERRARIUM_BUILD_TARGET=runtime\nTERRARIUM_UID=10001\nTERRARIUM_GID=10001\n`;
    const internalComposeConfig = image => developmentComposeConfig({
      image,
      pull_policy: 'always',
      build: { target: 'runtime' },
      user: '10001:10001'
    });

    test.each([
      ...['ghcr.io/mv2sa/terrarium-tracker', 'ghcr.io/mv2sa/gaia-terrarium-tracker']
        .flatMap(repository => Object.entries(QUARANTINED_INTERNAL_RELEASES)
          .flatMap(([version, entry]) => entry.digests.map(digest => [repository, version, digest])))
    ])('rejects quarantined %s release %s digest %s', (repository, version, digest) => {
      const image = `${repository}@sha256:${digest}`;
      expect(isQuarantinedInternalImage(image)).toBe(true);
      expect(() => validateImagePolicy(internalEnv(image), internalComposeConfig(image)))
        .toThrow(`release ${version} is quarantined`);
    });

    test('keeps the historical 2.1.0 exact error contract', () => {
      const image = `ghcr.io/mv2sa/terrarium-tracker@sha256:${QUARANTINED_RELEASE_2_1_0_DIGESTS[0]}`;
      expect(() => validateImagePolicy(internalEnv(image), internalComposeConfig(image)))
        .toThrow(QUARANTINED_RELEASE_2_1_0_ERROR);
    });

    test('accepts near-miss and other valid internal digests', () => {
      const nearMiss = `${QUARANTINED_RELEASE_2_1_0_DIGESTS[0].slice(0, -1)}0`;
      for (const repository of ['ghcr.io/mv2sa/terrarium-tracker', 'ghcr.io/mv2sa/gaia-terrarium-tracker']) {
        for (const digest of [nearMiss, 'abcdef0123456789'.repeat(4)]) {
          const image = `${repository}@sha256:${digest}`;
          expect(isQuarantinedInternalImage(image)).toBe(false);
          expect(validateImagePolicy(internalEnv(image), internalComposeConfig(image))).toBe('internal');
        }
      }
    });

    test('does not classify malformed or non-internal references as quarantined', () => {
      expect(isQuarantinedInternalImage('ghcr.io/mv2sa/terrarium-tracker@sha256:short')).toBe(false);
      expect(isQuarantinedInternalImage(
        `ghcr.io/mv2sa/terrarium-tracker:latest@sha256:${QUARANTINED_RELEASE_2_1_0_DIGESTS[0]}`
      )).toBe(false);
      expect(isQuarantinedInternalImage(`terrarium-tracker-beta:2.1.0-arm64@sha256:${QUARANTINED_RELEASE_2_1_0_DIGESTS[0]}`)).toBe(false);
    });
  });

  test('requires the version healthcheck with runtime PORT interpolation intact', () => {
    expect(() => validateVersionHealthcheck(developmentComposeConfig())).not.toThrow();
    expect(() => validateVersionHealthcheck({ services: { app: {} } }))
      .toThrow('must probe /api/version');
    expect(() => validateVersionHealthcheck(developmentComposeConfig({
      healthcheck: { test: ['CMD', 'node', '-e', 'get(`/api/version`)'] }
    }))).toThrow('configured PORT');
  });

  test('renders Compose and accepts a matching configured Pi URL', () => {
    const execFile = jest.fn(() => JSON.stringify({
      ...developmentComposeConfig({
        environment: { PORT: '3003', PI_API_URL: 'http://pi:8080' }
      })
    }));
    const logger = { log: jest.fn() };

    const result = run({
      cwd: '/repo',
      existsSync: () => true,
      readFileSync: () => 'PI_API_URL=http://pi:8080\n',
      execFile,
      logger
    });

    expect(execFile).toHaveBeenCalledWith(
      'docker',
      ['compose', 'config', '--format', 'json'],
      { cwd: '/repo', encoding: 'utf8' }
    );
    expect(logger.log).toHaveBeenCalledWith(
      'Compose sensor preflight passed: PI_API_URL is present and matches .env.'
    );
    expect(logger.log).toHaveBeenCalledWith(
      'Compose image preflight passed: development mode is fail-closed.'
    );
    expect(logger.log).toHaveBeenCalledWith('Compose sensor history profile selected: dormant.');
    expect(result.sensorHistoryProfile).toBe('dormant');
  });

  test('parses explicit compose files and rejects malformed arguments', () => {
    expect(parseArgs(['--compose-file', 'docker-compose.yml', '--compose-file', 'docker-compose.internal.yml']))
      .toEqual(['docker-compose.yml', 'docker-compose.internal.yml']);
    expect(parseArgs([
      '--sensor-history-profile', 'backup', '--compose-file', 'docker-compose.yml'
    ])).toEqual(['docker-compose.yml']);
    expect(Array.isArray(parseArgs(['--sensor-history-profile', 'dormant']))).toBe(true);
    expect(() => parseArgs(['--other'])).toThrow('Usage:');
    expect(() => parseArgs(['--compose-file'])).toThrow('Usage:');
    expect(() => parseArgs(['--compose-file', ''])).toThrow('Usage:');
    expect(() => parseArgs(['--compose-file', '--sensor-history-profile', 'backup'])).toThrow('Usage:');
    expect(() => parseArgs(['--sensor-history-profile'])).toThrow('Usage:');
    expect(() => parseArgs(['--sensor-history-profile', '--compose-file'])).toThrow('Usage:');
    expect(() => parseArgs(['--sensor-history-profile', 'unknown'])).toThrow('Usage:');
    expect(() => parseArgs([
      '--sensor-history-profile', 'backup', '--sensor-history-profile', 'dormant'
    ])).toThrow('Usage:');
  });

  test('validates safe unique compose files inside the checkout', () => {
    const fileStat = { isSymbolicLink: () => false, isFile: () => true };
    const realpathSync = value => value;
    expect(validateComposeFiles({
      cwd: '/repo', composeFiles: ['docker-compose.yml'], lstatSync: () => fileStat, realpathSync
    })).toEqual(['/repo/docker-compose.yml']);
    expect(() => validateComposeFiles({
      cwd: '/repo', composeFiles: ['docker-compose.yml', './docker-compose.yml'],
      lstatSync: () => fileStat, realpathSync
    })).toThrow('duplicates');
    expect(() => validateComposeFiles({
      cwd: '/repo', composeFiles: ['../outside.yml'], lstatSync: () => fileStat, realpathSync
    })).toThrow('inside the canonical checkout');
    expect(() => validateComposeFiles({
      cwd: '/repo', composeFiles: ['docker-compose.yml'],
      lstatSync: () => ({ isSymbolicLink: () => true, isFile: () => true }), realpathSync
    })).toThrow('non-symlink');
  });

  test('requires the exact internal compose set in order', () => {
    expect(() => validateInternalComposeFiles('/repo', 'development', [])).not.toThrow();
    expect(() => validateInternalComposeFiles('/repo', 'development', [], 'backup'))
      .toThrow('restricted to the internal deployment profile');
    expect(() => validateInternalComposeFiles('/repo', 'internal', [
      '/repo/docker-compose.yml', '/repo/docker-compose.internal.yml'
    ])).not.toThrow();
    expect(() => validateInternalComposeFiles('/repo', 'internal', [
      '/repo/docker-compose.internal.yml', '/repo/docker-compose.yml'
    ])).toThrow('requires exactly');
    expect(validateInternalComposeFiles('/repo', 'internal', [
      '/repo/docker-compose.yml', '/repo/docker-compose.internal.yml',
      '/repo/docker-compose.sensor-recovery.yml'
    ], 'backup')).toBe(true);
    expect(() => validateInternalComposeFiles('/repo', 'internal', [
      '/repo/docker-compose.yml', '/repo/docker-compose.internal.yml'
    ], 'backup')).toThrow('backup sensor history profile requires exactly');
    expect(() => validateInternalComposeFiles('/repo', 'internal', [], 'unknown'))
      .toThrow('sensor history profile must be dormant or backup');
  });

  test('validates retained internal mounts, disabled local CLIs, port, MTU, and writable scratch', () => {
    const targets = [
      '/data/notes', '/data/resident-profile-authority', '/data/demo-notes', '/data/timelapse',
      '/app/public/timelapse', '/data/sensor-authority',
      '/data/backup-export-staging', '/data/backup-restore-staging',
      '/data/evergreen-installation-state'
    ];
    const config = developmentComposeConfig({
      environment: { AGY_CLI_PATH: '', COPILOT_CLI_PATH: '', TMPDIR: '/tmp' },
      volumes: targets.map(target => ({ source: `/host${target}`, target })),
      ports: [{ target: 3003, published: '3003' }]
    });
    config.networks = { default: { driver_opts: { 'com.docker.network.driver.mtu': '1280' } } };
    expect(() => validateInternalRuntimePolicy(config)).not.toThrow();
    expect(() => validateInternalRuntimePolicy({ ...config, services: { app: {
      ...config.services.app, environment: { AGY_CLI_PATH: 'agy', COPILOT_CLI_PATH: '' }
    } } })).toThrow('disable personal');
    expect(() => validateInternalRuntimePolicy({ ...config, services: { app: {
      ...config.services.app, volumes: []
    } } })).toThrow('missing required');
    for (const target of targets) {
      expect(() => validateInternalRuntimePolicy({ ...config, services: { app: {
        ...config.services.app, volumes: config.services.app.volumes.filter(volume => volume.target !== target)
      } } })).toThrow('missing required');
    }
    for (const patch of [
      { volumes: [...config.services.app.volumes, { source: '/unused', target: '/data/mind-eye-replay-staging' }] },
      { tmpfs: ['/run/mind-eye-analyzer-workers:uid=10001,gid=10001,mode=0700'] },
      { tmpfs: ['/tmp'] },
      { read_only: true },
      { environment: { ...config.services.app.environment, TMPDIR: '/data/notes' } },
      { environment: { ...config.services.app.environment, TMPDIR: undefined } },
      { ports: [] }
    ]) {
      expect(() => validateInternalRuntimePolicy({ ...config, services: { app: { ...config.services.app, ...patch } } })).toThrow();
    }
    expect(() => validateInternalRuntimePolicy({ ...config, networks: {
      default: { driver_opts: { 'com.docker.network.driver.mtu': '1500' } }
    } })).toThrow('1280 or lower');
  });

  test('reports sensorless mode and rejects deployment without a local env file', () => {
    const logger = { log: jest.fn() };
    run({
      cwd: '/repo',
      existsSync: () => true,
      readFileSync: () => 'PI_API_URL=\n',
      execFile: () => JSON.stringify(developmentComposeConfig()),
      logger
    });
    expect(logger.log).toHaveBeenCalledWith(
      'Compose sensor preflight passed: sensorless mode is intentionally configured.'
    );

    expect(() => run({ cwd: '/worktree', existsSync: () => false }))
      .toThrow('Deploy from the configured canonical checkout');
  });

  describe('configured host port binding', () => {
    const loopbackPort = { target: 3004, published: '3004', host_ip: '127.0.0.1', protocol: 'tcp' };
    const publishAll = { target: 3004, published: '3004', protocol: 'tcp' };
    const runPreflight = ports => run({
      cwd: '/repo',
      existsSync: () => true,
      readFileSync: () => 'TERRARIUM_HOST_BIND=127.0.0.1\nPORT=3004\n',
      execFile: () => JSON.stringify(developmentComposeConfig({ ports, environment: { PORT: '3004' } })),
      logger: { log: jest.fn() }
    });

    test('accepts a single loopback mapping on the configured port', () => {
      expect(() => runPreflight([loopbackPort])).not.toThrow();
    });

    test.each([
      ['missing', []],
      ['all interfaces', [publishAll]],
      ['added all-interface mapping', [loopbackPort, publishAll]],
      ['wrong port', [{ ...loopbackPort, published: '3003' }]],
      ['wrong protocol', [{ ...loopbackPort, protocol: 'udp' }]]
    ])('rejects a %s mapping', (_description, ports) => {
      expect(() => runPreflight(ports)).toThrow('TERRARIUM_HOST_BIND requires exactly one TCP mapping');
    });
  });

  describe('rendered app port safety', () => {
    const message = 'Compose preflight failed: rendered app PORT must be a decimal port from 1 to 65535.';
    const runModel = (environment, ports) => run({
      cwd: '/repo',
      existsSync: () => true,
      readFileSync: () => 'PORT=3003\n',
      execFile: () => JSON.stringify(developmentComposeConfig({ environment, ports })),
      logger: { log: jest.fn() }
    });

    test.each([undefined, null, '', '3003-3003', '3003-3004', '3x', ' 3003', '3003\n', '٣٠٠٣', '0', '65536', 3003])(
      'rejects invalid rendered PORT %p without echoing it', port => {
        try {
          runModel({ PORT: port }, []);
          throw new Error('Expected PORT refusal');
        } catch (error) {
          expect(error.message).toBe(message);
        }
      }
    );

    test.each(['1', '65535', '03003'])('accepts scalar rendered PORT %s without publication', port => {
      expect(() => runModel({ PORT: port }, [])).not.toThrow();
    });

    test('accepts a single custom published port and host address', () => {
      expect(() => runModel({ PORT: '3003' }, [
        { target: 3003, published: '8080', host_ip: '127.0.0.1', protocol: 'tcp' }
      ])).not.toThrow();
    });

    test('rejects extra mappings even when the rendered PORT is valid', () => {
      expect(() => runModel({ PORT: '3003' }, [
        { target: 3003, published: '3003' }, { target: 3003, published: '8080' }
      ])).toThrow('Compose preflight failed: non-internal runtime must not publish multiple app ports.');
    });
  });

  describe('Resident profile host base validation', () => {
    const cwd = '/var/gaia/terrarium-tracker';
    const realpathSync = p => p;
    const lstatSync = () => ({ isSymbolicLink: () => false, isDirectory: () => true });

    test('accepts all-relative host paths with blank host base', () => {
      const envContent = 'NOTES_HOST_DIR=./data/notes\nRESIDENT_PROFILE_AUTHORITY_HOST_DIR=./data/resident-profile-authority\n';
      const composeConfig = developmentComposeConfig();
      expect(() => validateResidentProfileHostBase({ cwd, envContent, composeConfig, realpathSync, lstatSync })).not.toThrow();
    });

    test('fails mixed host paths when RESIDENT_PROFILE_AUTHORITY_HOST_BASE_DIR is absent without leaking paths', () => {
      const envContent = 'NOTES_HOST_DIR=./data/notes\nBACKUP_EXPORT_STAGING_HOST_DIR=/data/backup-export\n';
      const composeConfig = developmentComposeConfig();
      let error;
      try {
        validateResidentProfileHostBase({ cwd, envContent, composeConfig, realpathSync, lstatSync });
      } catch (err) {
        error = err;
      }
      expect(error).toBeDefined();
      expect(error.message).toBe('Compose preflight failed: mixed host data paths require RESIDENT_PROFILE_AUTHORITY_HOST_BASE_DIR.');
      expect(error.message).not.toContain('/var/gaia');
      expect(error.message).not.toContain('/data/backup-export');
    });

    test('fails when RESIDENT_PROFILE_AUTHORITY_HOST_BASE_DIR is relative', () => {
      const envContent = 'NOTES_HOST_DIR=./data/notes\nBACKUP_EXPORT_STAGING_HOST_DIR=/data/backup-export\nRESIDENT_PROFILE_AUTHORITY_HOST_BASE_DIR=./relative\n';
      const composeConfig = developmentComposeConfig();
      expect(() => validateResidentProfileHostBase({ cwd, envContent, composeConfig, realpathSync, lstatSync }))
        .toThrow('Compose preflight failed: RESIDENT_PROFILE_AUTHORITY_HOST_BASE_DIR must be an absolute path.');
    });

    test('fails when RESIDENT_PROFILE_AUTHORITY_HOST_BASE_DIR does not match canonical checkout', () => {
      const envContent = 'NOTES_HOST_DIR=./data/notes\nBACKUP_EXPORT_STAGING_HOST_DIR=/data/backup-export\nRESIDENT_PROFILE_AUTHORITY_HOST_BASE_DIR=/other/path\n';
      const composeConfig = developmentComposeConfig({ environment: { RESIDENT_PROFILE_AUTHORITY_HOST_BASE_DIR: '/other/path' } });
      expect(() => validateResidentProfileHostBase({ cwd, envContent, composeConfig, realpathSync, lstatSync }))
        .toThrow('Compose preflight failed: RESIDENT_PROFILE_AUTHORITY_HOST_BASE_DIR must match the canonical checkout directory.');
    });

    test('fails when rendered app container environment differs from .env', () => {
      const envContent = `NOTES_HOST_DIR=./data/notes\nBACKUP_EXPORT_STAGING_HOST_DIR=/data/backup-export\nRESIDENT_PROFILE_AUTHORITY_HOST_BASE_DIR=${cwd}\n`;
      const composeConfig = developmentComposeConfig({ environment: { RESIDENT_PROFILE_AUTHORITY_HOST_BASE_DIR: '/mismatched/path' } });
      expect(() => validateResidentProfileHostBase({ cwd, envContent, composeConfig, realpathSync, lstatSync }))
        .toThrow('Compose preflight failed: rendered app container RESIDENT_PROFILE_AUTHORITY_HOST_BASE_DIR differs from .env.');
    });

    test('accepts matching canonical RESIDENT_PROFILE_AUTHORITY_HOST_BASE_DIR with mixed host paths', () => {
      const envContent = `NOTES_HOST_DIR=./data/notes\nBACKUP_EXPORT_STAGING_HOST_DIR=/data/backup-export\nRESIDENT_PROFILE_AUTHORITY_HOST_BASE_DIR=${cwd}\n`;
      const composeConfig = developmentComposeConfig({ environment: { RESIDENT_PROFILE_AUTHORITY_HOST_BASE_DIR: cwd } });
      expect(() => validateResidentProfileHostBase({ cwd, envContent, composeConfig, realpathSync, lstatSync })).not.toThrow();
    });
  });

  describe('Strict private backup bind mounts (POSIX ACL and schedule state migration)', () => {
    const fs = require('node:fs');
    const os = require('node:os');
    const path = require('node:path');
    const { spawnSync } = require('node:child_process');
    const { validateRetentionAuditMount, validateScheduleStateMount } = require('../scripts/check-compose-env');

    test('preserves existing BACKUP_SCHEDULE_STATE_DIR from .env in base and internal Compose overlays and refuses unmigrated switch', () => {
      const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'compose-sched-migrate-'));
      try {
        for (const name of ['docker-compose.yml', 'docker-compose.internal.yml']) {
          fs.copyFileSync(path.resolve(__dirname, '..', name), path.join(scratch, name));
        }
        fs.mkdirSync(path.join(scratch, 'docker-config'));
        fs.writeFileSync(path.join(scratch, '.env'), 'PORT=3197\nBACKUP_SCHEDULE_STATE_DIR=/legacy/sched-state\n');
        const render = files => {
          const res = spawnSync('/usr/bin/docker', [
            'compose', '--project-name', 'sched-migrate', '--project-directory', scratch,
            '--env-file', path.join(scratch, '.env'),
            ...files.flatMap(f => ['-f', path.join(scratch, f)]),
            'config', '--format', 'json'
          ], {
            encoding: 'utf8',
            timeout: 10000,
            maxBuffer: 1024 * 1024,
            env: {
              PATH: '/usr/bin:/bin', LC_ALL: 'C', HOME: scratch,
              DOCKER_CONFIG: path.join(scratch, 'docker-config'),
              DOCKER_HOST: 'unix:///dev/null/no-docker.sock'
            }
          });
          expect(res.status).toBe(0);
          return JSON.parse(res.stdout);
        };
        const baseCfg = render(['docker-compose.yml']);
        const internalCfg = render(['docker-compose.yml', 'docker-compose.internal.yml']);
        expect(baseCfg.services.app.environment.BACKUP_SCHEDULE_STATE_DIR).toBe('/legacy/sched-state');
        expect(internalCfg.services.app.environment.BACKUP_SCHEDULE_STATE_DIR).toBe('/legacy/sched-state');

        const schedHost = path.join(scratch, 'data', 'backup-scheduler-state');
        fs.mkdirSync(schedHost, { recursive: true, mode: 0o700 });
        fs.chmodSync(schedHost, 0o700);
        expect(() => validateScheduleStateMount({
          cwd: scratch,
          envContent: `BACKUP_SCHEDULE_STATE_HOST_DIR=${schedHost}\nBACKUP_SCHEDULE_STATE_DIR=/legacy/sched-state\n`,
          composeConfig: developmentComposeConfig({
            user: `${process.getuid()}:${process.getgid()}`,
            environment: { BACKUP_SCHEDULE_STATE_DIR: '/legacy/sched-state' },
            volumes: [{ type: 'bind', source: schedHost, target: '/data/backup-scheduler-state', bind: { create_host_path: false } }]
          })
        })).toThrow(/migrate or explicitly reconcile/);

        expect(() => validateScheduleStateMount({
          cwd: scratch,
          envContent: `BACKUP_SCHEDULE_ENABLED=0\nNOTES_DIR=/srv/gaia/notes\nBACKUP_SCHEDULE_STATE_HOST_DIR=${schedHost}\n`,
          composeConfig: developmentComposeConfig({
            user: `${process.getuid()}:${process.getgid()}`,
            environment: { NOTES_DIR: '/srv/gaia/notes', BACKUP_SCHEDULE_STATE_DIR: '/data/backup-scheduler-state' },
            volumes: [{ type: 'bind', source: schedHost, target: '/data/backup-scheduler-state', bind: { create_host_path: false } }]
          })
        })).toThrow(/BACKUP_SCHEDULE_STATE_MIGRATION_ACKNOWLEDGED=1/);

        // Existing installation with default NOTES_DIR=/data/notes and scheduling disabled MUST acknowledge or migrate!
        const notesHost = path.join(scratch, 'data', 'notes');
        fs.mkdirSync(notesHost, { recursive: true, mode: 0o700 });
        fs.writeFileSync(path.join(notesHost, 'terrariums.json'), '{"terrariums":[]}', { mode: 0o600 });
        const existingCfg = developmentComposeConfig({
          user: `${process.getuid()}:${process.getgid()}`,
          environment: { NOTES_DIR: '/data/notes', BACKUP_SCHEDULE_STATE_DIR: '/data/backup-scheduler-state' },
          volumes: [
            { type: 'bind', source: notesHost, target: '/data/notes' },
            { type: 'bind', source: schedHost, target: '/data/backup-scheduler-state', bind: { create_host_path: false } }
          ]
        });
        expect(() => validateScheduleStateMount({
          cwd: scratch,
          envContent: `BACKUP_SCHEDULE_ENABLED=0\nNOTES_HOST_DIR=${notesHost}\nBACKUP_SCHEDULE_STATE_HOST_DIR=${schedHost}\n`,
          composeConfig: existingCfg
        })).toThrow(/BACKUP_SCHEDULE_STATE_MIGRATION_ACKNOWLEDGED=1/);
        // Explicit migration acknowledgment permits intentionally empty bind on existing install!
        expect(validateScheduleStateMount({
          cwd: scratch,
          envContent: `BACKUP_SCHEDULE_ENABLED=0\nNOTES_HOST_DIR=${notesHost}\nBACKUP_SCHEDULE_STATE_HOST_DIR=${schedHost}\nBACKUP_SCHEDULE_STATE_MIGRATION_ACKNOWLEDGED=1\n`,
          composeConfig: existingCfg
        })).toBe(true);
        // Arbitrary stray file or unvalidated JSON in BACKUP_SCHEDULE_STATE_HOST_DIR does NOT bypass migration check!
        fs.writeFileSync(path.join(schedHost, 'lost+found'), '', { mode: 0o600 });
        fs.writeFileSync(path.join(schedHost, '.backup-schedule-journal.json'), '{}', { mode: 0o600 });
        expect(() => validateScheduleStateMount({
          cwd: scratch,
          envContent: `BACKUP_SCHEDULE_ENABLED=0\nNOTES_HOST_DIR=${notesHost}\nBACKUP_SCHEDULE_STATE_HOST_DIR=${schedHost}\n`,
          composeConfig: existingCfg
        })).toThrow(/BACKUP_SCHEDULE_STATE_MIGRATION_ACKNOWLEDGED=1/);
        fs.unlinkSync(path.join(schedHost, 'lost+found'));
        fs.unlinkSync(path.join(schedHost, '.backup-schedule-journal.json'));

        // Validated root-bound .backup-schedule-journal.json satisfies preflight without acknowledgment!
        const { createBackupScheduleJournal } = require('../lib/backup-schedule-journal');
        const sj = createBackupScheduleJournal({ stateDir: schedHost });
        sj.load();
        sj.setRestoreFenced(false);
        expect(validateScheduleStateMount({
          cwd: scratch,
          envContent: `BACKUP_SCHEDULE_ENABLED=0\nNOTES_HOST_DIR=${notesHost}\nBACKUP_SCHEDULE_STATE_HOST_DIR=${schedHost}\n`,
          composeConfig: existingCfg
        })).toBe(true);
      } finally {
        fs.rmSync(scratch, { recursive: true, force: true });
      }
    });

    test('preserves fresh-install provenance across preflight -> initialize-source-install-marker -> preflight', () => {
      const { BINDS, run: initFreshMarker } = require('../scripts/initialize-source-install-marker');
      const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'compose-fresh-seq-'));
      try {
        const uid = process.getuid();
        const gid = process.getgid();
        fs.mkdirSync(path.join(scratch, 'data'), { mode: 0o700 });
        fs.chmodSync(path.join(scratch, 'data'), 0o700);
        for (const [name] of BINDS) {
          const p = path.join(scratch, 'data', name);
          fs.mkdirSync(p, { mode: 0o700 });
          fs.chmodSync(p, 0o700);
        }
        const envContent = `TERRARIUM_UID=${uid}\nTERRARIUM_GID=${gid}\n`;
        fs.writeFileSync(path.join(scratch, '.env'), envContent);
        fs.writeFileSync(path.join(scratch, 'docker-compose.yml'), '');
        const freshCfg = developmentComposeConfig({
          user: `${uid}:${gid}`,
          build: { context: scratch, target: 'development' },
          environment: {
            PORT: '3003',
            NOTES_DIR: '/data/notes',
            RESIDENT_PROFILE_AUTHORITY_DIR: '/data/resident-profile-authority',
            DEMO_NOTES_DIR: '/data/demo-notes',
            TIMELAPSE_DIR: '/data/timelapse',
            PUBLIC_DIR: '/app/public',
            SENSOR_AUTHORITY_DIR: '/data/sensor-authority',
            EVERGREEN_INSTALLATION_STATE_DIR: '/data/evergreen-installation-state',
            BACKUP_RETENTION_AUDIT_DIR: '/data/backup-retention-audit',
            BACKUP_SCHEDULE_STATE_DIR: '/data/backup-scheduler-state',
            MEDIA_QUALITY_CACHE_DIR: '/data/media-quality-cache'
          },
          volumes: BINDS.map(([name, target]) => ({
            type: 'bind', source: path.join(scratch, 'data', name), target, bind: { create_host_path: false }
          }))
        });
        // 1. First preflight on fresh empty dirs passes
        expect(validateScheduleStateMount({ cwd: scratch, envContent, composeConfig: freshCfg })).toBe(true);
        // 2. Fresh-install marker initializer runs and publishes both markers
        const marker = initFreshMarker({
          argv: ['--apply'], cwd: scratch, environment: {}, execFile: () => JSON.stringify(freshCfg)
        });
        expect(marker.initialized_from).toBe('fresh_source_install');
        // 3. Second preflight (deploy:app) passes without BACKUP_SCHEDULE_STATE_MIGRATION_ACKNOWLEDGED
        expect(validateScheduleStateMount({ cwd: scratch, envContent, composeConfig: freshCfg })).toBe(true);
        // 4. Subsequent preflight after app creates notes data still passes
        fs.writeFileSync(path.join(scratch, 'data', 'notes', 'terrariums.json'), '{"terrariums":[]}', { mode: 0o600 });
        expect(validateScheduleStateMount({ cwd: scratch, envContent, composeConfig: freshCfg })).toBe(true);
      } finally {
        fs.rmSync(scratch, { recursive: true, force: true });
      }
    });

    test('loads check-compose-env and initialize-source-install-marker without node_modules on the host', () => {
      const repoRoot = path.resolve(__dirname, '..');
      const probeScript = [
        'const Module = require("node:module");',
        'const orig = Module._resolveFilename;',
        'Module._resolveFilename = function(req, parent, isMain, opts) {',
        '  const resolved = orig.call(this, req, parent, isMain, opts);',
        '  if (resolved.includes("node_modules")) throw new Error("FORBIDDEN_NODE_MODULES:" + req);',
        '  return resolved;',
        '};',
        'require("./scripts/check-compose-env");',
        'require("./scripts/initialize-source-install-marker");',
        'console.log("ZERO_NODE_MODULES_OK");'
      ].join('\n');
      const res = spawnSync(process.execPath, ['-e', probeScript], {
        cwd: repoRoot, encoding: 'utf8', env: { PATH: process.env.PATH, LC_ALL: 'C' }
      });
      expect(res.status).toBe(0);
      expect(res.stdout).toContain('ZERO_NODE_MODULES_OK');
    });

    test('honors acknowledgment without unprivileged directory read and validates 10001-owned scheduler journal via runtime-identity helper', () => {
      const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'compose-nonroot-10001-'));
      try {
        const schedHost = path.join(scratch, 'data', 'backup-scheduler-state');
        const notesHost = path.join(scratch, 'data', 'notes');
        fs.mkdirSync(schedHost, { recursive: true, mode: 0o700 });
        fs.mkdirSync(notesHost, { recursive: true, mode: 0o700 });
        const realSchedSt = fs.lstatSync(schedHost);
        const fakeRuntimeStat = {
          isDirectory: () => true, isSymbolicLink: () => false,
          mode: 0o40700, uid: 10001, gid: 10001, dev: realSchedSt.dev, ino: realSchedSt.ino
        };
        const runtimeCfg = developmentComposeConfig({
          user: '10001:10001',
          environment: { NOTES_DIR: '/data/notes', BACKUP_SCHEDULE_STATE_DIR: '/data/backup-scheduler-state' },
          volumes: [
            { type: 'bind', source: notesHost, target: '/data/notes' },
            { type: 'bind', source: schedHost, target: '/data/backup-scheduler-state', bind: { create_host_path: false } }
          ]
        });
        const eaccesReaddir = () => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); };
        const fakeLstat = p => {
          if (p === schedHost) return fakeRuntimeStat;
          if (p.startsWith(`${schedHost}${path.sep}`)) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
          return fs.lstatSync(p);
        };
        // 1. With BACKUP_SCHEDULE_STATE_MIGRATION_ACKNOWLEDGED=1, succeeds WITHOUT reading 10001-owned dir!
        expect(validateScheduleStateMount({
          cwd: scratch,
          envContent: `NOTES_HOST_DIR=${notesHost}\nBACKUP_SCHEDULE_STATE_HOST_DIR=${schedHost}\nBACKUP_SCHEDULE_STATE_MIGRATION_ACKNOWLEDGED=1\n`,
          composeConfig: runtimeCfg,
          lstatSync: fakeLstat,
          readdirSync: eaccesReaddir,
          checkPosixAcls: () => {}
        })).toBe(true);

        // 2. Without acknowledgment, constrained runtime-identity helper validates root-bound journal bytes!
        const { validateState, JOURNAL_VERSION } = require('../lib/backup-schedule-journal-schema');
        const validJournalBytes = Buffer.from(`${JSON.stringify(validateState({
          version: JOURNAL_VERSION,
          rootIdentity: { dev: realSchedSt.dev, ino: realSchedSt.ino, uid: 10001, mode: 0o700 },
          latestVerifiedCycle: null, activeCycle: null, retryState: null,
          reconciliationLatched: null, restoreFenced: false, runs: []
        }, 10001))}\n`, 'utf8');
        let helperCalled = 0;
        expect(validateScheduleStateMount({
          cwd: scratch,
          envContent: `NOTES_HOST_DIR=${notesHost}\nBACKUP_SCHEDULE_STATE_HOST_DIR=${schedHost}\n`,
          composeConfig: runtimeCfg,
          lstatSync: fakeLstat,
          readdirSync: eaccesReaddir,
          checkPosixAcls: () => {},
          inspectRuntimeLineage: () => { helperCalled++; return validJournalBytes; }
        })).toBe(true);
        expect(helperCalled).toBe(1);

        // 3. When runtime-identity helper returns null or invalid bytes, fails closed requiring acknowledgment!
        expect(() => validateScheduleStateMount({
          cwd: scratch,
          envContent: `NOTES_HOST_DIR=${notesHost}\nBACKUP_SCHEDULE_STATE_HOST_DIR=${schedHost}\n`,
          composeConfig: runtimeCfg,
          lstatSync: fakeLstat,
          readdirSync: eaccesReaddir,
          checkPosixAcls: () => {},
          inspectRuntimeLineage: () => null
        })).toThrow(/BACKUP_SCHEDULE_STATE_MIGRATION_ACKNOWLEDGED=1/);
      } finally {
        fs.rmSync(scratch, { recursive: true, force: true });
      }
    });

    test('rejects 0700 audit and scheduler host directories with POSIX access or default ACLs or inspection errors', () => {
      const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'compose-acl-check-'));
      try {
        const auditHost = path.join(scratch, 'audit');
        const schedHost = path.join(scratch, 'sched');
        fs.mkdirSync(auditHost, { mode: 0o700 });
        fs.chmodSync(auditHost, 0o700);
        fs.mkdirSync(schedHost, { mode: 0o700 });
        fs.chmodSync(schedHost, 0o700);
        const mkCfg = (dirKey, target, src) => developmentComposeConfig({
          user: `${process.getuid()}:${process.getgid()}`,
          environment: { [dirKey]: target },
          volumes: [{ type: 'bind', source: src, target, bind: { create_host_path: false } }]
        });
        expect(validateRetentionAuditMount({
          cwd: scratch, envContent: `BACKUP_RETENTION_AUDIT_HOST_DIR=${auditHost}\n`,
          composeConfig: mkCfg('BACKUP_RETENTION_AUDIT_DIR', '/data/backup-retention-audit', auditHost)
        })).toBe(true);
        expect(validateScheduleStateMount({
          cwd: scratch, envContent: `BACKUP_SCHEDULE_STATE_HOST_DIR=${schedHost}\n`,
          composeConfig: mkCfg('BACKUP_SCHEDULE_STATE_DIR', '/data/backup-scheduler-state', schedHost)
        })).toBe(true);

        // Set a real POSIX default ACL on 0700 auditHost and a masked extended access ACL on 0700 schedHost
        const aclScript = [
          'import os, struct, sys',
          'def acl(entries):',
          '    return struct.pack("<I", 2) + b"".join(struct.pack("<HHI", t, p, i) for t, p, i in entries)',
          'u = os.getuid()',
          'os.setxattr(sys.argv[1], "system.posix_acl_default", acl([(1,7,0xffffffff),(4,0,0xffffffff),(32,0,0xffffffff)]), follow_symlinks=False)',
          'os.setxattr(sys.argv[2], "system.posix_acl_access", acl([(1,7,0xffffffff),(2,7,u),(4,0,0xffffffff),(16,0,0xffffffff),(32,0,0xffffffff)]), follow_symlinks=False)'
        ].join('\n');
        const setRes = spawnSync('/usr/bin/python3', ['-I', '-S', '-B', '-c', aclScript, auditHost, schedHost], {
          encoding: 'utf8', env: { LC_ALL: 'C' }
        });
        expect(setRes.status).toBe(0);
        // Both dirs remain mode 0700, yet ACL inspection fails closed!
        expect(fs.lstatSync(auditHost).mode & 0o7777).toBe(0o700);
        expect(fs.lstatSync(schedHost).mode & 0o7777).toBe(0o700);
        expect(() => validateRetentionAuditMount({
          cwd: scratch, envContent: `BACKUP_RETENTION_AUDIT_HOST_DIR=${auditHost}\n`,
          composeConfig: mkCfg('BACKUP_RETENTION_AUDIT_DIR', '/data/backup-retention-audit', auditHost)
        })).toThrow(/POSIX access or default ACLs/);
        expect(() => validateScheduleStateMount({
          cwd: scratch, envContent: `BACKUP_SCHEDULE_STATE_HOST_DIR=${schedHost}\n`,
          composeConfig: mkCfg('BACKUP_SCHEDULE_STATE_DIR', '/data/backup-scheduler-state', schedHost)
        })).toThrow(/POSIX access or default ACLs/);

        // Inspection failure (non-ENODATA / error) also fails closed!
        const cleanHost = path.join(scratch, 'clean');
        fs.mkdirSync(cleanHost, { mode: 0o700 });
        fs.chmodSync(cleanHost, 0o700);
        expect(() => validateRetentionAuditMount({
          cwd: scratch, envContent: `BACKUP_RETENTION_AUDIT_HOST_DIR=${cleanHost}\n`,
          composeConfig: mkCfg('BACKUP_RETENTION_AUDIT_DIR', '/data/backup-retention-audit', cleanHost),
          checkPosixAcls: () => { throw new Error('EOPNOTSUPP'); }
        })).toThrow(/POSIX access or default ACLs/);

        // Missing host /usr/bin/python3 reports a distinct actionable error!
        const { assertNoPosixAcls, inspectRuntimeScheduleLineage } = require('../scripts/check-compose-env');
        expect(() => validateRetentionAuditMount({
          cwd: scratch, envContent: `BACKUP_RETENTION_AUDIT_HOST_DIR=${cleanHost}\n`,
          composeConfig: mkCfg('BACKUP_RETENTION_AUDIT_DIR', '/data/backup-retention-audit', cleanHost),
          checkPosixAcls: args => assertNoPosixAcls({
            ...args,
            execFile: () => { throw Object.assign(new Error('spawn /usr/bin/python3 ENOENT'), { code: 'ENOENT' }); }
          })
        })).toThrow(/\/usr\/bin\/python3 is missing on the host/);

        // Rejects comma/newline characters in bind mount host paths and explicit runtime inspector!
        const commaHost = path.join(scratch, 'audit,injected');
        fs.mkdirSync(commaHost, { mode: 0o700 });
        expect(() => validateRetentionAuditMount({
          cwd: scratch, envContent: `BACKUP_RETENTION_AUDIT_HOST_DIR=${commaHost}\n`,
          composeConfig: mkCfg('BACKUP_RETENTION_AUDIT_DIR', '/data/backup-retention-audit', commaHost)
        })).toThrow(/characters disallowed in Docker bind mount specifications/);
        let dockerCalled = 0;
        expect(inspectRuntimeScheduleLineage({
          source: commaHost, uid: 10001, gid: 10001, image: 'img:1',
          execFile: () => { dockerCalled++; return Buffer.from('{}'); }
        })).toBeNull();
        expect(dockerCalled).toBe(0);

        // Backup-enabled profiles reject legacy omission of retention audit and schedule state mounts!
        expect(() => validateRetentionAuditMount({
          cwd: scratch, envContent: 'BACKUP_DESTINATIONS_ENABLED=1\n',
          composeConfig: developmentComposeConfig({ user: `${process.getuid()}:${process.getgid()}`, environment: {}, volumes: [] })
        })).toThrow(/mount is required for this backup-enabled configuration/);
        expect(() => validateScheduleStateMount({
          cwd: scratch, envContent: 'BACKUP_SCHEDULE_ENABLED=1\n',
          composeConfig: developmentComposeConfig({ user: `${process.getuid()}:${process.getgid()}`, environment: {}, volumes: [] })
        })).toThrow(/mount is required for this backup-enabled configuration/);

        // Default run() path automatically wires inspectRuntimeScheduleLineage via execFile on EACCES!
        const defRoot = path.join(scratch, 'def-run');
        const defNotes = path.join(defRoot, 'notes');
        const defSched = path.join(defRoot, 'sched');
        fs.mkdirSync(defNotes, { recursive: true, mode: 0o700 });
        fs.mkdirSync(defSched, { mode: 0o700 });
        fs.writeFileSync(path.join(defNotes, 'existing.txt'), 'data', { mode: 0o600 });
        const realDefSchedSt = fs.lstatSync(defSched);
        const { validateState: valSchedState, JOURNAL_VERSION: schedJVer } = require('../lib/backup-schedule-journal-schema');
        const validDefBytes = Buffer.from(`${JSON.stringify(valSchedState({
          version: schedJVer,
          rootIdentity: { dev: realDefSchedSt.dev, ino: realDefSchedSt.ino, uid: 10001, mode: 0o700 },
          latestVerifiedCycle: null, activeCycle: null, retryState: null,
          reconciliationLatched: null, restoreFenced: false, runs: []
        }, 10001))}\n`, 'utf8');
        const defEnv = [
          'TERRARIUM_IMAGE_MODE=development',
          `TERRARIUM_IMAGE_REF=${DEFAULT_DEVELOPMENT_IMAGE}`,
          'TERRARIUM_PULL_POLICY=build',
          'TERRARIUM_BUILD_TARGET=development',
          'TERRARIUM_UID=10001',
          'TERRARIUM_GID=10001',
          'NOTES_HOST_DIR=./notes',
          'BACKUP_SCHEDULE_STATE_HOST_DIR=./sched'
        ].join('\n');
        fs.writeFileSync(path.join(defRoot, '.env'), `${defEnv}\n`, { mode: 0o600 });
        const defRendered = JSON.stringify(developmentComposeConfig({
          user: '10001:10001',
          environment: { PORT: '3003', NOTES_DIR: '/data/notes', BACKUP_SCHEDULE_STATE_DIR: '/data/backup-scheduler-state' },
          volumes: [
            { type: 'bind', source: defNotes, target: '/data/notes', bind: { create_host_path: false } },
            { type: 'bind', source: defSched, target: '/data/backup-scheduler-state', bind: { create_host_path: false } }
          ]
        }));
        const dockerCalls = [];
        const defResult = run({
          cwd: defRoot,
          dockerContext: 'prod-ctx',
          lstatSync: p => {
            if (p.startsWith(`${defSched}${path.sep}`)) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
            const st = fs.lstatSync(p);
            if (p === defSched) return Object.assign(Object.create(st), { uid: 10001, gid: 10001 });
            return st;
          },
          checkPosixAcls: () => {},
          execFile: (cmd, args) => {
            dockerCalls.push({ cmd, args });
            if (args.includes('config')) return defRendered;
            if (args.includes('run')) return validDefBytes;
            throw new Error(`unexpected ${args.join(' ')}`);
          },
          logger: { log() {} }
        });
        expect(defResult.imageMode).toBe('development');
        const lineageCall = dockerCalls.find(c => c.args.includes('run'));
        expect(lineageCall).toBeDefined();
        expect(lineageCall.args.slice(0, 3)).toEqual(['--context', 'prod-ctx', 'run']);
        expect(lineageCall.args).toContain(`type=bind,src=${defSched},dst=/state,readonly`);
      } finally {
        fs.rmSync(scratch, { recursive: true, force: true });
      }
    });
  });
});
