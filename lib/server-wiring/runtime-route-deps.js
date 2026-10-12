'use strict';

const express = require('express');
const { createRuntimeRouter, runtimeCallback } = require('../runtime-router');
const { pipeRuntimeStream, sendRuntimeFile } = require('../runtime-streams');
const { createRuntimeStatic } = require('../runtime-static');
const { waitForAllStarted } = require('../runtime-fanout');

// Composition owns the cross-cutting HTTP adapters; route factories receive
// capabilities, never import runtime implementation details.
function createRuntimeRouteDeps() {
  return {
    createRouter: () => createRuntimeRouter(express.Router()),
    runtimeCallback,
    pipeStream: pipeRuntimeStream,
    sendFile: sendRuntimeFile,
    createStatic: createRuntimeStatic,
    waitForAllStarted
  };
}

module.exports = { createRuntimeRouteDeps };
