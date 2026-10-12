'use strict';

// Cohesive extraction of the cohort's resident profile-authority service
// composition. Behavior is preserved exactly: the same real baseline mutation
// lock, the same loadAuthority/tPathsFor cost accounting and the same locked
// put/delete handlers. It is wired back by the cohort module with a lazy cohort
// getter so it can authenticate the writer without a load-order cycle.

const path = require('path');
const { withFileMutationLock } = require('../../../lib/fs-mutation-lock');
const { createResidentProfileAuthorityService } = require('../../../lib/services/resident-profile-authority');
const { RESIDENT_ID } = require('../../../lib/resident-profile-schema');
const { assertTerrariumInRegistry } = require('./pilot-file-registry');
const { handleProfilePutLocked, handleProfileDeleteLocked } = require('./pilot-file-profile');

function createCohortProfileService({
  fs, roots, registry, incarnations, intentsDir, pubsDir, publicationsMap,
  processedTransactions, seqState, costs, fault, getCohort, activeProfileContextsByLock
}) {
  return createResidentProfileAuthorityService({
    fs,
    profileRoot: roots.R,
    notesDir: roots.N,
    loadAuthority: (tid) => {
      assertTerrariumInRegistry(registry, tid);
      const bPath = path.join(roots.N, tid, 'enclosure_baseline.json');
      costs.meta.count += 1;
      const bBytes = fs.readFileSync(bPath);
      costs.sourceReads.count += 1;
      costs.sourceReads.bytes += bBytes.length;
      return JSON.parse(bBytes.toString('utf8'));
    },
    tPathsFor: (tid) => {
      assertTerrariumInRegistry(registry, tid);
      return { baselineJsonFile: path.join(roots.N, tid, 'enclosure_baseline.json') };
    },
    withBaselineMutationLock: async (lockFile, fn, options = {}) => {
      const callCtx = options.pilotContext || activeProfileContextsByLock.get(lockFile);
      return withFileMutationLock(lockFile, async () => {
        require('./pilot-component-bootstrap').assertAuthenticatedFileWriter(getCohort());
        if (!callCtx) return fn();
        if (callCtx.type === 'put') {
          return handleProfilePutLocked({
            ctx: callCtx, fn, roots, incarnations, intentsDir, pubsDir,
            publicationsMap, processedTransactions, seqState, costs, fault
          });
        }
        return handleProfileDeleteLocked({
          ctx: callCtx, fn, roots, incarnations, intentsDir, pubsDir,
          publicationsMap, processedTransactions, seqState, costs, fault
        });
      }, options);
    },
    lifecycleRepairFence: async () => {},
    terrariumIdPattern: /^[a-zA-Z0-9_-]+$/,
    residentIdPattern: RESIDENT_ID
  });
}

module.exports = { createCohortProfileService };
