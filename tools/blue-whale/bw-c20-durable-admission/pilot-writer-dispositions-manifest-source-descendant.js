'use strict';

function freezeTree(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) freezeTree(child);
  return Object.freeze(value);
}

// Fixed source-only successor; historical Babylon evidence remains unchanged.
const MANIFEST_CARE_SOURCE_DESCENDANT = freezeTree({
  "reviewId": "BW-C20-MANIFEST-CARE-SOURCE-01",
  "predecessorReviewId": "BW-C20-BABYLON-SOURCE-01",
  "evidenceLevel": "static-source-audit",
  "authority": false,
  "sourceProvenance": {
    "baseline": {
      "commit": "e2fc54f2b962af5c6a9837be5bd2aa33a2473c25",
      "file": "package.json",
      "gitBlob": "f08837ba3b946e2ee2a8025032cf235eeedb7b16",
      "sourceSha256": "aacd85219d2163bae5aacb2bbc1c26945cc3257c33d77fbd8257d48f4e172958",
      "size": 10166
    },
    "descendant": {
      "file": "package.json",
      "gitBlob": "f5093655700c19476363f909c2dfd0810e12577f",
      "sourceSha256": "8b1684acb7f1df75bbfeb2779171526839297e35d9f2c315889e12ec21b0dd8b",
      "size": 10300
    }
  },
  "affectedTupleFields": [
    "v7.careContractDigest",
    "v8.careContractDigest",
    "v9.careContractDigest",
    "v10.careContractDigest",
    "v11_weight_preference.careContractDigest"
  ],
  "unaffectedSelections": [
    "v1",
    "v2",
    "v3_birth",
    "v3_cont_birth",
    "v4",
    "v4_birth",
    "v5",
    "v5_birth",
    "v6",
    "v6_birth"
  ],
  "affectedSelections": {
    "v7": {
      "contractVersion": 7,
      "projectionContractDigest": "d0a14cb47bc525e3ba3d602d1df103a3c09785e7abfb386ae97074adabcfe917",
      "ledgerContractDigest": "5e452fd236cb85e1e705191891ce986da074f5f451aece3c7f534b804b04e6fc",
      "writersContractDigest": "6e189f308b20dd656683d508ef94b36b3197b8384fb59e95e76277df769014f4",
      "careContractDigest": "2b8cc82a1100b50bcc13ec956ae46368c2a1b7d8e9b2e574e475b190b9304e35"
    },
    "v8": {
      "contractVersion": 8,
      "projectionContractDigest": "d0a14cb47bc525e3ba3d602d1df103a3c09785e7abfb386ae97074adabcfe917",
      "ledgerContractDigest": "5e452fd236cb85e1e705191891ce986da074f5f451aece3c7f534b804b04e6fc",
      "writersContractDigest": "6e189f308b20dd656683d508ef94b36b3197b8384fb59e95e76277df769014f4",
      "careContractDigest": "dcdcdd3542cdafb5657d3194656da6b895e90ffcc6a4af58b8ca7e14e23561c9"
    },
    "v9": {
      "contractVersion": 9,
      "projectionContractDigest": "d0a14cb47bc525e3ba3d602d1df103a3c09785e7abfb386ae97074adabcfe917",
      "ledgerContractDigest": "5e452fd236cb85e1e705191891ce986da074f5f451aece3c7f534b804b04e6fc",
      "writersContractDigest": "6e189f308b20dd656683d508ef94b36b3197b8384fb59e95e76277df769014f4",
      "careContractDigest": "18c7da1399e377245ff0dcc4ab285de61eed0fa6e42dd3e34fd4c5c57e4cfc80"
    },
    "v10": {
      "contractVersion": 10,
      "projectionContractDigest": "d0a14cb47bc525e3ba3d602d1df103a3c09785e7abfb386ae97074adabcfe917",
      "ledgerContractDigest": "5e452fd236cb85e1e705191891ce986da074f5f451aece3c7f534b804b04e6fc",
      "writersContractDigest": "6e189f308b20dd656683d508ef94b36b3197b8384fb59e95e76277df769014f4",
      "continuityContractDigest": "986668c863b07df58431469d8968fa3e9fdd83cf6b8a806270beb4080dcacddc",
      "careContractDigest": "963579aaa4cf7ab8a790db38e214f9addcb98d572483599e962434deb92a9033"
    },
    "v11_weight_preference": {
      "contractVersion": 11,
      "projectionContractDigest": "d0a14cb47bc525e3ba3d602d1df103a3c09785e7abfb386ae97074adabcfe917",
      "ledgerContractDigest": "5e452fd236cb85e1e705191891ce986da074f5f451aece3c7f534b804b04e6fc",
      "writersContractDigest": "6e189f308b20dd656683d508ef94b36b3197b8384fb59e95e76277df769014f4",
      "careContractDigest": "3153a9b8d96dddd19f15b4c82ad419541b213f9c56777ac5674fa8faf8297d8f"
    }
  },
  "limitations": [
    "Static source-only package.json care-suffix transition: multer ^2.5.0 and scoped babel-plugin-istanbul -> test-exclude ^8.0.0 / glob ^15.0.2.",
    "Historical BW-C20-BABYLON-SOURCE-01 tuples and provenance remain unchanged.",
    "No runtime, operational, enrollment, native-admission, or deployment authority is granted."
  ]
});

module.exports = { MANIFEST_CARE_SOURCE_DESCENDANT };
