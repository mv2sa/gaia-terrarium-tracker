'use strict';

function createSourceSessionApi(dependencies) {
  const {
    fsImpl,
    pathImpl,
    cryptoImpl,
    processImpl,
    defaultSpawn,
    requiredRoots,
    sessionBasename,
    anchorBasename,
    trustedRepositoryRoot,
    trustedFfmpegExecutable,
    sourceLeaseError,
    requireLinux,
    requirePlainRecord,
    requireAbsoluteCanonicalArgument,
    pathIsInside,
    assertPrivateDirectory,
    assertSafeDirectoryParent,
    assertFileMetadata,
    statPath,
    normalizeRoots,
    sourcePathsFromRoots,
    tryStat,
    validateAnchorPath,
    readTemporarySessionRecord,
    acquireLease,
    sourceLeaseSpawnOptions
  } = dependencies;
  const workspaceStates = new WeakMap();
  const sessionStates = new WeakMap();

  function safeErrorCode(error) {
    if (!error || (typeof error !== 'object' && typeof error !== 'function')) return undefined;
    try { return typeof error.code === 'string' ? error.code : undefined; } catch (_) { return undefined; }
  }

  function wrapCreationFailure(error, code, message) {
    if (safeErrorCode(error)?.startsWith('SOURCE_LEASE_')) return error;
    return sourceLeaseError(code, message, error);
  }

  function aggregateFailures(primary, cleanupErrors, code = 'SOURCE_LEASE_CLEANUP_FAILED') {
    if (cleanupErrors.length === 0) return primary;
    const aggregate = new AggregateError([primary, ...cleanupErrors], 'Source resource allocation failed and owned-resource cleanup was incomplete.', { cause: primary });
    aggregate.code = safeErrorCode(primary) || code;
    return aggregate;
  }

  function directoryResource(directory) {
    const stat = fsImpl.lstatSync(directory, { bigint: true });
    return Object.freeze({ path: directory, dev: String(stat.dev), ino: String(stat.ino) });
  }

  function identityMatchesDirectory(resource, requirePrivate = false) {
    let stat;
    try {
      stat = fsImpl.lstatSync(resource.path, { bigint: true });
    } catch (error) {
      if (safeErrorCode(error) === 'ENOENT') return false;
      throw error;
    }
    if (stat.isSymbolicLink() || !stat.isDirectory() || String(stat.dev) !== resource.dev ||
        String(stat.ino) !== resource.ino || fsImpl.realpathSync(resource.path) !== resource.path) return false;
    return !requirePrivate || (stat.uid === BigInt(processImpl.getuid()) && Number(stat.mode & 0o777n) === 0o700);
  }

  function assertDirectoryIdentity(resource, label, requirePrivate = false) {
    if (!identityMatchesDirectory(resource)) {
      throw sourceLeaseError('SOURCE_LEASE_DIRECTORY_REPLACED', `${label} changed identity after allocation.`);
    }
    if (requirePrivate) {
      const verified = assertPrivateDirectory(resource.path, label);
      if (!sameIdentity(resource, verified)) {
        throw sourceLeaseError('SOURCE_LEASE_DIRECTORY_REPLACED', `${label} changed while its permissions were checked.`);
      }
    }
  }

  function fileIdentityMatches(resource, parentResource) {
    if (!identityMatchesDirectory(parentResource)) return false;
    let stat;
    try {
      stat = fsImpl.lstatSync(resource.path, { bigint: true });
    } catch (error) {
      if (safeErrorCode(error) === 'ENOENT') return false;
      throw error;
    }
    return !stat.isSymbolicLink() && stat.isFile() && stat.nlink === 1n &&
      stat.uid === BigInt(processImpl.getuid()) && String(stat.dev) === resource.dev &&
      String(stat.ino) === resource.ino && fsImpl.realpathSync(resource.path) === resource.path;
  }

  function assertOwnedFile(resource, parentResource, label) {
    if (!fileIdentityMatches(resource, parentResource)) {
      throw sourceLeaseError('SOURCE_LEASE_FILE_REPLACED', `${label} changed identity after allocation.`);
    }
  }

  function cleanupOwnedFile(resource, parentResource, failures) {
    if (!resource) return;
    try {
      if (fileIdentityMatches(resource, parentResource)) fsImpl.unlinkSync(resource.path);
    } catch (error) {
      failures.push(error);
    }
  }

  function cleanupOwnedDirectory(resource, parentResource, failures) {
    if (!resource) return;
    try {
      if (identityMatchesDirectory(parentResource) && identityMatchesDirectory(resource, true)) {
        fsImpl.rmdirSync(resource.path);
      }
    } catch (error) {
      failures.push(error);
    }
  }

  function createPrivateFile(filePath, label, bytes, onAllocated) {
    let fd;
    let resource;
    let descriptorClosed = false;
    try {
      fd = fsImpl.openSync(filePath,
        fsImpl.constants.O_RDWR | fsImpl.constants.O_CREAT | fsImpl.constants.O_EXCL | fsImpl.constants.O_NOFOLLOW,
        0o600);
      const opened = fsImpl.fstatSync(fd, { bigint: true });
      resource = Object.freeze({ path: filePath, dev: String(opened.dev), ino: String(opened.ino) });
      onAllocated(resource);
      fsImpl.fchmodSync(fd, 0o600);
      assertFileMetadata(fsImpl.fstatSync(fd, { bigint: true }), label, 0o600);
      if (bytes !== undefined) fsImpl.writeFileSync(fd, bytes);
      fsImpl.fsyncSync(fd);
      fsImpl.closeSync(fd);
      descriptorClosed = true;
      return resource;
    } catch (error) {
      if (safeErrorCode(error) === 'EEXIST' && fd === undefined) return null;
      const failure = wrapCreationFailure(error, 'SOURCE_LEASE_SESSION_CREATE_FAILED', `${label} could not be created safely.`);
      if (resource) {
        try { Object.defineProperty(failure, 'ownedResource', { configurable: true, value: resource }); } catch (_) {}
      }
      const cleanupErrors = [];
      if (fd !== undefined && !descriptorClosed) {
        try { fsImpl.closeSync(fd); } catch (closeError) { cleanupErrors.push(closeError); }
      }
      throw aggregateFailures(failure, cleanupErrors);
    }
  }

  function createAnchor(anchorPath, onAllocated) {
    return createPrivateFile(anchorPath, 'Temporary source lease anchor', undefined, onAllocated);
  }

  function createSessionRecordFile(sessionPath, record, onAllocated) {
    const bytes = Buffer.from(`${JSON.stringify(record, null, 2)}\n`, 'utf8');
    return createPrivateFile(sessionPath, 'Temporary source session record', bytes, onAllocated);
  }

  function sameRoots(left, right) {
    return requiredRoots.every(name => left[name].path === right[name].path &&
      left[name].dev === right[name].dev && left[name].ino === right[name].ino);
  }

  function sameIdentity(left, right) {
    return left.path === right.path && left.dev === right.dev && left.ino === right.ino;
  }

  function normalizeWorkspaceRoots(workspaceDir, requestedRoots) {
    let candidates;
    if (requestedRoots === undefined) {
      candidates = Object.fromEntries(requiredRoots.map(name => [name, pathImpl.join(workspaceDir, name)]));
    } else {
      requirePlainRecord(requestedRoots, 'workspace roots', requiredRoots);
      if (Object.keys(requestedRoots).length !== requiredRoots.length ||
          !requiredRoots.every(key => Object.hasOwn(requestedRoots, key))) {
        throw sourceLeaseError('SOURCE_LEASE_ROOTS_REQUIRED', 'Workspace roots must contain exactly N, R, T, and A.');
      }
      candidates = requestedRoots;
    }
    for (const name of requiredRoots) {
      const candidate = requireAbsoluteCanonicalArgument(candidates[name], `${name} workspace root`);
      if (pathImpl.dirname(candidate) !== workspaceDir) {
        throw sourceLeaseError('SOURCE_LEASE_WORKSPACE_ROOT_INVALID', 'Workspace roots must be direct children of their newly-created private workspace.');
      }
    }
    return candidates;
  }

  function createSourceWorkspace({ workspaceDir, roots = undefined } = {}) {
    requireLinux();
    requirePlainRecord(arguments[0] || {}, 'source workspace options', ['workspaceDir', 'roots']);
    requireAbsoluteCanonicalArgument(workspaceDir, 'workspaceDir');
    const parent = pathImpl.dirname(workspaceDir);
    const parentIdentity = assertSafeDirectoryParent(parent, 'Source workspace parent');
    if (tryStat(workspaceDir, 'Source workspace')) {
      throw sourceLeaseError('SOURCE_LEASE_WORKSPACE_NOT_FRESH', 'A source workspace must be created at a path that does not already exist.');
    }
    const candidates = normalizeWorkspaceRoots(workspaceDir, roots);
    const created = [];
    let workspaceResource;
    const createdRoots = new Map();
    try {
      fsImpl.mkdirSync(workspaceDir, { mode: 0o700 });
      workspaceResource = directoryResource(workspaceDir);
      created.push({ resource: workspaceResource, parent: parentIdentity });
      assertDirectoryIdentity(workspaceResource, 'Source workspace', true);
      fsImpl.chmodSync(workspaceDir, 0o700);
      assertDirectoryIdentity(workspaceResource, 'Source workspace', true);
      const verifiedWorkspace = assertPrivateDirectory(workspaceDir, 'Source workspace');
      if (!sameIdentity(workspaceResource, verifiedWorkspace)) {
        throw sourceLeaseError('SOURCE_LEASE_DIRECTORY_REPLACED', 'Source workspace changed while its permissions were checked.');
      }
      for (const name of requiredRoots) {
        fsImpl.mkdirSync(candidates[name], { mode: 0o700 });
        const rootResource = directoryResource(candidates[name]);
        createdRoots.set(name, rootResource);
        created.push({ resource: rootResource, parent: workspaceResource });
        assertDirectoryIdentity(workspaceResource, 'Source workspace', true);
        assertDirectoryIdentity(rootResource, `${name} source root`, true);
        fsImpl.chmodSync(candidates[name], 0o700);
        assertDirectoryIdentity(rootResource, `${name} source root`, true);
        const verifiedRoot = assertPrivateDirectory(candidates[name], `${name} source root`);
        if (!sameIdentity(rootResource, verifiedRoot)) {
          throw sourceLeaseError('SOURCE_LEASE_DIRECTORY_REPLACED', `${name} source root changed while its permissions were checked.`);
        }
      }
      const normalizedRoots = normalizeRoots(candidates);
      assertDirectoryIdentity(workspaceResource, 'Source workspace', true);
      for (const name of requiredRoots) {
        if (!sameIdentity(createdRoots.get(name), normalizedRoots[name])) {
          throw sourceLeaseError('SOURCE_LEASE_DIRECTORY_REPLACED', `${name} source root changed while workspace roots were verified.`);
        }
        assertDirectoryIdentity(createdRoots.get(name), `${name} source root`, true);
      }
      const workspace = Object.freeze({
        workspaceDir,
        roots: sourcePathsFromRoots(normalizedRoots),
        close() {
          const state = workspaceStates.get(workspace);
          if (!state || !state.active) return false;
          if (state.activeSessions !== 0) {
            throw sourceLeaseError('SOURCE_LEASE_BUSY', 'A source workspace with an active temporary session cannot be released.');
          }
          state.active = false;
          return true;
        }
      });
      workspaceStates.set(workspace, {
        active: true,
        workspaceDir,
        parentIdentity,
        workspaceIdentity: workspaceResource,
        roots: normalizedRoots,
        activeSessions: 0
      });
      return workspace;
    } catch (error) {
      const cleanupErrors = [];
      for (const entry of created.reverse()) cleanupOwnedDirectory(entry.resource, entry.parent, cleanupErrors);
      throw aggregateFailures(error, cleanupErrors);
    }
  }

  function normalizeNamedWriters(namedWriters) {
    requirePlainRecord(namedWriters, 'namedWriters');
    const names = Reflect.ownKeys(namedWriters);
    if (names.length < 1 || names.length > 16 || names.some(name => typeof name !== 'string' || !/^[a-z][a-z0-9-]{0,31}$/.test(name))) {
      throw sourceLeaseError('SOURCE_LEASE_WRITERS_INVALID', 'namedWriters must contain one to sixteen valid finite writer names.');
    }
    const normalized = {};
    for (const name of names) {
      const descriptor = requirePlainRecord(namedWriters[name], `named writer ${name}`, ['executable']);
      if (Object.keys(descriptor).length !== 1 || !Object.hasOwn(descriptor, 'executable') ||
          !['node', 'ffmpeg'].includes(descriptor.executable)) {
        throw sourceLeaseError('SOURCE_LEASE_WRITERS_INVALID', `Named writer ${name} must select only the fixed node or ffmpeg executable.`);
      }
      normalized[name] = Object.freeze({ executable: descriptor.executable });
    }
    return Object.freeze(normalized);
  }

  function validateWriterArguments(executable, args, roots) {
    if (!Array.isArray(args) || args.length > 128 || args.some(arg => typeof arg !== 'string' || arg.length > 4096 || arg.includes('\0'))) {
      throw sourceLeaseError('SOURCE_LEASE_WRITER_ARGUMENTS_INVALID', 'Writer arguments must be a bounded array of NUL-free strings.');
    }
    if (executable === 'node') {
      const script = args[0];
      if (!script || !pathImpl.isAbsolute(script) || pathImpl.resolve(script) !== script ||
          !/\.(?:c?js|mjs)$/i.test(script) || !pathIsInside(trustedRepositoryRoot, script)) {
        throw sourceLeaseError('SOURCE_LEASE_WRITER_ARGUMENTS_INVALID', 'Node writers must run one canonical repository-owned JavaScript file, not inline or option-based code.');
      }
      const stat = statPath(script, 'Named Node writer source');
      if (stat.isSymbolicLink() || !stat.isFile() || fsImpl.realpathSync(script) !== script ||
          requiredRoots.some(name => pathIsInside(roots[name].path, script))) {
        throw sourceLeaseError('SOURCE_LEASE_WRITER_ARGUMENTS_INVALID', 'Node writer source must be a regular repository file outside all source roots.');
      }
    }
    return args;
  }

  function createTemporarySourceSession({
    sessionDir,
    roots: requestedRoots,
    namedWriters,
    ownedWorkspace,
    spawn = defaultSpawn
  } = {}) {
    requireLinux();
    requirePlainRecord(arguments[0] || {}, 'temporary source session options', ['sessionDir', 'roots', 'namedWriters', 'ownedWorkspace', 'spawn']);
    if (typeof spawn !== 'function') {
      throw sourceLeaseError('SOURCE_LEASE_INPUT_INVALID', 'spawn must be a function.');
    }
    const workspaceState = workspaceStates.get(ownedWorkspace);
    if (!workspaceState || !workspaceState.active) {
      throw sourceLeaseError('SOURCE_LEASE_WORKSPACE_OWNERSHIP_REQUIRED', 'A live opaque source-workspace ownership handle is required.');
    }
    if (workspaceState.activeSessions !== 0) {
      throw sourceLeaseError('SOURCE_LEASE_BUSY', 'A source workspace already has an active temporary session.');
    }
    const roots = normalizeRoots(requestedRoots === undefined
      ? sourcePathsFromRoots(workspaceState.roots)
      : requestedRoots);
    if (!sameRoots(roots, workspaceState.roots)) {
      throw sourceLeaseError('SOURCE_LEASE_ROOT_MISMATCH', 'Temporary source roots differ from the live owned workspace.');
    }
    assertDirectoryIdentity(workspaceState.parentIdentity, 'Source workspace parent');
    assertDirectoryIdentity(workspaceState.workspaceIdentity, 'Source workspace', true);
    requireAbsoluteCanonicalArgument(sessionDir, 'sessionDir');
    if (pathIsInside(workspaceState.workspaceDir, sessionDir) || pathIsInside(sessionDir, workspaceState.workspaceDir) ||
        requiredRoots.some(name => pathIsInside(roots[name].path, sessionDir) || pathIsInside(sessionDir, roots[name].path))) {
      throw sourceLeaseError('SOURCE_LEASE_SESSION_PATH_INVALID', 'Temporary session metadata must be outside and disjoint from all source roots.');
    }
    if (tryStat(sessionDir, 'Temporary source session directory')) {
      throw sourceLeaseError('SOURCE_LEASE_SESSION_NOT_FRESH', 'Temporary source session directory must not already exist.');
    }
    const sessionParentIdentity = assertSafeDirectoryParent(pathImpl.dirname(sessionDir), 'Temporary source session parent');
    const writers = normalizeNamedWriters(namedWriters);
    const sessionPath = pathImpl.join(sessionDir, sessionBasename);
    const anchorPath = pathImpl.join(pathImpl.dirname(sessionPath), anchorBasename);
    let sessionDirectoryIdentity;
    let anchorResource;
    let recordResource;
    try {
      fsImpl.mkdirSync(sessionDir, { mode: 0o700 });
      sessionDirectoryIdentity = directoryResource(sessionDir);
      assertDirectoryIdentity(sessionParentIdentity, 'Temporary source session parent');
      assertDirectoryIdentity(sessionDirectoryIdentity, 'Temporary source session directory', true);
      fsImpl.chmodSync(sessionDir, 0o700);
      assertDirectoryIdentity(sessionDirectoryIdentity, 'Temporary source session directory', true);
      const verifiedSessionDirectory = assertPrivateDirectory(sessionDir, 'Temporary source session directory');
      if (!sameIdentity(sessionDirectoryIdentity, verifiedSessionDirectory)) {
        throw sourceLeaseError('SOURCE_LEASE_DIRECTORY_REPLACED', 'Temporary source session directory changed while its permissions were checked.');
      }
      const createdAnchor = createAnchor(anchorPath, resource => { anchorResource = resource; });
      if (!createdAnchor) {
        throw sourceLeaseError('SOURCE_LEASE_SESSION_NOT_FRESH', 'Temporary source anchor already exists at the newly-created session path.');
      }
      assertDirectoryIdentity(sessionParentIdentity, 'Temporary source session parent');
      assertDirectoryIdentity(sessionDirectoryIdentity, 'Temporary source session directory', true);
      assertOwnedFile(anchorResource, sessionDirectoryIdentity, 'Temporary source anchor');
      const anchor = validateAnchorPath(anchorPath);
      if (String(anchor.dev) !== anchorResource.dev || String(anchor.ino) !== anchorResource.ino) {
        throw sourceLeaseError('SOURCE_LEASE_ANCHOR_REPLACED', 'Temporary source anchor changed after its exclusive allocation.');
      }
      const record = {
        schema: 1,
        kind: 'gaia-temporary-source-session',
        sessionId: cryptoImpl.randomBytes(16).toString('hex'),
        roots: Object.fromEntries(requiredRoots.map(name => [name, {
          path: roots[name].path,
          dev: roots[name].dev,
          ino: roots[name].ino
        }])),
        anchor: { path: anchorPath, dev: anchorResource.dev, ino: anchorResource.ino }
      };
      if (!/^[0-9a-f]{32}$/.test(record.sessionId)) {
        throw sourceLeaseError('SOURCE_LEASE_SESSION_CREATE_FAILED', 'The runtime did not provide a valid temporary session identifier.');
      }
      const createdRecord = createSessionRecordFile(sessionPath, record, resource => { recordResource = resource; });
      if (!createdRecord) {
        throw sourceLeaseError('SOURCE_LEASE_SESSION_NOT_FRESH', 'Temporary source session record already exists at the newly-created session path.');
      }
      assertDirectoryIdentity(sessionParentIdentity, 'Temporary source session parent');
      assertDirectoryIdentity(sessionDirectoryIdentity, 'Temporary source session directory', true);
      assertOwnedFile(recordResource, sessionDirectoryIdentity, 'Temporary source session record');
      const session = Object.freeze({
        sessionPath,
        roots: sourcePathsFromRoots(roots),
        launchWriter(name, args = [], options = {}) {
          const state = sessionStates.get(session);
          if (!state || !state.active) {
            throw sourceLeaseError('SOURCE_LEASE_SESSION_CLOSED', 'An active temporary source session is required to launch writers.');
          }
          if (state.activeCuts > 0) {
            throw sourceLeaseError('SOURCE_LEASE_BUSY', 'New named writers are fenced while a coherent source cut is in progress.');
          }
          const writer = state.namedWriters[name];
          if (!writer) throw sourceLeaseError('SOURCE_LEASE_WRITER_UNKNOWN', 'The requested named writer is not registered.');
          const actualArgs = validateWriterArguments(writer.executable, args, state.roots);
          requirePlainRecord(options, 'writer spawn options');
          if (options.shell === true) {
            throw sourceLeaseError('SOURCE_LEASE_SPAWN_OPTIONS_INVALID', 'Named source writers may not invoke a shell.');
          }
          const executable = writer.executable === 'node' ? processImpl.execPath : trustedFfmpegExecutable;
          const context = readTemporarySessionRecord(state.sessionPath, sourcePathsFromRoots(state.roots));
          const lease = acquireLease(context, 'shared');
          let child;
          try {
            const spawnOptions = sourceLeaseSpawnOptions(lease, { ...options, shell: false });
            const spawn = state.spawn;
            child = spawn(executable, actualArgs, spawnOptions);
            if (!child || typeof child.once !== 'function') {
              throw sourceLeaseError('SOURCE_LEASE_SPAWN_FAILED', 'The named writer spawn did not return a ChildProcess-like handle.');
            }
          } catch (error) {
            try { lease.close(); } catch (_) {}
            if (safeErrorCode(error)?.startsWith('SOURCE_LEASE_')) throw error;
            throw sourceLeaseError('SOURCE_LEASE_SPAWN_FAILED', 'The fixed named writer could not be spawned.', error);
          }
          lease.close();
          state.children.add(child);
          let settled = false;
          const release = () => {
            if (settled) return;
            settled = true;
            state.children.delete(child);
          };
          child.once('exit', release);
          child.once('error', release);
          return child;
        },
        close() {
          const state = sessionStates.get(session);
          if (!state || !state.active) return false;
          if (state.activeCuts > 0 || state.children.size > 0) {
            throw sourceLeaseError('SOURCE_LEASE_BUSY', 'A temporary source session with an active cut or writer cannot be closed.');
          }
          assertDirectoryIdentity(state.sessionParentIdentity, 'Temporary source session parent');
          assertDirectoryIdentity(state.sessionDirectoryIdentity, 'Temporary source session directory', true);
          const context = readTemporarySessionRecord(state.sessionPath, sourcePathsFromRoots(state.roots));
          const exclusive = acquireLease(context, 'exclusive');
          let closeError;
          let hasCloseError = false;
          try {
            assertOwnedFile(state.recordResource, state.sessionDirectoryIdentity, 'Temporary source session record');
            assertOwnedFile(state.anchorResource, state.sessionDirectoryIdentity, 'Temporary source anchor');
            const entries = fsImpl.readdirSync(state.sessionDir).sort();
            const expectedEntries = [anchorBasename, sessionBasename].sort();
            if (entries.length !== expectedEntries.length || entries.some((entry, index) => entry !== expectedEntries[index])) {
              throw sourceLeaseError('SOURCE_LEASE_SESSION_DIR_DIRTY', 'Temporary session directory contains unexpected entries and will not be removed.');
            }
            fsImpl.unlinkSync(state.sessionPath);
            fsImpl.unlinkSync(state.anchorPath);
            fsImpl.rmdirSync(state.sessionDir);
            state.active = false;
            workspaceState.activeSessions--;
          } catch (error) {
            closeError = error;
            hasCloseError = true;
          } finally {
            try { exclusive.close(); } catch (error) {
              closeError = hasCloseError ? aggregateFailures(closeError, [error]) : error;
              hasCloseError = true;
            }
          }
          if (hasCloseError) throw closeError;
          return true;
        }
      });
      sessionStates.set(session, {
        active: true,
        sessionDir,
        sessionParentIdentity,
        sessionDirectoryIdentity,
        sessionPath,
        anchorPath,
        anchorResource,
        recordResource,
        roots,
        namedWriters: writers,
        spawn,
        children: new Set(),
        activeCuts: 0
      });
      workspaceState.activeSessions++;
      return session;
    } catch (error) {
      const cleanupErrors = [];
      cleanupOwnedFile(recordResource, sessionDirectoryIdentity, cleanupErrors);
      cleanupOwnedFile(anchorResource, sessionDirectoryIdentity, cleanupErrors);
      cleanupOwnedDirectory(sessionDirectoryIdentity, sessionParentIdentity, cleanupErrors);
      throw aggregateFailures(error, cleanupErrors);
    }
  }

  async function withCaptureFence(session, operation) {
    const state = sessionStates.get(session);
    if (!state || !state.active) {
      throw sourceLeaseError('SOURCE_CUT_SESSION_INVALID', 'A live opaque temporary source session is required for capture.');
    }
    if (state.children.size > 0) throw sourceLeaseError('SOURCE_LEASE_BUSY', 'Named source writers are still active.');
    state.activeCuts++;
    try {
      return await operation(Object.freeze({ sessionPath: state.sessionPath, roots: state.roots }));
    } finally {
      state.activeCuts--;
    }
  }

  return Object.freeze({
    createSourceWorkspace,
    createTemporarySourceSession,
    withCaptureFence
  });
}

module.exports = { createSourceSessionApi };
