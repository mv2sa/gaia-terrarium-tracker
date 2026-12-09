'use strict';

function freezeTree(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) freezeTree(child);
  return Object.freeze(value);
}

// Fixed source-only successor for lib/arcadia-contract.json (owner-authorized Cloud Forest media
// & Abronia graminea identity); historical Manifest and Babylon evidence remain unchanged.
const ARCADIA_CARE_SOURCE_DESCENDANT = freezeTree({
  reviewId: 'BW-C20-ARCADIA-CARE-SOURCE-01',
  predecessorReviewId: 'BW-C20-MANIFEST-CARE-SOURCE-01',
  evidenceLevel: 'static-source-audit',
  authority: false,
  sourceProvenance: {
    baseline: {
      commit: '6627a9a3c52f48e7e879b3981051f378a6378a20',
      file: 'lib/arcadia-contract.json',
      gitBlob: 'a8ecf2956060b1e68fcc4d4bcb94ff7af8f23beb',
      sourceSha256: '67f5a6ee7bf061cf8a9e7a32ee79a28a22e2bc204ba4e0e3fa57aad6dd52e907',
      size: 12665
    },
    descendant: {
      file: 'lib/arcadia-contract.json',
      gitBlob: 'c99b8e6eec0b57cacbac63f92988445331477d03',
      sourceSha256: '69947e3f0335582edbe805920f74ea40a5218aaa280b1a42fda1eddf31b01c7c',
      size: 12739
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
      careContractDigest: '9c2a4a85625903ea39378eab3ded8fd03b95b4e0aa9b3eb4f7b464ecbe314eec'
    },
    v8: {
      contractVersion: 8,
      projectionContractDigest: 'd0a14cb47bc525e3ba3d602d1df103a3c09785e7abfb386ae97074adabcfe917',
      ledgerContractDigest: '5e452fd236cb85e1e705191891ce986da074f5f451aece3c7f534b804b04e6fc',
      writersContractDigest: '6e189f308b20dd656683d508ef94b36b3197b8384fb59e95e76277df769014f4',
      careContractDigest: 'f5de38e5150a20078a60482cded74bf35069ffe3e0e3c4dd216cc8895f6e4fe0'
    },
    v9: {
      contractVersion: 9,
      projectionContractDigest: 'd0a14cb47bc525e3ba3d602d1df103a3c09785e7abfb386ae97074adabcfe917',
      ledgerContractDigest: '5e452fd236cb85e1e705191891ce986da074f5f451aece3c7f534b804b04e6fc',
      writersContractDigest: '6e189f308b20dd656683d508ef94b36b3197b8384fb59e95e76277df769014f4',
      careContractDigest: 'fcceb1dd89f556d756c256cceb4c539cde953bcf8cf17727ff4b21683ee2c51d'
    },
    v10: {
      contractVersion: 10,
      projectionContractDigest: 'd0a14cb47bc525e3ba3d602d1df103a3c09785e7abfb386ae97074adabcfe917',
      ledgerContractDigest: '5e452fd236cb85e1e705191891ce986da074f5f451aece3c7f534b804b04e6fc',
      writersContractDigest: '6e189f308b20dd656683d508ef94b36b3197b8384fb59e95e76277df769014f4',
      continuityContractDigest: '986668c863b07df58431469d8968fa3e9fdd83cf6b8a806270beb4080dcacddc',
      careContractDigest: 'a209a293c93dce8ed17ce0f58bf7d7eb2c1eef8c5f3923b4857666a354fb9dff'
    },
    v11_weight_preference: {
      contractVersion: 11,
      projectionContractDigest: 'd0a14cb47bc525e3ba3d602d1df103a3c09785e7abfb386ae97074adabcfe917',
      ledgerContractDigest: '5e452fd236cb85e1e705191891ce986da074f5f451aece3c7f534b804b04e6fc',
      writersContractDigest: '6e189f308b20dd656683d508ef94b36b3197b8384fb59e95e76277df769014f4',
      careContractDigest: '77f8f012b78673370239b9798bf73ebd51a966a18e90a01905f18df6e46f8bb5'
    }
  }
});

module.exports = { ARCADIA_CARE_SOURCE_DESCENDANT };
