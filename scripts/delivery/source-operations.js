'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { captureCandidate } = require('../local-ci/candidate-inputs');
const { ensureFullGate } = require('../local-ci/full-gate');
const { runPrePush } = require('../local-ci/pre-push');
const { runCommitChecks } = require('../local-ci/commit-checks');
const { receiptStore, reusableReceipt, bootId } = require('../local-ci/gate-receipt');
const { ALL_STAGE_COMMANDS, commandIdentity } = require('../local-ci/command-manifest');
const { fail, failure } = require('./source-errors');
const { oid, slug, repository, ref, same, reviewSatisfied, changesRequested, checksSatisfied } = require('./source-state');
const { POLICY, verifyLocalReview, localPolicyAllowed } = require('./source-local-review');
const { resolveGithubCli } = require('./source-tools');

/**
 * Async source-only workflow; never publishes releases or deploys.
 * Programmatic test seams: cwd, fsImpl, execFileSyncImpl, env, now, bootIdImpl,
 * captureCandidateImpl, ensureFullGateImpl, runPrePushImpl, receiptStoreImpl,
 * reusableReceiptImpl, resolveGithubCliImpl, remote({endpoint,method?,fields?})->parsed GitHub REST JSON.
 * inspect({base='master',repo?}) is read-only: {ok,pin,acceptance,protection}.
 * validate({force=false,signal?}) awaits coordinator AND checks receipt; permits
 * staged uncommitted candidates: {ok,acceptance,reused}.
 * push({pin}) pushes exact head on origin after existing outgoing-context acceptance.
 * pr({pin,title,body}) creates or returns exact existing PR: {ok,number,created,pin}.
 * merge({pin,number,operatorAcknowledgment?,reviewPolicy?,localReview?}) squash
 * merges with expected-head CAS. reviewPolicy:'local-independent-v1' explicitly
 * selects operator-attested retained artifact review (schema in source-local-review).
 * This is not cryptographic authentication. It never waives configured remote
 * approval/CODEOWNERS/check requirements or active CHANGES_REQUESTED reviews.
 * pin is inspect's exact {repo,head,tree,branch,base,baseOid}.
 * Only master is supported: candidate and receipt comparisonBase must both equal
 * the pinned live remote base before push, PR creation, or merge.
 * Without server enforcement require explicit owner assertion:
 * {repo,head,tree,base,baseOid,owner,acknowledged:true,requiredChecks:[context|{context,app_id}]}.
 * Owner identity/admin permissions are checked; acknowledgment alone NEVER replaces
 * independent review. [] asserts no required contexts,
 * not successful unknown checks. Return enforcement:'operator-only' honestly.
 * Merge returns mergedCommit/mergedTree and releaseHandoffBlocked; base movement,
 * wrong result tree or post-merge uncertainty blocks handoff. All results are {ok,...};
 * error categories are fixed and never include child errors or private paths.
 */
function createSourceDelivery(deps = {}) {
  const cwd = path.resolve(deps.cwd || process.cwd());
  const disk = deps.fsImpl || fs;
  const exec = deps.execFileSyncImpl || execFileSync;
  const inputEnv = deps.env || process.env;
  const env = { PATH: '/usr/bin:/bin', HOME: inputEnv.HOME, LC_ALL: 'C',
    GIT_OPTIONAL_LOCKS: '0', GH_PROMPT_DISABLED: '1', GH_PAGER: 'cat' };
  const run = (binary, args) => String(exec(binary, args, { cwd, env, encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'], shell: false, maxBuffer: 16 * 1024 * 1024 })).trim();
  const git = args => run('/usr/bin/git', args);
  let githubTool;
  const gh = args => {
    try { githubTool ||= (deps.resolveGithubCliImpl || resolveGithubCli)({ fsImpl: disk }); }
    catch (_) { fail('local-state'); }
    let binary;
    try { binary = githubTool.verify(); } catch (_) { fail('local-state'); }
    return run(binary, args);
  };
  const authorityExec = (command, args, options) => {
    const binary = command === 'git' ? '/usr/bin/git' : command === process.execPath ? process.execPath : null;
    if (!binary) fail('argument');
    return exec(binary, args, { ...options, shell: false, stdio: ['pipe', 'pipe', 'pipe'],
      maxBuffer: 16 * 1024 * 1024 });
  };
  const remote = deps.remote || (async ({ endpoint, method = 'GET', fields = {} }) => {
    const args = ['api', '--hostname', 'github.com', '--method', method, endpoint];
    for (const [key, value] of Object.entries(fields)) args.push('-f', `${key}=${value}`);
    try { return JSON.parse(gh(args)); }
    catch (error) {
      // gh writes GitHub's JSON error envelope to stdout. Read only its numeric
      // status; never match or return arbitrary human-readable error messages.
      let status;
      try { status = Number(JSON.parse(String(error.stdout)).status); } catch (_) { /* unknown */ }
      const bounded = new Error('Remote unavailable.');
      if ([401, 403, 404, 409, 422].includes(status)) bounded.status = status;
      throw bounded;
    }
  });
  const capture = () => (deps.captureCandidateImpl || captureCandidate)({ cwd });
  const commands = ALL_STAGE_COMMANDS.map(commandIdentity);
  const now = deps.now || Date.now;
  let busy = false;
  function acceptance(candidate = capture()) {
    const receipt = (deps.receiptStoreImpl || receiptStore)(cwd).read();
    if (!(deps.reusableReceiptImpl || reusableReceipt)(receipt, candidate,
      { now: now(), boot: (deps.bootIdImpl || bootId)(), commands })) fail('receipt');
    if (!oid(candidate.comparisonBase) || receipt.comparisonBase !== candidate.comparisonBase) fail('receipt');
    return { candidateTree: candidate.candidateTree, fingerprint: candidate.fingerprint,
      comparisonBase: candidate.comparisonBase, runId: receipt.runId };
  }
  async function pinState(options = {}) {
    const base = ref(options.base || 'master');
    if (base !== 'master') fail('base');
    const branch = ref(git(['symbolic-ref', '--short', 'HEAD']));
    git(['check-ref-format', '--branch', base]);
    git(['check-ref-format', '--branch', branch]);
    const repo = repository(git(['remote', 'get-url', 'origin']));
    // A pushurl may differ from the fetch URL, including multiple destinations.
    const pushUrls = git(['remote', 'get-url', '--push', '--all', 'origin']).split('\n');
    if (pushUrls.length !== 1 || repository(pushUrls[0]) !== repo) fail('argument');
    if (options.repo && options.repo !== repo || !slug(repo)) fail('argument');
    const head = git(['rev-parse', '--verify', 'HEAD^{commit}']);
    const tree = git(['rev-parse', '--verify', 'HEAD^{tree}']);
    const data = await remote({ endpoint: `repos/${repo}/git/ref/heads/${encodeURIComponent(base)}` });
    const baseOid = data.object?.sha;
    if (![head, tree, baseOid].every(oid)) fail('local-state');
    return { repo, head, tree, branch, base, baseOid };
  }
  async function assertPin(pin) {
    if (!pin || !slug(pin.repo) || ![pin.head, pin.tree, pin.baseOid].every(oid)) fail('argument');
    same(pin, await pinState(pin));
    const accepted = acceptance();
    if (accepted.candidateTree !== pin.tree) fail('tree');
    if (accepted.comparisonBase !== pin.baseOid) fail('base');
  }
  async function protection(pin) {
    let rules, branchRules, state = 'unknown';
    try {
      rules = await remote({ endpoint: `repos/${pin.repo}/branches/${encodeURIComponent(pin.base)}/protection` });
      if (rules && Object.hasOwn(rules, 'required_status_checks')
        && Object.hasOwn(rules, 'required_pull_request_reviews')) state = 'configured';
    } catch (error) {
      state = error?.status === 403 ? 'unavailable-403' : 'unknown';
    }
    // Rulesets are independent evidence. Missing classic fields must never erase
    // returned requirements, nor prevent querying another applicable policy source.
    try {
      const observed = await remote({ endpoint: `repos/${pin.repo}/rules/branches/${encodeURIComponent(pin.base)}` });
      if (Array.isArray(observed)) branchRules = observed;
      else if (state === 'configured') state = 'unknown';
    } catch (_) { if (state === 'configured') state = 'unknown'; }
    return { state, ...(rules ? { rules } : {}), ...(branchRules ? { branchRules } : {}) };
  }
  async function list(endpoint) {
    const result = [];
    for (let page = 1; page <= 20; page++) {
      const response = await remote({ endpoint: `${endpoint}${endpoint.includes('?') ? '&' : '?'}per_page=100&page=${page}` });
      const entries = Array.isArray(response) ? response : response?.check_runs;
      if (!Array.isArray(entries)) fail('remote');
      result.push(...entries);
      if (entries.length < 100) return result;
    }
    fail('remote');
  }
  async function pull(pin, number) {
    if (!Number.isSafeInteger(number) || number <= 0) fail('argument');
    const pr = await remote({ endpoint: `repos/${pin.repo}/pulls/${number}` });
    if (pr.head?.sha !== pin.head || pr.head?.repo?.full_name !== pin.repo || pr.head?.ref !== pin.branch) fail('head');
    if (pr.base?.ref !== pin.base || pr.base?.sha !== pin.baseOid || pr.base?.repo?.full_name !== pin.repo) fail('base');
    if (pr.state !== 'open' || pr.draft) fail('pr');
    return pr;
  }
  const api = {
    async inspect(options = {}) {
      const pin = await pinState(options);
      let accepted;
      try { accepted = acceptance(); } catch (_) { accepted = { reusable: false }; }
      return { ok: true, pin, acceptance: accepted, protection: await protection(pin) };
    },
    async validate(options = {}) {
      const result = await (deps.ensureFullGateImpl || ensureFullGate)({ cwd,
        force: options.force === true, signal: options.signal });
      if (result?.success !== true) fail('receipt');
      const accepted = acceptance();
      if (accepted.candidateTree !== result.candidateTree || accepted.fingerprint !== result.fingerprint
        || accepted.runId !== result.runId) fail('receipt');
      return { ok: true, acceptance: accepted, reused: result.reused === true };
    },
    async push({ pin } = {}) {
      await assertPin(pin);
      const remoteRef = `refs/heads/${pin.branch}`;
      const output = git(['ls-remote', '--refs', 'origin', remoteRef]);
      const old = output ? output.split(/\s+/)[0] : '0'.repeat(pin.head.length);
      if (!oid(old)) fail('remote');
      const result = await (deps.runPrePushImpl || runPrePush)({ cwd,
        input: `${remoteRef} ${pin.head} ${remoteRef} ${old}\n`, execImpl: authorityExec,
        contextChecksImpl: options => runCommitChecks({ ...options, execImpl: authorityExec }) });
      if (result?.ok !== true || result.tree !== pin.tree) fail('push');
      await assertPin(pin);
      if (git(['ls-remote', '--refs', 'origin', remoteRef]) !== output) fail('concurrent');
      git(['-c', 'remote.origin.mirror=false', '-c', 'push.followTags=false',
        '-c', 'push.recurseSubmodules=no', 'push', '--porcelain', '--no-force', 'origin', `${pin.head}:${remoteRef}`]);
      if (git(['ls-remote', '--refs', 'origin', remoteRef]).split(/\s+/)[0] !== pin.head) fail('head');
      return { ok: true, pushed: true, pin };
    },
    async pr({ pin, title, body } = {}) {
      await assertPin(pin);
      if (typeof title !== 'string' || !title || title.length > 256
        || typeof body !== 'string' || Buffer.byteLength(body) > 1024 * 1024) fail('argument');
      const remoteHead = await remote({ endpoint: `repos/${pin.repo}/git/ref/heads/${encodeURIComponent(pin.branch)}` });
      if (remoteHead.object?.sha !== pin.head) fail('head');
      const query = `repos/${pin.repo}/pulls?state=open&head=${encodeURIComponent(pin.repo.split('/')[0] + ':' + pin.branch)}&base=${encodeURIComponent(pin.base)}`;
      const existing = await list(query);
      if (existing.length > 1) fail('pr');
      if (existing.length) {
        await pull(pin, existing[0].number);
        return { ok: true, number: existing[0].number, created: false, pin };
      }
      const dir = disk.mkdtempSync(path.join(os.tmpdir(), 'source-pr-'));
      try {
        disk.chmodSync(dir, 0o700);
        const file = path.join(dir, 'body.md');
        disk.writeFileSync(file, body, { mode: 0o600, flag: 'wx' });
        await assertPin(pin);
        gh(['pr', 'create', '--repo', pin.repo, '--head', pin.branch, '--base', pin.base,
          '--title', title, '--body-file', file]);
      } finally { disk.rmSync(dir, { recursive: true, force: true }); }
      const created = await list(query);
      if (created.length !== 1) fail('pr');
      await pull(pin, created[0].number);
      return { ok: true, number: created[0].number, created: true, pin };
    },
    async merge({ pin, number, operatorAcknowledgment, reviewPolicy, localReview } = {}) {
      if (reviewPolicy !== undefined && reviewPolicy !== POLICY) fail('argument');
      const useLocal = reviewPolicy === POLICY;
      // Snapshot caller-owned bindings before any async remote boundary.
      pin = Object.freeze({ ...pin });
      operatorAcknowledgment = operatorAcknowledgment && Object.freeze({ ...operatorAcknowledgment,
        requiredChecks: operatorAcknowledgment.requiredChecks?.map(check => typeof check === 'object' ? { ...check } : check) });
      localReview = localReview && Object.freeze({ ...localReview });
      await assertPin(pin);
      const pr = await pull(pin, number);
      const policy = await protection(pin);
      let required;
      let count = 1;
      let enforcement = 'server';
      if (policy.rules) {
        count = Math.max(1, policy.rules.required_pull_request_reviews?.required_approving_review_count || 1);
      }
      if (!useLocal && policy.state === 'configured' && policy.rules.required_pull_request_reviews
        && policy.rules.enforce_admins?.enabled === true) {
        const checks = policy.rules.required_status_checks;
        required = checks === null ? [] : checks?.checks || checks?.contexts;
      } else {
        const ack = operatorAcknowledgment;
        if (!ack || ack.acknowledged !== true || !Array.isArray(ack.requiredChecks)) fail('protection');
        for (const key of ['repo', 'head', 'tree', 'base', 'baseOid']) if (ack[key] !== pin[key]) fail('protection');
        const user = await remote({ endpoint: 'user' });
        const repo = await remote({ endpoint: `repos/${pin.repo}` });
        if (ack.owner !== user.login || repo.owner?.login !== user.login || repo.permissions?.admin !== true) fail('protection');
        required = ack.requiredChecks;
        if (policy.rules) {
          const known = policy.rules.required_status_checks;
          if (known !== null && !Array.isArray(known?.checks || known?.contexts)) fail('protection');
          required = required.concat(known?.checks || known?.contexts || []);
          // Operator assertion cannot manufacture CODEOWNERS/team approval evidence.
          if (policy.rules.required_pull_request_reviews?.require_code_owner_reviews) fail('protection');
        }
        enforcement = 'operator-only';
      }
      if (useLocal) localPolicyAllowed(policy, operatorAcknowledgment, now());
      for (const rule of policy.branchRules || []) {
        if (rule.type === 'required_status_checks') {
          const contexts = rule.parameters?.required_status_checks;
          if (!Array.isArray(contexts)) fail('protection');
          required = required.concat(contexts.map(check => ({ context: check.context, app_id: check.integration_id })));
        }
        if (rule.type === 'pull_request') {
          const minimum = rule.parameters?.required_approving_review_count;
          if (!Number.isSafeInteger(minimum) || minimum < 0) fail('protection');
          count = Math.max(count, minimum);
        }
      }
      const reviews = await list(`repos/${pin.repo}/pulls/${number}/reviews`);
      if (changesRequested(reviews)) fail('review');
      const eligible = [];
      for (const login of useLocal ? [] : new Set(reviews.filter(review => review.user?.type === 'User').map(review => review.user.login))) {
        const permission = await remote({ endpoint: `repos/${pin.repo}/collaborators/${encodeURIComponent(login)}/permission` });
        if (['admin', 'write', 'maintain'].includes(permission.permission)) {
          eligible.push(...reviews.filter(review => review.user.login === login));
        }
      }
      let artifactIdentity;
      const verifyArtifact = () => verifyLocalReview({ disk, review: localReview, pin, accepted: acceptance(),
        ack: operatorAcknowledgment, author: pr.user?.login, uid: (deps.getUidImpl || process.getuid)() });
      if (useLocal) artifactIdentity = verifyArtifact();
      else if (!reviewSatisfied(eligible, pin, pr.user?.login, count)) fail('review');
      let runs, statuses;
      try {
        runs = await list(`repos/${pin.repo}/commits/${pin.head}/check-runs`);
        statuses = await list(`repos/${pin.repo}/commits/${pin.head}/statuses`);
      } catch (_) { fail('checks-unknown'); }
      checksSatisfied(runs, statuses, required);
      await assertPin(pin);
      await pull(pin, number);
      if (useLocal) {
        const currentPolicy = await protection(pin);
        localPolicyAllowed(currentPolicy, operatorAcknowledgment, now());
        if (JSON.stringify(currentPolicy) !== JSON.stringify(policy)) fail('protection');
        if (changesRequested(await list(`repos/${pin.repo}/pulls/${number}/reviews`))) fail('review');
        const retained = verifyArtifact();
        if (retained.dev !== artifactIdentity.dev || retained.ino !== artifactIdentity.ino
          || retained.sha256 !== artifactIdentity.sha256) fail('review');
      }
      const result = await remote({ endpoint: `repos/${pin.repo}/pulls/${number}/merge`, method: 'PUT',
        fields: { sha: pin.head, merge_method: 'squash' } });
      if (result.merged !== true || !oid(result.sha)) fail('merge');
      const reviewEvidence = useLocal ? { policy: POLICY, artifactSha256: localReview.artifactSha256,
        reviewerIdentity: localReview.reviewerIdentity, reviewerSession: localReview.reviewerSession } : { policy: 'github-independent' };
      try {
        const merged = await remote({ endpoint: `repos/${pin.repo}/pulls/${number}` });
        const commit = await remote({ endpoint: `repos/${pin.repo}/git/commits/${result.sha}` });
        const base = await remote({ endpoint: `repos/${pin.repo}/git/ref/heads/${encodeURIComponent(pin.base)}` });
        const identity = merged.merged === true && merged.merge_commit_sha === result.sha && commit.sha === result.sha;
        const baseMoved = commit.parents?.length !== 1 || commit.parents[0].sha !== pin.baseOid;
        const blocked = !identity || baseMoved || commit.tree?.sha !== pin.tree || base.object?.sha !== result.sha;
        return { ok: true, merged: true, mergedCommit: result.sha, mergedTree: oid(commit.tree?.sha) ? commit.tree.sha : null,
          baseMoved, enforcement, reviewPolicy: reviewEvidence.policy, reviewEvidence,
          remotePolicyState: policy.state, releaseHandoffBlocked: blocked };
      } catch (_) {
        return { ok: true, merged: true, mergedCommit: result.sha, enforcement, reviewEvidence,
          remotePolicyState: policy.state, releaseHandoffBlocked: true };
      }
    }
  };
  return Object.fromEntries(Object.entries(api).map(([name, method]) => [name, async (...args) => {
    if (busy) return failure({ sourceCategory: 'concurrent' });
    busy = true;
    try { return await method(...args); } catch (error) { return failure(error); }
    finally { busy = false; }
  }]));
}
module.exports = { createSourceDelivery };
