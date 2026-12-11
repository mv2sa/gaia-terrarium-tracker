'use strict';

const { createRequire } = require('node:module');

// Jest 30 on Node 22 refuses require() of pure-ESM packages inside its VM runtime even though
// Node 22.12+ loads synchronous ESM via require() natively. Load the real installed parse5 v8
// package in the host Node realm and expose it for tests/helpers/parse5-cjs-bridge.js.
const jestRequire = createRequire(require.resolve('jest'));
const { TestEnvironment: NodeEnvironment } = jestRequire('jest-environment-node');
const nativeParse5 = require('parse5');

class GaiaNodeEnvironment extends NodeEnvironment {
  constructor(config, context) {
    super(config, context);
    this.global.__GAIA_NATIVE_PARSE5__ = nativeParse5;
  }
}

module.exports = GaiaNodeEnvironment;
