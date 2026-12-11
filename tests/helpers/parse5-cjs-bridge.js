'use strict';

// Exposes the real installed parse5 v8 module loaded by tests/helpers/jest-node-environment.js
// as a plain object so jest.spyOn(parse5, 'parseFragment') works in CommonJS tests.
const nativeParse5 = globalThis.__GAIA_NATIVE_PARSE5__;
if (!nativeParse5 || typeof nativeParse5.parseFragment !== 'function') {
  throw new Error('Missing native parse5 bridge from Jest node environment');
}

module.exports = { ...nativeParse5 };
