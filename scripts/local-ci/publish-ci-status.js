'use strict';

const { createSourceCommand } = require('../delivery/source-command');
const { repository } = require('../delivery/source-state');
const { git, observeCommittedCandidate } = require('./candidate-inputs');
const { receiptStore, reusableReceipt, bootId } = require('./gate-receipt');
const { ALL_STAGE_COMMANDS, commandIdentity } = require('./command-manifest');

const REPO = 'mv2sa/gaia-terrarium-tracker';
const CONTEXT = 'gaia/full-ci';
const COMMANDS = ALL_STAGE_COMMANDS.map(commandIdentity);
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

function check(condition) {
  if (!condition) throw new Error('Publication refused.');
}

function checkOrigin(cwd) {
  for (const flags of [[], ['--push']]) {
    const url = git(cwd, ['remote', 'get-url', ...flags, '--all', 'origin']).trim();
    check(repository(url) === REPO);
  }
}

function evidence(store, candidate) {
  store.assertOwned();
  const now = Date.now(), boot = bootId();
  const receipt = store.read(), run = store.readRun();
  check(COMMANDS.length === 44 && !candidate.comparisonBaseBinding &&
    reusableReceipt(receipt, candidate, { now, boot, commands: COMMANDS }) &&
    typeof receipt.runId === 'string' && UUID.test(receipt.runId));
  // A reuse attempt gets its own run ID but references the original passed receipt.
  check(run?.version === 1 && run.terminal === true && run.phase === 'terminal' &&
    run.cleanupState === 'clean' && run.owner?.bootId === boot &&
    run.candidate?.fingerprint === candidate.fingerprint && run.candidate.candidateTree === candidate.candidateTree &&
    Number.isSafeInteger(run.startedAt) && Number.isSafeInteger(run.endedAt) &&
    run.startedAt <= run.endedAt && run.endedAt <= now &&
    ((run.status === 'passed' && run.runId === receipt.runId && run.startedAt === receipt.startedAt &&
      run.endedAt === receipt.endedAt) || (run.status === 'reused' && UUID.test(run.runId) && run.startedAt >= receipt.endedAt)));
  return receipt;
}

async function remoteHead({ command, api, pr, candidate }) {
  const pull = await api(`pulls/${pr}`);
  check(pull.number === Number(pr) && pull.state === 'open' && pull.base?.repo?.full_name === REPO &&
    pull.base.ref === 'master' && pull.head?.sha === candidate.head && pull.head.repo?.full_name === REPO);
  const ref = `refs/pull/${pr}/head`;
  const pushed = await command.git(['ls-remote', '--exit-code', '--refs', 'origin', ref]);
  check(pushed === `${candidate.head}\t${ref}`);
  const master = await api('git/ref/heads/master');
  check(master.ref === 'refs/heads/master' && master.object?.type === 'commit' &&
    master.object.sha === candidate.comparisonBase);
}

function finalCheck({ cwd, store, candidate, receipt, signal, observe }) {
  // The last remote read may have outlived any local input, including the toolset.
  const fresh = observe({ cwd });
  check(fresh.head === candidate.head && fresh.fingerprint === candidate.fingerprint);
  checkOrigin(cwd);
  // GitHub receives the original objects, never the local refs/replace view.
  const read = args => git(cwd, ['--no-replace-objects', ...args], { noLazyFetch: true }).trim();
  check(read(['rev-parse', '--verify', `${candidate.head}^{tree}`]) === fresh.candidateTree);
  read(['diff-index', '--cached', '--quiet', '--no-ext-diff', candidate.head, '--']);
  check(read(['rev-parse', '--verify', 'HEAD^{commit}']) === candidate.head &&
    read(['rev-parse', '--verify', 'refs/remotes/origin/master^{commit}']) === candidate.comparisonBase &&
    JSON.stringify(evidence(store, fresh)) === JSON.stringify(receipt) && !signal?.aborted);
}

async function publishStatus({ cwd, pr, signal, command = createSourceCommand({ cwd, signal }),
  observe = observeCommittedCandidate }) {
  let phase = 'check the PR number, origin and worktree lock';
  try {
    check(typeof pr === 'string' && /^[1-9]\d{0,9}$/.test(pr) && !signal?.aborted);
    checkOrigin(cwd);
    const store = receiptStore(cwd);
    const unlock = store.lock({ reclaim: false });
    try {
      phase = 'check clean HEAD, current master ancestry and native ci:all receipt';
      const candidate = observe({ cwd });
      check([candidate.head, candidate.comparisonBase].every(oid => /^[a-f0-9]{40}$/.test(oid)));
      git(cwd, ['--no-replace-objects', 'merge-base', '--is-ancestor', candidate.comparisonBase, candidate.head]);
      const receipt = evidence(store, candidate);
      const payload = { state: 'success', context: CONTEXT,
        description: `44/44 passed | run ${receipt.runId.slice(0, 8)} | base ${candidate.comparisonBase.slice(0, 8)}` };
      const api = async (endpoint, body) => {
        check(!signal?.aborted);
        const args = ['api', '--hostname', 'github.com', '--method', body ? 'POST' : 'GET', `repos/${REPO}/${endpoint}`];
        if (body) args.push('--input', '-');
        return JSON.parse(await command.gh(args, body ? { input: JSON.stringify(body) } : {}));
      };
      const latest = async () => {
        const summary = await api(`commits/${candidate.head}/status?per_page=100`);
        check(summary.sha === candidate.head && Array.isArray(summary.statuses));
        return summary.statuses.find(status => status.context === CONTEXT);
      };
      const matches = status => status?.state === 'success' && status.context === CONTEXT &&
        status.description === payload.description && Number.isSafeInteger(status.id) && status.id > 0;
      phase = 'check upstream PR, pushed SHA, live master and GitHub access';
      const remote = { command, api, pr, candidate };
      await remoteHead(remote);
      phase = 'candidate or receipt changed';
      const previous = await latest();
      await remoteHead(remote);
      finalCheck({ cwd, store, candidate, receipt, signal, observe });
      phase = 'publication unconfirmed; inspect the SHA status before retrying';
      let statusId = previous?.id;
      if (!matches(previous)) {
        const posted = await api(`statuses/${candidate.head}`, payload);
        check(matches(posted));
        statusId = posted.id;
      }
      const confirmed = await latest();
      check(matches(confirmed) && confirmed.id === statusId && !signal?.aborted);
      return `${CONTEXT} success on ${candidate.head}`;
    } finally { unlock(); }
  } catch (_) {
    throw new Error(`${CONTEXT}: ${phase}.`);
  }
}

async function publishCommand({ argv, cwd, logger, exit }) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  process.on('SIGINT', abort);
  process.on('SIGTERM', abort);
  try {
    const pr = argv.length === 3 && argv[1] === '--pr' ? argv[2] : null;
    logger.log(await publishStatus({ cwd, pr, signal: controller.signal }));
    exit(0);
  } catch (error) {
    logger.error(error.message);
    exit(1);
  } finally {
    process.removeListener('SIGINT', abort);
    process.removeListener('SIGTERM', abort);
  }
}

module.exports = { publishStatus, publishCommand };
