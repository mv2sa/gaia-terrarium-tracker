'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { seedProjection } = require('./file-jsonl');
const { validateProfile } = require('../../../lib/resident-profile-schema');

const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

function captureSeedFile(root, relative, binding) {
  const file = path.join(binding.roots[root], relative);
  const before = fs.lstatSync(file);
  if (!before.isFile() || before.isSymbolicLink() || before.uid !== process.getuid() ||
      (before.mode & 0o777) !== 0o600 || before.size > 50 * 1024 * 1024) throw new Error('Unsafe or oversized component seed file');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  let raw;
  try {
    const stat = fs.fstatSync(fd);
    if (stat.ino !== before.ino || stat.dev !== before.dev) throw new Error('Seed file identity changed');
    raw = fs.readFileSync(fd);
    const after = fs.fstatSync(fd);
    if (raw.length !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs ||
        after.ctimeMs !== before.ctimeMs) throw new Error('Seed file changed during capture');
  } finally { fs.closeSync(fd); }
  const observation = root === 'N' && relative.includes('/observations/');
  const continuity = root === 'N' && relative === 'keeper-continuity/events.json';
  const care = root === 'N' && binding.careEnabled === true && [
    `${binding.terrariumId}/care/resident-weights.jsonl`,
    ...(binding.lengthEnabled === true ? [`${binding.terrariumId}/care/resident-lengths.jsonl`] : [])
  ].includes(relative);
  const carePreference = root === 'N' && binding.lengthPreferenceEnabled === true &&
    relative === `${binding.terrariumId}/care/resident-length-preferences.json`;
  const weightPreference = root === 'N' && binding.weightPreferenceEnabled === true &&
    relative === `${binding.terrariumId}/care/resident-weight-preferences.json`;
  if (carePreference && raw.length > 1024 * 1024) throw new Error('Native preference seed exceeds its one-MiB limit');
  if (carePreference) require('./pilot-length-preference-policy').assertNativePreferenceBytes(raw);
  if (weightPreference && raw.length > 1024 * 1024) throw new Error('Native preference seed exceeds its one-MiB limit');
  if (weightPreference) require('./pilot-weight-preference-policy').assertNativeWeightPreferenceBytes(raw);
  const projection = observation ? seedProjection({ sourceBuf: raw, category: 'observations' })
    : care ? require('./pilot-care-projection').seedCareProjection({ sourceBuf: raw })
      : null;
  if (root === 'R') {
    const residentId = path.basename(relative, '.json');
    if (!validateProfile(JSON.parse(raw.toString('utf8')), { terrariumId: binding.terrariumId, residentId }).valid) {
      throw new Error('Invalid initial profile seed');
    }
  }
  let continuityEncoding = null;
  if (continuity) {
    const { validateAuthorityDocument } = require('../../../lib/keeper-continuity-schema');
    const { detectContinuityEncoding } = require('./file-continuity');
    let document;
    try {
      document = require('./core-artifacts').parseStrict(raw);
    } catch (_) {
      throw new Error('Initial continuity seed is not valid UTF-8 JSON');
    }
    validateAuthorityDocument(document);
    continuityEncoding = detectContinuityEncoding(raw, document);
    if (!continuityEncoding) throw new Error('Initial continuity seed uses unsupported serialization');
  }
  const bytes = projection?.projectedBytes || raw;
  const record = {
    root,
    path: relative,
    category: observation ? 'observations' : continuity ? 'continuity' : care ? 'care' :
      carePreference ? 'care_preference' : weightPreference ? 'care_weight_unit_preference' : root === 'R' ? 'profile' : 'static',
    incarnation: binding.incarnations[root],
    size: bytes.length,
    sha256: hash(bytes),
    bytes: bytes.toString('base64'),
    projection: projection ? { ...projection.range, completeBytes: projection.completeBytes.toString('base64'),
      eofBytes: projection.eofBytes.toString('base64'), eofHash: projection.state.lastEofFragmentHash } : null
  };
  if (continuity) {
    record.presence = true;
    record.continuity_encoding = continuityEncoding;
  }
  return record;
}

function captureSeedFiles(binding, {
  continuityEnabled = Boolean(binding && binding.continuityEnabled),
  careReadAdmission = null,
  sourceCohort = null,
  sourceLedger = null
} = {}) {
  const cohort = sourceCohort || binding?.cohort || null;
  const cohortBinding = cohort
    ? require('./pilot-file-cohort').validateEnrolledPilotCohort(cohort)
    : null;
  if (binding?.careEnabled === true || cohortBinding?.careEnabled === true) {
    if (binding?.careEnabled !== true || cohortBinding?.careEnabled !== true || !careReadAdmission || !cohort || !sourceLedger) {
      throw Object.assign(new Error('Care inventory requires its exact active read admission and source pair'), {
        code: 'CARE_READ_ADMISSION_REFUSED', reason: 'CARE_SOURCE_PAIR_NOT_ADMITTED'
      });
    }
    require('./pilot-component-authority').assertCareInventoryAdmission(
      careReadAdmission, cohort, sourceLedger, binding
    );
  }
  if (continuityEnabled) {
    if (binding.cohort) require('./pilot-component-authority').assertReservedWriterReady(binding.cohort);
    require('./pilot-component-bootstrap-continuity').assertContinuityLockHeld(binding.roots);
    require('./pilot-file-continuity').assertNoPendingReservations(binding.roots);
  }
  const files = [];
  const tid = binding.terrariumId;
  const nAllowed = ['terrariums.json', `${tid}/enclosure_baseline.json`, `${tid}/enclosure_baseline.txt`, `${tid}/terrarium.json`];
  if (continuityEnabled) nAllowed.push('keeper-continuity/events.json');
  if (binding.lengthPreferenceEnabled === true) nAllowed.push(`${tid}/care/resident-length-preferences.json`);
  if (binding.weightPreferenceEnabled === true) nAllowed.push(`${tid}/care/resident-weight-preferences.json`);
  const allowed = (root, relative) => root === 'N' ?
    nAllowed.includes(relative) ||
       (binding.careEnabled === true && [
         `${tid}/care/resident-weights.jsonl`,
          ...(binding.lengthEnabled === true ? [`${tid}/care/resident-lengths.jsonl`] : [])
       ].includes(relative)) ||
       new RegExp(`^${tid}/observations/\\d{4}-\\d{2}-\\d{2}-observations\\.jsonl$`).test(relative) :
    root === 'R' && new RegExp(`^${tid}/[a-zA-Z0-9_-]+\\.json$`).test(relative);
  const walk = (root, directory, relative = '') => {
    const stat = fs.lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o700) {
      throw new Error('Unsafe component seed directory');
    }
    for (const entry of fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      // This enrolled source binding marker is private operational metadata, never recovery payload.
      if (!relative && entry.name === '.bw-research-incarnation') continue;
      // Reservations are private operational metadata: never captured as portable payload.
      if (continuityEnabled && relative === 'keeper-continuity' && entry.name === 'reservations.json') continue;
      if (continuityEnabled && root === 'N' && relative === 'keeper-continuity' && entry.name === 'events.json.mutation-lock') {
        require('./pilot-component-bootstrap-continuity').assertContinuityLockHeld(binding.roots);
        continue;
      }
      if (root === 'N' && relative === `${tid}/observations` && entry.name === '.locks') {
        require('./pilot-file-observation-cadence').assertProvenActiveObservationLocks(
          binding.roots, tid, path.join(directory, entry.name)
        );
        continue;
      }
      if (root === 'N' && relative === tid && entry.name === 'enclosure_baseline.json.mutation-lock') {
        const cohort = sourceCohort || binding.cohort;
        if (binding.careEnabled !== true || !careReadAdmission || !cohort) {
          throw new Error('Unproven baseline mutation lock blocks care source capture');
        }
        require('./pilot-component-authority').assertCareReadLockEntry(
          careReadAdmission, cohort, path.join(directory, entry.name)
        );
        continue;
      }
      const rel = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(root, path.join(directory, entry.name), rel);
      else if (entry.isFile() && allowed(root, rel)) files.push(captureSeedFile(root, rel, binding));
      else throw new Error('Unsupported or unsafe source entry blocks component seeding');
    }
  };
  for (const root of ['N', 'T', 'R']) walk(root, binding.roots[root]);
  if (binding.lengthEnabled === true) {
    for (const name of ['resident-weights.jsonl', 'resident-lengths.jsonl']) {
      const relative = `${tid}/care/${name}`;
      const seed = files.find(file => file.root === 'N' && file.path === relative && file.category === 'care');
      if (!seed || seed.size <= 0) throw new Error(`Nonempty generated native care ledger required before enrollment: ${relative}`);
    }
  }
  if (binding.lengthPreferenceEnabled === true) {
    const relative = `${tid}/care/resident-length-preferences.json`;
    const preference = files.find(file => file.root === 'N' && file.path === relative && file.category === 'care_preference');
    if (!preference || preference.size < 1 || preference.size > 1024 * 1024) {
      throw new Error('Native-generated present length preference is required before enrollment');
    }
  }
  if (binding.weightPreferenceEnabled === true) {
    const relative = `${tid}/care/resident-weight-preferences.json`;
    const preference = files.find(file => file.root === 'N' && file.path === relative && file.category === 'care_weight_unit_preference');
    if (!preference || preference.size < 1 || preference.size > 1024 * 1024) {
      throw new Error('Native-generated present weight preference is required before enrollment');
    }
  }
  return files;
}

function validateSeedFiles(files) {
  if (!Array.isArray(files)) throw new Error('Retained initial file projections are required');
  const identities = new Set();
  for (const file of files) {
    const key = `${file.root}:${file.path}`;
    if (!['N', 'R'].includes(file.root) || !file.path || file.path.split('/').some(part => !part || part === '..' || part === '.') ||
        identities.has(key) || typeof file.bytes !== 'string') throw new Error('Invalid or duplicate initial file projection');
    identities.add(key);
    const bytes = Buffer.from(file.bytes, 'base64');
    if (bytes.toString('base64') !== file.bytes || file.size !== bytes.length || hash(bytes) !== file.sha256) {
      throw new Error('Initial retained file bytes differ from their commitment');
    }
    if (file.category === 'observations') {
      const p = file.projection;
      if (!p || p.from !== '0' || p.supersedesEof !== null ||
          !Buffer.concat([Buffer.from(p.completeBytes, 'base64'), Buffer.from(p.eofBytes, 'base64')]).equals(bytes) ||
          (p.eofBytes ? hash(Buffer.from(p.eofBytes, 'base64')) !== p.eofHash : p.eofHash !== null)) {
        throw new Error('Invalid initial projected EOF identity');
      }
    } else if (file.category === 'continuity') {
      if (file.projection !== null || file.presence !== true || !file.continuity_encoding ||
          ![null, 2].includes(file.continuity_encoding.indent) || typeof file.continuity_encoding.newline !== 'boolean') {
        throw new Error('Invalid initial continuity seed identity');
      }
    } else if (file.category === 'care') {
      const p = file.projection;
      const complete = p ? Buffer.from(p.completeBytes, 'base64') : null;
      const eof = p ? Buffer.from(p.eofBytes, 'base64') : null;
      if (!p || p.from !== '0' || p.supersedesEof !== null ||
          complete.toString('base64') !== p.completeBytes || eof.toString('base64') !== p.eofBytes ||
          !Buffer.concat([complete, eof]).equals(bytes) ||
          p.to !== String(bytes.length) ||
          (complete.length && complete[complete.length - 1] !== 10) || eof.includes(10) ||
          (eof.length ? hash(eof) !== p.eofHash : p.eofHash !== null)) {
        throw new Error('Invalid initial care seed identity');
      }
    } else if (file.category === 'care_preference') {
      if (file.root !== 'N' || !/^[A-Za-z0-9_-]+\/care\/resident-length-preferences\.json$/.test(file.path) ||
          file.size < 1 || file.size > 1024 * 1024 || file.projection !== null || bytes.length !== file.size) {
        throw new Error('Invalid initial care preference seed scope or size');
      }
      require('./pilot-length-preference-policy').assertNativePreferenceBytes(bytes);
    } else if (file.category === 'care_weight_unit_preference') {
      if (file.root !== 'N' || !/^[A-Za-z0-9_-]+\/care\/resident-weight-preferences\.json$/.test(file.path) ||
          file.size < 1 || file.size > 1024 * 1024 || file.projection !== null || bytes.length !== file.size) {
        throw new Error('Invalid initial weight preference seed scope or size');
      }
      require('./pilot-weight-preference-policy').assertNativeWeightPreferenceBytes(bytes);
    } else if (!['profile', 'static'].includes(file.category) || file.projection !== null) throw new Error('Unsupported initial file category');
  }
}

module.exports = { captureSeedFiles, validateSeedFiles };
