'use strict';

// Multer-based upload routes (routes/uploads.js, routes/residents.js) must re-resolve the
// terrarium scope from req.body AFTER multer has parsed the multipart body, because the main
// terrarium-scoping middleware (lib/middleware/terrarium-scoping.js) already ran earlier in the
// chain with only the query string available. This mirrors that middleware's demo-first
// resolution order exactly: an explicit demo-* id must be resolved through the authenticated,
// session-scoped demo workspace resolver and must never fall through to the real registry's
// rejectUnresolvedTerrariumUpload()/getTerrariumPaths() fallback, which would silently resolve
// any unregistered demo-* id to the real default terrarium.
//
// Returns true when the request has already been fully handled (a fail-closed demo response was
// written, or the real-registry helper rejected an unresolved/invalid terrarium) and the caller
// must stop; returns false when req.tPaths has been set and the caller should continue.
function resolveUploadTerrariumScope(req, res, deps) {
  const {
    explicitTerrariumId,
    invalidTerrariumId,
    isDemoTerrariumId,
    resolveDemoScope,
    rejectUnresolvedTerrariumUpload
  } = deps;

  const explicit = explicitTerrariumId(req);
  if (explicit === invalidTerrariumId) {
    return rejectUnresolvedTerrariumUpload(req, res);
  }

  // The main scoping middleware has already made an active authenticated Demo workspace
  // authoritative before Multer parses body fields. Never let an attacker-controlled multipart
  // terrarium field replace that scope with a real registry path.
  if (req.tPaths?.demo === true) return false;

  const terrarium = explicit;
  if (isDemoTerrariumId && resolveDemoScope && isDemoTerrariumId(terrarium)) {
    const demoResult = resolveDemoScope(req, res);
    if (!demoResult || !demoResult.tPaths) return true; // fail-closed response already sent
    req.tPaths = demoResult.tPaths;
    return false;
  }
  return rejectUnresolvedTerrariumUpload(req, res);
}

// Resolve only the configured storage root. The enclosure, photos directory
// and any new descendants must stay on their literal paths below that root.
function ensureUploadDirectory(tPaths, { fs, path, notesDir }) {
  let target = path.resolve(tPaths.photosDir);
  if (notesDir && !tPaths.demo) {
    const id = tPaths.terrariumId;
    if (typeof id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(id) ||
        target !== path.resolve(notesDir, id, 'photos')) throw new Error('Unsafe photo directory');
    target = path.join(fs.realpathSync(notesDir), id, 'photos');
  }
  let ancestor = target;
  while (ancestor !== path.dirname(ancestor) && !fs.lstatSync(ancestor, { throwIfNoEntry: false })) {
    ancestor = path.dirname(ancestor);
  }
  if (fs.realpathSync(ancestor) !== ancestor) throw new Error('Unsafe photo directory');
  if (ancestor !== target) fs.mkdirSync(target, { recursive: true });
  if (fs.realpathSync(target) !== target) throw new Error('Unsafe photo directory');
  return target;
}

module.exports = { resolveUploadTerrariumScope, ensureUploadDirectory };
