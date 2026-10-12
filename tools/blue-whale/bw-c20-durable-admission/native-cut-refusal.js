'use strict';

const fs = require('fs');
const path = require('path');
const { prepareCandidate, sealCandidate } = require('./coordinator');
const { UnsupportedNativeSourceError, createNativeSourceContext } = require('./native-source-support');

async function exerciseRealNativeCutRefusal({ dbFixture, borrowedRecorder = null, roots = null }) {
  const sourceContext = dbFixture.sourceContext;
  const sealRoot = path.join(dbFixture.scratchRoot, 'refused-native-seals');
  const publicationRoot = path.join(dbFixture.scratchRoot, 'refused-native-publications');
  let downstreamCalls = 0;
  const forbidden = () => { downstreamCalls++; throw new Error('Unsupported native cut crossed its admission boundary'); };
  const blockedRecorder = borrowedRecorder || { cursor: forbidden, assertEligible: forbidden };
  const publisher = { cursor: forbidden, assertSealable: forbidden };
  const refused = [];
  function assertRefusal(error, label) {
    if (!(error instanceof UnsupportedNativeSourceError) || error.disposition !== 'BLOCKED') throw error;
    refused.push(label);
  }
  try { prepareCandidate({ sourceContext }); throw new Error('Pristine native preparation was accepted'); }
  catch (error) { assertRefusal(error, 'actual-prepare-pristine-refused'); }
  try {
    prepareCandidate({ sourceContext, dbRecorder: blockedRecorder, filePublisher: publisher });
    throw new Error('A recorder admitted the unsupported pristine source');
  } catch (error) { assertRefusal(error, 'actual-prepare-recorded-cohort-refused'); }
  try {
    await sealCandidate({ candidate: { sourceContext, parentPublication: null }, sourceContext,
      dbRecorder: blockedRecorder, filePublisher: publisher, barrier: { drain: forbidden },
      freezeOracle: forbidden, resolvedInventory: [], dependencyIndex: {}, sealRoot });
    throw new Error('Pristine native seal was accepted');
  } catch (error) { assertRefusal(error, 'actual-seal-before-drain-cursor-oracle-refused'); }
  if (roots) {
    for (const [root, category] of [['N', 'care'], ['T', 'media'], ['R', 'profile']]) {
      const fileContext = createNativeSourceContext({ root, category, roots, nature: 'native-file' });
      try { prepareCandidate({ sourceContext: fileContext }); throw new Error(`Unsupported ${root} source preparation succeeded`); }
      catch (error) { assertRefusal(error, `actual-prepare-${root}-refused`); }
      try {
        await sealCandidate({ candidate: { sourceContext: fileContext }, dbRecorder: blockedRecorder, filePublisher: publisher,
          barrier: { drain: forbidden }, freezeOracle: forbidden, sealRoot });
        throw new Error(`Unsupported ${root} source seal succeeded`);
      } catch (error) { assertRefusal(error, `actual-seal-${root}-refused`); }
    }
  }
  if (downstreamCalls !== 0 || fs.existsSync(sealRoot) || fs.existsSync(publicationRoot)) {
    throw new Error('Unsupported native admission changed downstream state');
  }
  return { status: 'PASS', refused, downstreamCalls, sealCreated: false, publicationCreated: false,
    positiveNativeAdmission: 'UNMET/HELD' };
}

module.exports = { exerciseRealNativeCutRefusal };
