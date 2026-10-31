'use strict';

const { runtimeIdentity } = require('./deploy-images');
const { fail, hash } = require('./deploy-policy');

function createRuntime({ docker, compose, fetchVersion, now, sleep }) {
  async function inspect(request, render, identity, { allowStopped = false } = {}) {
    const container = await compose.container(request, { all: allowStopped });
    const local = JSON.parse(await docker(['image', 'inspect', identity.ref]))[0];
    const stopped = allowStopped && container.State?.Running === false && ['exited', 'created'].includes(container.State.Status);
    const observed = allowStopped && (stopped || (container.State?.Running === true && ['running', 'restarting'].includes(container.State.Status)));
    // Recovery observation establishes identity/envelope, not service health. A
    // known unhealthy candidate must not prevent separately approved recovery.
    runtimeIdentity(observed ? { ...container, State: { Running: true, Health: { Status: 'healthy' } } } : container, local, identity);
    const app = render.services.app;
    if (container.Config.User !== app.user || container.HostConfig?.Privileged || container.HostConfig?.NetworkMode === 'host') fail('DEPLOY_RUNTIME_ENVELOPE');
    const entries = (container.Config.Env || []).map(item => item.split(/=(.*)/s).slice(0, 2));
    const environment = Object.fromEntries(entries);
    if (entries.length !== Object.keys(environment).length || Object.entries(app.environment || {}).some(([key, value]) =>
      value === null ? Object.hasOwn(environment, key) : environment[key] !== String(value)) ||
      environment.IMAGE_VERSION !== identity.version || environment.IMAGE_REVISION !== identity.revision ||
      environment.APP_DATA_FORMAT_VERSION !== String(identity.dataFormat)) fail('DEPLOY_RUNTIME_ENVELOPE');
    const expected = app.volumes.map(item => ({ source: item.source, target: item.target, rw: !item.read_only })).sort((a, b) => a.target.localeCompare(b.target));
    const mounted = (container.Mounts || []).map(item => {
      if (item.Type !== 'bind') fail('DEPLOY_RUNTIME_ENVELOPE');
      return { source: item.Source, target: item.Destination, rw: item.RW };
    }).sort((a, b) => a.target.localeCompare(b.target));
    if (hash(expected) !== hash(mounted)) fail('DEPLOY_RUNTIME_ENVELOPE');
    const ports = {};
    for (const item of app.ports) ports[`${item.target}/${item.protocol || 'tcp'}`] = [{ HostIp: item.host_ip || '', HostPort: String(item.published) }];
    if (hash(ports) !== hash(container.HostConfig.PortBindings)) fail('DEPLOY_RUNTIME_ENVELOPE');
    const names = Object.keys(container.NetworkSettings?.Networks || {});
    const networkName = render.networks?.default?.name;
    if (!networkName || names.length !== 1 || names[0] !== networkName) fail('DEPLOY_RUNTIME_ENVELOPE');
    const network = JSON.parse(await docker(['network', 'inspect', networkName]))[0];
    const mtu = network.Options?.['com.docker.network.driver.mtu'];
    if (network.Driver !== render.networks.default.driver || !/^\d+$/.test(mtu) || Number(mtu) > 1280 ||
        String(mtu) !== String(render.networks.default.driver_opts['com.docker.network.driver.mtu'])) fail('DEPLOY_RUNTIME_ENVELOPE');
    if (!observed) {
      const version = await fetchVersion(request.healthUrl);
      if (version.version !== identity.version || version.revision !== identity.revision || version.appDataFormatVersion !== identity.dataFormat) fail('DEPLOY_API_IDENTITY');
    }
    return { verified: !observed, running: container.State.Running === true, config: identity.config, child: identity.child, index: identity.index };
  }
  async function wait(request, render, identity, deadlineMs) {
    const end = now() + deadlineMs;
    for (let attempt = 0; attempt <= Math.ceil(deadlineMs / 1000); attempt++) {
      try { return await inspect(request, render, identity); } catch (_) {
        if (now() >= end || attempt === Math.ceil(deadlineMs / 1000)) fail('DEPLOY_HEALTH');
        await sleep(1000);
      }
    }
    fail('DEPLOY_HEALTH');
  }
  return { inspect, wait, observe: (request, render, identity) => inspect(request, render, identity, { allowStopped: true }) };
}

module.exports = { createRuntime };
