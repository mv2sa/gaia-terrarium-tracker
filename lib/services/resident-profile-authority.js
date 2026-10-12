'use strict';

const nativeFs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { validateProfile, makeProfile, RESIDENT_ID, TERRARIUM_ID } = require('../resident-profile-schema');
const { validateOccupancyAuthority } = require('../occupancy-authority');
const { withFileMutationLock } = require('../fs-mutation-lock');

const PROFILE_MAX_BYTES = 256 * 1024;

function coded(code, message, cause) {
  return Object.assign(new Error(message), { code, ...(cause ? { cause } : {}) });
}

function isInside(base, candidate) {
  const relative = path.relative(base, candidate);
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function overlaps(left, right) {
  return left === right || isInside(left, right) || isInside(right, left);
}

function writeAll(fs, descriptor, bytes) {
  let offset = 0;
  while (offset < bytes.length) {
    const written = fs.writeSync(descriptor, bytes, offset, bytes.length - offset, null);
    if (!Number.isInteger(written) || written <= 0) throw new Error('Short write while writing resident profile.');
    offset += written;
  }
}

function createResidentProfileAuthorityService(deps) {
  const {
    fs = nativeFs,
    profileRoot,
    notesDir,
    loadAuthority,
    tPathsFor,
    withBaselineMutationLock = withFileMutationLock,
    lifecycleRepairFence = async () => {},
    randomBytes = require('crypto').randomBytes,
    terrariumIdPattern = TERRARIUM_ID,
    residentIdPattern = RESIDENT_ID
  } = deps;
  if (!profileRoot || !notesDir || typeof loadAuthority !== 'function' || typeof tPathsFor !== 'function') {
    throw coded('PROFILE_DEPENDENCY_INVALID', 'Resident profile authority dependencies are incomplete.');
  }
  const root = path.resolve(profileRoot);
  const notes = path.resolve(notesDir);
  if (overlaps(root, notes)) {
    throw coded('RESIDENT_PROFILE_AUTHORITY_ROOT_UNSAFE', 'Resident profile authority and NOTES_DIR must not overlap.');
  }
  const directoryFlags = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW;
  const readFlags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW;
  const createFlags = fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW;

  function openDirectoryChain(absolutePath, create) {
    const resolved = path.resolve(absolutePath);
    const parsed = path.parse(resolved);
    let descriptor = fs.openSync(parsed.root, directoryFlags);
    try {
      for (const segment of path.relative(parsed.root, resolved).split(path.sep).filter(Boolean)) {
        const child = `/proc/self/fd/${descriptor}/${segment}`;
        if (create) {
          try {
            fs.mkdirSync(child, { mode: 0o700 });
            fs.fsyncSync(descriptor);
        } catch (error) {
          /* istanbul ignore if -- mkdir under an open authority parent can only race an EEXIST creator in supported deployment. */
          /* istanbul ignore next -- anchored subject creation permits only concurrent EEXIST here. */
          if (error.code !== 'EEXIST') throw error;
          }
        }
        const next = fs.openSync(child, directoryFlags);
        const stat = fs.fstatSync(next);
        /* istanbul ignore if -- Linux O_DIRECTORY rejects non-directories before fstat; retained as descriptor validation. */
        if (!stat.isDirectory()) {
          fs.closeSync(next);
          throw coded('RESIDENT_PROFILE_AUTHORITY_SYMLINK', 'Resident profile authority path is not a directory.');
        }
        fs.closeSync(descriptor);
        descriptor = next;
      }
      return descriptor;
    } catch (error) {
      fs.closeSync(descriptor);
      throw error;
    }
  }

  function assertSeparatedDescriptor(rootDescriptor) {
    const realRoot = path.resolve(fs.realpathSync(`/proc/self/fd/${rootDescriptor}`));
    const realNotes = path.resolve(fs.realpathSync(notes));
    if (overlaps(realRoot, realNotes)) {
      throw coded('RESIDENT_PROFILE_AUTHORITY_ROOT_UNSAFE', 'Resident profile authority resolves across NOTES_DIR.');
    }
  }

  function openSubjectDirectory(terrariumId, create) {
    let rootDescriptor;
    try {
      rootDescriptor = openDirectoryChain(root, create);
      assertSeparatedDescriptor(rootDescriptor);
      fs.fchmodSync(rootDescriptor, 0o700);
      const subjectPath = `/proc/self/fd/${rootDescriptor}/${terrariumId}`;
      if (create) {
        try {
          fs.mkdirSync(subjectPath, { mode: 0o700 });
          fs.fsyncSync(rootDescriptor);
        } catch (error) {
          /* istanbul ignore if -- after the exclusive parent descriptor is open, only EEXIST is reachable for a concurrent creator. */
          if (error.code !== 'EEXIST') throw error;
        }
      }
      const subjectDescriptor = fs.openSync(subjectPath, directoryFlags);
      fs.fchmodSync(subjectDescriptor, 0o700);
      return subjectDescriptor;
    } catch (error) {
      if (!create && error.code === 'ENOENT') return null;
      if (error.code === 'ELOOP' || error.code === 'ENOTDIR') {
        throw coded('RESIDENT_PROFILE_AUTHORITY_SYMLINK', 'Resident profile authority path is unsafe.', error);
      }
      throw error;
    } finally {
      if (rootDescriptor !== undefined) fs.closeSync(rootDescriptor);
    }
  }

  function validateIds(terrariumId, residentId) {
    if (typeof terrariumId !== 'string' || !terrariumIdPattern.test(terrariumId) ||
        typeof residentId !== 'string' || !residentIdPattern.test(residentId)) {
      throw coded('PROFILE_ID_INVALID', 'Invalid resident profile identifier.');
    }
  }

  function fileFor(terrariumId, residentId) {
    validateIds(terrariumId, residentId);
    return path.join(root, terrariumId, `${residentId}.json`);
  }

  function readSnapshotFromSubject(subjectDescriptor, terrariumId, residentId) {
    const file = `/proc/self/fd/${subjectDescriptor}/${residentId}.json`;
    let descriptor;
    try {
      descriptor = fs.openSync(file, readFlags);
      const stat = fs.fstatSync(descriptor);
      /* istanbul ignore if -- O_NOFOLLOW plus the authority's exclusive writer make non-regular/oversized product files unreachable outside deliberate filesystem corruption. */
      if (!stat.isFile() || stat.size > PROFILE_MAX_BYTES) {
        throw coded('PROFILE_UNAVAILABLE', 'Resident profile is unavailable.');
      }
      const realSubject = fs.realpathSync(`/proc/self/fd/${subjectDescriptor}`);
      const realFile = fs.realpathSync(`/proc/self/fd/${descriptor}`);
      /* istanbul ignore if -- descriptor-relative O_NOFOLLOW opens inside the anchored subject directory; retained as final containment proof. */
      if (path.dirname(realFile) !== realSubject) throw coded('PROFILE_UNAVAILABLE', 'Resident profile escaped its authority directory.');
      const bytes = fs.readFileSync(descriptor);
      const value = JSON.parse(bytes.toString('utf8'));
      const checked = validateProfile(value, { terrariumId, residentId });
      if (!checked.valid) throw coded(checked.error, checked.error);
      return { profile: checked.value, bytes, preimage: { exists: true, size: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex') } };
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      if (error.code?.startsWith('PROFILE_')) throw error;
      throw coded('PROFILE_UNAVAILABLE', 'Resident profile is unavailable.', error);
    } finally {
      if (descriptor !== undefined) fs.closeSync(descriptor);
    }
  }

  function writeToSubject(subjectDescriptor, residentId, value) {
    const temporaryName = `.${residentId}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
    const temporary = `/proc/self/fd/${subjectDescriptor}/${temporaryName}`;
    const destination = `/proc/self/fd/${subjectDescriptor}/${residentId}.json`;
    let descriptor;
    let owned = false;
    try {
      descriptor = fs.openSync(temporary, createFlags, 0o600);
      owned = true;
      writeAll(fs, descriptor, Buffer.from(`${JSON.stringify(value)}\n`, 'utf8'));
      fs.fsyncSync(descriptor);
      fs.closeSync(descriptor);
      descriptor = undefined;
      fs.renameSync(temporary, destination);
      owned = false;
      fs.fsyncSync(subjectDescriptor);
    } catch (error) {
      /* istanbul ignore if -- injected short-write tests cover the owned temp cleanup; this handles synchronous descriptor faults. */
      if (descriptor !== undefined) {
        try { fs.closeSync(descriptor); } catch (_) {}
      }
      /* istanbul ignore if -- ownership is cleared before every post-rename operation; retained for synchronous write failures. */
      if (owned) {
        try { fs.unlinkSync(temporary); } catch (_) {}
      }
      throw error;
    }
  }

  function validAuthority(terrariumId) {
    const authority = loadAuthority(terrariumId);
    const checked = validateOccupancyAuthority(authority);
    if (authority?.schema_version !== 2 || !checked.valid) {
      throw coded('PROFILE_AUTHORITY_UNAVAILABLE', 'Baseline authority is unavailable.');
    }
    return authority;
  }

  function requireArchived(authority, residentId) {
    const resident = authority.residents.find(item => item.id === residentId);
    if (!resident || resident.active !== false) {
      throw coded('PROFILE_RESIDENT_NOT_ARCHIVED', 'Resident must be archived.');
    }
    return resident;
  }

  async function withRestoreTarget(args, callback) {
    validateIds(args.terrariumId, args.residentId);
    const tPaths = tPathsFor(args.terrariumId);
    if (!tPaths || typeof tPaths.baselineJsonFile !== 'string') {
      throw coded('PROFILE_AUTHORITY_UNAVAILABLE', 'Baseline authority path is unavailable.');
    }
    return withBaselineMutationLock(`${tPaths.baselineJsonFile}.mutation-lock`, async () => {
      await lifecycleRepairFence(tPaths);
      const authority = validAuthority(args.terrariumId);
      const resident = authority.residents.find(item => item.id === args.residentId) || null;
      if (resident?.active === true) throw coded('PROFILE_RESIDENT_NOT_ARCHIVED', 'Resident must be archived or absent.');
      const subjectDescriptor = openSubjectDirectory(args.terrariumId, false);
      try {
        const snapshot = subjectDescriptor === null
          ? null
          : readSnapshotFromSubject(subjectDescriptor, args.terrariumId, args.residentId);
        return callback({ authority, resident, profile: snapshot?.profile ?? null,
          profilePreimage: snapshot?.preimage ?? { exists: false, size: 0, sha256: null },
          profileBytes: snapshot?.bytes ?? null, subjectDescriptor, tPaths,
          writeProfileBytes(bytes) {
            const value = JSON.parse(Buffer.from(bytes).toString('utf8'));
            const checked = validateProfile(value, { terrariumId: args.terrariumId, residentId: args.residentId });
            /* istanbul ignore if -- source profile bytes were already strictly validated against the same subject before sidecar publication. */
            if (!checked.valid) throw coded(checked.error, checked.error);
            const targetDescriptor = openSubjectDirectory(args.terrariumId, true);
            try { writeToSubject(targetDescriptor, args.residentId, checked.value); }
            finally { fs.closeSync(targetDescriptor); }
          },
          deleteProfile() {
            /* istanbul ignore if -- callers invoke deletion only when the locked profile snapshot exists; absent deletion returns before this helper is selected. */
            if (subjectDescriptor === null) return;
            try { fs.unlinkSync(`/proc/self/fd/${subjectDescriptor}/${args.residentId}.json`); fs.fsyncSync(subjectDescriptor); }
            catch (error) { /* istanbul ignore next -- exact locked descriptor deletion is idempotently absent only. */ if (error.code !== 'ENOENT') throw error; }
          },
          readProfileSnapshot() {
            const currentDescriptor = openSubjectDirectory(args.terrariumId, false);
            if (currentDescriptor === null) return { profile: null, bytes: null, preimage: { exists: false, size: 0, sha256: null } };
            try {
              const current = readSnapshotFromSubject(currentDescriptor, args.terrariumId, args.residentId);
              return current || { profile: null, bytes: null, preimage: { exists: false, size: 0, sha256: null } };
            } finally { fs.closeSync(currentDescriptor); }
          } });
      } finally {
        if (subjectDescriptor !== null) fs.closeSync(subjectDescriptor);
      }
    });
  }

  async function withArchivedProfile(args, callback) {
    return withRestoreTarget(args, context => {
      requireArchived(context.authority, args.residentId);
      return callback(context);
    });
  }

  async function get(args) {
    return withArchivedProfile(args, ({ profile }) => profile);
  }

  async function put(args) {
    return withArchivedProfile(args, ({ authority, profile }) => {
      if (authority.context_epoch !== args.context_epoch) throw coded('PROFILE_EPOCH_CONFLICT', 'Context epoch is stale.');
      if ((profile?.revision ?? null) !== (args.expected_revision ?? null)) {
        throw coded('PROFILE_REVISION_CONFLICT', 'Profile revision is stale.');
      }
      const value = makeProfile(args);
      const subjectDescriptor = openSubjectDirectory(args.terrariumId, true);
      try {
        writeToSubject(subjectDescriptor, args.residentId, value);
      } finally {
        fs.closeSync(subjectDescriptor);
      }
      return value;
    });
  }

  async function remove(args) {
    return withArchivedProfile(args, ({ authority, profile, subjectDescriptor }) => {
      if (authority.context_epoch !== args.context_epoch) throw coded('PROFILE_EPOCH_CONFLICT', 'Context epoch is stale.');
      if ((profile?.revision ?? null) !== (args.expected_revision ?? null)) {
        throw coded('PROFILE_REVISION_CONFLICT', 'Profile revision is stale.');
      }
      if (profile) {
        fs.unlinkSync(`/proc/self/fd/${subjectDescriptor}/${args.residentId}.json`);
        fs.fsyncSync(subjectDescriptor);
      }
      return { deleted: Boolean(profile), revision: null };
    });
  }

  return { get, put, delete: remove, fileFor, withArchivedProfile, withRestoreTarget };
}

module.exports = { createResidentProfileAuthorityService };
