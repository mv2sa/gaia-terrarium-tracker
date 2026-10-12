'use strict';

const { createRuntimeHandlers } = require('./runtime-handlers');

function createRuntimeContext({
  paths = {},
  state = {},
  services = {},
  middleware = {},
  routers = {},
  schedulers = {},
  lifecycle,
  runtimeLifecycle = lifecycle,
  publicDir = '',
  trustProxy,
  setAppShellNoCacheHeaders = () => {},
  mountAuthRoutes = () => {},
  mountAuthV2PreParser = () => {},
  mountRoutes = () => {},
  mountImageRoutes = () => {},
  mountMachineRoutes = () => {}
} = {}) {
  return Object.freeze({
    paths,
    state,
    services,
    middleware,
    routers,
    schedulers,
    lifecycle: runtimeLifecycle,
    handlers: runtimeLifecycle && createRuntimeHandlers({ runtimeLifecycle }),
    publicDir,
    trustProxy,
    setAppShellNoCacheHeaders,
    mountAuthRoutes,
    mountAuthV2PreParser,
    mountRoutes,
    mountImageRoutes,
    mountMachineRoutes
  });
}

module.exports = { createRuntimeContext };
