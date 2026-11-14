'use strict';

function freezeTree(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) freezeTree(child);
  return Object.freeze(value);
}

// Independently reviewed static source evidence for the exact C09 authorization
// insertion only. This record grants no operational authority.
const C09_AUTH_SOURCE_DESCENDANT = freezeTree({
  reviewId: 'BW-C20-C09-AUTH-OWNER-BACKUP-DESTINATIONS-SOURCE-01',
  evidenceLevel: 'static-source-audit',
  reviewStatus: 'independently-reviewed-source-only',
  sourceProvenance: {
    baseline: {
      commit: 'e04c7c5cbef6b00591ad52a336f8d6687b309fb7',
      file: 'lib/authorization.js',
      gitBlob: 'b94ffe2ba96eb147cfac244b2905ca1e0be72d94',
      sourceSha256: '800d729493a22e403b89a33adee15b75686f671298324daaa7058e384833553f',
      size: 21665
    },
    descendant: {
      file: 'lib/authorization.js',
      gitBlob: 'b6df102229ea9251deb5d04dd3bcdd2f2f7b4b56',
      sourceSha256: '789767647eeece4faa0c31b9e47837b3c46aecec78edb70602407b8d1254f2f8',
      size: 21912
    }
  },
  authorizedPolicyAddition: {
    id: 'owner_backup_destinations',
    classification: 'OWNER',
    routes: [
      'GET /api/backup/destinations',
      'POST /api/backup/deliveries',
      'GET /api/backup/deliveries/:id',
      'POST /api/backup/deliveries/:id/cancel'
    ],
    exactSourceInsertion: "  { id: 'owner_backup_destinations', classification: CLASSIFICATIONS.OWNER, routes: [\n    'GET /api/backup/destinations',\n    'POST /api/backup/deliveries',\n    'GET /api/backup/deliveries/:id',\n    'POST /api/backup/deliveries/:id/cancel'\n  ] },\n"
  },
  affectedTupleFields: [
    'v6.authContractDigest',
    'v6_birth.authContractDigest',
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
    'v5_birth'
  ],
  affectedSelections: {
    v6: {
      contractVersion: 6,
      projectionContractDigest: 'd0a14cb47bc525e3ba3d602d1df103a3c09785e7abfb386ae97074adabcfe917',
      ledgerContractDigest: '5e452fd236cb85e1e705191891ce986da074f5f451aece3c7f534b804b04e6fc',
      writersContractDigest: '6e189f308b20dd656683d508ef94b36b3197b8384fb59e95e76277df769014f4',
      continuityContractDigest: '4bff2592e38b4488d32e6d69e0e89dbfd9f08f8b6682315f19f49a021ce4715b',
      reservedContractDigest: '7b120e6ae9dd5a45956d1cf59f9c43d917eabdd9f0b241bd57ab5e333b2635ae',
      authContractDigest: '35a9440434090fb145bf4af0d799eebc42901a4370da39a08f6a337055170a34'
    },
    v6_birth: {
      contractVersion: 6,
      projectionContractDigest: 'd0a14cb47bc525e3ba3d602d1df103a3c09785e7abfb386ae97074adabcfe917',
      ledgerContractDigest: '5e452fd236cb85e1e705191891ce986da074f5f451aece3c7f534b804b04e6fc',
      writersContractDigest: '6e189f308b20dd656683d508ef94b36b3197b8384fb59e95e76277df769014f4',
      continuityContractDigest: '4bff2592e38b4488d32e6d69e0e89dbfd9f08f8b6682315f19f49a021ce4715b',
      birthContractDigest: '9f9b9fe9d4a6ac8083368696380d30892022105b5d70873437836eb55233e7aa',
      reservedContractDigest: '7b120e6ae9dd5a45956d1cf59f9c43d917eabdd9f0b241bd57ab5e333b2635ae',
      authContractDigest: '35a9440434090fb145bf4af0d799eebc42901a4370da39a08f6a337055170a34'
    },
    v7: {
      contractVersion: 7,
      projectionContractDigest: 'd0a14cb47bc525e3ba3d602d1df103a3c09785e7abfb386ae97074adabcfe917',
      ledgerContractDigest: '5e452fd236cb85e1e705191891ce986da074f5f451aece3c7f534b804b04e6fc',
      writersContractDigest: '6e189f308b20dd656683d508ef94b36b3197b8384fb59e95e76277df769014f4',
      careContractDigest: '601958ae7d50fb05c64e3705442523ca3f6881292e8d47fbd45197be69fd5aca'
    },
    v8: {
      contractVersion: 8,
      projectionContractDigest: 'd0a14cb47bc525e3ba3d602d1df103a3c09785e7abfb386ae97074adabcfe917',
      ledgerContractDigest: '5e452fd236cb85e1e705191891ce986da074f5f451aece3c7f534b804b04e6fc',
      writersContractDigest: '6e189f308b20dd656683d508ef94b36b3197b8384fb59e95e76277df769014f4',
      careContractDigest: '12615eea80d181d48e8cc0e2d683c938cbac3b098db9ada480a7b25adf4315c5'
    },
    v9: {
      contractVersion: 9,
      projectionContractDigest: 'd0a14cb47bc525e3ba3d602d1df103a3c09785e7abfb386ae97074adabcfe917',
      ledgerContractDigest: '5e452fd236cb85e1e705191891ce986da074f5f451aece3c7f534b804b04e6fc',
      writersContractDigest: '6e189f308b20dd656683d508ef94b36b3197b8384fb59e95e76277df769014f4',
      careContractDigest: 'c43382feb5d56726d98d4ad4ad896816c9cba3bc98f83d853c57b179ce2cb8bb'
    },
    v10: {
      contractVersion: 10,
      projectionContractDigest: 'd0a14cb47bc525e3ba3d602d1df103a3c09785e7abfb386ae97074adabcfe917',
      ledgerContractDigest: '5e452fd236cb85e1e705191891ce986da074f5f451aece3c7f534b804b04e6fc',
      writersContractDigest: '6e189f308b20dd656683d508ef94b36b3197b8384fb59e95e76277df769014f4',
      continuityContractDigest: 'b7b4590552915ba7aa160db9958f9ac5afd937f01ae60ba54193d0da4a16dc1b',
      careContractDigest: '5346f71618f12575a38fc36f94eb253b2d6069a57904e20113e4ff9656eaad43'
    },
    v11_weight_preference: {
      contractVersion: 11,
      projectionContractDigest: 'd0a14cb47bc525e3ba3d602d1df103a3c09785e7abfb386ae97074adabcfe917',
      ledgerContractDigest: '5e452fd236cb85e1e705191891ce986da074f5f451aece3c7f534b804b04e6fc',
      writersContractDigest: '6e189f308b20dd656683d508ef94b36b3197b8384fb59e95e76277df769014f4',
      careContractDigest: '78b57ed20fc031328582fda6e06f22558b98250ade2aee4f8f8fa8a7e06ca9ef'
    }
  },
  limitations: [
    'Independently reviewed static source evidence only; not operational or integrated C09 acceptance.',
    'This record itself is not an independent approval source and grants no operational authority, live authorization, native workflow, or resource qualification.',
    'Does not establish adoption, scheduling, key policy, deployment, configuration behavior, or C20 F/I operational or numerical qualification.',
    'Does not approve Source R2/R3 shared-hold work, C07 recovery, or backend C1 lifecycle work.',
    'Does not change source inventories, framing, enrollment, caller options, evidence levels, writer classifications, or citations.'
  ]
});

module.exports = { C09_AUTH_SOURCE_DESCENDANT };
