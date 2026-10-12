'use strict';

// Project Arcadia PR 2 - central demo:// asset resolver.
//
// Fixtures reference committed Arcadia media through opaque `demo://assets/<id>` pseudo-URLs
// (see docs/projects/project-arcadia.md, "Map `demo://` references through a central resolver
// to allow asset replacement without rewriting observation fixtures"). This module is the one
// place that turns such a reference into a validated on-disk file: it never trusts the asset id
// or the manifest's recorded served path to stay inside the committed media directory without
// checking, and it re-verifies the file's sha256 against the manifest before returning it.
//
// This module intentionally does not wire an HTTP route; route wiring belongs to the
// composition root in a later Arcadia PR (see lib/arcadia-contract.json
// global_surface_policies "camera_media" -> "demo_asset_resolver").

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { pathInsideDir } = require('../path-safety');
const { ARCADIA_ASSET_MANIFEST, getManifestEntry } = require('./asset-manifest');

const DEMO_ASSET_SCHEME = 'demo://assets/';
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const MEDIA_ROOT = path.resolve(REPO_ROOT, 'public', 'demo', 'arcadia', 'media');
// Lowercase alnum segments joined by single hyphens; no dot, slash, or empty segment, so a
// traversal payload ('..', '/', encoded separators) can never form a valid id.
const ASSET_ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function buildDemoAssetUrl(id) {
  if (typeof id !== 'string' || !ASSET_ID_PATTERN.test(id)) {
    throw new Error(`Cannot build a demo:// URL for an invalid Arcadia asset id: ${JSON.stringify(id)}`);
  }
  return `${DEMO_ASSET_SCHEME}${id}`;
}

// Extracts the asset id from a `demo://assets/<id>` URL, or returns null for anything that is
// not a syntactically well-formed reference (wrong scheme, empty id, traversal characters, or a
// non-string input). Never throws.
function parseDemoAssetId(url) {
  if (typeof url !== 'string' || !url.startsWith(DEMO_ASSET_SCHEME)) return null;
  const id = url.slice(DEMO_ASSET_SCHEME.length);
  return ASSET_ID_PATTERN.test(id) ? id : null;
}

// Resolves a manifest-recorded servedPath to an absolute filesystem path, rejecting anything
// that would resolve outside MEDIA_ROOT. Returns null instead of throwing so callers can turn it
// into a structured `{ ok: false, reason }` result.
function resolveAssetAbsolutePath(servedPath) {
  if (typeof servedPath !== 'string' || !servedPath) return null;
  const absolute = path.resolve(REPO_ROOT, servedPath);
  return pathInsideDir(absolute, MEDIA_ROOT) ? absolute : null;
}

function resolveDemoAsset(url, { readFileImpl = fs.readFileSync, getManifestEntryImpl = getManifestEntry } = {}) {
  const id = parseDemoAssetId(url);
  if (!id) {
    return Object.freeze({ ok: false, reason: 'invalid_demo_asset_reference', id: null });
  }

  const manifestEntry = getManifestEntryImpl(id);
  if (!manifestEntry) {
    return Object.freeze({ ok: false, reason: 'unknown_asset_id', id });
  }

  const absolutePath = resolveAssetAbsolutePath(manifestEntry.servedPath);
  if (!absolutePath) {
    return Object.freeze({ ok: false, reason: 'served_path_outside_media_root', id });
  }

  let buffer;
  try {
    buffer = readFileImpl(absolutePath);
  } catch (err) {
    return Object.freeze({ ok: false, reason: 'served_file_missing', id, error: err.message });
  }

  const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
  if (sha256 !== manifestEntry.sha256) {
    return Object.freeze({ ok: false, reason: 'sha256_mismatch', id, sha256 });
  }

  return Object.freeze({
    ok: true,
    id,
    absolutePath,
    buffer,
    mimeType: manifestEntry.mimeType,
    manifestEntry
  });
}

function listRequiredAssetIds() {
  return ARCADIA_ASSET_MANIFEST.map(entry => entry.id);
}

module.exports = {
  DEMO_ASSET_SCHEME,
  MEDIA_ROOT,
  buildDemoAssetUrl,
  parseDemoAssetId,
  resolveAssetAbsolutePath,
  resolveDemoAsset,
  listRequiredAssetIds
};
