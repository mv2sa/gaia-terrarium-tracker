'use strict';

function freezeTree(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) freezeTree(child);
  return Object.freeze(value);
}

// Reviewed static source evidence only. This record neither runs nor qualifies
// an authorization workflow, native actor, resource bound, or adoption state.
const REVIEWED_AUTH_SOURCE_DESCENDANT = freezeTree({
  reviewId: 'BW-C20-C07-AUTH-OWNER-BACKUP-KEYS-SOURCE-01',
  evidenceLevel: 'static-source-audit',
  sourceProvenance: {
    baseline: {
      commit: '7756342242bee546e1c54ca5d291f0019b8f142a',
      file: 'lib/authorization.js',
      gitBlob: '703a435c3f110e1f28d1063235114c8b721868ea',
      sourceSha256: 'e525b7484b216144be88184bd9c1b4d3d758c56f2cc65bd3328f73359645b247',
      size: 21413
    },
    descendant: {
      file: 'lib/authorization.js',
      gitBlob: 'b94ffe2ba96eb147cfac244b2905ca1e0be72d94',
      sourceSha256: '800d729493a22e403b89a33adee15b75686f671298324daaa7058e384833553f',
      size: 21665
    }
  },
  authorizedPolicyAddition: {
    id: 'owner_backup_keys',
    classification: 'OWNER',
    routes: [
      'GET /api/backup/keys/status',
      'POST /api/backup/keys/confirm',
      'POST /api/backup/keys/operations',
      'POST /api/backup/keys/exports/:exportId/download'
    ]
  },
  affectedSelections: {
    v6: {
      contractVersion: 6,
      projectionContractDigest: 'd0a14cb47bc525e3ba3d602d1df103a3c09785e7abfb386ae97074adabcfe917',
      ledgerContractDigest: '5e452fd236cb85e1e705191891ce986da074f5f451aece3c7f534b804b04e6fc',
      writersContractDigest: '6e189f308b20dd656683d508ef94b36b3197b8384fb59e95e76277df769014f4',
      continuityContractDigest: '4bff2592e38b4488d32e6d69e0e89dbfd9f08f8b6682315f19f49a021ce4715b',
      reservedContractDigest: '7b120e6ae9dd5a45956d1cf59f9c43d917eabdd9f0b241bd57ab5e333b2635ae',
      authContractDigest: 'dd3794d566a504648f4ef413ea6c5dc8d0e48cb6b2717535f9cad21d81531adf'
    },
    v6_birth: {
      contractVersion: 6,
      projectionContractDigest: 'd0a14cb47bc525e3ba3d602d1df103a3c09785e7abfb386ae97074adabcfe917',
      ledgerContractDigest: '5e452fd236cb85e1e705191891ce986da074f5f451aece3c7f534b804b04e6fc',
      writersContractDigest: '6e189f308b20dd656683d508ef94b36b3197b8384fb59e95e76277df769014f4',
      continuityContractDigest: '4bff2592e38b4488d32e6d69e0e89dbfd9f08f8b6682315f19f49a021ce4715b',
      birthContractDigest: '9f9b9fe9d4a6ac8083368696380d30892022105b5d70873437836eb55233e7aa',
      reservedContractDigest: '7b120e6ae9dd5a45956d1cf59f9c43d917eabdd9f0b241bd57ab5e333b2635ae',
      authContractDigest: 'dd3794d566a504648f4ef413ea6c5dc8d0e48cb6b2717535f9cad21d81531adf'
    },
    v7: {
      contractVersion: 7,
      projectionContractDigest: 'd0a14cb47bc525e3ba3d602d1df103a3c09785e7abfb386ae97074adabcfe917',
      ledgerContractDigest: '5e452fd236cb85e1e705191891ce986da074f5f451aece3c7f534b804b04e6fc',
      writersContractDigest: '6e189f308b20dd656683d508ef94b36b3197b8384fb59e95e76277df769014f4',
      careContractDigest: 'ecb16fac770d68a2aec373cc2f9afff636129def54a65bbf4cd0aad0ee79047e'
    },
    v8: {
      contractVersion: 8,
      projectionContractDigest: 'd0a14cb47bc525e3ba3d602d1df103a3c09785e7abfb386ae97074adabcfe917',
      ledgerContractDigest: '5e452fd236cb85e1e705191891ce986da074f5f451aece3c7f534b804b04e6fc',
      writersContractDigest: '6e189f308b20dd656683d508ef94b36b3197b8384fb59e95e76277df769014f4',
      careContractDigest: 'f7ef8250ac4adbb405040661c72325f51fa0c48dd42c5389123d891f7835265f'
    },
    v9: {
      contractVersion: 9,
      projectionContractDigest: 'd0a14cb47bc525e3ba3d602d1df103a3c09785e7abfb386ae97074adabcfe917',
      ledgerContractDigest: '5e452fd236cb85e1e705191891ce986da074f5f451aece3c7f534b804b04e6fc',
      writersContractDigest: '6e189f308b20dd656683d508ef94b36b3197b8384fb59e95e76277df769014f4',
      careContractDigest: '2c9c00cf73c755368b6dfc35b06d7461219cedf211d97083f0dab13e79088a66'
    },
    v10: {
      contractVersion: 10,
      projectionContractDigest: 'd0a14cb47bc525e3ba3d602d1df103a3c09785e7abfb386ae97074adabcfe917',
      ledgerContractDigest: '5e452fd236cb85e1e705191891ce986da074f5f451aece3c7f534b804b04e6fc',
      writersContractDigest: '6e189f308b20dd656683d508ef94b36b3197b8384fb59e95e76277df769014f4',
      continuityContractDigest: 'b7b4590552915ba7aa160db9958f9ac5afd937f01ae60ba54193d0da4a16dc1b',
      careContractDigest: '5a191b3b386728500ca65e62d9361dbdeb70aebf33b38d35cd028bcd44730547'
    },
    v11_weight_preference: {
      contractVersion: 11,
      projectionContractDigest: 'd0a14cb47bc525e3ba3d602d1df103a3c09785e7abfb386ae97074adabcfe917',
      ledgerContractDigest: '5e452fd236cb85e1e705191891ce986da074f5f451aece3c7f534b804b04e6fc',
      writersContractDigest: '6e189f308b20dd656683d508ef94b36b3197b8384fb59e95e76277df769014f4',
      careContractDigest: '20e87db6c87c1bb2f3b806df4d7095549062f4c07555f4eb2197132d6002e778'
    }
  },
  limitations: [
    'Static source audit only; no live authorization, route, native actor, or operational workflow qualification.',
    'Does not establish resource bounds, adoption, scheduling, key policy, deployment, or configuration behavior.',
    'Does not change evidence levels, writer classifications, citations, or source-contract inventories.'
  ]
});

module.exports = { REVIEWED_AUTH_SOURCE_DESCENDANT };
