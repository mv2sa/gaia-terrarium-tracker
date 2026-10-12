'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const root = path.resolve(__dirname, '..');
const isolatedTempRoot = path.join(root, '.release-dockerfile-test-');

function read(relativePath) {
  return fs.readFileSync(path.join(root, relativePath), 'utf8');
}

describe('A2-12.1 release container contract', () => {
  test('pins the reviewed multiarch Node base and uses deterministic production dependencies', () => {
    const dockerfile = read('Dockerfile');

    expect(dockerfile).toContain(
      'ARG NODE_IMAGE=node:22-bookworm-slim@sha256:6c74791e557ce11fc957704f6d4fe134a7bc8d6f5ca4403205b2966bd488f6b3'
    );
    expect(dockerfile).toContain('FROM ${NODE_IMAGE} AS deps');
    expect(dockerfile).toContain('COPY .husky/install.mjs ./.husky/install.mjs');
    expect(dockerfile).toContain('RUN HUSKY=0 npm ci --omit=dev');
    expect(dockerfile).not.toMatch(/\bnpm install\b/);
    expect(dockerfile).not.toContain('--ignore-scripts');
  });

  test('uses reviewed dated Debian snapshots for reproducible runtime packages', () => {
    const dockerfile = read('Dockerfile');
    const snapshotTimestamp = '20260714T000000Z';

    expect(dockerfile).toContain('rm -f /etc/apt/sources.list.d/debian.sources');
    expect(dockerfile).toContain('Acquire::Check-Valid-Until "false";');
    expect(dockerfile).toContain(
      `http://snapshot.debian.org/archive/debian/${snapshotTimestamp} bookworm main`
    );
    expect(dockerfile).toContain(
      `http://snapshot.debian.org/archive/debian-security/${snapshotTimestamp} bookworm-security main`
    );
    expect(dockerfile).toContain('deb [check-valid-until=no]');
    expect(dockerfile).not.toMatch(/https?:\/\/(?:deb|security)\.debian\.org/);
  });

  test('keeps source Compose compatible while the final release target is fixed non-root', () => {
    const dockerfile = read('Dockerfile');
    const compose = read('docker-compose.yml');

    expect(dockerfile).toContain('mkdir -p /data/backup-export-staging /data/backup-restore-staging');
    expect(dockerfile).toContain(
      'chown terrarium:terrarium /data/backup-export-staging /data/backup-restore-staging'
    );
    expect(dockerfile).toContain('chmod 0700 /data/backup-export-staging /data/backup-restore-staging');
    expect(dockerfile.indexOf('FROM runtime-base AS development')).toBeLessThan(
      dockerfile.indexOf('FROM runtime-base AS runtime')
    );
    expect(dockerfile).toMatch(/FROM runtime-base AS runtime\s+USER 10001:10001\s+CMD \["node", "server\.js"\]\s*$/);
    expect(compose).toContain('target: ${TERRARIUM_BUILD_TARGET:-development}');
    expect(compose).toContain('com.docker.network.driver.mtu: "1280"');
    expect(compose).toContain('SENSOR_AUTHORITY_DIR: ${SENSOR_AUTHORITY_DIR:-/data/sensor-authority}');
    expect(compose).toContain('${SENSOR_AUTHORITY_HOST_DIR:-./data/sensor-authority}:${SENSOR_AUTHORITY_DIR:-/data/sensor-authority}');
    expect(compose).toContain('SENSOR_AUTHORITY_HOST_BASE_DIR: ${SENSOR_AUTHORITY_HOST_BASE_DIR:-}');
    expect(compose).not.toContain('SENSOR_AUTHORITY_HOST_BASE_DIR:-${PWD');
    // Must stay optional: compose supplies relative host defaults, so requiring it would fail at
    // parse time for every existing deployment, including ones with the authority feature off.
    expect(compose).not.toContain('SENSOR_AUTHORITY_HOST_BASE_DIR:?');
  });

  test('bakes release metadata and defers the healthcheck', () => {
    const dockerfile = read('Dockerfile');

    expect(dockerfile).toContain('ARG APP_DATA_FORMAT_VERSION=2');
    expect(dockerfile).toContain('org.opencontainers.image.revision="${IMAGE_REVISION}"');
    expect(dockerfile).toContain('org.opencontainers.image.version="${IMAGE_VERSION}"');
    expect(dockerfile).not.toContain('HEALTHCHECK');
  });

  test('excludes signing material and release/test staging from the image context', () => {
    const ignored = read('.dockerignore').split(/\r?\n/);

    expect(ignored).toEqual(expect.arrayContaining([
      'cosign.key*',
      '*.sig',
      'release',
      'dist/release',
      '.local-ci-tmp',
      'coverage',
      'playwright-report',
      'test-results'
    ]));
  });

  test.each([
    ['HUSKY=0', { HUSKY: '0', NODE_ENV: '', CI: '' }],
    ['production', { HUSKY: '', NODE_ENV: 'production', CI: '' }],
    ['CI', { HUSKY: '', NODE_ENV: '', CI: '1' }]
  ])('prepare shim exits before importing absent Husky under %s', (_label, overrides) => {
    const tempRoot = fs.mkdtempSync(isolatedTempRoot);
    const shimPath = path.join(tempRoot, 'install.mjs');
    fs.copyFileSync(path.join(root, '.husky', 'install.mjs'), shimPath);
    try {
      const result = spawnSync(process.execPath, [shimPath], {
        encoding: 'utf8',
        env: { ...process.env, ...overrides }
      });
      expect(result.status).toBe(0);
      expect(result.stderr).toBe('');
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  test('prepare shim fails normally when Husky is missing from a development install', () => {
    const tempRoot = fs.mkdtempSync(isolatedTempRoot);
    const shimPath = path.join(tempRoot, 'install.mjs');
    const loaderPath = path.join(tempRoot, 'missing-husky-loader.mjs');
    fs.copyFileSync(path.join(root, '.husky', 'install.mjs'), shimPath);
    fs.writeFileSync(loaderPath, [
      'export async function resolve(specifier, context, nextResolve) {',
      "  if (specifier === 'husky') {",
      "    throw new Error(`Cannot find package 'husky' imported from ${context.parentURL}`);",
      '  }',
      '  return nextResolve(specifier, context);',
      '}'
    ].join('\n'));
    try {
      const result = spawnSync(process.execPath, ['--experimental-loader', loaderPath, shimPath], {
        encoding: 'utf8',
        env: { ...process.env, HUSKY: '', NODE_ENV: '', CI: '' }
      });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('Cannot find package');
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
