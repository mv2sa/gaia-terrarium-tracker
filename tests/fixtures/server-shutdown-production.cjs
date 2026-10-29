'use strict';

// Private preload only: the child still executes server.js as require.main.
// Barriers inject existing factory dependencies, never a public test endpoint.
const scenario = process.argv[2];
const send = event => process.send(event);
const barriers = new Map();
const wait = name => new Promise(resolve => barriers.set(name, resolve));
process.on('message', name => barriers.get(name)?.());
delete process.env.JEST_WORKER_ID;
delete process.env.TERRARIUM_HELPERS_ONLY;

const runtimeModule = require('../../lib/runtime-process');
const createRuntimeProcess = runtimeModule.createRuntimeProcess;
runtimeModule.createRuntimeProcess = deps => {
  const owner = createRuntimeProcess({ ...deps, logger: { log: value => {
    if (typeof value === 'string' && value.startsWith('[runtime] shutdown ')) {
      send({ event: 'outcome', value });
      process.disconnect();
    } else {
      send({ event: 'diagnostic', value });
    }
  } } });
  if (scenario === 'close-retained-handle') {
    const timer = setInterval(() => {}, 1000);
    deps.runtimeLifecycle.registerResource('fixture-consumer', () => {
      send({ event: 'consumer-close-failed' });
      throw new Error('private cleanup details');
    });
    deps.runtimeLifecycle.registerResource('fixture-provider', () => {
      clearInterval(timer); send({ event: 'provider-closed' });
    }, { after: ['fixture-consumer'] });
  }
  const start = owner.start;
  owner.start = initialize => start(async () => {
    try { return await initialize(); }
    catch (error) { send({ event: 'startup-error', code: error.code }); throw error; }
  });
  const listen = owner.listen;
  owner.listen = (app, port, ready) => listen(app, port, () => {
    ready(); send({ event: 'listening', port: listener.address().port });
  });
  let listener;
  const wrapped = owner.listen;
  owner.listen = (...args) => { listener = wrapped(...args); return listener; };
  return owner;
};

if (scenario === 'composition-failure') {
  const constants = require('../../lib/server-wiring/runtime-constants');
  const build = constants.createRuntimeConstants;
  constants.createRuntimeConstants = (...args) => {
    const error = new Error('private composition detail: sensitive-token-999');
    error.code = 'NOTES_DIR_REQUIRED';
    throw error;
  };
}
if (scenario === 'startup' || scenario === 'startup-failure') {
  const group = require('../../lib/server-wiring/baseline-activation-group');
  const build = group.createBaselineActivationGroup;
  group.createBaselineActivationGroup = deps => {
    const service = build(deps);
    const verify = service.verify;
    service.verify = async () => {
      send({ event: 'starting' });
      await wait('release');
      if (scenario === 'startup-failure') throw new Error('private startup details must not escape');
      return verify();
    };
    return service;
  };
}
if (scenario === 'write') {
  const module = require('../../lib/services/caretaker-note');
  const build = module.createCaretakerNoteService;
  const { createObservationLogStore } = require('../../lib/observation-log-store');
  module.createCaretakerNoteService = deps => {
    const store = createObservationLogStore({ fs: deps.fs });
    return build({ ...deps, observationLogStore: {
      appendObservationEntry: async (...args) => {
        send({ event: 'accepted' });
        await wait('release');
        await store.appendObservationEntry(...args);
        send({ event: 'published' });
      }
    } });
  };
}
if (scenario === 'export') {
  const module = require('../../routes/backup');
  const build = module.createBackupRouter;
  module.createBackupRouter = deps => build({ ...deps, setImmediateFn: callback => {
    send({ event: 'reserved' });
    barriers.set('dispatch', () => { callback(); send({ event: 'dispatched' }); });
  } });
}
if (scenario === 'callback') {
  const module = require('../../routes/residents');
  const build = module.createResidentsRouter;
  module.createResidentsRouter = deps => build({ ...deps,
    uploadSinglePhoto: (req, res, next) => {
      send({ event: 'callback-entered' });
      barriers.set('release', () => {
        next(); next(); send({ event: 'callback-completed' });
      });
    }
  });
}
if (scenario === 'weight-write' || scenario === 'weight-correction') {
  const module = require('../../lib/services/resident-weights');
  const build = module.createResidentWeightsService;
  let checks = 0;
  module.createResidentWeightsService = deps => {
    const service = build({ ...deps, assertRepairClearLocked: async p => {
      await deps.assertRepairClearLocked(p);
      // This seam runs after authorization, inside the real baseline lock.
      if (++checks === (scenario === 'weight-correction' ? 2 : 1)) {
        send({ event: 'weight-accepted' }); await wait('release-weight');
      }
    } });
    return { ...service, record: async input => {
      const result = await service.record(input);
      send({ event: 'weight-published', recordId: result.record.record_id });
      return result;
    } };
  };
}
process.on('SIGTERM', () => send({ event: 'signal' }));
