'use strict';

const crypto = require('crypto');

function createBootstrapTokenRegistry() {
  const registry = new WeakMap();

  function mintAdmissionToken(validatedData) {
    if (!validatedData || typeof validatedData !== 'object') {
      throw new TypeError('Validated admission data must be an object');
    }
    const token = Object.freeze({
      id: `bstrap_${crypto.randomBytes(16).toString('hex')}`,
      authorityId: validatedData.authority?.authorityId,
      sessionId: validatedData.session?.sessionId,
      terrariumId: validatedData.state?.terrariumId,
      mintedAtMs: Date.now()
    });
    registry.set(token, Object.freeze({ ...validatedData }));
    return token;
  }

  function getAdmission(token) {
    if (!token || typeof token !== 'object' || !registry.has(token)) {
      const err = new Error('Valid private bootstrap admission token required');
      err.code = 'UNAUTHORIZED_BOOTSTRAP_ADMISSION';
      throw err;
    }
    return registry.get(token);
  }

  function hasAdmission(token) {
    return typeof token === 'object' && token !== null && registry.has(token);
  }

  return Object.freeze({
    mintAdmissionToken,
    getAdmission,
    hasAdmission
  });
}

module.exports = {
  createBootstrapTokenRegistry
};
