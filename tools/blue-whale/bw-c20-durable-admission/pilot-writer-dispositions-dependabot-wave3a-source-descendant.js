'use strict';

function freezeTree(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) freezeTree(child);
  return Object.freeze(value);
}

// Fixed source-only successor for package.json (Dependabot wave 3a: parse5 8.1.1,
// @playwright/test 1.65.2, knip 6.53.0, Jest ESM parse5 bridge); prior records remain unchanged.
const DEPENDABOT_WAVE3A_CARE_SOURCE_DESCENDANT = freezeTree({
  reviewId: 'BW-C20-DEPENDABOT-WAVE3A-CARE-SOURCE-01',
  predecessorReviewId: 'BW-C20-DEPENDABOT-WAVE2-CARE-SOURCE-01',
  evidenceLevel: 'static-source-audit',
  authority: false,
  sourceProvenance: {
    baseline: {
      commit: '57a8c61a196ef611db8142f7a64dc438e5dcdf54',
      file: 'package.json',
      gitBlob: 'dfaab1678520942f23a6d9fc23a32ed966385d7e',
      sourceSha256: '50bbeba5011b657241746c7bb12e3027a283ee39a415dcc707c1b46ce69988ab',
      size: 10304
    },
    descendant: {
      file: 'package.json',
      gitBlob: '32cb53d54b73aceb92ae07be3e1109a9426b3ab8',
      sourceSha256: '5940e2693632b0057d3c7e6ff6e8c5cda691cdf28a06faf9fb137af3eb415a0e',
      size: 10446
    }
  },
  affectedTupleFields: [
    'v7.careContractDigest',
    'v8.careContractDigest',
    'v9.careContractDigest',
    'v10.careContractDigest',
    'v11_weight_preference.careContractDigest'
  ],
  unaffectedSelections: [
    'v1',
    'v2',
    'v3_birth',
    'v3_cont_birth',
    'v4',
    'v4_birth',
    'v5',
    'v5_birth',
    'v6',
    'v6_birth'
  ],
  affectedSelections: {
    v7: {
      contractVersion: 7,
      projectionContractDigest: 'd0a14cb47bc525e3ba3d602d1df103a3c09785e7abfb386ae97074adabcfe917',
      ledgerContractDigest: '5e452fd236cb85e1e705191891ce986da074f5f451aece3c7f534b804b04e6fc',
      writersContractDigest: '6e189f308b20dd656683d508ef94b36b3197b8384fb59e95e76277df769014f4',
      careContractDigest: '545bbdd0e3be48344c2edfd3ea0182ee698397a42d5174946dcbea3620f45e9e'
    },
    v8: {
      contractVersion: 8,
      projectionContractDigest: 'd0a14cb47bc525e3ba3d602d1df103a3c09785e7abfb386ae97074adabcfe917',
      ledgerContractDigest: '5e452fd236cb85e1e705191891ce986da074f5f451aece3c7f534b804b04e6fc',
      writersContractDigest: '6e189f308b20dd656683d508ef94b36b3197b8384fb59e95e76277df769014f4',
      careContractDigest: '33c1b9254fedf29f7210b8ae180dc6c5901ee65714b82c990080614c521bc5c6'
    },
    v9: {
      contractVersion: 9,
      projectionContractDigest: 'd0a14cb47bc525e3ba3d602d1df103a3c09785e7abfb386ae97074adabcfe917',
      ledgerContractDigest: '5e452fd236cb85e1e705191891ce986da074f5f451aece3c7f534b804b04e6fc',
      writersContractDigest: '6e189f308b20dd656683d508ef94b36b3197b8384fb59e95e76277df769014f4',
      careContractDigest: '3d54ee45c84ef338b702cacfab8206d5f3b36e8cd7e7ef5d1c5cb94c4798d09f'
    },
    v10: {
      contractVersion: 10,
      projectionContractDigest: 'd0a14cb47bc525e3ba3d602d1df103a3c09785e7abfb386ae97074adabcfe917',
      ledgerContractDigest: '5e452fd236cb85e1e705191891ce986da074f5f451aece3c7f534b804b04e6fc',
      writersContractDigest: '6e189f308b20dd656683d508ef94b36b3197b8384fb59e95e76277df769014f4',
      continuityContractDigest: '986668c863b07df58431469d8968fa3e9fdd83cf6b8a806270beb4080dcacddc',
      careContractDigest: 'df25f30e17112729801e5a0ba639b28432fd4d095faf7af232c32f9d7d5ecd17'
    },
    v11_weight_preference: {
      contractVersion: 11,
      projectionContractDigest: 'd0a14cb47bc525e3ba3d602d1df103a3c09785e7abfb386ae97074adabcfe917',
      ledgerContractDigest: '5e452fd236cb85e1e705191891ce986da074f5f451aece3c7f534b804b04e6fc',
      writersContractDigest: '6e189f308b20dd656683d508ef94b36b3197b8384fb59e95e76277df769014f4',
      careContractDigest: 'cd814b4585bab357becdece26108de1070dbc6446724f87300fc78d68e1b90b6'
    }
  }
});

module.exports = { DEPENDABOT_WAVE3A_CARE_SOURCE_DESCENDANT };
