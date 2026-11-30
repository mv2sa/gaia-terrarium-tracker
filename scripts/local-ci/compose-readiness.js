'use strict';

const fs = require('fs');
const { provenance } = require('../delivery/source-tools');
const { findStaticPluginCandidate, SYSTEM_PLUGIN_DIRS } = require('../delivery/deploy-readiness-docker');
const { execute } = require('./toolset-profile');

const DOCKER = '/usr/bin/docker';
const EMPTY_HOME = '/nonexistent';
const DOCKER_ACTION = 'Install the root-owned Docker CLI as a regular executable at /usr/bin/docker.';
const COMPOSE_ACTION = 'Install a trusted system-wide Docker Compose CLI plugin that can render the default and loopback port bindings with an isolated home and without a daemon. See docs/operations/delivery-fresh-host.md.';
const PROBE = `services:
  default:
    image: busybox
    ports:
      - "\${GAIA_PROBE_UNSET:+[\${GAIA_PROBE_UNSET:-}]:}\${GAIA_PROBE_PORT:-3003}:\${GAIA_PROBE_PORT:-3003}"
  loopback:
    image: busybox
    ports:
      - "\${GAIA_PROBE_BIND:+[\${GAIA_PROBE_BIND:-}]:}\${GAIA_PROBE_PORT:-3003}:\${GAIA_PROBE_PORT:-3003}"
`;

function checkDockerClient(io = fs) {
  if (io.realpathSync(DOCKER) !== DOCKER) throw new Error(DOCKER_ACTION);
  provenance(DOCKER, io);
}

function checkComposePlugin(io = fs) {
  const plugin = findStaticPluginCandidate('compose', SYSTEM_PLUGIN_DIRS, io);
  if (!plugin) throw new Error(COMPOSE_ACTION);
  provenance(plugin, io);
}

function checkComposeRender({ fsImpl: io = fs, run = execute } = {}) {
  // A nonexistent home excludes per-user CLI plugins and Docker configuration.
  if (io.lstatSync(EMPTY_HOME, { throwIfNoEntry: false })) throw new Error(COMPOSE_ACTION);
  checkComposePlugin(io);
  const rendered = JSON.parse(run(DOCKER, ['compose', '--project-name', 'gaia-readiness',
    '--project-directory', '/', '--env-file', '/dev/null', '-f', '-', 'config', '--format', 'json'], {
    cwd: '/',
    env: { HOME: EMPTY_HOME, PATH: '/usr/bin:/bin', LC_ALL: 'C', GAIA_PROBE_BIND: '127.0.0.1' },
    input: PROBE,
    stdio: ['pipe', 'pipe', 'pipe'],
    timeout: 10000,
    maxBuffer: 65536
  }));
  const validPort = (service, host) => {
    const model = rendered?.services?.[service];
    if (model?.image !== 'busybox') return false;
    const ports = model.ports;
    if (!Array.isArray(ports) || ports.length !== 1) return false;
    const port = ports[0];
    return port && port.target === 3003 && port.published === '3003' && port.protocol === 'tcp' && port.mode === 'ingress' &&
      (host === undefined ? !Object.hasOwn(port, 'host_ip') : port.host_ip === host);
  };
  if (!validPort('default') || !validPort('loopback', '127.0.0.1')) throw new Error(COMPOSE_ACTION);
}

function assertComposeReadiness() {
  try { checkDockerClient(); }
  catch (_) { throw new Error(DOCKER_ACTION); }
  try { checkComposeRender(); }
  catch (_) { throw new Error(COMPOSE_ACTION); }
}

module.exports = { DOCKER_ACTION, COMPOSE_ACTION, checkDockerClient, checkComposePlugin, checkComposeRender, assertComposeReadiness };
