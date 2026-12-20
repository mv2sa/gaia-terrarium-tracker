'use strict';

const path = require('path');
const {
  DEFAULT_MAX_EVENTS: DIAGNOSTICS_LOG_MAX_EVENTS,
  DEFAULT_MAX_BYTES: DIAGNOSTICS_LOG_MAX_BYTES
} = require('../diagnostics-log-ring');
const { evergreenCutover } = require('../evergreen-cutover');
const { resolveInstallationTimezone, createTrendWindowResolver } = require('../trend-window');
const { resolveRequiredNotesDir } = require('../required-notes-dir');
const {
  MAX_ACTIVE_RESIDENTS,
  RESIDENT_ID_PATTERN,
  RESIDENT_PHOTO_SLOTS,
  RESIDENT_PHOTO_QUALITY,
  CAMERA_LOCATION_VALUES,
  CAMERA_LOCATION_LABELS
} = require('../resident-baseline-constants');

const DEFAULT_TIMELAPSE_MAX_STAGING_BYTES = 4 * 1024 * 1024 * 1024;

// Resolves the Express `trust proxy` setting from the TRUST_PROXY env var. Returns `undefined` when
// unset/blank so createApp leaves Express's secure default (false = trust no proxy, so req.ip is the
// direct socket peer). Otherwise: 'true'/'false' -> boolean; a non-negative integer string -> hop
// count (number); anything else (e.g. 'loopback', 'uniquelocal', a subnet, or a comma list) is
// passed through as a string for Express to interpret. Operators set this per deployment to the
// number of trusted proxy hops (Tailscale/Docker/reverse proxy) so req.ip is the real client IP and
// the per-IP rate limiters become meaningful; a wrong value can enable IP spoofing, so it is
// off by default and never guessed.
function parseTrustProxy(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) return undefined;
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  if (/^\d+$/.test(raw)) return Number(raw);
  return raw;
}

// Houses the pure, self-contained runtime constants server.js previously declared inline: path
// defaults, terrarium/resident/camera literals, and retained monitoring thresholds.
// values. None of these read or write to disk or construct a service; module-level I/O (staging
// dir mkdir, manifest backfill) and service construction (registry, auth, Pi client, ...) stay in
// server.js. `rootDir` must be server.js's own __dirname (the repo root), since this file lives
// one directory deeper.
//
// Room Reference ("ambient") zones: a sensor probe can be assigned to a reference zone instead of
// an animal enclosure. Reference zones are shown in sensor displays but are EXCLUDED from the
// terrarium switcher (see isReferenceZone). The Data Report
// uses them only as shared ambient context. 'ambient' is the built-in reference zone id.
function createRuntimeConstants({ rootDir, env }) {
  const runtimeEnv = env || {};
  const NOTES_DIR = resolveRequiredNotesDir(runtimeEnv.NOTES_DIR);
  const TIMELAPSE_DIR = runtimeEnv.TIMELAPSE_DIR || path.join(rootDir, 'data', 'timelapse');
  const RESIDENT_PROFILE_AUTHORITY_DIR = path.resolve(runtimeEnv.RESIDENT_PROFILE_AUTHORITY_DIR || path.join(path.dirname(NOTES_DIR), 'resident-profile-authority'));
  const DEMO_NOTES_DIR = runtimeEnv.DEMO_NOTES_DIR || path.join(path.dirname(NOTES_DIR), 'terrarium-demo-notes');
  const PUBLIC_DIR = runtimeEnv.PUBLIC_DIR || path.join(rootDir, 'public');
  const DEFAULT_TIMELAPSE_VIDEO_PATH = path.join(PUBLIC_DIR, 'timelapse.mp4');
  const TIMELAPSE_HD_SCALE_FILTER = "scale=w='min(1920,iw)':h='min(1080,ih)':force_original_aspect_ratio=decrease,scale=w='2*trunc(iw/2)':h='2*trunc(ih/2)'";
  const LEGACY_TIMELAPSE_DIRS = [
    runtimeEnv.TIMELAPSE_HOST_DIR
  ].filter(Boolean);
  const REGISTRY_FILE = path.join(NOTES_DIR, 'terrariums.json');
  const TERRARIUM_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;
  const SINGLE_EMOJI_PATTERN = /^\p{RGI_Emoji}$/v;
  const TERRARIUM_HELPERS_ONLY = runtimeEnv.TERRARIUM_HELPERS_ONLY === '1';
  const AUTH_V2_ENABLED = runtimeEnv.AUTH_V2_ENABLED === '1';
  const TRUST_PROXY = parseTrustProxy(runtimeEnv.TRUST_PROXY);
  const LOCAL_AUTH_ENABLED = runtimeEnv.LOCAL_AUTH_ENABLED === '1' ||
    (runtimeEnv.LOCAL_AUTH_ENABLED !== '0' && !runtimeEnv.JEST_WORKER_ID && !TERRARIUM_HELPERS_ONLY);
  const LOCAL_AUTH_STYLEGUIDE_BYPASS = runtimeEnv.LOCAL_AUTH_STYLEGUIDE_BYPASS === '1';
  const LOCAL_AUTH_API_PATHS = new Set(['/api/version', '/api/auth/status', '/api/auth/setup', '/api/auth/login', '/api/auth/logout', '/api/auth/recover', '/api/auth/invitations/accept', '/api/auth/invitations/activate', '/api/auth/reset-request', '/api/auth/reset-complete']);
  // The server-rendered Local Auth page imports its passkey sign-in coordinator and the pinned
  // browser library as ES modules. These are executable client assets, not authenticated app
  // shell state: keep the exact transitive tree public while every other static/module path remains
  // behind Local Auth. GET/HEAD is enforced by the gate; this is not a static-directory bypass.
  const LOCAL_AUTH_PRE_AUTH_ASSET_PATHS = new Set([
    '/app/domain/passkey-signin.js',
    '/vendor/simplewebauthn-browser/index.js',
    '/vendor/simplewebauthn-browser/helpers/base64URLStringToBuffer.js',
    '/vendor/simplewebauthn-browser/helpers/bufferToBase64URLString.js',
    '/vendor/simplewebauthn-browser/helpers/browserSupportsWebAuthn.js',
    '/vendor/simplewebauthn-browser/helpers/browserSupportsWebAuthnAutofill.js',
    '/vendor/simplewebauthn-browser/helpers/identifyAuthenticationError.js',
    '/vendor/simplewebauthn-browser/helpers/identifyRegistrationError.js',
    '/vendor/simplewebauthn-browser/helpers/isValidDomain.js',
    '/vendor/simplewebauthn-browser/helpers/platformAuthenticatorIsAvailable.js',
    '/vendor/simplewebauthn-browser/helpers/toAuthenticatorAttachment.js',
    '/vendor/simplewebauthn-browser/helpers/toPublicKeyCredentialDescriptor.js',
    '/vendor/simplewebauthn-browser/helpers/webAuthnAbortService.js',
    '/vendor/simplewebauthn-browser/helpers/webAuthnError.js',
    '/vendor/simplewebauthn-browser/methods/startAuthentication.js',
    '/vendor/simplewebauthn-browser/methods/startRegistration.js',
    '/vendor/simplewebauthn-browser/types/index.js'
  ]);
  const LOCAL_AUTH_STYLEGUIDE_PATHS = new Set([
    '/style-guide', '/style-guide/', '/style-guide.html', '/style-guide.js', '/components.js', '/index.css',
    '/app/core/tooltip.js', '/app/domain/tooltip-geometry.js', '/assets/fonts/Phosphor.woff2'
  ]);
  const SENSOR_CONTEXT_TIMEOUT_MS = 2500;
  const SETUP_LIVE_SENSOR_TIMEOUT_MS = 4000;
  const SETUP_RETEST_WINDOW_MS = 60 * 1000;
  const SETUP_CAMERA_FRESH_MS = 24 * 60 * 60 * 1000;
  const SETUP_SENSOR_FRESH_MS = 30 * 60 * 1000;
  const TERRARIUM_THEMES = new Set(['tropical', 'savannah', 'treebark', 'wetlands']);
  const TERRARIUM_THEME_ERROR = `Terrarium theme must be one of: ${[...TERRARIUM_THEMES].join(', ')}`;
  const REFERENCE_ROLE = 'reference';
  const REFERENCE_ZONE_ID = 'ambient';
  const REFERENCE_ZONE_NAME = 'Room Reference';
  const RESERVED_TERRARIUM_IDS = new Set([REFERENCE_ZONE_ID]);
  const TIMELAPSE_OUTPUT_FPS = 30;
  const ALL_PHOTOS_FRAME_DURATION_SECONDS = 1 / TIMELAPSE_OUTPUT_FPS;
  const parsedMaxStagingBytes = Number(runtimeEnv.TIMELAPSE_MAX_STAGING_BYTES);
  const TIMELAPSE_MAX_STAGING_BYTES = Number.isSafeInteger(parsedMaxStagingBytes) && parsedMaxStagingBytes > 0
    ? parsedMaxStagingBytes
    : DEFAULT_TIMELAPSE_MAX_STAGING_BYTES;
  const EVERGREEN_CUTOVER = evergreenCutover(runtimeEnv.EVERGREEN_CUTOVER);
  const INSTALLATION_TIMEZONE = resolveInstallationTimezone(runtimeEnv.TZ);
  const trendWindowResolver = createTrendWindowResolver({
    timezone: INSTALLATION_TIMEZONE,
    now: () => Date.now()
  });

  return {
    TIMELAPSE_DIR, NOTES_DIR, DEMO_NOTES_DIR, RESIDENT_PROFILE_AUTHORITY_DIR, PUBLIC_DIR,
    DEFAULT_TIMELAPSE_VIDEO_PATH, TIMELAPSE_HD_SCALE_FILTER, LEGACY_TIMELAPSE_DIRS, REGISTRY_FILE,
    TERRARIUM_ID_PATTERN, SINGLE_EMOJI_PATTERN, TERRARIUM_HELPERS_ONLY, AUTH_V2_ENABLED, LOCAL_AUTH_ENABLED, TRUST_PROXY,
    LOCAL_AUTH_STYLEGUIDE_BYPASS, LOCAL_AUTH_API_PATHS, LOCAL_AUTH_PRE_AUTH_ASSET_PATHS, LOCAL_AUTH_STYLEGUIDE_PATHS,
    SENSOR_CONTEXT_TIMEOUT_MS, DIAGNOSTICS_LOG_MAX_EVENTS, DIAGNOSTICS_LOG_MAX_BYTES,
    SETUP_LIVE_SENSOR_TIMEOUT_MS, SETUP_RETEST_WINDOW_MS,
    SETUP_CAMERA_FRESH_MS, SETUP_SENSOR_FRESH_MS, TERRARIUM_THEMES, TERRARIUM_THEME_ERROR,
    MAX_ACTIVE_RESIDENTS, RESIDENT_ID_PATTERN, RESIDENT_PHOTO_SLOTS, RESIDENT_PHOTO_QUALITY,
    CAMERA_LOCATION_VALUES, CAMERA_LOCATION_LABELS, REFERENCE_ROLE, REFERENCE_ZONE_ID,
    REFERENCE_ZONE_NAME, RESERVED_TERRARIUM_IDS,
    TIMELAPSE_OUTPUT_FPS, ALL_PHOTOS_FRAME_DURATION_SECONDS, EVERGREEN_CUTOVER,
    TIMELAPSE_MAX_STAGING_BYTES, DEFAULT_TIMELAPSE_MAX_STAGING_BYTES,
    INSTALLATION_TIMEZONE, trendWindowResolver
  };
}

module.exports = { createRuntimeConstants, parseTrustProxy };
