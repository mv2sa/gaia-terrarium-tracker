'use strict';

// Pure private static metadata helper for F-G01 pilot writer dispositions audit.
// Holds frozen source pins, canonical 21-class row definitions, 14 legacy option tuples,
// the exact v11 weight-only tuple, and AST citations. This remains a static source audit.

const REVIEWED_BASE = 'd51541525ffacb99e16b13dbe84ae42ea1b38dac';

const REVIEWED_HASHES = Object.freeze({
  'lib/services/registry.js': '1d928e41d2d5888150f12aef324570760cb76c8f5d62535cc4b5be1beb42c28f',
  'lib/registry-publication.js': '7ccf7dda59a054abdcbcc748d2349dbdeae292d4998111d4ff088608cac43d3b',
  'lib/services/config.js': '9baad0be1b1b43d3f5cd8a96cda108c9ee485b98e8a269d722ef4c283e8487d6',
  'lib/occupancy-persistence.js': 'e33e9f1088c572a07ea8f6b7f4855e95df8984d4f4102e443cb0c076b80f93f2',
  'lib/services/resident-weights.js': '630822975ce0b624e3f51949e7decbe59d4a3e2bfb17bfa64e8d6c41a6bcf2dd',
  'lib/resident-care-anchor.js': '80a3b0a341cbc8b4d79225622a1170ad2b22c6b6f5430d10497c9e23752122b2',
  'lib/services/resident-lengths.js': 'd1b23c5096d2ef4209b8c1cf752003a52a57d0bfe55a145799551a2df3a943ef',
  'lib/observation-log-store.js': '0d46374a1dc26aa8a3031b2d34cb5a377c60e62641b810b3f3bdf16238717a95',
  'routes/residents.js': 'e679304685a916917a100c6a37fba432e591dd853c6c1888a61452e294cd3b10',
  'lib/services/uploads.js': '41aee0060a72e37600c5af52f9382ae7086eb3c0d89c933dfb446ea2f24e13cd',
  'lib/backup-v2-categories.js': 'abbfba6aead5bda11ccf6fce9d8684910e8474ddcc35523827141fedf9ff12dc',
  'lib/services/keeper-continuity.js': 'a43071f295f2cbfb9460e08f04efc637c538405337c2ef56c5188413c1d08457',
  'lib/services/resident-profile-authority.js': 'f741a18fe8e58d37714aa6e4cb3d805508b61ab2cc59c221c5940d7651f151a9',
  'tests/blue-whale-bw-c20-pilot-allocation-inventory.test.js': '4d9ef5bc3e46d79c90e6bfd3efdd2a02da740266d6c63fb348ee2bb988b3aa79',
  'tests/blue-whale-bw-c20-pilot-care-append.test.js': 'ed0b3e95057498fc9089d9c96cea642fd1e037dad7efa93260c5c1844365b26c',
  'tests/blue-whale-bw-c20-pilot-length-append.test.js': 'd6c978c9d8064ac26b7f688af0da788a03bc5efe2a6ce5322064bd41754b2498',
  'tests/blue-whale-bw-c20-pilot-length-preference-native-admission.test.js': 'e996ef2ea6a6465c74eccd587f36b32c9fafbc9374308ca90fef4118ce6a4741',
  'tests/blue-whale-bw-c20-pilot-weight-preference-native-admission.test.js': '94a8f20d0f9e94f86dca3d64925a93a3ed0e4a1573f1afd97ee710f0291d44c3',
  'tests/blue-whale-bw-c20-pilot-care-continuity.test.js': 'a58c6a36bdfc51b11a04d6ba6313a8427290b02560d92a1bcc4f11fca9919bbd',
  'tests/blue-whale-bw-c20-pilot-care-unbound-writers.test.js': '8166d612b0b83ab23f576f728120f083cef8bfb072f759a53bdc22d492be4e31',
  'tests/observation-writer-inventory.test.js': '24840c292c7dc8bee9ac10a10fb4bf5d58df8116e061387be1ddb1f05a5c7f64',
  'tests/blue-whale-bw-c20-pilot-native-files.test.js': '12ea7e2904979ce8b26d1939a805085bda5ef3a3dd37027d1de3fec106cc3f45',
  'tests/blue-whale-bw-c20-pilot-continuity.test.js': '4a45bd9577aeb5689820de1c8cda77523876fda39045514ed1ec273bcce9e0a4',
  'lib/observation-lock.js': '7625ac45285ceb477e585b0ef8d50c45559db44bf4c3bc82fed6d66d168697d0',
  'lib/schedulers.js': '37e4e8f8f7976fb1415ba343d82ff831c24e824654aafca611581493df89ef88',
  'lib/resident-care-backup.js': '35d6f490dd3729a4d347deddf04aaa1a0259c8ce8af74cd277f9df4b5e59b376',
  'lib/backup-export.js': 'fd0b573e74da71ef2bebfc407355ac3a69419427fdfc41ffca691bd765dc8ad1',
  'lib/backup-selective-baseline-capture.js': '6dbe36ab40d241913648b64fc4f4673858eb3834d71078f1772eae764af31441',
  'scripts/migrate-environment-events.js': '36955ff47b6250d78540a39df31fb78a171619cdc13eac3f63c305bee9178f03',
  'tools/blue-whale/bw-c20-durable-admission/pilot-component-authority-contract.js': '03b5e48555eb36cf21840b483e0c5720fd94974eb0fb6eb350730223e4279a5b',
  'tools/blue-whale/bw-c20-durable-admission/pilot-file-observation-birth.js': '82f49f7bba20ee9ddc2bd95cfdfbcf067e7602f658619398b1385c2f4d8eb347',
  'tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap-birth.js': 'a67b2bbb7f6acde0fb31732772c9f3a6b4769723445d9e01b98d7e46976263ea'
});

const CANONICAL_21_CLASSES = Object.freeze([
  { pattern: 'N/terrariums.json', category: 'core', root: 'N' },
  { pattern: 'N/<tid>/terrarium.json', category: 'core', root: 'N' },
  { pattern: 'N/<tid>/config.json', category: 'core', root: 'N' },
  { pattern: 'N/<tid>/enclosure_baseline.json', category: 'core', root: 'N' },
  { pattern: 'N/<tid>/enclosure_baseline.txt & .regeneration-required', category: 'core', root: 'N' },
  { pattern: 'N/<tid>/care/resident-weights.jsonl', category: 'core', root: 'N' },
  { pattern: 'N/<tid>/care/resident-weight-preferences.json', category: 'core', root: 'N' },
  { pattern: 'N/<tid>/care/resident-lengths.jsonl', category: 'core', root: 'N' },
  { pattern: 'N/<tid>/care/resident-length-preferences.json', category: 'core', root: 'N' },
  { pattern: 'N/<tid>/observations/YYYY-MM-DD-observations.jsonl', category: 'observations', root: 'N' },
  { pattern: 'N/<tid>/observations/*-report.json', category: 'reports', root: 'N' },
  { pattern: 'N/<tid>/diagnostics/YYYY-MM-DDTHH-mm-ss-sssZ.json', category: 'reports', root: 'N' },
  { pattern: 'N/<tid>/sensors/YYYY-MM-DD-sensors.jsonl', category: 'sensor_cache', root: 'N' },
  { pattern: 'N/<tid>/residents/<residentId>/<slot>.jpg', category: 'core', root: 'N' },
  { pattern: 'N/<tid>/photos/**', category: 'uploads', root: 'N' },
  { pattern: 'N/<tid>/icon.png', category: 'core', root: 'N' },
  { pattern: 'N/<tid>/brand/, branding/', category: 'core', root: 'N' },
  { pattern: 'N/<tid>/<unclassified_path>', category: 'core', root: 'N' },
  { pattern: 'N/keeper-continuity/events.json', category: 'continuity', root: 'N' },
  { pattern: 'N/keeper-continuity/reservations.json', category: 'operational continuity', root: 'N' },
  { pattern: 'R/<tid>/<resident>.json', category: 'profile_authority', root: 'R' }
]);

const NATIVE_TEST_CITATIONS = Object.freeze({
  observation_append: {
    file: 'tests/blue-whale-bw-c20-pilot-native-files.test.js',
    testName: 'OBSERVATION APPEND: Real withObservationLock, byte-preserving prefix, EOF repair, and routine append bounded cost',
    describePath: ['BW-C20 Pilot Native File Research Lane Qualification'], selections: ['v1'],
    lineRange: '95-132',
    bodyShape: 'e2b5f938138efcd35851d7b41c78c95dd0918572a784c49ea11209aac9316419',
    sha256: '12ea7e2904979ce8b26d1939a805085bda5ef3a3dd37027d1de3fec106cc3f45'
  },
  profile_put: {
    file: 'tests/blue-whale-bw-c20-pilot-native-files.test.js',
    testName: 'RESIDENT PROFILE MUTATION: Real baseline mutation lock, epoch/revision/archival enforcement, and atomic rewrite',
    describePath: ['BW-C20 Pilot Native File Research Lane Qualification'], selections: ['v1'],
    lineRange: '173-259',
    bodyShape: '8e70e8e39d971d6ebac43fe26e79467def3b0b00ff2adfea8dadbea5a3b61af6',
    sha256: '12ea7e2904979ce8b26d1939a805085bda5ef3a3dd37027d1de3fec106cc3f45'
  },
  profile_delete: {
    file: 'tests/blue-whale-bw-c20-pilot-native-files.test.js',
    testName: 'RESIDENT PROFILE MUTATION: Real baseline mutation lock, epoch/revision/archival enforcement, and atomic rewrite',
    describePath: ['BW-C20 Pilot Native File Research Lane Qualification'], selections: ['v1'],
    lineRange: '173-259',
    bodyShape: '8e70e8e39d971d6ebac43fe26e79467def3b0b00ff2adfea8dadbea5a3b61af6',
    sha256: '12ea7e2904979ce8b26d1939a805085bda5ef3a3dd37027d1de3fec106cc3f45'
  },
  weight_record: {
    file: 'tests/blue-whale-bw-c20-pilot-care-append.test.js',
    testName: 'native weight_record append reaches NATIVE_COMMITTED with exact immutable suffix history',
    describePath: ['BW-C20 Phase 2A native care append'], selections: ['v7'],
    lineRange: '63-100',
    bodyShape: '645fa0d15291192d918c599f56d75f0e6c24c9bb8ba95d2e4291fb50ef4a9cb8',
    sha256: 'ed0b3e95057498fc9089d9c96cea642fd1e037dad7efa93260c5c1844365b26c'
  },
  length_record: {
    file: 'tests/blue-whale-bw-c20-pilot-length-append.test.js',
    testName: 'initial records are written by the real native service with version 1, decimal units, and generated actor',
    describePath: ['BW-C20 Stage A native length append fixture'], selections: [],
    lineRange: '107-121',
    bodyShape: 'd6f2237977724a167bf8e3ed5003d964eaaaad995d5fe3a2bc8825c0ffe2f5e4',
    sha256: 'd6c978c9d8064ac26b7f688af0da788a03bc5efe2a6ce5322064bd41754b2498'
  },
  length_preference: {
    file: 'tests/blue-whale-bw-c20-pilot-length-preference-native-admission.test.js',
    testName: 'native setter writes the actual successor, exact replay is TOOLS_NOOP, and a new same-unit ID replaces again',
    describePath: ['BW-C20 genuine native length-preference admission'], selections: ['v9'],
    lineRange: '51-123',
    bodyShape: '35d1e8448f2dbf5e5012a26790fc1d79a2b6ca470b30286aad3cae38ee214e15',
    sha256: 'e996ef2ea6a6465c74eccd587f36b32c9fafbc9374308ca90fef4118ce6a4741'
  },
  weight_unit_preference: {
    file: 'tests/blue-whale-bw-c20-pilot-weight-preference-native-admission.test.js',
    testName: 'genuine service setter performs one atomic durable replacement with separate preference version',
    describePath: ['BW-C20 genuine v11 native weight unit preference admission'], selections: ['v11_weight_preference'],
    lineRange: '41-63',
    bodyShape: 'ec2b9b6b25e1c2b5c5a7ed04ffa17de011265e980f32668e9b8bfcc814fdf1dd',
    sha256: '94a8f20d0f9e94f86dca3d64925a93a3ed0e4a1573f1afd97ee710f0291d44c3'
  },
  continuity_merge_v10: {
    file: 'tests/blue-whale-bw-c20-pilot-care-continuity.test.js',
    testName: 'explicit default-off v10 native actors contribute to one authenticated component cut',
    describePath: ['BW-C20 v10 native care and unreserved continuity co-participation'], selections: ['v10'],
    lineRange: '362-731',
    bodyShape: '577acb533a7b623d96c7c9189e5ccd378f6e4b2b4dc0494ded58e3da532166ac',
    sha256: 'a58c6a36bdfc51b11a04d6ba6313a8427290b02560d92a1bcc4f11fca9919bbd'
  },
  continuity_merge_legacy: {
    file: 'tests/blue-whale-bw-c20-pilot-continuity.test.js',
    testName: 'normal unreserved native merge commits a continuity_merge witness and advances the cursor',
    describePath: ['BW-C20:F keeper-continuity bounded vertical slice'], selections: ['v2'],
    lineRange: '193-229',
    bodyShape: '483062bbb133828cd04e52ea3f0e3c747c1048891920f79a4d3027d6a2444260',
    sha256: '4a45bd9577aeb5689820de1c8cda77523876fda39045514ed1ec273bcce9e0a4'
  }
});

// Semantic pins bind the reviewed lexical context and writer body, including the
// receiver, arguments and executed callback. They are not execution or flow proofs.
const STRUCTURAL_BASE = {
  'lib/services/resident-weights.js': {
    factory: 'createResidentWeightsService',
    factoryShape: '6964f87136317493650dd6da8c613e8846a5498a912138f5762b103a9673bc85',
    exportShape: '1b15024937e2524a036286a8312e641cddd3ce425182aa71f88b6436158d24bb',
    methods: {
      record: { owner: 'createResidentWeightsService', shape: '0ee98e56a587df9ce1d16f7a57207ded544f5b385a2218bd5655aab726b30b63' },
      preference: { owner: 'createResidentWeightsService', shape: '86cf1cc96089ef6d410f03991df0d0a1dc4a683590d09620efed7d8f2b95b8d0' },
      target: { owner: 'createResidentWeightsService', shape: 'bf74052bc6a46a2b251c74b1c53a75597f27109b8b033d1cd653e8986805f158' }
    }
  },
  'lib/services/resident-lengths.js': {
    factory: 'createResidentLengthsService',
    factoryShape: 'ce1ddb13dcfa7c803a0ada85754e12a72e24ad53d0bac22002e9d6ad928c977a',
    exportShape: '51f7d0c16cb1150f3cc365259c4379c20be0127649b576245ef1f1883a80c73b',
    methods: {
      record: { owner: 'createResidentLengthsService', shape: 'a2cad03f63c89ef5db631c917aab47e516772cb46746f130402712fc42002458' },
      preference: { owner: 'createResidentLengthsService', shape: 'baa61a97d28d6bce5b135ee956637e2503926f46d4f809ec79389945a23e1bbc' }
    }
  },
  'lib/services/resident-profile-authority.js': {
    factory: 'createResidentProfileAuthorityService',
    factoryShape: '2622fd0c0e89d676aed4de96bde704be193e11bf6b3e425f29c163eb44138d7d',
    exportShape: 'd1cf5f1456375dfb72b4332a030e03f45ae3f7e8a8bd2a54ecda081db066aeb7',
    methods: {
      put: { owner: 'createResidentProfileAuthorityService', shape: 'dd29754e205e17ca195aa3a179297fb7a76b62113b4bf621d28b9e20fc3d10cf' },
      delete: { implementation: 'remove', owner: 'createResidentProfileAuthorityService', shape: 'b43d821721c09271341559f0ac86b37f57d7cf85e3a885445cf08a5276545a41' }
    }
  },
  'lib/observation-log-store.js': {
    factory: 'createObservationLogStore',
    factoryShape: '225f1f3f82d6e0e228b59b250dfbe47767b32d3257f5bc4d9a9dc267ba0d2a1c',
    exportShape: '40e48ff873619f8635ff2bc55367fb917c40e47e21da9adcfd869957f13787ce',
    methods: {
      appendObservationEntry: { owner: 'createObservationLogStore', shape: 'd7cc52889d6596206d67afda9bc81268548114c0f0de01c7b95d57f62270ccfe' },
      durableReplace: { owner: 'createObservationLogStore', shape: '1021cc2952bdb3953307f8c939167c1e4d4e3cc88993903495ecc3098f686302' }
    }
  },
  'lib/services/keeper-continuity.js': {
    factory: 'createKeeperContinuityService',
    factoryShape: '6f6cf667910dcb52869b8ded0b6db2172acfa1fe1516fa18614950757b27bdfc',
    exportShape: '9735dd61c2079473818dc0206c61d5ce944a5007830be7d62585305a1c335c4d',
    helperShape: '4cba4d7401b9c3f4f4c3c8f35b707077dfc0ca33097ca9f73c092410c551c066',
    methods: {
      applyMerge: { owner: 'createKeeperContinuityService', shape: 'c6085d8fadeefdee504407ab48995eee5074140634b22d3033b117a61a645d04' },
      applyMergeAtBoundary: { owner: 'createKeeperContinuityService', shape: '0c7f25b20ac2fbaa88873f7b995dc19b9d3a0228e0592748dd0b5b6d29f31b99' },
      publishReservedEvent: { owner: 'createReservationOperations', shape: 'b6a94e9611e731b4ee0b5af66e9a5ab566dbac0dd2bcc2aa7cb9d7d0228439cc' }
    }
  }
};

const REVIEWED_SELECTION_FLAGS = {
  v1: [], v2: ['continuityEnabled'], v3_birth: ['birthEnabled'],
  v3_cont_birth: ['birthEnabled', 'continuityEnabled'],
  v4: ['continuityEnabled', 'reservedPublication'],
  v4_birth: ['birthEnabled', 'continuityEnabled', 'reservedPublication'],
  v5: ['continuityEnabled', 'recoveryEnabled', 'reservedPublication'],
  v5_birth: ['birthEnabled', 'continuityEnabled', 'recoveryEnabled', 'reservedPublication'],
  v6: ['authOutboxEnabled', 'continuityEnabled', 'reservedPublication'],
  v6_birth: ['authOutboxEnabled', 'birthEnabled', 'continuityEnabled', 'reservedPublication'],
  v7: ['careEnabled'], v8: ['careEnabled', 'lengthEnabled'],
  v9: ['careEnabled', 'lengthEnabled', 'lengthPreferenceEnabled'],
  v10: ['careContinuityEnabled', 'careEnabled', 'continuityEnabled', 'lengthEnabled', 'lengthPreferenceEnabled'],
  v11_weight_preference: ['careEnabled', 'weightPreferenceEnabled']
};

const EXPECTED_REVIEWED_DIGEST_TUPLES = Object.freeze({
  v1: {
    contractVersion: 1,
    projectionContractDigest: 'd0a14cb47bc525e3ba3d602d1df103a3c09785e7abfb386ae97074adabcfe917',
    ledgerContractDigest: '5e452fd236cb85e1e705191891ce986da074f5f451aece3c7f534b804b04e6fc',
    writersContractDigest: '6e189f308b20dd656683d508ef94b36b3197b8384fb59e95e76277df769014f4'
  },
  v2: {
    contractVersion: 2,
    projectionContractDigest: 'd0a14cb47bc525e3ba3d602d1df103a3c09785e7abfb386ae97074adabcfe917',
    ledgerContractDigest: '5e452fd236cb85e1e705191891ce986da074f5f451aece3c7f534b804b04e6fc',
    writersContractDigest: '6e189f308b20dd656683d508ef94b36b3197b8384fb59e95e76277df769014f4',
    continuityContractDigest: '4bff2592e38b4488d32e6d69e0e89dbfd9f08f8b6682315f19f49a021ce4715b'
  },
  v3_birth: {
    contractVersion: 3,
    projectionContractDigest: 'd0a14cb47bc525e3ba3d602d1df103a3c09785e7abfb386ae97074adabcfe917',
    ledgerContractDigest: '5e452fd236cb85e1e705191891ce986da074f5f451aece3c7f534b804b04e6fc',
    writersContractDigest: '6e189f308b20dd656683d508ef94b36b3197b8384fb59e95e76277df769014f4',
    birthContractDigest: '9f9b9fe9d4a6ac8083368696380d30892022105b5d70873437836eb55233e7aa'
  },
  v3_cont_birth: {
    contractVersion: 3,
    projectionContractDigest: 'd0a14cb47bc525e3ba3d602d1df103a3c09785e7abfb386ae97074adabcfe917',
    ledgerContractDigest: '5e452fd236cb85e1e705191891ce986da074f5f451aece3c7f534b804b04e6fc',
    writersContractDigest: '6e189f308b20dd656683d508ef94b36b3197b8384fb59e95e76277df769014f4',
    continuityContractDigest: '4bff2592e38b4488d32e6d69e0e89dbfd9f08f8b6682315f19f49a021ce4715b',
    birthContractDigest: '9f9b9fe9d4a6ac8083368696380d30892022105b5d70873437836eb55233e7aa'
  },
  v4: {
    contractVersion: 4,
    projectionContractDigest: 'd0a14cb47bc525e3ba3d602d1df103a3c09785e7abfb386ae97074adabcfe917',
    ledgerContractDigest: '5e452fd236cb85e1e705191891ce986da074f5f451aece3c7f534b804b04e6fc',
    writersContractDigest: '6e189f308b20dd656683d508ef94b36b3197b8384fb59e95e76277df769014f4',
    continuityContractDigest: '4bff2592e38b4488d32e6d69e0e89dbfd9f08f8b6682315f19f49a021ce4715b',
    reservedContractDigest: '7b120e6ae9dd5a45956d1cf59f9c43d917eabdd9f0b241bd57ab5e333b2635ae'
  },
  v4_birth: {
    contractVersion: 4,
    projectionContractDigest: 'd0a14cb47bc525e3ba3d602d1df103a3c09785e7abfb386ae97074adabcfe917',
    ledgerContractDigest: '5e452fd236cb85e1e705191891ce986da074f5f451aece3c7f534b804b04e6fc',
    writersContractDigest: '6e189f308b20dd656683d508ef94b36b3197b8384fb59e95e76277df769014f4',
    continuityContractDigest: '4bff2592e38b4488d32e6d69e0e89dbfd9f08f8b6682315f19f49a021ce4715b',
    birthContractDigest: '9f9b9fe9d4a6ac8083368696380d30892022105b5d70873437836eb55233e7aa',
    reservedContractDigest: '7b120e6ae9dd5a45956d1cf59f9c43d917eabdd9f0b241bd57ab5e333b2635ae'
  },
  v5: {
    contractVersion: 5,
    projectionContractDigest: 'd0a14cb47bc525e3ba3d602d1df103a3c09785e7abfb386ae97074adabcfe917',
    ledgerContractDigest: '5e452fd236cb85e1e705191891ce986da074f5f451aece3c7f534b804b04e6fc',
    writersContractDigest: '6e189f308b20dd656683d508ef94b36b3197b8384fb59e95e76277df769014f4',
    continuityContractDigest: '4bff2592e38b4488d32e6d69e0e89dbfd9f08f8b6682315f19f49a021ce4715b',
    reservedContractDigest: '7b120e6ae9dd5a45956d1cf59f9c43d917eabdd9f0b241bd57ab5e333b2635ae'
  },
  v5_birth: {
    contractVersion: 5,
    projectionContractDigest: 'd0a14cb47bc525e3ba3d602d1df103a3c09785e7abfb386ae97074adabcfe917',
    ledgerContractDigest: '5e452fd236cb85e1e705191891ce986da074f5f451aece3c7f534b804b04e6fc',
    writersContractDigest: '6e189f308b20dd656683d508ef94b36b3197b8384fb59e95e76277df769014f4',
    continuityContractDigest: '4bff2592e38b4488d32e6d69e0e89dbfd9f08f8b6682315f19f49a021ce4715b',
    birthContractDigest: '9f9b9fe9d4a6ac8083368696380d30892022105b5d70873437836eb55233e7aa',
    reservedContractDigest: '7b120e6ae9dd5a45956d1cf59f9c43d917eabdd9f0b241bd57ab5e333b2635ae'
  },
  v6: {
    contractVersion: 6,
    projectionContractDigest: 'd0a14cb47bc525e3ba3d602d1df103a3c09785e7abfb386ae97074adabcfe917',
    ledgerContractDigest: '5e452fd236cb85e1e705191891ce986da074f5f451aece3c7f534b804b04e6fc',
    writersContractDigest: '6e189f308b20dd656683d508ef94b36b3197b8384fb59e95e76277df769014f4',
    continuityContractDigest: '4bff2592e38b4488d32e6d69e0e89dbfd9f08f8b6682315f19f49a021ce4715b',
    reservedContractDigest: '7b120e6ae9dd5a45956d1cf59f9c43d917eabdd9f0b241bd57ab5e333b2635ae',
    authContractDigest: 'b325ad7a8abfe302756e2e2c31f71b19fae2cdfe9dcb7cb3dd82b80a77f6220c' // reviewed UI authorization-source closure transition; static source audit only, not auth-outbox/native admission
  },
  v6_birth: {
    contractVersion: 6,
    projectionContractDigest: 'd0a14cb47bc525e3ba3d602d1df103a3c09785e7abfb386ae97074adabcfe917',
    ledgerContractDigest: '5e452fd236cb85e1e705191891ce986da074f5f451aece3c7f534b804b04e6fc',
    writersContractDigest: '6e189f308b20dd656683d508ef94b36b3197b8384fb59e95e76277df769014f4',
    continuityContractDigest: '4bff2592e38b4488d32e6d69e0e89dbfd9f08f8b6682315f19f49a021ce4715b',
    birthContractDigest: '9f9b9fe9d4a6ac8083368696380d30892022105b5d70873437836eb55233e7aa',
    reservedContractDigest: '7b120e6ae9dd5a45956d1cf59f9c43d917eabdd9f0b241bd57ab5e333b2635ae',
    authContractDigest: 'b325ad7a8abfe302756e2e2c31f71b19fae2cdfe9dcb7cb3dd82b80a77f6220c' // reviewed UI authorization-source closure transition; static source audit only, not auth-outbox/native admission
  },
  v7: {
    contractVersion: 7,
    projectionContractDigest: 'd0a14cb47bc525e3ba3d602d1df103a3c09785e7abfb386ae97074adabcfe917',
    ledgerContractDigest: '5e452fd236cb85e1e705191891ce986da074f5f451aece3c7f534b804b04e6fc',
    writersContractDigest: '6e189f308b20dd656683d508ef94b36b3197b8384fb59e95e76277df769014f4',
    careContractDigest: '5881a31225d0602642eaa2ed1aea693d24ab51058c6474ef45f3a5a842e1eead' // package.json coverage-policy transition only; no care writer/workflow or native-admission qualification
  },
  v8: {
    contractVersion: 8,
    projectionContractDigest: 'd0a14cb47bc525e3ba3d602d1df103a3c09785e7abfb386ae97074adabcfe917',
    ledgerContractDigest: '5e452fd236cb85e1e705191891ce986da074f5f451aece3c7f534b804b04e6fc',
    writersContractDigest: '6e189f308b20dd656683d508ef94b36b3197b8384fb59e95e76277df769014f4',
    careContractDigest: 'c574c71e81b1a4addc02c537bb6a885cfe6301f0c79ad5264107c07d5197abad' // package.json coverage-policy transition only; no care writer/workflow or native-admission qualification
  },
  v9: {
    contractVersion: 9,
    projectionContractDigest: 'd0a14cb47bc525e3ba3d602d1df103a3c09785e7abfb386ae97074adabcfe917',
    ledgerContractDigest: '5e452fd236cb85e1e705191891ce986da074f5f451aece3c7f534b804b04e6fc',
    writersContractDigest: '6e189f308b20dd656683d508ef94b36b3197b8384fb59e95e76277df769014f4',
    careContractDigest: '00ac27050cae816fdcffcdf42d0ad38b48799a71494889bb594135ac3b5b1e9a' // package.json coverage-policy transition only; no care writer/workflow or native-admission qualification
  },
  v10: {
    contractVersion: 10,
    projectionContractDigest: 'd0a14cb47bc525e3ba3d602d1df103a3c09785e7abfb386ae97074adabcfe917',
    ledgerContractDigest: '5e452fd236cb85e1e705191891ce986da074f5f451aece3c7f534b804b04e6fc',
    writersContractDigest: '6e189f308b20dd656683d508ef94b36b3197b8384fb59e95e76277df769014f4',
    continuityContractDigest: 'b7b4590552915ba7aa160db9958f9ac5afd937f01ae60ba54193d0da4a16dc1b',
    careContractDigest: '87e177504f48cd5c7ecb1640c36a9067f1a5b2b973ba6e8d68aadfbe31761bcd' // package.json coverage-policy transition only; no care writer/workflow or native-admission qualification
  },
  v11_weight_preference: {
    contractVersion: 11,
    projectionContractDigest: 'd0a14cb47bc525e3ba3d602d1df103a3c09785e7abfb386ae97074adabcfe917',
    ledgerContractDigest: '5e452fd236cb85e1e705191891ce986da074f5f451aece3c7f534b804b04e6fc',
    writersContractDigest: '6e189f308b20dd656683d508ef94b36b3197b8384fb59e95e76277df769014f4',
    careContractDigest: '7497c0a6857a4c7da2a12776fd05232ce96ce4bea23dcefc036002ddb6f1cea0' // package.json coverage-policy transition only; no care writer/workflow or native-admission qualification
  }
});

const ROW_SCHEMAS = [
  {
    pattern: 'N/terrariums.json', category: 'core', root: 'N',
    facets: [
      { operation: 'registry_publication', portable: true, status: 'functional-only', sourceRefs: ['lib/services/registry.js', 'lib/registry-publication.js'], limits: ['recoverable journal only on the publication branch; no signed fixture cohort'] },
      { operation: 'registry_fallback', portable: true, status: 'functional-only', sourceRefs: ['lib/services/registry.js'], limits: ['non-publication fallback is a separate unresolved boundary'] }
    ]
  },
  {
    pattern: 'N/<tid>/terrarium.json', category: 'core', root: 'N',
    facets: [
      { operation: 'manifest_publication', portable: true, status: 'functional-only', sourceRefs: ['lib/services/registry.js', 'lib/registry-publication.js'], limits: ['publication branch coupling is not universal manifest qualification'] },
      { operation: 'writeTerrariumManifest', portable: true, status: 'functional-only', sourceRefs: ['lib/services/registry.js'], limits: ['direct manifest path has no signed fixture cohort'] }
    ]
  },
  {
    pattern: 'N/<tid>/config.json', category: 'core', root: 'N',
    facets: [{ operation: 'saveConfig', portable: true, status: 'functional-only', sourceRefs: ['lib/services/config.js'], limits: ['verified non-fsync direct write gap'] }]
  },
  {
    pattern: 'N/<tid>/enclosure_baseline.json', category: 'core', root: 'N',
    facets: [
      { operation: 'persist', portable: true, status: 'functional-only', sourceRefs: ['lib/occupancy-persistence.js'], limits: ['service baseline mutation remains an unresolved native-fixture envelope'] },
      { operation: 'offline_baseline_migration', portable: true, status: 'functional-only', sourceRefs: ['scripts/migrate-environment-events.js'], limits: ['offline writer bypasses native mutation lock and fsync envelope'] }
    ]
  },
  {
    pattern: 'N/<tid>/enclosure_baseline.txt & .regeneration-required', category: 'core', root: 'N',
    facets: [
      { operation: 'persist_baseline_text', portable: true, status: 'functional-only', sourceRefs: ['lib/occupancy-persistence.js'], limits: ['plain baseline text included when consistent with JSON'] },
      { operation: 'regeneration_marker', portable: false, status: 'protected', sourceRefs: ['lib/occupancy-persistence.js', 'lib/backup-selective-baseline-capture.js'], limits: ['.regeneration-required marker is an operational excluded artifact'] }
    ]
  },
  {
    pattern: 'N/<tid>/care/resident-weights.jsonl', category: 'core', root: 'N',
    facets: [{ operation: 'record', portable: true, cohort: 'care_append', careWorkflow: 'weight_record', nativeCandidate: true, sourceRefs: ['lib/services/resident-weights.js', 'lib/resident-care-anchor.js'], limits: ['anchored O_APPEND with descriptor/directory fsync'] }]
  },
  {
    pattern: 'N/<tid>/care/resident-weight-preferences.json', category: 'core', root: 'N',
    facets: [
      { operation: 'preference', portable: true, cohort: 'care_weight_unit_preference_replace', careWorkflow: 'weight_unit_preference',
        citation: 'weight_unit_preference', nativeCandidate: true,
        sourceRefs: ['lib/services/resident-weights.js', 'lib/occupancy-persistence.js', 'lib/resident-care-backup.js'],
        limits: ['only v11 weight-unit preference replacement is referenced; no measurement conversion or target admission'] },
      { operation: 'target', portable: true, status: 'functional-only', sourceRefs: ['lib/services/resident-weights.js'],
        limits: ['native weight target API exists but remains unqualified; target workflow is excluded from v11'] }
    ]
  },
  {
    pattern: 'N/<tid>/care/resident-lengths.jsonl', category: 'core', root: 'N',
    facets: [{ operation: 'record', portable: true, cohort: 'care_length_append', careWorkflow: 'length_record', nativeCandidate: true, sourceRefs: ['lib/services/resident-lengths.js', 'lib/resident-care-anchor.js'], limits: ['anchored O_APPEND with descriptor/directory fsync'] }]
  },
  {
    pattern: 'N/<tid>/care/resident-length-preferences.json', category: 'core', root: 'N',
    facets: [{ operation: 'preference', portable: true, cohort: 'care_preference_replace', careWorkflow: 'length_preference', nativeCandidate: true, sourceRefs: ['lib/services/resident-lengths.js', 'lib/occupancy-persistence.js'], limits: ['atomic replace under mutex lock; length target does NOT exist'] }]
  },
  {
    pattern: 'N/<tid>/observations/YYYY-MM-DD-observations.jsonl', category: 'observations', root: 'N',
    facets: [
      { operation: 'appendObservationEntry', portable: true, cohort: 'observation_append', nativeCandidate: true, sourceRefs: ['lib/observation-log-store.js', 'lib/observation-lock.js'], limits: ['cross-process mutex lock; O_APPEND + fsync'] },
      { operation: 'observation_birth', portable: true, status: 'functional-only', cohort: 'observation_birth', queue: false,
        sourceRefs: ['tools/blue-whale/bw-c20-durable-admission/pilot-file-observation-birth.js', 'tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap-birth.js'],
        limits: ['existing version-qualified observation birth is a selected metadata overlay, not universal/care-file birth; exact-case reference is partial in this audit, not undelivered work'] },
      { operation: 'durableReplace', portable: true, status: 'functional-only', sourceRefs: ['lib/observation-log-store.js'], limits: ['app-managed replacement is not covered by observation append qualification'] }
    ]
  },
  {
    pattern: 'N/<tid>/observations/*-report.json', category: 'reports', root: 'N',
    facets: [{ operation: 'historical_report', portable: true, status: 'retired-in-selected-review', sourceRefs: ['lib/services/registry.js'], limits: ['automated generation retired under EX-01; historical reference only'] }]
  },
  {
    pattern: 'N/<tid>/diagnostics/YYYY-MM-DDTHH-mm-ss-sssZ.json', category: 'reports', root: 'N',
    facets: [{ operation: 'diagnostic_snapshot', portable: true, status: 'retired-in-selected-review', sourceRefs: ['lib/services/registry.js'], limits: ['automated generation retired under EX-01; historical reference only'] }]
  },
  {
    pattern: 'N/<tid>/sensors/YYYY-MM-DD-sensors.jsonl', category: 'sensor_cache', root: 'N',
    facets: [{ operation: 'writeSensorLogAtomicHelper', portable: true, status: 'functional-only', sourceRefs: ['lib/services/registry.js', 'lib/schedulers.js'], limits: ['non-canonical managed telemetry cache; non-fsync gap'] }]
  },
  {
    pattern: 'N/<tid>/residents/<residentId>/<slot>.jpg', category: 'core', root: 'N',
    facets: [{ operation: 'photo_upload', portable: true, status: 'functional-only', sourceRefs: ['routes/residents.js'], limits: ['managed multipart upload rename without fsync; not native-fixtured'] }]
  },
  {
    pattern: 'N/<tid>/photos/**', category: 'uploads', root: 'N',
    facets: [{ operation: 'moveUploadWithoutOverwrite', portable: true, status: 'functional-only', sourceRefs: ['lib/services/uploads.js'], limits: ['managed sequential upload without destination fsync; not native-fixtured'] }]
  },
  {
    pattern: 'N/<tid>/icon.png', category: 'core', root: 'N',
    facets: [{ operation: 'unmanaged_image', portable: true, status: 'unmanaged-in-selected-review', sourceRefs: ['lib/backup-v2-categories.js'], limits: ['classification inclusion only; no managed writer'] }]
  },
  {
    pattern: 'N/<tid>/brand/, branding/', category: 'core', root: 'N',
    facets: [{ operation: 'unmanaged_brand', portable: true, status: 'unmanaged-in-selected-review', sourceRefs: ['lib/backup-v2-categories.js'], limits: ['classification inclusion only; unmanaged external writes'] }]
  },
  {
    pattern: 'N/<tid>/<unclassified_path>', category: 'core', root: 'N',
    facets: [{ operation: 'unclassified_write', portable: true, status: 'unknown-refused', sourceRefs: ['lib/backup-v2-categories.js'], limits: ['safe unclassified data is eligible but its writer is unknown; never assume absence or external origin'] }]
  },
  {
    pattern: 'N/keeper-continuity/events.json', category: 'continuity', root: 'N',
    facets: [
      { operation: 'applyMerge', portable: true, cohort: 'continuity_merge', citation: 'continuity_merge_legacy', nativeCandidate: true, sourceRefs: ['lib/services/keeper-continuity.js'], limits: ['ordinary unreserved merge reference covers only its exact selected envelope'] },
      { operation: 'applyMergeAtBoundary', portable: true, cohort: 'continuity_merge', citation: 'continuity_merge_v10', nativeCandidate: true, sourceRefs: ['lib/services/keeper-continuity.js'], limits: ['held-boundary joint writer is distinct from ordinary merge'] },
      { operation: 'publishReservedEvent', portable: true, cohort: 'continuity_reserved_publish', status: 'functional-only', sourceRefs: ['lib/services/keeper-continuity.js'], limits: ['selected reserved overlay needs its own exact case reference in this audit'] },
      { operation: 'auth_outbox_overlay', portable: false, cohort: 'auth_outbox', status: 'protected', sourceRefs: ['lib/services/keeper-continuity.js'], limits: ['operational private outbox state is not a portable payload'] }
    ]
  },
  {
    pattern: 'N/keeper-continuity/reservations.json', category: 'operational continuity', root: 'N',
    facets: [{ operation: 'writeReservations', portable: false, status: 'protected', sourceRefs: ['lib/services/keeper-continuity.js'], limits: ['excluded from portable backup; pending reservations'] }]
  },
  {
    pattern: 'R/<tid>/<resident>.json', category: 'profile_authority', root: 'R',
    facets: [
      { operation: 'put', portable: true, cohort: 'profile_put', nativeCandidate: true, sourceRefs: ['lib/services/resident-profile-authority.js'], limits: ['baseline mutation lock; writeToSubject with directory fsync'] },
      { operation: 'delete', portable: true, cohort: 'profile_delete', nativeCandidate: true, sourceRefs: ['lib/services/resident-profile-authority.js'], limits: ['baseline mutation lock; delete unlinks profile file with directory fsync'] },
      { operation: 'profile_active_lifetime', portable: true, status: 'functional-only', sourceRefs: ['lib/services/resident-profile-authority.js'], limits: ['artifact eligibility does not authorize active/lifetime profile writes; no successful envelope is asserted'] }
    ]
  }
];

const AUDIT_LIMITS = Object.freeze([
  'Static source and test citation audit only; no native workflows or tests executed by this auditor',
  'No signed component enrollment, authority initialization, or lock acquisition performed',
  'Only the 21 reviewed N/R classes are accounted for; dynamic repository-wide writer absence is not proven',
  'Structural checks are finite reviewed AST shape pins, not a general interprocedural data-flow compiler',
  'Each exact native case reference is bounded to its reviewed option selection; other combinations remain partial',
  'Portable means class-level eligibility under existing backup rules, never writer admission or adoption',
  'Protected artifacts are excluded and unknown writer/data claims remain visible without assuming absence'
]);

function freezeMetadata(value) {
  if (!value || typeof value !== 'object') return value;
  for (const child of Object.values(value)) freezeMetadata(child);
  return Object.freeze(value);
}

module.exports = freezeMetadata({
  REVIEWED_BASE,
  REVIEWED_HASHES,
  CANONICAL_21_CLASSES,
  NATIVE_TEST_CITATIONS,
  EXPECTED_REVIEWED_DIGEST_TUPLES,
  REVIEWED_SELECTION_FLAGS,
  STRUCTURAL_BASE,
  ROW_SCHEMAS,
  AUDIT_LIMITS
});
