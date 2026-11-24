'use strict';

// Test-only producer for the immutable v1 reader. It cannot adopt a checkout.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { fsyncDirectory } = require('../../lib/atomic-write');
const { writeExclusivePrivateFile } = require('../../scripts/delivery/admin-store-private');
const { inspectUnboundTerminalEvidence } = require('../../scripts/delivery/source-supervision-evidence');
const { assertSourceSupervisionAdmission } = require('../../scripts/delivery/source-supervision-admission');
const { LIVE, ARCHIVE, CAPACITY, ID, JSON_LIMIT, absent, directoryIdentity, hash, memberState, readNames,
  readCanonical, readSourceSupervisionRetirementView } = require('../../scripts/delivery/source-supervision-retirement-view');
const { verifySourceRetentionTestRepository } = require('./source-retention-test-repository');

const fail = () => { throw new Error('Legacy retirement fixture unavailable.'); };
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
const renameNoReplace = `import ctypes, os, sys
rename = ctypes.CDLL(None, use_errno=True).renameat2
rename.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
rename.restype = ctypes.c_int
sys.exit(0 if rename(-100, os.fsencode(sys.argv[1]), -100, os.fsencode(sys.argv[2]), 1) == 0 else 1)
`;

function moveNoReplace(source, destination) {
  execFileSync('/usr/bin/python3', ['-I', '-S', '-B', '-c', renameNoReplace, source, destination], {
    stdio: 'ignore', timeout: 5000, killSignal: 'SIGKILL', env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' }
  });
}

function legacyArchiveFixtureWriter(repository, { fullSize = CAPACITY } = {}) {
  const common = verifySourceRetentionTestRepository(repository), cwd = repository.cwd;
  if (fullSize !== 256 && fullSize !== CAPACITY) fail();
  const live = path.join(common, LIVE), archive = path.join(common, ARCHIVE), plans = new WeakMap();
  function inventory(inodes) {
    return readNames(live, fullSize).map(id => {
      if (!ID.test(id)) fail();
      return [id, directoryIdentity(path.join(live, id), inodes)];
    });
  }
  function entry(id, inodes) {
    const evidence = inspectUnboundTerminalEvidence(cwd, id);
    const state = memberState(path.join(live, id), evidence.sequence, inodes);
    if (!same(evidence.identity, state.identity) || !same(evidence.files, state.files.map(file => [file.name, file.sha256]))) fail();
    return { requestId: id, evidenceDigest: evidence.digest, sequence: evidence.sequence, identity: state.identity,
      filesDigest: hash(JSON.stringify(state.files)) };
  }
  function check(lease) {
    verifySourceRetentionTestRepository(repository);
    if (!absent(path.join(common, 'delivery-source-v1'))) fail();
    if (lease !== undefined && assertSourceSupervisionAdmission(lease, cwd, 'maintenance') !== common) fail();
  }
  function plan(ids) {
    check();
    if (!absent(archive) || !Array.isArray(ids) || ids.length !== 2 || new Set(ids).size !== 2 ||
        ids.some(id => typeof id !== 'string' || !ID.test(id))) fail();
    const inodes = new Map(), scope = { common: directoryIdentity(common, inodes), live: directoryIdentity(live, inodes) };
    const before = inventory(inodes);
    if (scope.live.device !== scope.common.device || before.length !== fullSize) fail();
    const entries = [...ids].sort().map(id => entry(id, inodes));
    if (!same(inventory(inodes), before)) fail();
    const snapshot = hash(JSON.stringify({ scope, before, entries }));
    const token = Object.freeze({ snapshot });
    plans.set(token, { scope, entries, before, inodes });
    return token;
  }
  function apply(lease, token, fault = () => {}) {
    const state = plans.get(token);
    if (!state || !lease) fail();
    plans.delete(token);
    check(lease);
    const { scope, entries, before, inodes } = state, moved = new Map();
    if (!same(inventory(inodes), before)) fail();
    fs.mkdirSync(archive, { mode: 0o700 }); fsyncDirectory(fs, common);
    const archiveId = directoryIdentity(archive, inodes);
    if (archiveId.device !== scope.live.device) fail();
    const write = (name, value) => {
      const bytes = JSON.stringify(value);
      writeExclusivePrivateFile(path.join(archive, name), bytes, { maxBytes: JSON_LIMIT, inodeMap: inodes });
      return hash(bytes);
    };
    const intentDigest = write('intent.json', { version: 1, scope, snapshot: token.snapshot, archive: archiveId, entries });
    for (const candidate of entries) {
      fault(); // Only fault injection; cannot grant ownership or skip any check.
      check(lease);
      const { requestId, sequence, identity, filesDigest } = candidate;
      if (!same(directoryIdentity(archive, inodes), archiveId) || !same(inventory(inodes), before.filter(([id]) => !moved.has(id))) ||
          !same(entry(requestId, inodes), candidate) || readCanonical(archive, 'intent.json', inodes).digest !== intentDigest) fail();
      const from = path.join(live, requestId), to = path.join(archive, requestId);
      moveNoReplace(from, to);
      fsyncDirectory(fs, live); fsyncDirectory(fs, archive);
      const actual = memberState(to, sequence, inodes);
      if (!absent(from) || !same(actual.identity, identity) || hash(JSON.stringify(actual.files)) !== filesDigest) fail();
      moved.set(requestId, write(`${requestId}.moved.json`, { version: 1, intentDigest, entry: candidate }));
    }
    check(lease);
    if (!same(inventory(inodes), before.filter(([id]) => !moved.has(id)))) fail();
    write('complete.json', { version: 1, intentDigest, moves: [...moved.values()] });
    return readSourceSupervisionRetirementView(common);
  }
  return Object.freeze({ plan, apply });
}

module.exports = { legacyArchiveFixtureWriter };
