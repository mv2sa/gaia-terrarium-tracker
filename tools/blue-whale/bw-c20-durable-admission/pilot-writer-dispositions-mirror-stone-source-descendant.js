'use strict';

const { BABYLON_SOURCE_DESCENDANT: babylon } = require('./pilot-writer-dispositions-babylon-source-descendant');
const { DEPENDABOT_WAVE3B_CARE_SOURCE_DESCENDANT: wave3b } = require('./pilot-writer-dispositions-dependabot-wave3b-source-descendant');

// Static evidence, never generated from the checkout being evaluated. The preceding records are
// deeply frozen. Materialize a complete pin set and a complete tuple per selection before matching;
// there is no per-file or per-digest alternative at admission time.
const changes = Object.freeze({
  'lib/occupancy-persistence.js': Object.freeze({ gitBlob: '84a18a36ab8ad97a7517c989d49ec6b8569913f0', size: 9796,
    sha256: 'c2955635c9feb977f7332b0648b9e48478161053377bcd7466613f5255b71940' }),
  'lib/registry-publication.js': Object.freeze({ gitBlob: 'ce4c143a6e018642c73a50a5ec5db0c44d0817bc', size: 17610,
    sha256: '70fb8f2bfa9417620113e9fc7c124def089cbac16e27127ce3f7e212285b9670' }),
  'lib/services/config.js': Object.freeze({ gitBlob: '63e20e2b5ae02bde8b654a3f29ae5953993f5007', size: 2407,
    sha256: 'ae9a245c5894f5427616ce98220eb270be2f7e5564959478368ec325d55e8afa' }),
  'lib/services/registry.js': Object.freeze({ gitBlob: '34d0dbb0fc42843d4a15b364db8933a9c3f2527c', size: 30738,
    sha256: '82fffa14b2e62ccd9c57c84ca0cabb3d409b5e3d3b557cfd9c0e10fecec87334' }),
  'lib/services/uploads.js': Object.freeze({ gitBlob: 'f06088860c84b68ff4471169e5c8c0a07d4924b4', size: 11881,
    sha256: 'b0006ee1169cf56f001a50ecea77c5bf4b49bcea34122940d0e333d31ca31ee4' })
});

const care = {
  v7: 'a29e116398ca2f47e54114be22b2008f6e5241dc7217f1c62116a71dad0c2c54',
  v8: 'fc02e524e5d914c20a4f378a48946faf5fd8f7d07cb80d0c26f348cfce2cecb4',
  v9: '5820b484559960840dd8450b85933b5ecb7a1bde91a3904b7d0637ff90902709',
  v10: 'e8ec6bdf08aacea669b0f11559e1792a238601351677a889f9c609fb96ece806',
  v11_weight_preference: '84c9fdb3dfbfec8918ed8ab0b43ff4958a7200ecd4adba8e61b5e70e7e804646'
};

const MIRROR_STONE_SOURCE_DESCENDANT = Object.freeze({
  reviewId: 'BW-C20-MIRROR-STONE-SOURCE-01',
  predecessorReviewId: wave3b.reviewId,
  evidenceLevel: 'static-source-audit',
  authority: false,
  sourceProvenance: Object.freeze({ base: '44890e313f778101575b43eb6cbc54677047d775', changes }),
  sourcePins: Object.freeze({
    ...babylon.sourcePins,
    ...Object.fromEntries(Object.entries(changes).map(([file, record]) => [file, record.sha256])),
    // The two new collaborators are evidence for existing writer classes, not new cohorts.
    'lib/registry-occupied-creation.js': '48f022016e54001df4744e4c70506f78dce375339b21be3a11c55995e9c32c8d',
    'lib/upload-file-identity.js': 'ab32926552092d6efc4595aa9ed8cdf1040f72432bb82451cd567f8aaba73059'
  }),
  selections: Object.freeze({
    ...babylon.selections,
    ...Object.fromEntries(Object.entries(care).map(([key, careContractDigest]) =>
      [key, Object.freeze({ ...wave3b.affectedSelections[key], careContractDigest })]))
  })
});

module.exports = { MIRROR_STONE_SOURCE_DESCENDANT };
