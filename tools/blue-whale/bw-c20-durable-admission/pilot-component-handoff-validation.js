'use strict';

const fs = require('fs');
const path = require('path');
const { parseStrict } = require('./core-artifacts');
const { validateTrustedSeedDescriptor, getSeedProvenance } = require('./pilot-component-seed');
const { validateEnrolledPilotCohort } = require('./pilot-file-cohort');
const { parsePilotPublicationsLogStrict, listPreparedIntents } = require('./pilot-file-journal');
const { validateExactLatestHistoryAndCheckpoints, validateRawObservationsOnDisk } = require('./pilot-component-bootstrap-verify');
const { foldAndCompareBootstrapTables, foldAndCompareBootstrapFiles } = require('./pilot-component-bootstrap-fold');
const { captureSealedFileState, assertInitialObservationLineage } = require('./pilot-component-authority-files');
const { safeFdRead } = require('./pilot-component-authority-store');

function validateHandoffSource({ authority, enrollment, source, seedRef, candidate, priorSignedHead, birthInventory = null, careReadAdmission = null, weightPreferenceEnabled = false }) {
  const files = validateEnrolledPilotCohort(source.fileCohort);
  if (listPreparedIntents(path.join(files.journalRoot, 'intents')).length) throw new Error('Pending source intent blocks handoff');
  const pubsDir = path.join(files.journalRoot, 'publications');
  const stateDir = path.join(files.journalRoot, 'state');
  const parsed = parsePilotPublicationsLogStrict(path.join(pubsDir, 'publications.jsonl'), { allowWeightPreference: weightPreferenceEnabled });
   validateExactLatestHistoryAndCheckpoints({ pubsDir, stateDir, parsedLog: parsed, latestCandidate: candidate,
      careEnabled: files.careEnabled === true, lengthEnabled: files.lengthEnabled === true,
      lengthPreferenceEnabled: files.lengthPreferenceEnabled === true, weightPreferenceEnabled });
  validateRawObservationsOnDisk({ roots: files.roots, stateDir, parsedLog: parsed, latestCandidate: candidate,
    authority, enrollmentOrState: enrollment, continuityEnabled: files.continuityEnabled === true,
       careEnabled: files.careEnabled === true, lengthEnabled: files.lengthEnabled === true,
       lengthPreferenceEnabled: files.lengthPreferenceEnabled === true, weightPreferenceEnabled });

  const provenance = getSeedProvenance(seedRef);
  if (!provenance) throw new Error('Handoff requires genuine retained seed provenance');
  const seedData = parseStrict(safeFdRead(path.join(provenance.stagingRoot, seedRef.rel_path), seedRef.size, seedRef.sha256));
  validateTrustedSeedDescriptor(seedData);
  const transactions = source.dbLedger.readRange({ after: seedData.dbCursor, through: candidate.authority.through });
  const publications = source.fileCohort.readRange({ after: seedData.fileCursor, through: candidate.files.through });
  foldAndCompareBootstrapTables({ db: source.dbLedger.db, seedData, allTransactions: transactions });
  foldAndCompareBootstrapFiles({ fileContext: { ...files, cohort: careReadAdmission ? source.fileCohort : null }, seedData, allFilePublications: publications,
    continuityEnabled: require('./pilot-file-continuity').isContinuityEnabledCohort(source.fileCohort),
    careReadAdmission,
     sourceLedger: careReadAdmission ? source.dbLedger : null, weightPreferenceEnabled });

  const current = captureSealedFileState({ authority, enrollmentOrState: enrollment,
    fileCohort: source.fileCohort, careReadAdmission, sourceLedger: source.dbLedger });
  if (priorSignedHead) {
    const prior = parseStrict(Buffer.from(priorSignedHead, 'utf8')).payload;
    const successor = publications.filter(pub => BigInt(pub.sequence) > BigInt(prior.filesThrough.sequence));
    assertInitialObservationLineage({ fileCohort: source.fileCohort, initial: prior.sealedFileState,
      current, publications: successor, birthInventory });
  }
  return current;
}

module.exports = { validateHandoffSource };
