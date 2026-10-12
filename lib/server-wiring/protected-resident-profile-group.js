'use strict';
const { assertResidentProfileAuthorityLayout } = require('../resident-profile-config');
function createProtectedResidentProfileGroup(deps) {
  const { fs, profileRoot, notesDir, dataRoots = [notesDir], env, loadAuthority, tPathsFor, lifecycleRepairFence,
    terrariumIdPattern, residentIdPattern, createResidentProfileAuthorityService,
    createResidentReferenceMediaService, createProtectedResidentExportService } = deps;
  assertResidentProfileAuthorityLayout({ authorityDir: profileRoot, dataRoots, env, fs });
  return {
    profileService: createResidentProfileAuthorityService({ fs, profileRoot, notesDir, loadAuthority, tPathsFor, lifecycleRepairFence, terrariumIdPattern, residentIdPattern }),
    mediaService: createResidentReferenceMediaService({ fs, notesRoot: notesDir, loadAuthority, tPathsFor, terrariumIdPattern, residentIdPattern }),
    exportService: createProtectedResidentExportService()
  };
}
module.exports = { createProtectedResidentProfileGroup };
