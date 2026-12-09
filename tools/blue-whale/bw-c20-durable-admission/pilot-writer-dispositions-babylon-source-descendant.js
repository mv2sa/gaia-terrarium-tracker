'use strict';

// Fixed Git-source evidence only; this grants no runtime or operational authority.
function freezeTree(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) freezeTree(child);
  return Object.freeze(value);
}

const BABYLON_SOURCE_DESCENDANT = freezeTree({
  "reviewId": "BW-C20-BABYLON-SOURCE-01",
  "evidenceLevel": "static-source-audit",
  "authority": false,
  "sourcePins": {
    "lib/services/registry.js": "49f939148f7916c6059e21263e84d8d5f89c17195b88a5e1bc6b23faecf55a49",
    "lib/registry-publication.js": "72065ee3b816b81f6ca28ad6ef445157731c4576b5bd960234f2c91a41335f67",
    "lib/services/config.js": "9baad0be1b1b43d3f5cd8a96cda108c9ee485b98e8a269d722ef4c283e8487d6",
    "lib/occupancy-persistence.js": "e33e9f1088c572a07ea8f6b7f4855e95df8984d4f4102e443cb0c076b80f93f2",
    "lib/services/resident-weights.js": "630822975ce0b624e3f51949e7decbe59d4a3e2bfb17bfa64e8d6c41a6bcf2dd",
    "lib/resident-care-anchor.js": "80a3b0a341cbc8b4d79225622a1170ad2b22c6b6f5430d10497c9e23752122b2",
    "lib/services/resident-lengths.js": "d1b23c5096d2ef4209b8c1cf752003a52a57d0bfe55a145799551a2df3a943ef",
    "lib/observation-log-store.js": "0d46374a1dc26aa8a3031b2d34cb5a377c60e62641b810b3f3bdf16238717a95",
    "routes/residents.js": "e679304685a916917a100c6a37fba432e591dd853c6c1888a61452e294cd3b10",
    "lib/services/uploads.js": "41aee0060a72e37600c5af52f9382ae7086eb3c0d89c933dfb446ea2f24e13cd",
    "lib/backup-v2-categories.js": "abbfba6aead5bda11ccf6fce9d8684910e8474ddcc35523827141fedf9ff12dc",
    "lib/services/keeper-continuity.js": "a43071f295f2cbfb9460e08f04efc637c538405337c2ef56c5188413c1d08457",
    "lib/services/resident-profile-authority.js": "f741a18fe8e58d37714aa6e4cb3d805508b61ab2cc59c221c5940d7651f151a9",
    "tests/blue-whale-bw-c20-pilot-allocation-inventory.test.js": "4d9ef5bc3e46d79c90e6bfd3efdd2a02da740266d6c63fb348ee2bb988b3aa79",
    "tests/blue-whale-bw-c20-pilot-care-append.test.js": "ed0b3e95057498fc9089d9c96cea642fd1e037dad7efa93260c5c1844365b26c",
    "tests/blue-whale-bw-c20-pilot-length-append.test.js": "d6c978c9d8064ac26b7f688af0da788a03bc5efe2a6ce5322064bd41754b2498",
    "tests/blue-whale-bw-c20-pilot-length-preference-native-admission.test.js": "e996ef2ea6a6465c74eccd587f36b32c9fafbc9374308ca90fef4118ce6a4741",
    "tests/blue-whale-bw-c20-pilot-weight-preference-native-admission.test.js": "94a8f20d0f9e94f86dca3d64925a93a3ed0e4a1573f1afd97ee710f0291d44c3",
    "tests/blue-whale-bw-c20-pilot-care-continuity.test.js": "a58c6a36bdfc51b11a04d6ba6313a8427290b02560d92a1bcc4f11fca9919bbd",
    "tests/blue-whale-bw-c20-pilot-care-unbound-writers.test.js": "8166d612b0b83ab23f576f728120f083cef8bfb072f759a53bdc22d492be4e31",
    "tests/observation-writer-inventory.test.js": "24840c292c7dc8bee9ac10a10fb4bf5d58df8116e061387be1ddb1f05a5c7f64",
    "tests/blue-whale-bw-c20-pilot-native-files.test.js": "12ea7e2904979ce8b26d1939a805085bda5ef3a3dd37027d1de3fec106cc3f45",
    "tests/blue-whale-bw-c20-pilot-continuity.test.js": "4a45bd9577aeb5689820de1c8cda77523876fda39045514ed1ec273bcce9e0a4",
    "lib/observation-lock.js": "7625ac45285ceb477e585b0ef8d50c45559db44bf4c3bc82fed6d66d168697d0",
    "lib/schedulers.js": "37e4e8f8f7976fb1415ba343d82ff831c24e824654aafca611581493df89ef88",
    "lib/resident-care-backup.js": "35d6f490dd3729a4d347deddf04aaa1a0259c8ce8af74cd277f9df4b5e59b376",
    "lib/backup-export.js": "fd0b573e74da71ef2bebfc407355ac3a69419427fdfc41ffca691bd765dc8ad1",
    "lib/backup-selective-baseline-capture.js": "6dbe36ab40d241913648b64fc4f4673858eb3834d71078f1772eae764af31441",
    "scripts/migrate-environment-events.js": "4b2151ddd0a2d01af604378309e005ae918fd46fb7744a12e8b616ec646d7a7b",
    "tools/blue-whale/bw-c20-durable-admission/pilot-component-authority-contract.js": "03b5e48555eb36cf21840b483e0c5720fd94974eb0fb6eb350730223e4279a5b",
    "tools/blue-whale/bw-c20-durable-admission/pilot-file-observation-birth.js": "82f49f7bba20ee9ddc2bd95cfdfbcf067e7602f658619398b1385c2f4d8eb347",
    "tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap-birth.js": "a67b2bbb7f6acde0fb31732772c9f3a6b4769723445d9e01b98d7e46976263ea"
  },
  "selections": {
    "v1": {
      "contractVersion": 1,
      "projectionContractDigest": "d0a14cb47bc525e3ba3d602d1df103a3c09785e7abfb386ae97074adabcfe917",
      "ledgerContractDigest": "5e452fd236cb85e1e705191891ce986da074f5f451aece3c7f534b804b04e6fc",
      "writersContractDigest": "6e189f308b20dd656683d508ef94b36b3197b8384fb59e95e76277df769014f4"
    },
    "v2": {
      "contractVersion": 2,
      "projectionContractDigest": "d0a14cb47bc525e3ba3d602d1df103a3c09785e7abfb386ae97074adabcfe917",
      "ledgerContractDigest": "5e452fd236cb85e1e705191891ce986da074f5f451aece3c7f534b804b04e6fc",
      "writersContractDigest": "6e189f308b20dd656683d508ef94b36b3197b8384fb59e95e76277df769014f4",
      "continuityContractDigest": "715866e755c8ba87b527e6c67720308122a499b33f0a6e078d00a860654ee22e"
    },
    "v3_birth": {
      "contractVersion": 3,
      "projectionContractDigest": "d0a14cb47bc525e3ba3d602d1df103a3c09785e7abfb386ae97074adabcfe917",
      "ledgerContractDigest": "5e452fd236cb85e1e705191891ce986da074f5f451aece3c7f534b804b04e6fc",
      "writersContractDigest": "6e189f308b20dd656683d508ef94b36b3197b8384fb59e95e76277df769014f4",
      "birthContractDigest": "9f9b9fe9d4a6ac8083368696380d30892022105b5d70873437836eb55233e7aa"
    },
    "v3_cont_birth": {
      "contractVersion": 3,
      "projectionContractDigest": "d0a14cb47bc525e3ba3d602d1df103a3c09785e7abfb386ae97074adabcfe917",
      "ledgerContractDigest": "5e452fd236cb85e1e705191891ce986da074f5f451aece3c7f534b804b04e6fc",
      "writersContractDigest": "6e189f308b20dd656683d508ef94b36b3197b8384fb59e95e76277df769014f4",
      "continuityContractDigest": "715866e755c8ba87b527e6c67720308122a499b33f0a6e078d00a860654ee22e",
      "birthContractDigest": "9f9b9fe9d4a6ac8083368696380d30892022105b5d70873437836eb55233e7aa"
    },
    "v4": {
      "contractVersion": 4,
      "projectionContractDigest": "d0a14cb47bc525e3ba3d602d1df103a3c09785e7abfb386ae97074adabcfe917",
      "ledgerContractDigest": "5e452fd236cb85e1e705191891ce986da074f5f451aece3c7f534b804b04e6fc",
      "writersContractDigest": "6e189f308b20dd656683d508ef94b36b3197b8384fb59e95e76277df769014f4",
      "continuityContractDigest": "715866e755c8ba87b527e6c67720308122a499b33f0a6e078d00a860654ee22e",
      "reservedContractDigest": "c3aa62817f4d0c1dc630758a42b702edeef41d78a6119cff70c80ace42fdc1d3"
    },
    "v4_birth": {
      "contractVersion": 4,
      "projectionContractDigest": "d0a14cb47bc525e3ba3d602d1df103a3c09785e7abfb386ae97074adabcfe917",
      "ledgerContractDigest": "5e452fd236cb85e1e705191891ce986da074f5f451aece3c7f534b804b04e6fc",
      "writersContractDigest": "6e189f308b20dd656683d508ef94b36b3197b8384fb59e95e76277df769014f4",
      "continuityContractDigest": "715866e755c8ba87b527e6c67720308122a499b33f0a6e078d00a860654ee22e",
      "birthContractDigest": "9f9b9fe9d4a6ac8083368696380d30892022105b5d70873437836eb55233e7aa",
      "reservedContractDigest": "c3aa62817f4d0c1dc630758a42b702edeef41d78a6119cff70c80ace42fdc1d3"
    },
    "v5": {
      "contractVersion": 5,
      "projectionContractDigest": "d0a14cb47bc525e3ba3d602d1df103a3c09785e7abfb386ae97074adabcfe917",
      "ledgerContractDigest": "5e452fd236cb85e1e705191891ce986da074f5f451aece3c7f534b804b04e6fc",
      "writersContractDigest": "6e189f308b20dd656683d508ef94b36b3197b8384fb59e95e76277df769014f4",
      "continuityContractDigest": "715866e755c8ba87b527e6c67720308122a499b33f0a6e078d00a860654ee22e",
      "reservedContractDigest": "c3aa62817f4d0c1dc630758a42b702edeef41d78a6119cff70c80ace42fdc1d3"
    },
    "v5_birth": {
      "contractVersion": 5,
      "projectionContractDigest": "d0a14cb47bc525e3ba3d602d1df103a3c09785e7abfb386ae97074adabcfe917",
      "ledgerContractDigest": "5e452fd236cb85e1e705191891ce986da074f5f451aece3c7f534b804b04e6fc",
      "writersContractDigest": "6e189f308b20dd656683d508ef94b36b3197b8384fb59e95e76277df769014f4",
      "continuityContractDigest": "715866e755c8ba87b527e6c67720308122a499b33f0a6e078d00a860654ee22e",
      "birthContractDigest": "9f9b9fe9d4a6ac8083368696380d30892022105b5d70873437836eb55233e7aa",
      "reservedContractDigest": "c3aa62817f4d0c1dc630758a42b702edeef41d78a6119cff70c80ace42fdc1d3"
    },
    "v6": {
      "contractVersion": 6,
      "projectionContractDigest": "d0a14cb47bc525e3ba3d602d1df103a3c09785e7abfb386ae97074adabcfe917",
      "ledgerContractDigest": "5e452fd236cb85e1e705191891ce986da074f5f451aece3c7f534b804b04e6fc",
      "writersContractDigest": "6e189f308b20dd656683d508ef94b36b3197b8384fb59e95e76277df769014f4",
      "continuityContractDigest": "715866e755c8ba87b527e6c67720308122a499b33f0a6e078d00a860654ee22e",
      "reservedContractDigest": "c3aa62817f4d0c1dc630758a42b702edeef41d78a6119cff70c80ace42fdc1d3",
      "authContractDigest": "0b1b0dd6c4a8ef6a9db2425ba71e9709faa5fcc4d9ab788e8ca5910ed54265f3"
    },
    "v6_birth": {
      "contractVersion": 6,
      "projectionContractDigest": "d0a14cb47bc525e3ba3d602d1df103a3c09785e7abfb386ae97074adabcfe917",
      "ledgerContractDigest": "5e452fd236cb85e1e705191891ce986da074f5f451aece3c7f534b804b04e6fc",
      "writersContractDigest": "6e189f308b20dd656683d508ef94b36b3197b8384fb59e95e76277df769014f4",
      "continuityContractDigest": "715866e755c8ba87b527e6c67720308122a499b33f0a6e078d00a860654ee22e",
      "birthContractDigest": "9f9b9fe9d4a6ac8083368696380d30892022105b5d70873437836eb55233e7aa",
      "reservedContractDigest": "c3aa62817f4d0c1dc630758a42b702edeef41d78a6119cff70c80ace42fdc1d3",
      "authContractDigest": "0b1b0dd6c4a8ef6a9db2425ba71e9709faa5fcc4d9ab788e8ca5910ed54265f3"
    },
    "v7": {
      "contractVersion": 7,
      "projectionContractDigest": "d0a14cb47bc525e3ba3d602d1df103a3c09785e7abfb386ae97074adabcfe917",
      "ledgerContractDigest": "5e452fd236cb85e1e705191891ce986da074f5f451aece3c7f534b804b04e6fc",
      "writersContractDigest": "6e189f308b20dd656683d508ef94b36b3197b8384fb59e95e76277df769014f4",
      // Owner-authorized package.json optional Sentry dependency transition only; no care writer/workflow or native-admission qualification.
      "careContractDigest": "13120d8262ad2ed31573d3876fdc7c3204d8280afe05c4af31675ddde5db33bc"
    },
    "v8": {
      "contractVersion": 8,
      "projectionContractDigest": "d0a14cb47bc525e3ba3d602d1df103a3c09785e7abfb386ae97074adabcfe917",
      "ledgerContractDigest": "5e452fd236cb85e1e705191891ce986da074f5f451aece3c7f534b804b04e6fc",
      "writersContractDigest": "6e189f308b20dd656683d508ef94b36b3197b8384fb59e95e76277df769014f4",
      // Owner-authorized package.json optional Sentry dependency transition only; no care writer/workflow or native-admission qualification.
      "careContractDigest": "2dc8f496c88c3816bcf4b302680780d527aed2714a346f05441f35a660327517"
    },
    "v9": {
      "contractVersion": 9,
      "projectionContractDigest": "d0a14cb47bc525e3ba3d602d1df103a3c09785e7abfb386ae97074adabcfe917",
      "ledgerContractDigest": "5e452fd236cb85e1e705191891ce986da074f5f451aece3c7f534b804b04e6fc",
      "writersContractDigest": "6e189f308b20dd656683d508ef94b36b3197b8384fb59e95e76277df769014f4",
      // Owner-authorized package.json optional Sentry dependency transition only; no care writer/workflow or native-admission qualification.
      "careContractDigest": "99fa9664b1a54c2b693e16c024329046622b93f4bdc2d1fcda7d9928886df536"
    },
    "v10": {
      "contractVersion": 10,
      "projectionContractDigest": "d0a14cb47bc525e3ba3d602d1df103a3c09785e7abfb386ae97074adabcfe917",
      "ledgerContractDigest": "5e452fd236cb85e1e705191891ce986da074f5f451aece3c7f534b804b04e6fc",
      "writersContractDigest": "6e189f308b20dd656683d508ef94b36b3197b8384fb59e95e76277df769014f4",
      "continuityContractDigest": "986668c863b07df58431469d8968fa3e9fdd83cf6b8a806270beb4080dcacddc",
      // Owner-authorized package.json optional Sentry dependency transition only; no care writer/workflow or native-admission qualification.
      "careContractDigest": "87ef2b3e18e94a679594d9207a5bb8c9b48acf24683f4a25c8a67fc0eee27229"
    },
    "v11_weight_preference": {
      "contractVersion": 11,
      "projectionContractDigest": "d0a14cb47bc525e3ba3d602d1df103a3c09785e7abfb386ae97074adabcfe917",
      "ledgerContractDigest": "5e452fd236cb85e1e705191891ce986da074f5f451aece3c7f534b804b04e6fc",
      "writersContractDigest": "6e189f308b20dd656683d508ef94b36b3197b8384fb59e95e76277df769014f4",
      // Owner-authorized package.json optional Sentry dependency transition only; no care writer/workflow or native-admission qualification.
      "careContractDigest": "dbe91fb695e486d4e1bbc3382f2f708096449ff700f289cc6790bf77fa79dd47"
    }
  },
  "sourceProvenance": {
    "base": "712d4ec6a2fe1c7d55bffc9f397a5b9d4a27d390",
    "sourceInputTree": "44e42bc845e80d1b34d70b3f895d86fe19afd0df",
    "changedFiles": {
      "lib/atomic-write-stream.js": {
        "baseline": {
          "gitBlob": "d890beba0f9c04c4812d53577df0a6aa90975d89",
          "size": 19243,
          "sha256": "8bfd78ff99e1b128e25018201f5c488373f106d043cc9e9785620a9a64e76212"
        },
        "descendant": {
          "gitBlob": "7292b1c334ca30c458eefc4a5269c8c47dd539b8",
          "size": 19825,
          "sha256": "d2de5dc398b36ec3ecb55e073c2cc6546718ed026edbffe7e11b0c41544c7fa1"
        }
      },
      "lib/authorization.js": {
        "baseline": {
          "gitBlob": "5b141cfab15c22c64b9883fb5ad82b8b10e67f5c",
          "size": 22246,
          "sha256": "913b96c388bdb166320c1c44d0a8779624166d9789124a712e9cd45f0b9452c5"
        },
        "descendant": {
          "gitBlob": "9dd7f82845628cbef28e4e7bb237aaf649726cc3",
          "size": 22488,
          "sha256": "41e201fa83690fb79f174a9f027a2330c7e904fbbeb689108ba6f318b81cc48d"
        }
      },
      "lib/registry-publication.js": {
        "baseline": {
          "gitBlob": "1ed9ebf849fe0ab0c6db9b14f258693cd20ff402",
          "size": 4970,
          "sha256": "7ccf7dda59a054abdcbcc748d2349dbdeae292d4998111d4ff088608cac43d3b"
        },
        "descendant": {
          "gitBlob": "d7509363fdab762a2b7d5349843249865ffcafde",
          "size": 13413,
          "sha256": "72065ee3b816b81f6ca28ad6ef445157731c4576b5bd960234f2c91a41335f67"
        }
      },
      "lib/restore-jobs.js": {
        "baseline": {
          "gitBlob": "fd0499c7a7280357ff9858b986b4e4249d6ddfe8",
          "size": 26455,
          "sha256": "bc9f43d6731bdff40bcb04a3ecf948cacb077794f05f15af4d6100e1ec7634c3"
        },
        "descendant": {
          "gitBlob": "0acb570f4f800999854cd247c149748f00b53aac",
          "size": 30241,
          "sha256": "2101d79563d65a89a87c23950c77239bd9c3058ba2bbe6aea908ef70dcc65479"
        }
      },
      "lib/sensor-authority-dla/restore.js": {
        "baseline": {
          "gitBlob": "8d239840efd93bf66c9cc3347381231a40008c30",
          "size": 15197,
          "sha256": "92f1ded79340805005152859643317791d63b00356ed5156532479aac5ef121c"
        },
        "descendant": {
          "gitBlob": "9cf0c47a1a09eb082f7a0d30364af3910aa215cf",
          "size": 16626,
          "sha256": "7dc973fa5d00f68f8caa7bb7d5a1a95dcc4a691f2d6f9d2f66094598050fd0ff"
        }
      },
      "lib/services/registry.js": {
        "baseline": {
          "gitBlob": "7e0a556cc79fd8f1e89f96dff593b6b37b6e453a",
          "size": 23021,
          "sha256": "1d928e41d2d5888150f12aef324570760cb76c8f5d62535cc4b5be1beb42c28f"
        },
        "descendant": {
          "gitBlob": "909c485f6ec6fa47de7c14a873ecd51693eb53bc",
          "size": 31364,
          "sha256": "49f939148f7916c6059e21263e84d8d5f89c17195b88a5e1bc6b23faecf55a49"
        }
      },
      "lib/services/resident-lifecycle.js": {
        "baseline": {
          "gitBlob": "f52625114b3ad656a8ce000cee4b46707a491c62",
          "size": 35500,
          "sha256": "6f68c4a0b3bd9889adb3c0194371e5421cd04c569dbcd6b9522b2dc6e05a4b4c"
        },
        "descendant": {
          "gitBlob": "45dcbdbcd05a0ca4952f8478306161ded41938bb",
          "size": 48429,
          "sha256": "4b477eaf7243319e79cb44eb3924482cfcadc7222df701da9f5505c28549e942"
        }
      }
    }
  },
  "changedTupleFields": {
    "v2": [
      "continuityContractDigest"
    ],
    "v3_cont_birth": [
      "continuityContractDigest"
    ],
    "v4": [
      "continuityContractDigest",
      "reservedContractDigest"
    ],
    "v4_birth": [
      "continuityContractDigest",
      "reservedContractDigest"
    ],
    "v5": [
      "continuityContractDigest",
      "reservedContractDigest"
    ],
    "v5_birth": [
      "continuityContractDigest",
      "reservedContractDigest"
    ],
    "v6": [
      "continuityContractDigest",
      "reservedContractDigest",
      "authContractDigest"
    ],
    "v6_birth": [
      "continuityContractDigest",
      "reservedContractDigest",
      "authContractDigest"
    ],
    "v7": [
      "careContractDigest"
    ],
    "v8": [
      "careContractDigest"
    ],
    "v9": [
      "careContractDigest"
    ],
    "v10": [
      "continuityContractDigest",
      "careContractDigest"
    ],
    "v11_weight_preference": [
      "careContractDigest"
    ]
  },
  "authorizationScope": {
    "inheritedFromPriorSource": {
      "classification": "KEEPER",
      "route": "DELETE /api/timelapse/quality-cache",
      "note": "Present in the integration base; not part of the Babylon four-route addition."
    },
    "babylonOwnerOnlyRoutes": [
      "GET /api/smart-plug-sync",
      "POST /api/smart-plug-sync/plugs",
      "PUT /api/smart-plug-sync/binding",
      "DELETE /api/smart-plug-sync/binding"
    ]
  },
  "limitations": [
    "Source-only audit evidence; independent review remains pending.",
    "No runtime enrollment permission, native qualification, operational authority, or deployment authorization."
  ]
});

module.exports = { BABYLON_SOURCE_DESCENDANT };
