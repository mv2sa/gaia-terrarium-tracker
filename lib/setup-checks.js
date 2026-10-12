'use strict';

const fs = require('fs');
const path = require('path');
const { capabilityChecklistItems } = require('./capability-intent');
const {
  cameraOwnersFromRegistry,
  cameraOwnershipConfiguration
} = require('./camera-filename');

const STATUS_ORDER = Object.freeze({
  ok: 0,
  info: 1,
  warning: 2,
  error: 3
});
const TIMELAPSE_CONTRACT = 'TIMELAPSE_DIR/YYYY/MM/DD/*.jpg';

function checkPathState(fsImpl, targetPath, mode) {
  try {
    fsImpl.accessSync(targetPath, mode);
    return true;
  } catch (_) {
    return false;
  }
}

function statusRank(status) {
  return STATUS_ORDER[status] == null ? STATUS_ORDER.info : STATUS_ORDER[status];
}

function overallStatus(checks = []) {
  return (Array.isArray(checks) ? checks : []).reduce((worst, check) =>
    statusRank(check.status) > statusRank(worst) ? check.status : worst, 'ok');
}

function timelapseStorageCheck({ timelapseDir, timelapseHostDir, fsImpl = fs } = {}) {
  const runtimeConfigured = !!String(timelapseDir || '').trim();
  const hostRootConfigured = !!String(timelapseHostDir || '').trim();
  const readable = runtimeConfigured && checkPathState(fsImpl, timelapseDir, fsImpl.constants.R_OK);
  let summary;

  if (!runtimeConfigured) {
    summary = `Camera frame storage is not configured. Set TIMELAPSE_DIR to the camera upload root; expected files: ${TIMELAPSE_CONTRACT}.`;
  } else if (readable && hostRootConfigured) {
    summary = 'Camera frame storage is readable at TIMELAPSE_DIR. Docker should mount TIMELAPSE_HOST_DIR to that runtime path; uploads must use TIMELAPSE_DIR/YYYY/MM/DD/.';
  } else if (readable) {
    summary = 'Camera frame storage is readable at TIMELAPSE_DIR. Uploads must use TIMELAPSE_DIR/YYYY/MM/DD/.';
  } else if (hostRootConfigured) {
    summary = 'Configured camera frame storage is not readable. Verify Docker mounts TIMELAPSE_HOST_DIR to TIMELAPSE_DIR and the camera writes into that host folder.';
  } else {
    summary = 'Configured camera frame storage is not readable. Point TIMELAPSE_DIR at the folder that receives camera uploads.';
  }

  return {
    id: 'storage-timelapse',
    label: 'Camera frame storage',
    status: !runtimeConfigured ? 'info' : (readable ? 'ok' : 'warning'),
    summary,
    timelapse_contract: TIMELAPSE_CONTRACT,
    runtime_path_configured: runtimeConfigured,
    docker_host_upload_root_configured: hostRootConfigured
  };
}

function storageChecks({ notesDir, timelapseDir, timelapseHostDir, publicDir, generatedMediaDir, registryFileExists, fsImpl = fs } = {}) {
  const generatedMediaPath = generatedMediaDir || (publicDir ? path.join(publicDir, 'timelapse') : '');
  return [
    {
      id: 'storage-notes',
      label: 'Notes storage',
      status: notesDir && checkPathState(fsImpl, notesDir, fsImpl.constants.W_OK) ? 'ok' : 'error',
      summary: notesDir ? 'Notes storage is writable.' : 'Notes storage is not configured.'
    },
    timelapseStorageCheck({ timelapseDir, timelapseHostDir, fsImpl }),
    {
      id: 'storage-public',
      label: 'Generated media storage',
      status: generatedMediaPath && checkPathState(fsImpl, generatedMediaPath, fsImpl.constants.W_OK) ? 'ok' : 'warning',
      summary: generatedMediaPath ? 'Generated media storage is writable.' : 'Generated media storage is not configured.'
    },
    {
      id: 'registry',
      label: 'Terrarium registry',
      status: registryFileExists ? 'ok' : 'info',
      summary: registryFileExists ? 'Terrarium registry exists.' : 'No registry yet; first-run onboarding should create it.'
    }
  ];
}

function terrariumSetupChecks(terrariums = [], options = {}) {
  const items = Array.isArray(terrariums) ? terrariums : [];
  const cameraConfiguration = cameraOwnershipConfiguration(cameraOwnersFromRegistry({
    terrariums: items
  }));
  return items.map(terrarium => {
    const evidence = options.capabilityEvidence?.[terrarium.id] || {};
    const capabilityItems = capabilityChecklistItems(terrarium).map(item => {
      if (item.capability === 'camera') {
        const ambiguousCameraOwner = cameraConfiguration.status === 'configuration_error' &&
          cameraConfiguration.ambiguousOwnerIds.includes(terrarium.id);
        const cameraEvidence = ambiguousCameraOwner
          ? {
              status: 'error',
              summary: 'Multiple camera-capable terrariums are configured. Set a unique camera_prefix for this terrarium before camera frames can be assigned safely.',
              code: cameraConfiguration.code,
              camera_status: cameraConfiguration
            }
          : evidence.camera;
        return {
          ...item,
          ...(cameraEvidence?.code ? {
            code: cameraEvidence.code,
            camera_status: cameraEvidence.camera_status
          } : {}),
          status: ambiguousCameraOwner
            ? 'error'
            : (item.status === 'enabled' ? (cameraEvidence?.status || (options.timelapseReadable ? 'ok' : 'warning')) : 'info'),
          summary: ambiguousCameraOwner
            ? cameraEvidence.summary
            : (item.status === 'enabled'
            ? (cameraEvidence?.summary || (options.timelapseReadable ? 'Camera is configured; no recent frame freshness check was available.' : 'Camera is configured, but TIMELAPSE_DIR is not readable. Verify the camera upload folder is mounted and uses TIMELAPSE_DIR/YYYY/MM/DD/.'))
            : 'Camera capability is disabled or unspecified; camera checks are skipped.')
        };
      }
      const sensorEvidence = evidence.sensors;
      return {
        ...item,
        ...(item.status === 'enabled' && sensorEvidence ? { code: sensorEvidence.code, check_state: sensorEvidence.check_state } : {}),
        status: item.status === 'enabled' ? (sensorEvidence?.status || (options.piApiConfigured ? 'info' : 'warning')) : 'info',
        summary: item.status === 'enabled'
          ? (sensorEvidence?.summary || (options.piApiConfigured ? 'Sensors are configured; press Retest to contact the Pi sensor API.' : 'Sensors are enabled but PI_API_URL is not configured.'))
          : 'Sensors capability is disabled or unspecified; sensor checks are skipped.'
      };
    });
    return {
      terrarium_id: terrarium.id,
      name: terrarium.name || terrarium.id,
      capability_checks: capabilityItems,
      status: overallStatus(capabilityItems)
    };
  });
}

function normalizeSmtpCheck(check = {}) {
  const status = check.severity === 'ok' ? 'ok' : (check.severity === 'warning' ? 'warning' : 'info');
  return {
    id: check.id || 'smtp-email-recovery',
    label: check.label || 'Email recovery SMTP',
    status,
    summary: check.summary || 'SMTP email recovery is not configured; setup-token recovery remains available.',
    missing: Array.isArray(check.missing) ? check.missing : []
  };
}

function buildSetupChecks(options = {}) {
  const fsImpl = options.fsImpl || fs;
  const piApiConfigured = !!String(options.piApiUrl || '').trim();
  const timelapseReadable = !!options.timelapseDir &&
    checkPathState(fsImpl, options.timelapseDir, fsImpl.constants.R_OK);
  const globalChecks = [
    ...storageChecks({ ...options, fsImpl }),
    normalizeSmtpCheck(options.smtpCheck)
  ];
  const terrariums = terrariumSetupChecks(options.terrariums, {
    timelapseReadable,
    piApiConfigured,
    capabilityEvidence: options.capabilityEvidence || {}
  });
  return {
    generated_at: options.now || new Date().toISOString(),
    source: 'passive_setup_validation',
    live_checks_performed: false,
    overall_status: overallStatus([
      ...globalChecks,
      ...terrariums.map(terrarium => ({ status: terrarium.status }))
    ]),
    global_checks: globalChecks,
    terrariums
  };
}

module.exports = {
  TIMELAPSE_CONTRACT,
  checkPathState,
  statusRank,
  overallStatus,
  storageChecks,
  terrariumSetupChecks,
  normalizeSmtpCheck,
  timelapseStorageCheck,
  buildSetupChecks
};
