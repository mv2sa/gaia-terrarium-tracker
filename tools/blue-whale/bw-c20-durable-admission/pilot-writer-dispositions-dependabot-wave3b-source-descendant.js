'use strict';

function freezeTree(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) freezeTree(child);
  return Object.freeze(value);
}

// Fixed source-only successor for package.json (Dependabot wave 3b: express 5.3.0);
// prior records remain unchanged.
const DEPENDABOT_WAVE3B_CARE_SOURCE_DESCENDANT = freezeTree({
  reviewId: 'BW-C20-DEPENDABOT-WAVE3B-CARE-SOURCE-01',
  predecessorReviewId: 'BW-C20-DEPENDABOT-WAVE3A-CARE-SOURCE-01',
  evidenceLevel: 'static-source-audit',
  authority: false,
  sourceProvenance: {
    baseline: {
      commit: '8868ef198c716879b3ee15ffc46f99369a32cd36',
      file: 'package.json',
      gitBlob: '32cb53d54b73aceb92ae07be3e1109a9426b3ab8',
      sourceSha256: '5940e2693632b0057d3c7e6ff6e8c5cda691cdf28a06faf9fb137af3eb415a0e',
      size: 10446
    },
    descendant: {
      file: 'package.json',
      gitBlob: '18ae2491bc3e3ecf96549a2ee901f629194a6678',
      sourceSha256: '782df12f41351c648bd19926b7cab445caa7934350072fc94d206bbd1d23d13d',
      size: 10445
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
      careContractDigest: '4911dda4d3da1dfa132a9b4e78ca411f6158caf5fa6b2897a41fd6de10d2a39a'
    },
    v8: {
      contractVersion: 8,
      projectionContractDigest: 'd0a14cb47bc525e3ba3d602d1df103a3c09785e7abfb386ae97074adabcfe917',
      ledgerContractDigest: '5e452fd236cb85e1e705191891ce986da074f5f451aece3c7f534b804b04e6fc',
      writersContractDigest: '6e189f308b20dd656683d508ef94b36b3197b8384fb59e95e76277df769014f4',
      careContractDigest: 'e2501b7054198060db1ef5119a3705e67481aed6bb081e6cb32208bc56801670'
    },
    v9: {
      contractVersion: 9,
      projectionContractDigest: 'd0a14cb47bc525e3ba3d602d1df103a3c09785e7abfb386ae97074adabcfe917',
      ledgerContractDigest: '5e452fd236cb85e1e705191891ce986da074f5f451aece3c7f534b804b04e6fc',
      writersContractDigest: '6e189f308b20dd656683d508ef94b36b3197b8384fb59e95e76277df769014f4',
      careContractDigest: 'b19b3b219de15d10d7d50088225da67f8f2ec179a39bd0a9fbfb3d4ffb81b746'
    },
    v10: {
      contractVersion: 10,
      projectionContractDigest: 'd0a14cb47bc525e3ba3d602d1df103a3c09785e7abfb386ae97074adabcfe917',
      ledgerContractDigest: '5e452fd236cb85e1e705191891ce986da074f5f451aece3c7f534b804b04e6fc',
      writersContractDigest: '6e189f308b20dd656683d508ef94b36b3197b8384fb59e95e76277df769014f4',
      continuityContractDigest: '986668c863b07df58431469d8968fa3e9fdd83cf6b8a806270beb4080dcacddc',
      careContractDigest: '11ce5dfe72684e134d430e0f255a54d0b8aadea7d07ba3ebc5f8d5e8c5b9a794'
    },
    v11_weight_preference: {
      contractVersion: 11,
      projectionContractDigest: 'd0a14cb47bc525e3ba3d602d1df103a3c09785e7abfb386ae97074adabcfe917',
      ledgerContractDigest: '5e452fd236cb85e1e705191891ce986da074f5f451aece3c7f534b804b04e6fc',
      writersContractDigest: '6e189f308b20dd656683d508ef94b36b3197b8384fb59e95e76277df769014f4',
      careContractDigest: '095c12b4805e7c5e7cf3d9a424da5edd56a606ec4f27421a8815734a3b7ea262'
    }
  }
});

module.exports = { DEPENDABOT_WAVE3B_CARE_SOURCE_DESCENDANT };
