'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { isStrictSemver, isFullRevision, readLedger, assertLedgerIntegrity } = require('../../lib/services/release-ledger');
const { repository } = require('./source-state');
const { createSourceJournal } = require('./source-journal');

const GIT_ENV = Object.freeze({
  PATH: '/usr/bin:/bin',
  LC_ALL: 'C',
  GIT_OPTIONAL_LOCKS: '0',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null'
});

const MAX_BODY_BYTES = 65536; // 64 KiB
const MAX_LEDGER_BYTES = 4 * 1024 * 1024; // 4 MiB

function safeGitCall(exec, args, cwd) {
  try {
    const output = exec('/usr/bin/git', args, {
      cwd,
      env: GIT_ENV,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 15000
    });
    return typeof output === 'string' || Buffer.isBuffer(output) ? String(output).trim() : null;
  } catch (_) {
    return null;
  }
}

function resolveRepository(exec, cwd) {
  const rawUrl = safeGitCall(exec, ['remote', 'get-url', 'origin'], cwd);
  if (!rawUrl) return null;
  try {
    return repository(rawUrl);
  } catch (_) {
    return null;
  }
}

function isGitAncestor(revision, targetSha, { cwd, exec }) {
  if (!isFullRevision(revision) || !isFullRevision(targetSha)) {
    return 'unknown';
  }
  try {
    exec('/usr/bin/git', ['cat-file', '-e', `${revision}^{commit}`], { cwd, env: GIT_ENV, stdio: 'ignore' });
    exec('/usr/bin/git', ['cat-file', '-e', `${targetSha}^{commit}`], { cwd, env: GIT_ENV, stdio: 'ignore' });
  } catch (_) {
    return 'unknown';
  }
  if (revision === targetSha) return true;
  try {
    exec('/usr/bin/git', ['merge-base', '--is-ancestor', revision, targetSha], { cwd, env: GIT_ENV, stdio: 'ignore' });
    return true;
  } catch (err) {
    if (err.status === 1) return false;
    return 'unknown';
  }
}

function validateHealthUrl(urlStr) {
  if (typeof urlStr !== 'string') {
    const err = new Error('Invalid healthUrl format.');
    err.code = 'INVALID_HEALTH_URL';
    throw err;
  }
  let parsed;
  try {
    parsed = new URL(urlStr);
  } catch (_) {
    const err = new Error('Invalid healthUrl format.');
    err.code = 'INVALID_HEALTH_URL';
    throw err;
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password ||
      parsed.search || parsed.hash || parsed.pathname !== '/api/version') {
    const err = new Error('Invalid healthUrl format.');
    err.code = 'INVALID_HEALTH_URL';
    throw err;
  }
  return parsed.toString();
}

async function readBoundedBody(response, controller) {
  if (!response.body || typeof response.body.getReader !== 'function') throw new Error('RELEASE_BODY_UNAVAILABLE');
  const reader = response.body.getReader();
  const chunks = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!(value instanceof Uint8Array) || bytes + value.byteLength > MAX_BODY_BYTES) {
        controller.abort();
        await reader.cancel();
        throw new Error('RELEASE_BODY_LIMIT');
      }
      bytes += value.byteLength;
      chunks.push(Buffer.from(value));
    }
    const body = Buffer.concat(chunks, bytes);
    const text = body.toString('utf8');
    if (!Buffer.from(text, 'utf8').equals(body)) throw new Error('RELEASE_BODY_ENCODING');
    return text;
  } finally { reader.releaseLock(); }
}

async function fetchLiveTarget(healthUrl, { fetchImpl, signal }) {
  if (!healthUrl) return null;
  const validUrl = validateHealthUrl(healthUrl);
  if (!fetchImpl) return { ok: false, status: 'unknown' };

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 10000);
  const onAbort = () => controller.abort();
  if (signal) signal.addEventListener('abort', onAbort, { once: true });
  if (signal?.aborted) controller.abort();

  try {
    const res = await fetchImpl(validUrl, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      redirect: 'error',
      signal: controller.signal
    });
    if (!res.ok) {
      controller.abort();
      return { ok: false, status: Number.isSafeInteger(res.status) && res.status >= 100 && res.status <= 599 ? res.status : 'unknown' };
    }

    const text = await readBoundedBody(res, controller);

    const data = JSON.parse(text);
    if (!data || typeof data !== 'object' || Array.isArray(data)) return { ok: false, status: 'unknown' };

    // Validate closed bounded live payload
    if (!isStrictSemver(data.version) || !isFullRevision(data.revision) ||
        !Number.isSafeInteger(data.appDataFormatVersion) || data.appDataFormatVersion < 1) {
      return { ok: false, status: 'unknown' };
    }

    return {
      ok: true,
      version: data.version,
      revision: data.revision,
      appDataFormatVersion: data.appDataFormatVersion,
      containsRevision: 'unknown'
    };
  } catch (_) {
    return { ok: false, status: 'unknown' };
  } finally {
    clearTimeout(timeoutId);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}

function readLedgerBytes(file, disk) {
  const before = disk.lstatSync(file);
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 ||
      before.size > MAX_LEDGER_BYTES || disk.realpathSync(file) !== file) throw new Error('RELEASE_LEDGER_UNSAFE');
  const fd = disk.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const opened = disk.fstatSync(fd);
    if (opened.dev !== before.dev || opened.ino !== before.ino || opened.size !== before.size ||
        opened.mode !== before.mode || opened.nlink !== 1) throw new Error('RELEASE_LEDGER_CHANGED');
    const bytes = Buffer.alloc(opened.size + 1);
    let size = 0, count;
    while (size < bytes.length && (count = disk.readSync(fd, bytes, size, bytes.length - size, null))) size += count;
    const after = disk.fstatSync(fd), current = disk.lstatSync(file);
    if (size !== opened.size || after.size !== opened.size || after.mtimeMs !== opened.mtimeMs ||
        after.ctimeMs !== opened.ctimeMs || current.dev !== opened.dev || current.ino !== opened.ino ||
        current.nlink !== 1 || current.mode !== opened.mode) throw new Error('RELEASE_LEDGER_CHANGED');
    const text = bytes.subarray(0, size).toString('utf8');
    if (!Buffer.from(text).equals(bytes.subarray(0, size))) throw new Error('RELEASE_LEDGER_ENCODING');
    return text;
  } finally { disk.closeSync(fd); }
}

function checkReleaseLedger(cwd, version, revision, disk) {
  const ledgerPath = path.join(cwd, 'release-ledger.jsonl');
  try {
    const content = readLedgerBytes(ledgerPath, disk);
    const entries = readLedger(content);
    assertLedgerIntegrity(entries);

    for (const entry of entries) {
      if (entry.version === version) {
        return entry.revision === revision ? 'reserved-matching' : 'collision';
      }
    }
    return 'available';
  } catch (_) {
    return 'unknown';
  }
}

function checkGitTag(cwd, version, exec) {
  const tagOutput = safeGitCall(exec, ['tag', '-l', `v${version}`, version], cwd);
  if (tagOutput === null) return 'unknown';
  return tagOutput.length > 0 ? 'exists' : 'available';
}

function inspectSourceJournal(cwd, disk, exec, sourceJournalImpl) {
  if (sourceJournalImpl?.status) {
    try {
      const records = sourceJournalImpl.status();
      return evaluateJournalRecords(records);
    } catch (_) {
      return 'unknown';
    }
  }
  try {
    const commonDir = safeGitCall(exec, ['rev-parse', '--path-format=absolute', '--git-common-dir'], cwd);
    if (!commonDir || !path.isAbsolute(commonDir)) return 'unknown';
    const journal = createSourceJournal({
      cwd,
      fsImpl: disk,
      commonDir: path.resolve(commonDir)
    });
    const records = journal.status();
    return evaluateJournalRecords(records);
  } catch (_) {
    return 'unknown';
  }
}

function evaluateJournalRecords(records) {
  if (!Array.isArray(records)) return 'unknown';
  if (records.length === 0) return 'none-observed';

  for (const item of records) {
    if (!item || !['alive', 'different-owner', 'unknown'].includes(item.ownerLiveness) ||
        !['current', 'historical-or-prepared', 'absent', 'uncertain'].includes(item.coordinationState) ||
        ![null, 'verified', 'rejected', 'unknown'].includes(item.outcome)) return 'unknown';
    if (item.coordinationState === 'uncertain' || item.ownerLiveness === 'unknown') return 'unknown';
    if (item.coordinationState === 'current') return item.ownerLiveness === 'alive' ? 'active' : 'unresolved';
    if (item.cleanupUncertain === true || item.cleanupState === 'started' || item.outcome === null) return 'unresolved';
  }
  return 'none-observed';
}

function computeNextAction({
  liveTarget,
  remoteSource,
  localTracking,
  versionAvailability,
  observedActivity
}) {
  if (liveTarget?.ok && liveTarget.containsRevision === true) {
    return 'verify-existing';
  }
  if (localTracking.fresh === false) {
    return 'refresh-source';
  }
  const hasBlockers = (
    versionAvailability.ledger !== 'available' ||
    versionAvailability.gitTag.local !== 'available' ||
    versionAvailability.gitTag.remote !== 'available' ||
    versionAvailability.registry !== 'available' ||
    observedActivity !== 'none-observed' ||
    remoteSource.head === 'unknown' ||
    remoteSource.containsRevision !== true ||
    localTracking.fresh !== true ||
    liveTarget === null ||
    !liveTarget.ok ||
    liveTarget.containsRevision === 'unknown'
  );
  if (hasBlockers) {
    return 'inspect-blockers';
  }
  return 'reserve';
}

async function previewRelease({
  cwd = process.cwd(),
  version,
  revision,
  healthUrl,
  signal,
  remote,
  fetchImpl = globalThis.fetch,
  execFileSyncImpl = execFileSync,
  fsImpl = fs,
  sourceJournalImpl
} = {}) {
  if (signal?.aborted) throw Object.assign(new Error('Release preview cancelled.'), { code: 'RELEASE_PREVIEW_CANCELLED' });
  if (!isFullRevision(revision)) {
    const err = new Error('Invalid postmerge revision schema: expected 40-character hex SHA.');
    err.code = 'INVALID_REVISION';
    err.category = 'argument';
    throw err;
  }
  if (!isStrictSemver(version)) {
    const err = new Error('Invalid release version schema: expected strict SemVer.');
    err.code = 'INVALID_VERSION';
    err.category = 'argument';
    throw err;
  }

  const exec = execFileSyncImpl;
  const disk = fsImpl;
  const repositoryName = resolveRepository(exec, cwd);

  const localTrackingHead = safeGitCall(exec, ['rev-parse', 'refs/remotes/origin/master'], cwd);

  let remoteHead = 'unknown';
  if (remote && repositoryName) {
    try {
      const data = await remote({ endpoint: `repos/${repositoryName}/git/ref/heads/master`, method: 'GET' });
      const sha = data?.object?.sha;
      if (isFullRevision(sha)) {
        remoteHead = sha;
      }
    } catch (_) {
      remoteHead = 'unknown';
    }
  }
  if (signal?.aborted) throw Object.assign(new Error('Release preview cancelled.'), { code: 'RELEASE_PREVIEW_CANCELLED' });

  let fresh = 'unknown';
  if (localTrackingHead && remoteHead !== 'unknown') {
    fresh = localTrackingHead === remoteHead;
  }

  const remoteContains = remoteHead !== 'unknown'
    ? isGitAncestor(revision, remoteHead, { cwd, exec })
    : 'unknown';

  const remoteSource = {
    repository: repositoryName,
    branch: 'master',
    head: remoteHead,
    containsRevision: remoteContains
  };

  const localTracking = {
    ref: 'refs/remotes/origin/master',
    head: localTrackingHead || 'unknown',
    fresh
  };

  let liveTarget = null;
  if (healthUrl) {
    liveTarget = await fetchLiveTarget(healthUrl, { fetchImpl, signal });
    if (liveTarget && liveTarget.ok && liveTarget.revision) {
      liveTarget.containsRevision = isGitAncestor(revision, liveTarget.revision, { cwd, exec });
    }
  }
  if (signal?.aborted) throw Object.assign(new Error('Release preview cancelled.'), { code: 'RELEASE_PREVIEW_CANCELLED' });

  const ledgerStatus = checkReleaseLedger(cwd, version, revision, disk);
  const tagLocalStatus = checkGitTag(cwd, version, exec);

  const versionAvailability = {
    ledger: ledgerStatus,
    gitTag: {
      local: tagLocalStatus,
      remote: 'unassessed'
    },
    gitTagLocal: tagLocalStatus,
    gitTagRemote: 'unassessed',
    registry: 'unassessed'
  };

  const observedActivity = inspectSourceJournal(cwd, disk, exec, sourceJournalImpl);

  const nextAction = computeNextAction({
    liveTarget,
    remoteSource,
    localTracking,
    versionAvailability,
    observedActivity
  });

  return {
    ok: true,
    version,
    revision,
    remoteSource,
    localTracking,
    liveTarget,
    versionAvailability,
    observedActivity,
    comprehensiveActivityAuthority: 'unknown',
    nextAction
  };
}

module.exports = {
  previewRelease,
  resolveRepository,
  isGitAncestor,
  validateHealthUrl
};
