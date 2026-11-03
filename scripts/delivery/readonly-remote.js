'use strict';

const { createSourceCommand } = require('./source-command');

const REF_ENDPOINT = /^repos\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/git\/ref\/heads\/master$/;
const PULL_ENDPOINT = /^repos\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pulls\/([1-9]\d{0,9})$/;
const COMMIT_ENDPOINT = /^repos\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/git\/commits\/([a-f0-9]{40})$/;

function createReadonlyRemote({ cwd, signal, home, repository, allowHistorical = false, resolveGithubCliImpl, runImpl } = {}) {
  if (allowHistorical && (typeof repository !== 'string' || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository))) {
    throw new Error('Read-only repository binding refused.');
  }
  const command = createSourceCommand({ cwd, signal, home, resolveGithubCliImpl, runImpl });
  return async function readonlyRemote(request = {}) {
    if (!request || typeof request !== 'object' || Array.isArray(request) ||
        Object.keys(request).some(key => !['endpoint', 'method', 'fields'].includes(key))) {
      throw new Error('Read-only remote request refused.');
    }
    const { endpoint, method = 'GET', fields } = request;
    if (method !== 'GET' || fields !== undefined || typeof endpoint !== 'string' || endpoint.length > 256) {
      throw new Error('Read-only remote request refused.');
    }
    const refMatch = REF_ENDPOINT.exec(endpoint);
    const pullMatch = allowHistorical ? PULL_ENDPOINT.exec(endpoint) : null;
    const commitMatch = allowHistorical ? COMMIT_ENDPOINT.exec(endpoint) : null;
    if ((!refMatch || allowHistorical && refMatch[1] !== repository) &&
        (!pullMatch || pullMatch[1] !== repository) && (!commitMatch || commitMatch[1] !== repository)) {
      throw new Error('Read-only remote request refused.');
    }
    try {
      return JSON.parse(await command.gh(['api', '--hostname', 'github.com', '--method', 'GET', endpoint]));
    } catch (_) {
      throw new Error('Read-only remote unavailable.');
    }
  };
}

module.exports = { createReadonlyRemote, REF_ENDPOINT, PULL_ENDPOINT, COMMIT_ENDPOINT };
