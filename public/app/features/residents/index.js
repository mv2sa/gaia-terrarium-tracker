import { init as initRoster, setupResidentRosterControls } from './roster.js';
import { init as initCareProfiles } from './care-profiles.js';
import { init as initGeneration, setupCareSheetControls, setupEnvironmentTargetControls } from './generation.js';
import { init as initLifecycleDialogs } from './lifecycle-dialogs.js';
import { init as initLegacyProfile } from './legacy-profile.js';

export function init(ctx) {
  initRoster(ctx);
  initCareProfiles(ctx);
  initGeneration(ctx);
  initLifecycleDialogs(ctx);
  initLegacyProfile(ctx);
  return ctx;
}

export function bindResidentsControls(ctx, ports = {}, { signal } = {}) {
  if (ctx) init(ctx);
  setupCareSheetControls();
  setupEnvironmentTargetControls();
  setupResidentRosterControls();
}

export {
  normalizedResidentRosterForClient
} from './model.js';
export {
  renderResidentRoster,
  collectResidentsForBaseline,
  collectCareProfilesForBaseline,
  addCareProfile,
  addResidentRow,
  removeResidentRow,
  setupResidentRosterControls
} from './roster.js';
export {
  closeLifecycleModal,
  openArchiveDialog,
  openCreateResidentDialog,
  openReactivateDialog,
  openSuccessionDialog,
  setupResidentLifecycleControls
} from './lifecycle-dialogs.js';
export {
  archiveResident,
  applyLifecycleAuthority,
  createResident,
  lifecycleErrorCopy,
  reactivateResident,
  succeedResident
} from './lifecycle.js';
export {
  updateCareSheetLabels,
  updateCareProfileControls,
  careProfileDownloadFilename,
  downloadCareProfileMarkdown,
  renderCareProfiles
} from './care-profiles.js';
export {
  readCareSheetFile,
  setupCareSheetControls,
  setupEnvironmentTargetControls
} from './generation.js';
