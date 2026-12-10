'use strict';

function freezeTree(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) freezeTree(child);
  return Object.freeze(value);
}

// Fixed source-only successor for package.json (consolidated Dependabot security & dependency
// updates); historical Arcadia, Manifest, and Babylon evidence remain unchanged.
const DEPENDABOT_CARE_SOURCE_DESCENDANT = freezeTree({
  reviewId: 'BW-C20-DEPENDABOT-CARE-SOURCE-01',
  predecessorReviewId: 'BW-C20-ARCADIA-CARE-SOURCE-01',
  evidenceLevel: 'static-source-audit',
  authority: false,
  sourceProvenance: {
    baseline: {
      commit: '9a6518057d602535c26ea645daaea87e9ba66a54',
      file: 'package.json',
      gitBlob: 'f5093655700c19476363f909c2dfd0810e12577f',
      sourceSha256: '8b1684acb7f1df75bbfeb2779171526839297e35d9f2c315889e12ec21b0dd8b',
      size: 10300
    },
    descendant: {
      file: 'package.json',
      gitBlob: '1886485d4da136d6e4010b9da6fdc7033de6fc3f',
      sourceSha256: '527b2e2b2b3696de5d3731633cf51fcaede8033528f12f8024f8ce12940f4984',
      size: 10305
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
      careContractDigest: '922b7b36b0479a895e1336fbbd009c831c2d425495878c979946f0b177e669fb'
    },
    v8: {
      contractVersion: 8,
      projectionContractDigest: 'd0a14cb47bc525e3ba3d602d1df103a3c09785e7abfb386ae97074adabcfe917',
      ledgerContractDigest: '5e452fd236cb85e1e705191891ce986da074f5f451aece3c7f534b804b04e6fc',
      writersContractDigest: '6e189f308b20dd656683d508ef94b36b3197b8384fb59e95e76277df769014f4',
      careContractDigest: '86f73ab71d8efc11cad11078af74432b63d8e7cd74ddb2f5be922320c2e17fc0'
    },
    v9: {
      contractVersion: 9,
      projectionContractDigest: 'd0a14cb47bc525e3ba3d602d1df103a3c09785e7abfb386ae97074adabcfe917',
      ledgerContractDigest: '5e452fd236cb85e1e705191891ce986da074f5f451aece3c7f534b804b04e6fc',
      writersContractDigest: '6e189f308b20dd656683d508ef94b36b3197b8384fb59e95e76277df769014f4',
      careContractDigest: 'c91f4b3eca364b27440dfad90e0987ce88a92dcb3472ae34acf83f12885f57c3'
    },
    v10: {
      contractVersion: 10,
      projectionContractDigest: 'd0a14cb47bc525e3ba3d602d1df103a3c09785e7abfb386ae97074adabcfe917',
      ledgerContractDigest: '5e452fd236cb85e1e705191891ce986da074f5f451aece3c7f534b804b04e6fc',
      writersContractDigest: '6e189f308b20dd656683d508ef94b36b3197b8384fb59e95e76277df769014f4',
      continuityContractDigest: '986668c863b07df58431469d8968fa3e9fdd83cf6b8a806270beb4080dcacddc',
      careContractDigest: '11b507925d186063b748c4bde4b6bbf74e7413f7cdd45d706c02fa1ffc5880df'
    },
    v11_weight_preference: {
      contractVersion: 11,
      projectionContractDigest: 'd0a14cb47bc525e3ba3d602d1df103a3c09785e7abfb386ae97074adabcfe917',
      ledgerContractDigest: '5e452fd236cb85e1e705191891ce986da074f5f451aece3c7f534b804b04e6fc',
      writersContractDigest: '6e189f308b20dd656683d508ef94b36b3197b8384fb59e95e76277df769014f4',
      careContractDigest: '96df2ca5e9805ba8af9280000c1db68c17a2f1a10d9982ff59e7dea395ad7f1d'
    }
  }
});

module.exports = { DEPENDABOT_CARE_SOURCE_DESCENDANT };
