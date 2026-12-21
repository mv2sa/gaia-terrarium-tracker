'use strict';

// Builds the small set of cross-cutting "Arcadia" route dependencies (single-photo upload
// middleware and workspace upload quota commit) shared by raw uploads and manual records.

const { createWorkspaceUploadQuota } = require('../workspace-upload-quota');

function createArcadiaRouteDeps({
  fs,
  runtimeLifecycle,
  stagingDir,
  createUploadMiddleware,
  maxBytes,
  directorySizeBytes,
  touchWorkspaceActivity,
  assertWorkspaceGeneration,
  withWorkspaceLifecycleLock
}) {
  const workspaceUploadQuota = createWorkspaceUploadQuota({
    fs,
    maxBytes,
    directorySizeBytes,
    assertWorkspaceGeneration,
    touchWorkspaceActivity,
    withWorkspaceLifecycleLock
  });
  return {
    uploadSinglePhoto: createUploadMiddleware(stagingDir, { runtimeLifecycle }),
    commitWorkspaceUpload: workspaceUploadQuota.commit,
    withWorkspaceLifecycleLock,
    assertWorkspaceGeneration
  };
}

module.exports = { createArcadiaRouteDeps };
