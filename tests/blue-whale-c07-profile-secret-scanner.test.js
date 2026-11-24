'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createPrivateFixtureScratch } = require('./helpers/private-fixture-scratch');
const { scanCaseForSecrets } = require('./profiles/blue-whale-c07-owner-workflow.profile.js');

const MATERIAL = Buffer.from('generated-profile-scanner-secret-canary');
const KEY_IDS = ['00000000-0000-4000-8000-000000000701', '00000000-0000-4000-8000-000000000702'];
const EXPORT_IDS = ['00000000-0000-4000-8000-000000001701', '00000000-0000-4000-8000-000000001702'];
const INSTALL_LEAF = 'c07-owner-generated-fixture';
let caseRoot;

function makeDirectory(directory) {
  fs.mkdirSync(directory, { mode: 0o700 });
  fs.chmodSync(directory, 0o700);
  return directory;
}

function makePath(root, ...parts) {
  let directory = root;
  for (const part of parts.slice(0, -1)) {
    directory = path.join(directory, part);
    if (!fs.existsSync(directory)) makeDirectory(directory);
  }
  return path.join(directory, parts.at(-1));
}

function writePrivate(file, bytes = MATERIAL) {
  fs.writeFileSync(file, bytes, { flag: 'wx', mode: 0o600 });
}

function seedOwnerArtifacts() {
  const installRoot = makeDirectory(path.join(caseRoot, INSTALL_LEAF));
  const notesRoot = makeDirectory(path.join(installRoot, 'notes'));
  const authRoot = makeDirectory(path.join(notesRoot, 'auth'));
  const keyRoot = makeDirectory(path.join(authRoot, 'backup-keys'));
  const lifecycleRoot = makeDirectory(path.join(authRoot, 'backup-lifecycle'));
  const deliveryRoot = makeDirectory(path.join(installRoot, 'recovery-delivery'));
  const handoffRoot = makeDirectory(path.join(caseRoot, 'owner-handoff'));
  writePrivate(path.join(installRoot, 'owner-workflow.json'), Buffer.from(JSON.stringify({ version: 1,
    installLeaf: INSTALL_LEAF, sourceNotesDir: notesRoot })));
  for (const keyId of KEY_IDS) writePrivate(path.join(keyRoot, `${keyId}.key`));
  for (const exportId of EXPORT_IDS) writePrivate(path.join(deliveryRoot, `${exportId}.recovery.key`));
  writePrivate(path.join(handoffRoot, 'recovery-k1.json'));
  writePrivate(path.join(handoffRoot, 'recovery-k2.json'));
  writePrivate(path.join(lifecycleRoot, 'lifecycle.sqlite'), Buffer.from('generated lifecycle metadata'));
  return { installRoot, keyRoot, lifecycleRoot, deliveryRoot, handoffRoot,
    authorization: { installLeaf: INSTALL_LEAF, keyIds: KEY_IDS, recoveryExportIds: EXPORT_IDS, custody: 'owner' } };
}

beforeEach(() => {
  caseRoot = createPrivateFixtureScratch('c07-profile-secret-scanner-');
});

afterEach(() => {
  if (caseRoot && fs.existsSync(caseRoot)) fs.rmSync(caseRoot, { recursive: true, force: true });
});

test('only the exact private generated key, recovery-delivery, and owner-custody files are exempt', () => {
  const artifacts = seedOwnerArtifacts();
  expect(scanCaseForSecrets(caseRoot, [MATERIAL], artifacts.authorization)).toBe(true);
});

test('the exact generated transfer recovery file is exempt but remains private-file validated', () => {
  const handoff = makeDirectory(path.join(caseRoot, 'handoff'));
  writePrivate(path.join(handoff, 'recovery.json'));
  expect(scanCaseForSecrets(caseRoot, [MATERIAL], { custody: 'transfer' })).toBe(true);
  fs.chmodSync(path.join(handoff, 'recovery.json'), 0o644);
  expect(() => scanCaseForSecrets(caseRoot, [MATERIAL], { custody: 'transfer' }))
    .toThrow(expect.objectContaining({ code: 'C07_OWNER_PROFILE_SECRET_ARTIFACT_INVALID' }));
});

test.each([
  ['ordinary backup-keys lookalike', () => ['ordinary-job', 'backup-keys', `${KEY_IDS[0]}.key`]],
  ['sibling install-root lookalike', () => [`${INSTALL_LEAF}-sibling`, 'notes', 'auth', 'backup-keys', `${KEY_IDS[0]}.key`]],
  ['nested backup-keys lookalike', () => [INSTALL_LEAF, 'notes', 'auth', 'backup-keys', 'nested', `${KEY_IDS[0]}.key`]],
  ['ordinary recovery.json lookalike', () => ['ordinary-job', 'recovery.json']],
  ['nested recovery-delivery lookalike', () => ['nested', 'recovery-delivery', `${EXPORT_IDS[0]}.recovery.key`]],
  ['owner-handoff prefix lookalike', () => ['owner-handoff', 'recovery-k1-copy.json']],
  ['unlisted protected key', () => [INSTALL_LEAF, 'notes', 'auth', 'backup-keys', 'unlisted.key']],
  ['unlisted lifecycle file', () => [INSTALL_LEAF, 'notes', 'auth', 'backup-lifecycle', 'extra-state.json']]
])('%s is scanned and fails with the fixed canary code', (_label, relativeParts) => {
  const artifacts = seedOwnerArtifacts();
  const misplaced = makePath(caseRoot, ...relativeParts());
  writePrivate(misplaced);
  expect(() => scanCaseForSecrets(caseRoot, [MATERIAL], artifacts.authorization))
    .toThrow(expect.objectContaining({ code: 'C07_OWNER_PROFILE_SECRET_CANARY_FOUND' }));
});

test('secret scanner authorizations accept only generated identifiers and fixed locations', () => {
  seedOwnerArtifacts();
  expect(() => scanCaseForSecrets(caseRoot, [MATERIAL], { path: path.join(caseRoot, 'secret') }))
    .toThrow(expect.objectContaining({ code: 'C07_OWNER_PROFILE_SECRET_ARTIFACT_INVALID' }));
  expect(() => scanCaseForSecrets(caseRoot, [MATERIAL], {
    installLeaf: '../outside', keyIds: [KEY_IDS[0]], recoveryExportIds: []
  })).toThrow(expect.objectContaining({ code: 'C07_OWNER_PROFILE_SECRET_ARTIFACT_INVALID' }));
});
