'use strict';

const unavailable = () => Object.assign(new Error('Overview/timeline scope unavailable'), { code: 'MEDIA_NOT_FOUND' });

function createOverviewTimelineScope({ fs, path, crypto, registry, infrastructure, paths, auth, now, restoreBlocked, buildDemoTPaths }) {
  let publication = 0, closed = false;
  const sessions = new Map(), observed = new Map();
  let onRevoke = () => {};
  function records(raw) {
    if (!raw || !Array.isArray(raw.terrariums) || raw.terrariums.length > 10000) throw unavailable();
    const ids = new Set();
    for (const row of raw.terrariums) {
      if (!row || typeof row.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(row.id) || ids.has(row.id)) throw unavailable();
      ids.add(row.id);
    }
    return raw;
  }
  function remember(context) {
    const previous = observed.get(context.key);
    if (previous && previous.generation !== context.generation) onRevoke(previous);
    observed.set(context.key, context);
    return context;
  }
  function real() {
    if (closed || restoreBlocked()) throw unavailable();
    const raw = records(registry.loadRegistry({ strict: true }));
    const generation = crypto.createHash('sha256').update(JSON.stringify([raw, publication])).digest('hex');
    return remember({ key: 'real', generation, demo: false, raw });
  }
  function demo(key) {
    if (closed || !sessions.has(key) || !auth.localAuthEnabled()) throw unavailable();
    const workspaceKey = sessions.get(key);
    const status = infrastructure.sessionWorkspaceStatus({ demoNotesDir: paths.DEMO_NOTES_DIR, notesDir: paths.NOTES_DIR,
      workspaceKey, idleTtlMs: infrastructure.demoWorkspaceIdleTtlMs, maxBytes: infrastructure.demoWorkspaceMaxBytes, now: new Date(now()) });
    if (!status.provisioned || status.expired || status.oversized || typeof status.generation !== 'string') throw unavailable();
    const raw = records(JSON.parse(fs.readFileSync(path.join(status.workspaceRoot, 'terrariums.json'), 'utf8')));
    const generation = crypto.createHash('sha256').update(JSON.stringify([status.generation, raw, publication])).digest('hex');
    return remember({ key, generation, demo: true, raw, workspaceKey, workspaceRoot: status.workspaceRoot, workspaceGeneration: status.generation });
  }
  function current(scope) {
    const context = scope.key === 'real' ? real() : demo(scope.key);
    if (scope.generation !== context.generation) throw unavailable();
    return context;
  }
  function request(req, fleet = false) {
    let context;
    const sessionId = req.auth?.session?.id;
    if (auth.localAuthEnabled() && sessionId) {
      const workspaceKey = infrastructure.deriveWorkspaceKey(sessionId), key = `demo:${workspaceKey}`;
      const status = infrastructure.sessionWorkspaceStatus({ demoNotesDir: paths.DEMO_NOTES_DIR, notesDir: paths.NOTES_DIR,
        workspaceKey, idleTtlMs: infrastructure.demoWorkspaceIdleTtlMs, maxBytes: infrastructure.demoWorkspaceMaxBytes, now: new Date(now()) });
      if (status.provisioned || req.tPaths?.demo) {
        if (sessions.size >= 256 && !sessions.has(key)) throw unavailable();
        sessions.set(key, workspaceKey); context = demo(key);
      }
    }
    if (!context) {
      if (req.tPaths?.demo) throw unavailable();
      context = real();
    }
    const scope = { key: context.key, generation: context.generation, demo: context.demo };
    if (!fleet) {
      const id = req.query.terrarium;
      if (typeof id !== 'string' || !context.raw.terrariums.some(row => row.id === id && row.role !== 'reference')) throw unavailable();
      return { ...scope, id, terrariumId: id };
    }
    return scope;
  }
  function hydrate(scope) {
    const context = current(scope), id = scope.id || scope.terrariumId;
    const terrarium = context.raw.terrariums.find(row => row.id === id && row.role !== 'reference');
    if (!terrarium) throw unavailable();
    const tPaths = context.demo ? buildDemoTPaths({ ...context, terrariumId: id, terrarium,
      demoWorkspacePaths: infrastructure.demoWorkspacePaths }) : registry.getTerrariumPaths(id);
    if (tPaths.terrariumId !== id) throw unavailable();
    return { ...scope, id, terrariumId: id, demo: context.demo, tPaths, terrarium, uploadRoot: tPaths.photosDir };
  }
  function validate(scope) { try { current(scope); return true; } catch (_) { return false; } }
  function revokeAll() {
    publication++;
    for (const context of observed.values()) onRevoke(context);
    observed.clear();
  }
  function logout(req) {
    if (!req.auth?.session?.id) return;
    const key = `demo:${infrastructure.deriveWorkspaceKey(req.auth.session.id)}`;
    const previous = observed.get(key);
    sessions.delete(key); observed.delete(key);
    if (previous) onRevoke(previous);
  }
  return { request, hydrate, current, validate, revokeAll, logout,
    onRevoke(fn) { onRevoke = fn; }, close() { closed = true; revokeAll(); sessions.clear(); } };
}

module.exports = { createOverviewTimelineScope };
