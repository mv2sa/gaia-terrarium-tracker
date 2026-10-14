'use strict';

const { createCareConsumerProtocol } = require('./pilot-component-care-consumers');

function createAuthorityCareConsumers(deps) {
  let protocol = null;
  function getProtocol() {
    if (!protocol) {
      protocol = createCareConsumerProtocol({
        ...deps,
        assertReadRequestTransactionsClear,
        resolveFileContext: scope => scope?.fileContext ||
          (scope?.enrollment ? deps.assertEnrollmentCap(scope.enrollment).fileContext : null),
        withBoundCadence: (cohort, ticket, work, beforeAcquire) => deps.careAuthorityProtocol().withReadCadence(
          cohort, () => protocol.assertReadTicket(cohort, ticket), work, beforeAcquire, ticket
        )
      });
    }
    return protocol;
  }

  function assertReadRequestTransactionsClear({
    cohort, source, authority = null, enrollment = null, dbContext = null, lockBoundary = null
  } = {}) {
    if (!cohort || source?.fileCohort !== cohort || !source.dbLedger) {
      throw Object.assign(new Error('Care read requires its exact genuine source pair'), {
        code: 'CARE_READ_ADMISSION_REFUSED', reason: 'CARE_SOURCE_PAIR_NOT_ADMITTED'
      });
    }
    const db = require('./pilot-ledger').validateEnrolledPilotLedger(source.dbLedger);
    const context = dbContext || (enrollment ? deps.assertEnrollmentCap(enrollment).dbContext : null);
    if (context) require('./pilot-context').validatePilotContext(context, 'db', source.dbLedger);
    require('./pilot-file-cohort').validateEnrolledPilotCohort(cohort);
    if (deps.isBound(cohort)) {
      return deps.careAuthorityProtocol().assertSourcePair(cohort, source, authority, lockBoundary);
    }
    const costs = require('./pilot-file-cohort').getEnrolledPilotCohort(cohort)?.costCounters?.careCustody;
    if (lockBoundary && costs) {
      costs.lockEvents[lockBoundary === 'baseline' ? 'baselineAcquisitions' : 'observationCadences'] += 1;
    }
    if (db.db.inTransaction) {
      if (lockBoundary && costs) costs.lockEvents.sourceTransactionsActive += 1;
      throw Object.assign(new Error('Source transaction must finish before care filesystem cadence'), {
        code: 'SOURCE_TRANSACTION_ACTIVE'
      });
    }
    if (authority && deps.assertAuthorityInstance(authority).db.inTransaction) {
      if (lockBoundary && costs) costs.lockEvents.authorityTransactionsActive += 1;
      throw Object.assign(new Error('Authority transaction must finish before care filesystem cadence'), {
        code: 'AUTHORITY_TRANSACTION_ACTIVE'
      });
    }
    return true;
  }

  function assertAuthorityTransactionClear({ authority, cohort, lockBoundary = null } = {}) {
    const inst = deps.assertAuthorityInstance(authority);
    const costs = require('./pilot-file-cohort').getEnrolledPilotCohort(cohort)?.costCounters?.careCustody;
    if (lockBoundary && costs) {
      costs.lockEvents[lockBoundary === 'baseline' ? 'baselineAcquisitions' : 'observationCadences'] += 1;
      if (inst.db.inTransaction) costs.lockEvents.authorityTransactionsActive += 1;
    }
    if (inst.db.inTransaction) {
      throw Object.assign(new Error('Authority transaction must finish before care filesystem cadence'), {
        code: 'AUTHORITY_TRANSACTION_ACTIVE'
      });
    }
    return true;
  }

  const publicApi = Object.freeze({
    isCareCohortBound: deps.isBound,
    executeCareAppend: async (cohort, request) => {
      const journal = require('./pilot-file-cohort').consumeCareJournal(cohort);
      if (!journal) throw Object.assign(new Error('Care append requires the cohort-registered journal channel'), {
        code: 'CARE_AUTHORITY_REFUSED', reason: 'CARE_JOURNAL_UNREGISTERED'
      });
      const { runCareAppend } = require('./pilot-file-care');
      return deps.careAuthorityProtocol().execute(cohort, request, runCareAppend, journal);
    },
    readCareCustody: cohort => deps.careAuthorityProtocol().readCustodySanitized(cohort),
    assertCareSettled: cohort => deps.careAuthorityProtocol().assertSettledForHandoff(cohort),
    assertCarePendingBeforeBaseline: cohort => deps.isBound(cohort)
      ? deps.careAuthorityProtocol().assertPendingBeforeBaseline(cohort) : true,
    assertCareColdPendingClear: (authority, terrariumId) => deps.careAuthorityProtocol().assertColdPendingClear(authority, terrariumId),
    assertCareReadAdmission: (...args) => getProtocol().assertAdmission(...args),
    assertCareReadLockEntry: (...args) => getProtocol().assertLockEntry(...args),
    bindBootstrapCareSource: (...args) => getProtocol().bindBootstrapSource(...args),
    assertCareInventoryAdmission: (...args) => getProtocol().assertInventoryAdmission(...args),
    assertCareSeedMatchesLiveSource: (...args) => getProtocol().assertSeedMatchesLiveSource(...args),
    assertCareReadRequestTransactionsClear: assertReadRequestTransactionsClear,
    assertCareAuthorityTransactionClear: assertAuthorityTransactionClear,
    captureCareSeed: args => getProtocol().captureCareSeedFromArgs(args),
    enrollCareSources: args => getProtocol().enrollCareSourcesFromArgs(args),
    stageCareDelta: args => getProtocol().stageCareDeltaFromArgs(args),
    commitCareHandoff: args => getProtocol().commitCareHandoffFromArgs(args),
    bootstrapCareComponent: args => getProtocol().bootstrapCareComponent(args),
    bridgeCareCut: args => getProtocol().bridgeCareCutFromArgs(args)
  });

  return Object.freeze({
    captureCareSeed: (cohort, args, ticket) => getProtocol().captureCareSeed(cohort, args, ticket),
    enrollCareSources: (cohort, args, ticket) => getProtocol().enrollCareSources(cohort, args, ticket),
    stageCareDelta: (cohort, args, ticket) => getProtocol().stageCareDelta(cohort, args, ticket),
    commitCareHandoff: (cohort, args, ticket) => getProtocol().commitCareHandoff(cohort, args, ticket),
    bridgeCareCut: (cohort, args, ticket) => getProtocol().bridgeCareCut(cohort, args, ticket),
    bootstrapCareComponent: args => getProtocol().bootstrapCareComponent(args),
    registerCohortSerialization: (cohort, serialization) => getProtocol().registerCohortSerialization(cohort, serialization),
    assertReadTicket: (cohort, ticket) => getProtocol().assertReadTicket(cohort, ticket),
    assertCareReadAdmission: (...args) => getProtocol().assertAdmission(...args),
    assertCareReadLockEntry: (...args) => getProtocol().assertLockEntry(...args),
    bindBootstrapCareSource: (...args) => getProtocol().bindBootstrapSource(...args),
    assertCareInventoryAdmission: (...args) => getProtocol().assertInventoryAdmission(...args),
    assertCareHandoffReadAdmission: (...args) => getProtocol().assertHandoffAdmission(...args),
    assertCareSeedMatchesLiveSource: (...args) => getProtocol().assertSeedMatchesLiveSource(...args),
    executeCareAppend: async (cohort, request) => {
      const journal = require('./pilot-file-cohort').consumeCareJournal(cohort);
      if (!journal) throw Object.assign(new Error('Care append requires the cohort-registered journal channel'), {
        code: 'CARE_AUTHORITY_REFUSED', reason: 'CARE_JOURNAL_UNREGISTERED'
      });
      const { runCareAppend } = require('./pilot-file-care');
      return deps.careAuthorityProtocol().execute(cohort, request, runCareAppend, journal);
    },
    readCareCustody: cohort => deps.careAuthorityProtocol().readCustodySanitized(cohort),
    assertCareSettled: cohort => deps.careAuthorityProtocol().assertSettledForHandoff(cohort),
    assertCarePendingBeforeBaseline: cohort => deps.isBound(cohort)
      ? deps.careAuthorityProtocol().assertPendingBeforeBaseline(cohort) : true,
    assertCareColdPendingClear: (authority, terrariumId) => deps.careAuthorityProtocol().assertColdPendingClear(authority, terrariumId),
    assertCareReadRequestTransactionsClear: assertReadRequestTransactionsClear,
    publicApi
  });
}

module.exports = { createAuthorityCareConsumers };
