'use strict';

const DEFAULT_IMAGE_VERSION = 'development';
const DEFAULT_IMAGE_REVISION = 'unknown';
const DEFAULT_APP_DATA_FORMAT_VERSION = 2;

function normalizeText(value, fallback) {
  return typeof value === 'string' && value.trim() ? value.trim() : fallback;
}

function normalizeDataFormatVersion(value) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 1
    ? parsed
    : DEFAULT_APP_DATA_FORMAT_VERSION;
}

function createVersionService({
  env = {},
  uptime = () => process.uptime()
} = {}) {
  const version = normalizeText(env.IMAGE_VERSION, DEFAULT_IMAGE_VERSION);
  const revision = normalizeText(env.IMAGE_REVISION, DEFAULT_IMAGE_REVISION);
  const appDataFormatVersion = normalizeDataFormatVersion(env.APP_DATA_FORMAT_VERSION);

  function versionPayload() {
    const measuredUptime = Number(uptime());
    return {
      version,
      revision,
      appDataFormatVersion,
      uptimeSeconds: Number.isFinite(measuredUptime)
        ? Math.max(0, Math.floor(measuredUptime))
        : 0
    };
  }

  return { versionPayload };
}

module.exports = {
  DEFAULT_IMAGE_VERSION,
  DEFAULT_IMAGE_REVISION,
  DEFAULT_APP_DATA_FORMAT_VERSION,
  normalizeText,
  normalizeDataFormatVersion,
  createVersionService
};
