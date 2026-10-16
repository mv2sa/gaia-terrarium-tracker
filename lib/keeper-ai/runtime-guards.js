'use strict';

function createDemoSessionGuard(demoScopeResolver) {
  return function isDemoSessionActive(req) {
    if (typeof demoScopeResolver?.isActiveDemoSession !== 'function') {
      return true;
    }
    try {
      const active = demoScopeResolver.isActiveDemoSession(req);
      if (typeof active !== 'boolean') return true;
      return active;
    } catch (_err) {
      return true;
    }
  };
}

module.exports = { createDemoSessionGuard };
