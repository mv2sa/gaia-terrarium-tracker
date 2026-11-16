'use strict';

function freezeTree(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) freezeTree(child);
  return Object.freeze(value);
}

// Exact source-only successor to C09 for the two Experimental Features policy rows.
// This fixed record requires independent delivery review and grants no operational authority.
const EXPERIMENTAL_AUTH_SOURCE_DESCENDANT = freezeTree({
  reviewId: 'BW-C20-EXPERIMENTAL-AUTH-SOURCE-01',
  evidenceLevel: 'static-source-audit',
  reviewStatus: 'independently-reviewed-source-only',
  sourceProvenance: {
    baseline: {
      commit: '33869e91ab9dbefd3be8d8e389f88aec3b048279',
      file: 'lib/authorization.js',
      gitBlob: 'b6df102229ea9251deb5d04dd3bcdd2f2f7b4b56',
      sourceSha256: '789767647eeece4faa0c31b9e47837b3c46aecec78edb70602407b8d1254f2f8',
      size: 21912
    },
    descendant: {
      file: 'lib/authorization.js',
      gitBlob: '4c9ba37c87eb51735aada6755e91974290f1de7b',
      sourceSha256: '6a2f9d9c66bf4494095933772d9c8e139b19434acd4328077fdf7fb371cab66a',
      size: 22201
    }
  },
  authorizedPolicyAdditions: [
    { id: 'keeper_experimental_features_read', classification: 'KEEPER', routes: ['GET /api/experimental-features'] },
    { id: 'owner_experimental_features_write', classification: 'OWNER', routes: ['PUT /api/experimental-features'] }
  ],
  exactSourceInsertion: "  {\n    id: 'keeper_experimental_features_read',\n    classification: CLASSIFICATIONS.KEEPER,\n    routes: ['GET /api/experimental-features']\n  },\n  {\n    id: 'owner_experimental_features_write',\n    classification: CLASSIFICATIONS.OWNER,\n    routes: ['PUT /api/experimental-features']\n  },\n",
  affectedTupleFields: [
    'v6.authContractDigest', 'v6_birth.authContractDigest', 'v7.careContractDigest',
    'v8.careContractDigest', 'v9.careContractDigest', 'v10.careContractDigest',
    'v11_weight_preference.careContractDigest'
  ],
  unaffectedSelections: ['v1', 'v2', 'v3_birth', 'v3_cont_birth', 'v4', 'v4_birth', 'v5', 'v5_birth'],
  affectedSelections: {
    v6: {
      contractVersion: 6,
      projectionContractDigest: 'd0a14cb47bc525e3ba3d602d1df103a3c09785e7abfb386ae97074adabcfe917',
      ledgerContractDigest: '5e452fd236cb85e1e705191891ce986da074f5f451aece3c7f534b804b04e6fc',
      writersContractDigest: '6e189f308b20dd656683d508ef94b36b3197b8384fb59e95e76277df769014f4',
      continuityContractDigest: '4bff2592e38b4488d32e6d69e0e89dbfd9f08f8b6682315f19f49a021ce4715b',
      reservedContractDigest: '7b120e6ae9dd5a45956d1cf59f9c43d917eabdd9f0b241bd57ab5e333b2635ae',
      authContractDigest: '6d82642f865ffc6ad6108b8a6dbcc5aefa69beec3e6af7b9d0efddae1370029d'
    },
    v6_birth: {
      contractVersion: 6,
      projectionContractDigest: 'd0a14cb47bc525e3ba3d602d1df103a3c09785e7abfb386ae97074adabcfe917',
      ledgerContractDigest: '5e452fd236cb85e1e705191891ce986da074f5f451aece3c7f534b804b04e6fc',
      writersContractDigest: '6e189f308b20dd656683d508ef94b36b3197b8384fb59e95e76277df769014f4',
      continuityContractDigest: '4bff2592e38b4488d32e6d69e0e89dbfd9f08f8b6682315f19f49a021ce4715b',
      birthContractDigest: '9f9b9fe9d4a6ac8083368696380d30892022105b5d70873437836eb55233e7aa',
      reservedContractDigest: '7b120e6ae9dd5a45956d1cf59f9c43d917eabdd9f0b241bd57ab5e333b2635ae',
      authContractDigest: '6d82642f865ffc6ad6108b8a6dbcc5aefa69beec3e6af7b9d0efddae1370029d'
    },
    v7: {
      contractVersion: 7,
      projectionContractDigest: 'd0a14cb47bc525e3ba3d602d1df103a3c09785e7abfb386ae97074adabcfe917',
      ledgerContractDigest: '5e452fd236cb85e1e705191891ce986da074f5f451aece3c7f534b804b04e6fc',
      writersContractDigest: '6e189f308b20dd656683d508ef94b36b3197b8384fb59e95e76277df769014f4',
      careContractDigest: '01c33310bf712893c2cfa6149e27f15f2901e35c13e88130a02a3d4edc73e309'
    },
    v8: {
      contractVersion: 8,
      projectionContractDigest: 'd0a14cb47bc525e3ba3d602d1df103a3c09785e7abfb386ae97074adabcfe917',
      ledgerContractDigest: '5e452fd236cb85e1e705191891ce986da074f5f451aece3c7f534b804b04e6fc',
      writersContractDigest: '6e189f308b20dd656683d508ef94b36b3197b8384fb59e95e76277df769014f4',
      careContractDigest: 'b552b4de9ec79d0a9d4510d68998eb9aeb1b4c9f100bb055cd8685ce4b638de3'
    },
    v9: {
      contractVersion: 9,
      projectionContractDigest: 'd0a14cb47bc525e3ba3d602d1df103a3c09785e7abfb386ae97074adabcfe917',
      ledgerContractDigest: '5e452fd236cb85e1e705191891ce986da074f5f451aece3c7f534b804b04e6fc',
      writersContractDigest: '6e189f308b20dd656683d508ef94b36b3197b8384fb59e95e76277df769014f4',
      careContractDigest: '2e77c8afe8c9eb1af0e906b73054c193672eecd33ccddb4ed32b303fa11813ef'
    },
    v10: {
      contractVersion: 10,
      projectionContractDigest: 'd0a14cb47bc525e3ba3d602d1df103a3c09785e7abfb386ae97074adabcfe917',
      ledgerContractDigest: '5e452fd236cb85e1e705191891ce986da074f5f451aece3c7f534b804b04e6fc',
      writersContractDigest: '6e189f308b20dd656683d508ef94b36b3197b8384fb59e95e76277df769014f4',
      continuityContractDigest: 'b7b4590552915ba7aa160db9958f9ac5afd937f01ae60ba54193d0da4a16dc1b',
      careContractDigest: '026166aab946e26dee01a2ce274a2d4c6370ef4d8ab34437e279e14a655193cf'
    },
    v11_weight_preference: {
      contractVersion: 11,
      projectionContractDigest: 'd0a14cb47bc525e3ba3d602d1df103a3c09785e7abfb386ae97074adabcfe917',
      ledgerContractDigest: '5e452fd236cb85e1e705191891ce986da074f5f451aece3c7f534b804b04e6fc',
      writersContractDigest: '6e189f308b20dd656683d508ef94b36b3197b8384fb59e95e76277df769014f4',
      careContractDigest: '99b2ef8d17756f53d4c4f41043563cab3f1363b8866af0107e837ca1e0d943ff'
    }
  },
  limitations: [
    'Exact independently reviewed authorization-source evidence only; not portable writer admission or native qualification.',
    'The protected auth/experimental-features.json setting remains excluded from the portable inventory.',
    'No change to source inventories, framing, enrollment, caller options, writer classes, citations or evidence levels.',
    'No C20 operational authority, live data/key/destination action, C12 benchmark, deployment or engine adoption is granted.'
  ]
});

module.exports = { EXPERIMENTAL_AUTH_SOURCE_DESCENDANT };
