'use strict';

const { oid } = require('./source-state');

// Shared by current postchecks and historical reconciliation. No live-base/open-PR guard here.
function exactMergeIdentity(pin, pull, commit) {
  return pull?.merged === true && pull.head?.sha === pin.head
    && pull.head?.ref === pin.branch && pull.head?.repo?.full_name === pin.repo
    && pull.base?.ref === pin.base && pull.base?.repo?.full_name === pin.repo
    && oid(pull.merge_commit_sha) && commit?.sha === pull.merge_commit_sha
    && commit.tree?.sha === pin.tree && commit.parents?.length === 1
    && commit.parents[0]?.sha === pin.baseOid;
}

async function readHistoricalMergeProof({ operation, readRemote }) {
  if (operation.kind !== 'merge' || !operation.phases.some(phase => phase.phase === 'intent')) throw new Error('Merge proof unavailable.');
  const number = operation.number || operation.phases.map(phase => phase.data.number).find(Boolean);
  if (!Number.isSafeInteger(number) || number < 1) throw new Error('Merge proof unavailable.');
  const { pin } = operation;
  const pull = await readRemote({ method: 'GET', endpoint: `repos/${pin.repo}/pulls/${number}` });
  if (!oid(pull?.merge_commit_sha)) throw new Error('Merge proof unavailable.');
  const commit = await readRemote({ method: 'GET', endpoint: `repos/${pin.repo}/git/commits/${pull.merge_commit_sha}` });
  if (!exactMergeIdentity(pin, pull, commit)) throw new Error('Merge proof unavailable.');
  return { ...pin, number, mergedCommit: commit.sha, mergedTree: commit.tree.sha, parent: commit.parents[0].sha };
}

/** GET-only historical observation. No operation callbacks or journal mutation are accepted. */
async function reconcileSourceOperation({ journal, operationId, readRemote }) {
  const operation = journal.read(operationId);
  const { pin } = operation;
  const result = { operationId, kind: operation.kind, effect: 'unknown', observation: 'inconclusive',
    attribution: 'unproven', authority: false, releaseHandoffBlocked: true };
  const get = endpoint => readRemote({ method: 'GET', endpoint });
  try {
    if (!operation.phases.some(phase => phase.phase === 'intent')) return result;
    if (operation.kind === 'push') {
      const remote = await get(`repos/${pin.repo}/git/ref/heads/${encodeURIComponent(pin.branch)}`);
      return { ...result, observation: remote?.object?.sha === pin.head ? 'desired-state-observed' : 'conflicting' };
    }
    let number = operation.number || operation.phases.map(phase => phase.data.number).find(Boolean);
    if (!number) {
      const pulls = await get(`repos/${pin.repo}/pulls?state=all&head=${encodeURIComponent(pin.repo.split('/')[0] + ':' + pin.branch)}&base=${encodeURIComponent(pin.base)}&per_page=100`);
      if (!Array.isArray(pulls) || pulls.length >= 100) return result;
      const matches = pulls.filter(pull => pull.head?.sha === pin.head && pull.head?.repo?.full_name === pin.repo
        && pull.head?.ref === pin.branch && pull.base?.ref === pin.base && pull.base?.repo?.full_name === pin.repo);
      if (matches.length !== 1) return { ...result, observation: matches.length > 1 ? 'conflicting' : 'inconclusive' };
      number = matches[0].number;
    }
    if (!Number.isSafeInteger(number) || number < 1) return result;
    const pull = await get(`repos/${pin.repo}/pulls/${number}`);
    const matches = pull?.head?.sha === pin.head && pull.head?.repo?.full_name === pin.repo
      && pull.head?.ref === pin.branch && pull.base?.ref === pin.base && pull.base?.repo?.full_name === pin.repo;
    if (!matches) return { ...result, observation: 'conflicting' };
    if (operation.kind === 'pr') return { ...result, number, observation: 'desired-state-observed' };
    if (!pull.merged || !oid(pull.merge_commit_sha)) return result;
    const commit = await get(`repos/${pin.repo}/git/commits/${pull.merge_commit_sha}`);
    if (!exactMergeIdentity(pin, pull, commit)) return { ...result, observation: 'conflicting' };
    const evidence = { number, mergedCommit: commit.sha, mergedTree: commit.tree.sha, parent: commit.parents[0].sha };
    let currentBase;
    try { currentBase = await get(`repos/${pin.repo}/git/ref/heads/${encodeURIComponent(pin.base)}`); } catch (_) { /* retained merge still proven */ }
    return { ...result, ...evidence, effect: 'verified', observation: 'historical-verified',
      attribution: 'exact-merge-identity', currentBaseMatches: currentBase?.object?.sha === commit.sha };
  } catch (_) { return result; }
}

module.exports = { exactMergeIdentity, readHistoricalMergeProof, reconcileSourceOperation };
