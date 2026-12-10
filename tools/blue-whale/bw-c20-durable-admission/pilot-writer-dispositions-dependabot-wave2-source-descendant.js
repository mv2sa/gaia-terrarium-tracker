'use strict';

function freezeTree(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) freezeTree(child);
  return Object.freeze(value);
}

// Fixed source-only successor for package.json (Dependabot wave 2: vite 8.4.2, node-cron 4.6.0,
// jest 30.5.2, html-validate 11.28.0, vitest 5.1.2); prior records remain unchanged.
const DEPENDABOT_WAVE2_CARE_SOURCE_DESCENDANT = freezeTree({
  reviewId: 'BW-C20-DEPENDABOT-WAVE2-CARE-SOURCE-01',
  predecessorReviewId: 'BW-C20-DEPENDABOT-CARE-SOURCE-01',
  evidenceLevel: 'static-source-audit',
  authority: false,
  sourceProvenance: {
    baseline: {
      commit: 'cf98f12532f7ea9fae54efdbd12395219f127775',
      file: 'package.json',
      gitBlob: '1886485d4da136d6e4010b9da6fdc7033de6fc3f',
      sourceSha256: '527b2e2b2b3696de5d3731633cf51fcaede8033528f12f8024f8ce12940f4984',
      size: 10305
    },
    descendant: {
      file: 'package.json',
      gitBlob: 'dfaab1678520942f23a6d9fc23a32ed966385d7e',
      sourceSha256: '50bbeba5011b657241746c7bb12e3027a283ee39a415dcc707c1b46ce69988ab',
      size: 10304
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
      careContractDigest: '89d33632f8058755f4fedc61e0275b4788390ca00bb25e71c57afc5746982f87'
    },
    v8: {
      contractVersion: 8,
      projectionContractDigest: 'd0a14cb47bc525e3ba3d602d1df103a3c09785e7abfb386ae97074adabcfe917',
      ledgerContractDigest: '5e452fd236cb85e1e705191891ce986da074f5f451aece3c7f534b804b04e6fc',
      writersContractDigest: '6e189f308b20dd656683d508ef94b36b3197b8384fb59e95e76277df769014f4',
      careContractDigest: '9b83e090e4fb29f95c3951f5a922e7db903fdb29ec294b54bad363693137a033'
    },
    v9: {
      contractVersion: 9,
      projectionContractDigest: 'd0a14cb47bc525e3ba3d602d1df103a3c09785e7abfb386ae97074adabcfe917',
      ledgerContractDigest: '5e452fd236cb85e1e705191891ce986da074f5f451aece3c7f534b804b04e6fc',
      writersContractDigest: '6e189f308b20dd656683d508ef94b36b3197b8384fb59e95e76277df769014f4',
      careContractDigest: 'e0f6bac47f820e6d573e622bc04a6144be064b84414801b74cd3e00c2a937d6a'
    },
    v10: {
      contractVersion: 10,
      projectionContractDigest: 'd0a14cb47bc525e3ba3d602d1df103a3c09785e7abfb386ae97074adabcfe917',
      ledgerContractDigest: '5e452fd236cb85e1e705191891ce986da074f5f451aece3c7f534b804b04e6fc',
      writersContractDigest: '6e189f308b20dd656683d508ef94b36b3197b8384fb59e95e76277df769014f4',
      continuityContractDigest: '986668c863b07df58431469d8968fa3e9fdd83cf6b8a806270beb4080dcacddc',
      careContractDigest: 'e71da1670a60668f54afefac7b5de022147b63e48d1305ce18ef975fcff3ecf1'
    },
    v11_weight_preference: {
      contractVersion: 11,
      projectionContractDigest: 'd0a14cb47bc525e3ba3d602d1df103a3c09785e7abfb386ae97074adabcfe917',
      ledgerContractDigest: '5e452fd236cb85e1e705191891ce986da074f5f451aece3c7f534b804b04e6fc',
      writersContractDigest: '6e189f308b20dd656683d508ef94b36b3197b8384fb59e95e76277df769014f4',
      careContractDigest: '4f4d9b137dbfc9790db8f172048b7cdddc864f49f857aad551c281fbebb3a09f'
    }
  }
});

module.exports = { DEPENDABOT_WAVE2_CARE_SOURCE_DESCENDANT };
