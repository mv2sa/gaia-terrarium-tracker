'use strict';

const { isActiveOwner } = require('./authorization');
const { ARCADIA_DEMO_ACTIVE } = require('./middleware/arcadia-scope-policy');

// Ports for the installation-wide C07 domain. Account-management action grants are deliberately
// not involved: only the existing current-password verifier and live session authority are reused.
function createBackupOwnerAuthPorts({ getLocalAuthService, localAuthEnabled }) {
  function service() {
    return typeof localAuthEnabled === 'function' && localAuthEnabled() === true &&
      typeof getLocalAuthService === 'function' ? getLocalAuthService() : null;
  }

  function getOwner(req) {
    if (!req || req.tPaths?.demo === true || req[ARCADIA_DEMO_ACTIVE] === true) return null;
    const auth = service();
    if (!auth || auth.humanAuthAvailable() !== true) return null;
    const current = auth.sessionFromRequest(req);
    if (!current || !isActiveOwner(current.user)) return null;
    const authorityRevision = auth.getAuthorityRevision();
    if (!Number.isSafeInteger(authorityRevision) || authorityRevision < 0) return null;
    return Object.freeze({ userId: current.user.id, sessionId: current.session.id, authorityRevision });
  }

  function isOwnerLive(actor) {
    const auth = service();
    return Boolean(actor && auth && auth.humanAuthAvailable() === true &&
      auth.getAuthorityRevision() === actor.authorityRevision &&
      auth.isLiveActiveOwnerSession({ ownerId: actor.userId, sessionId: actor.sessionId }));
  }

  function verifyPassword(input) {
    const auth = service();
    return auth && auth.humanAuthAvailable() === true ? auth.verifyCurrentPassword(input) : null;
  }

  return Object.freeze({ getOwner, isOwnerLive, verifyPassword });
}

module.exports = { createBackupOwnerAuthPorts };
