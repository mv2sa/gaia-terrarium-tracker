const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, execFileSync } = require('child_process');
const { run } = require('../scripts/check-compose-env');

// Compose validates the Unix socket length even for daemon-free config renders.
// /dev/null is not a directory, so this short path cannot name a live daemon.
const offlineDockerHost = 'unix:///dev/null/no-docker.sock';

const profiles = [
  ['base', ['docker-compose.yml']],
  ['internal', ['docker-compose.yml', 'docker-compose.internal.yml']],
  ['internal with recovery', ['docker-compose.yml', 'docker-compose.internal.yml', 'docker-compose.sensor-recovery.yml']]
];
const bindings = [
  ['unset', undefined, undefined],
  ['empty', '', undefined],
  ['IPv4 loopback', '127.0.0.1', '127.0.0.1'],
  ['IPv6 loopback', '::1', '::1'],
  ['invalid address', 'not-an-ip', null]
];

describe('Compose host bind', () => {
  test('preflight refuses a shell PORT range expanded by real Compose without revealing it', () => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'compose-host-bind-'));
    try {
      fs.copyFileSync(path.resolve(__dirname, '..', 'docker-compose.yml'), path.join(scratch, 'docker-compose.yml'));
      fs.mkdirSync(path.join(scratch, 'docker-config'));
      fs.writeFileSync(path.join(scratch, '.env'), 'PORT=3197\n');
      const childEnv = {
        PATH: '/usr/bin:/bin', LC_ALL: 'C', HOME: scratch,
        DOCKER_CONFIG: path.join(scratch, 'docker-config'),
        DOCKER_HOST: offlineDockerHost,
        PORT: '3197-3198'
      };
      let rendered;
      const execFile = (_command, args, options) => {
        rendered = execFileSync('/usr/bin/docker', args, {
          ...options, env: childEnv, timeout: 10000, maxBuffer: 1024 * 1024
        });
        return rendered;
      };
      try {
        run({ cwd: scratch, execFile, logger: { log: jest.fn() } });
        throw new Error('Expected PORT refusal');
      } catch (error) {
        expect(error.message).toBe('Compose preflight failed: rendered app PORT must be a decimal port from 1 to 65535.');
      }
      const app = JSON.parse(rendered).services.app;
      expect(app.environment.PORT).toBe('3197-3198');
      expect(app.ports).toHaveLength(2);
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  });

  test.each(profiles.flatMap(([profile, files]) =>
    bindings.map(([label, bind, hostIp]) => [profile, files, label, bind, hostIp])
  ))('%s profile (%s), %s', (profile, files, label, bind, hostIp) => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'compose-host-bind-'));
    try {
      for (const file of files) fs.copyFileSync(path.resolve(__dirname, '..', file), path.join(scratch, file));
      fs.mkdirSync(path.join(scratch, 'docker-config'));
      const envLines = ['PORT=3197', `SENSOR_RECOVERY_HOST_DIR=${path.join(scratch, 'recovery')}`];
      if (bind !== undefined) envLines.push(`TERRARIUM_HOST_BIND=${bind}`);
      fs.writeFileSync(path.join(scratch, '.env'), `${envLines.join('\n')}\n`);
      const result = spawnSync('/usr/bin/docker', [
        'compose', '--project-name', 'compose-host-bind', '--project-directory', scratch,
        '--env-file', path.join(scratch, '.env'),
        ...files.flatMap(file => ['-f', path.join(scratch, file)]),
        'config', '--format', 'json'
      ], {
        encoding: 'utf8',
        timeout: 10000,
        maxBuffer: 1024 * 1024,
        env: {
          PATH: '/usr/bin:/bin',
          LC_ALL: 'C',
          HOME: scratch,
          DOCKER_CONFIG: path.join(scratch, 'docker-config'),
          DOCKER_HOST: offlineDockerHost
        }
      });
      expect(result.error).toBeUndefined();
      expect(result.signal).toBeNull();
      if (hostIp === null) {
        expect(result.status).toBeGreaterThan(0);
        expect(result.stderr).toMatch(/invalid ip address/i);
      } else {
        expect(result.status).toBe(0);
        expect(result.stderr).not.toMatch(/TERRARIUM_HOST_BIND.*(?:not set|defaulting to a blank string)/i);
        const mapping = { mode: 'ingress', target: 3197, published: '3197', protocol: 'tcp' };
        if (hostIp !== undefined) mapping.host_ip = hostIp;
        expect(JSON.parse(result.stdout).services.app.ports).toEqual([mapping]);
      }
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  });
});
