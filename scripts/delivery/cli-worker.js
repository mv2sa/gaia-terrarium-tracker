'use strict';

// Private fixed coordinator child: stage stdout/stderr never enters JSON output.
process.once('message', async ({ action, options, method }) => {
  try {
    let value;
    if (action === 'validate') {
      const { ensureFullGate } = require('../local-ci/full-gate');
      const result = await ensureFullGate(options);
      const diagnostics = require('./cli-results').coordinatorDiagnostics({ ...result,
        coordinatorStatus: result.success === true ? 'passed' : 'failed' });
      value = result.success === true ? { ok: true, reused: result.reused === true,
        candidateTree: result.candidateTree, fingerprint: result.fingerprint, runId: result.runId, ...diagnostics }
        : { ok: false, ...diagnostics };
    } else if (action === 'source' && ['inspect', 'push', 'pr', 'merge'].includes(method)) {
      const { cwd, ...inputs } = options;
      const { createSourceDelivery } = require('./source-operations');
      value = await createSourceDelivery({ cwd })[method](inputs);
    } else throw new Error('unsupported');
    process.send(value, () => { process.disconnect(); process.exitCode = value.ok ? 0 : 1; });
  } catch (_) {
    if (action === 'validate') process.send({ ok: false, coordinatorStatus: 'failed' }, () => { process.disconnect(); process.exitCode = 1; });
    else { process.disconnect(); process.exitCode = 1; }
  }
});
