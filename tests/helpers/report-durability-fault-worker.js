'use strict';

const { runChildWorkerWithServices, createPureCompiler } = require('../../lib/server-wiring/report-worker-entry');

// Controlled compiler fault only: the production compute/IPC path still owns execution.
if (require.main === module) {
  runChildWorkerWithServices(process, {
    createDiagnosticService: deps => createPureCompiler({ ...deps,
      normalizeBaselineResidents: () => { throw new TypeError('private-failure-care-credential-sentinel'); }
    })
  });
}
