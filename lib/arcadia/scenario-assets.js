'use strict';

// Adapts the one real Arcadia asset manifest into the scenario fixture shape. Keeping hashes,
// provenance, paths, alt text, and demo:// ids sourced here prevents the generated scenario from
// drifting into a placeholder copy after the committed media pack changes.

const { ARCADIA_ASSET_MANIFEST } = require('./asset-manifest');
const { assetRefId } = require('./scenario-ids');

function buildAssets() {
  return ARCADIA_ASSET_MANIFEST.map(asset => ({
    ...asset,
    ref_id: assetRefId(asset.id),
    demo_uri: asset.demoUrl,
    alt_text: asset.alt
  }));
}

module.exports = { buildAssets };
