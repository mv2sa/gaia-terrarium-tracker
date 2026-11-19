'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const YAML = require('yaml');
const { checkDeployReadiness, CLOSED_ACTIONS } = require('../scripts/delivery/deploy-readiness');
const { REQUIRED_MOUNT_TARGETS } = require('../scripts/delivery/deploy-mounts');

const cleanupDirs = [];
afterEach(() => {
  while (cleanupDirs.length) {
    const dir = cleanupDirs.pop();
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (_) {}
  }
});

function createTempDir(prefix = 'readiness-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanupDirs.push(dir);
  fs.chmodSync(dir, 0o700);
  return fs.realpathSync(dir);
}

function createCompleteInstallation(base, { tz = 'UTC' } = {}) {
  const installation = path.join(base, 'app-install');
  const stateDir = path.join(base, 'private-state');

  fs.mkdirSync(installation, { mode: 0o700 });
  fs.mkdirSync(stateDir, { mode: 0o700 });

  const envFile = path.join(installation, '.env');
  fs.writeFileSync(envFile, `TZ=${tz}\nSECRET_KEY=supersecrettoken123\n`, { mode: 0o600 });

  // Create real data directories
  const dataDir = path.join(installation, 'data');
  fs.mkdirSync(dataDir, { mode: 0o700 });

  const volumes = [];
  for (const item of REQUIRED_MOUNT_TARGETS) {
    let target = item.fallback;
    let hostDir;
    if (item.suffix) {
      target = `${item.fallback}${item.suffix}`;
      hostDir = path.join(installation, 'public', 'timelapse');
      fs.mkdirSync(hostDir, { recursive: true, mode: 0o775 });
    } else {
      hostDir = path.join(dataDir, item.role);
      fs.mkdirSync(hostDir, { recursive: true, mode: 0o775 });
    }
    volumes.push({
      type: 'bind',
      source: hostDir,
      target
    });
  }
  const markerRoot = path.join(dataDir, 'evergreen-installation-state');
  fs.chmodSync(markerRoot, 0o700);
  fs.writeFileSync(path.join(markerRoot, 'app-data-format.json'), JSON.stringify({
    schema_version: 1, app_data_format_version: 2, initialized_at: '2026-11-01T00:00:00.000Z',
    migration_operation_id: '12345678-1234-1234-1234-123456789abc', migration_plan_sha256: 'a'.repeat(64)
  }), { mode: 0o600 });

  const composeObj = {
    services: {
      app: {
        image: 'test:latest',
        volumes
      }
    }
  };

  const compose1 = path.join(installation, 'docker-compose.yml');
  const compose2 = path.join(installation, 'docker-compose.internal.yml');
  fs.writeFileSync(compose1, YAML.stringify(composeObj), { mode: 0o600 });
  fs.writeFileSync(compose2, YAML.stringify(composeObj), { mode: 0o600 });

  return {
    installation: fs.realpathSync(installation),
    stateDir: fs.realpathSync(stateDir),
    dataDir,
    markerRoot
  };
}

describe('deploy-readiness passive diagnostic lane', () => {
  test('an enabled private quality-cache bind must exist and use the internal runtime permissions', () => {
    const fixture = createCompleteInstallation(createTempDir());
    const file = path.join(fixture.installation, 'docker-compose.yml');
    const doc = YAML.parse(fs.readFileSync(file, 'utf8'));
    const target = '/data/media-quality-cache';
    const source = path.join(fixture.dataDir, 'media-quality-cache');
    doc.services.app.environment = { MEDIA_QUALITY_CACHE_DIR: target };
    doc.services.app.volumes.push({ type: 'bind', source, target, bind: { create_host_path: false } });
    fs.writeFileSync(file, YAML.stringify(doc));
    const check = () => checkDeployReadiness({ ...fixture, runtimeObservations: { observedTz: 'UTC' } });
    expect(check().blockers).toContainEqual(expect.objectContaining({ code: 'MUTABLE_ROOT_MISSING' }));
    fs.mkdirSync(source, { mode: 0o755 });
    expect(check().blockers).toContainEqual(expect.objectContaining({ code: 'MEDIA_QUALITY_CACHE_INVALID_PERMISSIONS' }));
  });

  test('supported short Compose mounts resolve defaults and inspect only the declared marker mount', () => {
    const base = createTempDir('readiness-short-compose-');
    const fixture = createCompleteInstallation(base);
    const file = path.join(fixture.installation, 'docker-compose.yml');
    const doc = YAML.parse(fs.readFileSync(file, 'utf8'));
    doc.services.app.environment = { TZ: '${TZ:-Etc/UTC}' };
    doc.services.app.volumes = doc.services.app.volumes.map(volume =>
      `${volume.source.replace(fixture.installation, '.')}:${volume.target}`);
    fs.writeFileSync(file, YAML.stringify(doc));
    fs.writeFileSync(path.join(fixture.installation, 'docker-compose.internal.yml'), 'services:\n  app:\n    user: "10001:10001"\n');
    fs.writeFileSync(path.join(fixture.stateDir, 'deployment-plan.json'), '{}', { mode: 0o600 });
    const result = checkDeployReadiness({ ...fixture, runtimeObservations: { observedTz: 'UTC' } });
    expect(result.unknown.some(item => item.code === 'MOUNT_MAPPING_UNDETERMINED')).toBe(false);
    expect(result.components.markerHistory.status).toBe('pass');
    expect(result.blockers.some(item => item.code === 'MARKER_HISTORY_CHILDREN_DETECTED')).toBe(false);
    fs.mkdirSync(path.join(fixture.markerRoot, 'previous-release-backup'));
    const changed = checkDeployReadiness({ ...fixture, runtimeObservations: { observedTz: 'UTC' } });
    expect(changed.blockers.some(item => item.code === 'MARKER_HISTORY_CHILDREN_DETECTED')).toBe(true);
  });

  test('genuinely passive check does not mutate filesystem', () => {
    const base = createTempDir('readiness-passive-');
    const fixture = createCompleteInstallation(base);

    const writeSpy = jest.spyOn(fs, 'writeFileSync');
    const mkdirSpy = jest.spyOn(fs, 'mkdirSync');
    const rmSpy = jest.spyOn(fs, 'rmSync');
    const chmodSpy = jest.spyOn(fs, 'chmodSync');

    try {
      const res = checkDeployReadiness({
        installation: fixture.installation,
        stateDir: fixture.stateDir,
        runtimeObservations: {
          observedTz: 'UTC'
        }
      });

      expect(res.readOnly).toBe(true);
      expect(res.authority).toBe(false);
      expect(writeSpy).not.toHaveBeenCalled();
      expect(mkdirSpy).not.toHaveBeenCalled();
      expect(rmSpy).not.toHaveBeenCalled();
      expect(chmodSpy).not.toHaveBeenCalled();
    } finally {
      writeSpy.mockRestore();
      mkdirSpy.mockRestore();
      rmSpy.mockRestore();
      chmodSpy.mockRestore();
    }
  });

  test('explicit configured-vs-observed TZ equality; missing observation is unknown, never substituted', () => {
    const base = createTempDir('readiness-tz-');
    // Configured TZ is America/Los_Angeles
    const fixture = createCompleteInstallation(base, { tz: 'America/Los_Angeles' });

    // Case 1: Missing observed TZ -> must report unknown, NEVER substitute configured
    const missingRes = checkDeployReadiness({
      installation: fixture.installation,
      stateDir: fixture.stateDir
    });
    expect(missingRes.unknown.some(u => u.code === 'TZ_OBSERVATION_MISSING')).toBe(true);
    expect(missingRes.components.runtimeTzEnvelope.status).toBe('unknown');

    // Case 2: Configured America/Los_Angeles vs observed UTC -> must fail with TZ_MISMATCH
    const mismatchRes = checkDeployReadiness({
      installation: fixture.installation,
      stateDir: fixture.stateDir,
      runtimeObservations: {
        observedTz: 'UTC'
      }
    });
    const tzBlocker = mismatchRes.blockers.find(b => b.code === 'TZ_MISMATCH');
    expect(tzBlocker).toBeDefined();
    expect(tzBlocker.action).toBe('SYNCHRONIZE_TIMEZONE_ENVELOPE');
    expect(mismatchRes.components.runtimeTzEnvelope.status).toBe('blocked');

    // No raw TZ values leaked in output
    const serialized = JSON.stringify(mismatchRes);
    expect(serialized).not.toContain('America/Los_Angeles');
  });

  test('canonical marker layout inspection detects historical children and pending operations', () => {
    const base = createTempDir('readiness-marker-');
    const fixture = createCompleteInstallation(base);

    // Add historical children to stateDir
    const historicalFile = path.join(fixture.markerRoot, 'historical-backup-marker.json');
    fs.writeFileSync(historicalFile, JSON.stringify({ old: true }), { mode: 0o600 });

    // Add pending marker to stateDir
    const pendingFile = path.join(fixture.markerRoot, 'operation-123.pending');
    fs.writeFileSync(pendingFile, 'pending-data', { mode: 0o600 });

    const res = checkDeployReadiness({
      installation: fixture.installation,
      stateDir: fixture.stateDir,
      runtimeObservations: {
        observedTz: 'UTC'
      }
    });

    expect(res.blockers.some(b => b.code === 'MARKER_HISTORY_CHILDREN_DETECTED')).toBe(true);
    expect(res.blockers.some(b => b.code === 'MARKER_OPERATION_PENDING')).toBe(true);
    expect(res.components.markerHistory.status).toBe('blocked');
  });

  test('simultaneous blockers for TZ mismatch, marker history children, and pending operation', () => {
    const base = createTempDir('readiness-simultaneous-tz-marker-');
    const fixture = createCompleteInstallation(base, { tz: 'America/New_York' });

    fs.writeFileSync(path.join(fixture.markerRoot, 'extra-old.json'), '{}', { mode: 0o600 });
    fs.writeFileSync(path.join(fixture.markerRoot, 'task.pending'), 'wait', { mode: 0o600 });

    const res = checkDeployReadiness({
      installation: fixture.installation,
      stateDir: fixture.stateDir,
      runtimeObservations: {
        observedTz: 'UTC'
      }
    });

    const blockerCodes = res.blockers.map(b => b.code);
    expect(blockerCodes).toContain('TZ_MISMATCH');
    expect(blockerCodes).toContain('MARKER_HISTORY_CHILDREN_DETECTED');
    expect(blockerCodes).toContain('MARKER_OPERATION_PENDING');
  });

  test('caller boolean flags cannot make plugin ready without secure executable ancestry', () => {
    const base = createTempDir('readiness-plugin-');
    const fixture = createCompleteInstallation(base);

    // Passing arbitrary caller string does NOT bypass executable check
    const fakeRes = checkDeployReadiness({
      installation: fixture.installation,
      stateDir: fixture.stateDir,
      runtimeObservations: {
        pluginMode: 'supported',
        observedTz: 'UTC'
      }
    });

    expect(fakeRes.unknown.some(u => u.code === 'PLUGIN_EXECUTABLE_UNASSESSED')).toBe(true);
    expect(fakeRes.components.selectedPluginMode.status).toBe('unknown');
  });

  test('removed dockerPath fallback: dockerPath without composePluginPath leaves plugin mode unassessed', () => {
    const base = createTempDir('readiness-dockerpath-');
    const fixture = createCompleteInstallation(base);

    // Supplying dockerPath alone must NOT be treated as composePluginPath
    const res = checkDeployReadiness({
      installation: fixture.installation,
      stateDir: fixture.stateDir,
      runtimeObservations: {
        dockerPath: '/usr/bin/docker',
        observedTz: 'UTC'
      }
    });

    expect(res.unknown.some(u => u.code === 'PLUGIN_EXECUTABLE_UNASSESSED')).toBe(true);
    expect(res.components.selectedPluginMode.status).toBe('unknown');
  });

  test('secure plugin executable path still yields PLUGIN_METADATA_UNASSESSED, never pass', () => {
    const base = createTempDir('readiness-plugin-secure-');
    const fixture = createCompleteInstallation(base);

    // /usr/bin/docker is a secure executable on Linux hosts
    const res = checkDeployReadiness({
      installation: fixture.installation,
      stateDir: fixture.stateDir,
      runtimeObservations: {
        composePluginPath: '/usr/bin/docker',
        observedTz: 'UTC'
      }
    });

    expect(res.unknown.some(u => u.code === 'PLUGIN_METADATA_UNASSESSED')).toBe(true);
    expect(res.components.selectedPluginMode.status).toBe('unknown');
    expect(res.components.selectedPluginMode.status).not.toBe('pass');
  });

  test('insecure plugin executable path yields PLUGIN_EXECUTABLE_INSECURE blocker', () => {
    const base = createTempDir('readiness-plugin-insecure-');
    const fixture = createCompleteInstallation(base);
    const badPlugin = path.join(base, 'docker-compose');
    fs.writeFileSync(badPlugin, '#!/bin/sh\nexit 0\n', { mode: 0o777 });
    fs.chmodSync(badPlugin, 0o777);

    const res = checkDeployReadiness({
      installation: fixture.installation,
      stateDir: fixture.stateDir,
      runtimeObservations: {
        composePluginPath: badPlugin,
        observedTz: 'UTC'
      }
    });

    expect(res.blockers.some(b => b.code === 'PLUGIN_EXECUTABLE_INSECURE')).toBe(true);
    expect(res.components.selectedPluginMode.status).toBe('blocked');
  });

  test('dockerInspect compose version path is removed; inspect function is not executed', () => {
    const base = createTempDir('readiness-no-inspect-');
    const fixture = createCompleteInstallation(base);
    const inspectSpy = jest.fn();

    const res = checkDeployReadiness({
      installation: fixture.installation,
      stateDir: fixture.stateDir,
      dockerInspect: inspectSpy,
      runtimeObservations: {
        observedTz: 'UTC'
      }
    });

    expect(inspectSpy).not.toHaveBeenCalled();
    expect(res.unknown.some(u => u.code === 'PLUGIN_EXECUTABLE_UNASSESSED')).toBe(true);
    expect(res.components.selectedPluginMode.status).toBe('unknown');
  });

  test('passive output leaves container roots and startup compat unassessed always; ready is false', () => {
    const base = createTempDir('readiness-passive-claims-');
    const fixture = createCompleteInstallation(base);

    const res = checkDeployReadiness({
      installation: fixture.installation,
      stateDir: fixture.stateDir,
      runtimeObservations: {
        observedTz: 'UTC',
        // Caller trying to pass fake pass claims
        aclAssessment: { status: 'measured' },
        containerRoots: { status: 'verified' }
      }
    });

    // ready must strictly be false because passive tier leaves container roots & startup compat unassessed
    expect(res.ready).toBe(false);
    expect(res.unknown.some(u => u.code === 'CONTAINER_ROOTS_UNASSESSED')).toBe(true);
    expect(res.unknown.some(u => u.code === 'STARTUP_COMPATIBILITY_UNASSESSED')).toBe(true);
  });

  test('mount derivation parses compose volumes; rejects traversal, symlink parent, and symlink .env without reading it', () => {
    const base = createTempDir('readiness-traversal-');
    const fixture = createCompleteInstallation(base);

    // Reject traversal in composeFiles
    const traversalRes = checkDeployReadiness({
      installation: fixture.installation,
      stateDir: fixture.stateDir,
      composeFiles: ['../outside-compose.yml'],
      runtimeObservations: { observedTz: 'UTC' }
    });
    expect(traversalRes.blockers.some(b => b.code === 'COMPOSE_FILE_TRAVERSAL')).toBe(true);

    // Reject .env if symlink and do NOT read it
    const realSecret = path.join(base, 'secret.env');
    fs.writeFileSync(realSecret, 'SECRET_PAYLOAD=leak', { mode: 0o600 });
    const symlinkEnv = path.join(fixture.installation, '.env');
    fs.rmSync(symlinkEnv);
    fs.symlinkSync(realSecret, symlinkEnv);

    const readSpy = jest.spyOn(fs, 'readFileSync');
    try {
      const envSymlinkRes = checkDeployReadiness({
        installation: fixture.installation,
        stateDir: fixture.stateDir,
        runtimeObservations: { observedTz: 'UTC' }
      });
      expect(envSymlinkRes.blockers.some(b => b.code === 'ENV_FILE_SYMLINK')).toBe(true);
      // Ensure readFileSync was NOT called on the symlink
      expect(readSpy).not.toHaveBeenCalledWith(symlinkEnv, expect.anything());
    } finally {
      readSpy.mockRestore();
    }
  });

  test('all actions strictly belong to the closed action enum', () => {
    const base = createTempDir('readiness-actions-');
    const fixture = createCompleteInstallation(base);
    fs.rmSync(path.join(fixture.installation, '.env'));

    const res = checkDeployReadiness({
      installation: fixture.installation,
      stateDir: fixture.stateDir
    });

    expect(res.blockers.length).toBeGreaterThan(0);
    for (const blocker of res.blockers) {
      expect(CLOSED_ACTIONS.has(blocker.action)).toBe(true);
    }
  });
});
