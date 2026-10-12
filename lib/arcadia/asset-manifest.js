'use strict';

// Project Arcadia PR 2 - synthetic asset pack manifest.
//
// Every entry below describes one committed, offline-generated, non-photographic asset
// under public/demo/arcadia/media/, produced from the deterministic, hand-designed vector
// SVG source under public/demo/arcadia/source/ (crested-gecko and cork-hardscape primitives,
// procedurally composed into each scene). Nothing here is a real photo, a real animal
// record, or camera/AI output; see docs/projects/project-arcadia.md ("Image and media
// strategy") and lib/arcadia-contract.json (content.required_asset_ids,
// provenance.required_asset_fields) for the acceptance contract this manifest satisfies.
//
// Reproducing an asset: rasterize its `sourcePath` SVG with the ffmpeg command recorded in
// its `generation_note` (ffmpeg 8.0.1, built-in librsvg SVG decoder, no network access). The
// SVG source is the reproducible procedural artwork; the manifest freezes the resulting
// served-file hash so drift is caught by tests/arcadia/assets.test.js.

const CREATED_AT = '2026-07-12T00:00:00.000Z';
const REVIEWER = 'Claude Opus 4.8 automated review; human review pending';
const NO_MODEL = 'none (procedural vector composition; no generative image model)';
const IMAGE_GENERATOR = 'procedural-svg+ffmpeg-librsvg-rasterize';
const USAGE = 'Synthetic Gaia Terrarium Tracker demo asset. Not a real photograph or video of any '
  + 'animal or enclosure. For in-app Project Arcadia showcase and repository documentation '
  + 'use only; not licensed for use outside this project.';

function imageAsset(fields) {
  return Object.freeze({
    generator: IMAGE_GENERATOR,
    created_at: CREATED_AT,
    model: NO_MODEL,
    reviewer: REVIEWER,
    synthetic: true,
    usage: USAGE,
    mimeType: 'image/jpeg',
    demo: true,
    generation_source: 'demo_simulator',
    ...fields,
    crop: Object.freeze(fields.crop),
    focal_point: Object.freeze(fields.focal_point)
  });
}

const ARCADIA_ASSET_MANIFEST = Object.freeze([
  imageAsset({
    id: 'arcadia-overview-day',
    purpose: 'Default daytime enclosure overview for the Arcadia dashboard/overview surfaces.',
    generation_note: 'Deterministic hand-designed vector SVG (crested-gecko and cork-hardscape primitives, procedurally composed) rasterized offline with `ffmpeg -i public/demo/arcadia/source/arcadia-overview-day.svg -vf crop=1600:1200:0:0,scale=960:720:flags=lanczos -frames:v 1 -q:v 3 public/demo/arcadia/media/arcadia-overview-day.jpg` (ffmpeg 8.0.1, librsvg decoder). Godofredo is intentionally absent: crested geckos are nocturnal/crepuscular and typically hide during the day. No camera, photograph, or generative model was used.',
    sha256: '14f20e9478f8804156da8c213afede1567bcb54c35f72adb307bee3e4734f31c',
    alt: 'Illustrated daytime view of the Arcadia terrarium: a cork-bark climbing branch with three planted stems bearing broad ovate, heart-shaped, and slender lance-shaped leaves over leaf-litter substrate and a water dish, under bright daylight. The resident crested gecko is not visible, consistent with its nocturnal hiding behaviour.',
    width: 960,
    height: 720,
    crop: { x: 0, y: 0, width: 1600, height: 1200, source_width: 1600, source_height: 1200 },
    focal_point: { x: 0.425, y: 0.8 },
    sourcePath: 'public/demo/arcadia/source/arcadia-overview-day.svg',
    servedPath: 'public/demo/arcadia/media/arcadia-overview-day.jpg',
    demoUrl: 'demo://assets/arcadia-overview-day'
  }),
  imageAsset({
    id: 'arcadia-overview-night',
    purpose: 'Night-mode enclosure overview illustrating active nocturnal behavior.',
    generation_note: 'Deterministic hand-designed vector SVG (crested-gecko and cork-hardscape primitives, procedurally composed) rasterized offline with `ffmpeg -i public/demo/arcadia/source/arcadia-overview-night.svg -vf crop=1600:1200:0:0,scale=960:720:flags=lanczos -frames:v 1 -q:v 3 public/demo/arcadia/media/arcadia-overview-night.jpg` (ffmpeg 8.0.1, librsvg decoder). No camera, photograph, or generative model was used.',
    sha256: '4905b9b2ad7973979dfab4540a9f7b6ae20109563fb860d4d3becfc95cb0acf7',
    alt: 'Illustrated night view of the Arcadia terrarium showing Godofredo the crested gecko climbing the cork branch under dim moonlight and a warm basking glow, his prehensile tail curled around the branch and splayed toe pads gripping the bark.',
    width: 960,
    height: 720,
    crop: { x: 0, y: 0, width: 1600, height: 1200, source_width: 1600, source_height: 1200 },
    focal_point: { x: 0.6125, y: 0.5333 },
    sourcePath: 'public/demo/arcadia/source/arcadia-overview-night.svg',
    servedPath: 'public/demo/arcadia/media/arcadia-overview-night.jpg',
    demoUrl: 'demo://assets/arcadia-overview-night'
  }),
  imageAsset({
    id: 'godofredo-profile-left',
    purpose: 'Left-facing resident reference portrait for Residents & Care profile slots.',
    generation_note: 'Deterministic hand-designed vector SVG (crested-gecko and cork-hardscape primitives, procedurally composed) rasterized offline with `ffmpeg -i public/demo/arcadia/source/godofredo-profile-left.svg -vf crop=620:620:560:380,scale=640:640:flags=lanczos -frames:v 1 -q:v 3 public/demo/arcadia/media/godofredo-profile-left.jpg` (ffmpeg 8.0.1, librsvg decoder). The shared crested-gecko vector faces left in this pose. No camera, photograph, or generative model was used.',
    sha256: '66cc1a3abf5316bc219bc09f4f86869a7e9967d35301e4d0ab115c8c6b618f68',
    alt: 'Illustrated close-up reference portrait of Godofredo the crested gecko facing left: a broad wedge-shaped head, large lidded-less eye with a vertical slit pupil, a soft dorsolateral crest fringe running from the brow down the back, tan spotted body, and a splayed climbing foot with flattened toe pads gripping the cork branch.',
    width: 640,
    height: 640,
    crop: { x: 560, y: 380, width: 620, height: 620, source_width: 1600, source_height: 1200 },
    focal_point: { x: 0.5484, y: 0.4597 },
    sourcePath: 'public/demo/arcadia/source/godofredo-profile-left.svg',
    servedPath: 'public/demo/arcadia/media/godofredo-profile-left.jpg',
    demoUrl: 'demo://assets/godofredo-profile-left'
  }),
  imageAsset({
    id: 'godofredo-profile-right',
    purpose: 'Right-facing resident reference portrait for Residents & Care profile slots.',
    generation_note: 'Deterministic hand-designed vector SVG (crested-gecko and cork-hardscape primitives, procedurally composed) rasterized offline with `ffmpeg -i public/demo/arcadia/source/godofredo-profile-right.svg -vf crop=620:620:560:380,scale=640:640:flags=lanczos -frames:v 1 -q:v 3 public/demo/arcadia/media/godofredo-profile-right.jpg` (ffmpeg 8.0.1, librsvg decoder). A distinct right-facing pose (head lifted along a steeper branch angle), not a mirror of the left profile, while keeping the same crest, markings, and eye identity. No camera, photograph, or generative model was used.',
    sha256: '83b1db745f7a394bb4d9f094a539607b8b612f24d602904a95da2188a32ae566',
    alt: 'Illustrated close-up reference portrait of Godofredo the crested gecko facing right in a different pose from the left profile: the same wedge head, vertical slit pupil, dorsolateral crest fringe, and tan spotted markings, with the prehensile tail trailing along the branch.',
    width: 640,
    height: 640,
    crop: { x: 560, y: 380, width: 620, height: 620, source_width: 1600, source_height: 1200 },
    focal_point: { x: 0.2258, y: 0.4597 },
    sourcePath: 'public/demo/arcadia/source/godofredo-profile-right.svg',
    servedPath: 'public/demo/arcadia/media/godofredo-profile-right.jpg',
    demoUrl: 'demo://assets/godofredo-profile-right'
  }),
  imageAsset({
    id: 'godofredo-evening-sighting',
    purpose: 'Evening observation-card image for a confirmed_sighting timeline entry.',
    generation_note: 'Deterministic hand-designed vector SVG (crested-gecko and cork-hardscape primitives, procedurally composed) rasterized offline with `ffmpeg -i public/demo/arcadia/source/godofredo-evening-sighting.svg -vf crop=1000:750:500:260,scale=800:600:flags=lanczos -frames:v 1 -q:v 3 public/demo/arcadia/media/godofredo-evening-sighting.jpg` (ffmpeg 8.0.1, librsvg decoder). No camera, photograph, or generative model was used.',
    sha256: '6d23faee60028c4190ac26554b6d724688519cd384c7c36de3667b5e164dfc42',
    alt: 'Illustrated evening sighting of Godofredo the crested gecko perched on the cork branch beside planted foliage as ambient light dims toward dusk, his crest, spotted flanks, and curled tail clearly visible.',
    width: 800,
    height: 600,
    crop: { x: 500, y: 260, width: 1000, height: 750, source_width: 1600, source_height: 1200 },
    focal_point: { x: 0.55, y: 0.4533 },
    sourcePath: 'public/demo/arcadia/source/godofredo-evening-sighting.svg',
    servedPath: 'public/demo/arcadia/media/godofredo-evening-sighting.jpg',
    demoUrl: 'demo://assets/godofredo-evening-sighting'
  }),
  imageAsset({
    id: 'godofredo-feeding',
    purpose: 'Feeding observation-card image for a feeding timeline entry.',
    generation_note: 'Deterministic hand-designed vector SVG (crested-gecko and cork-hardscape primitives, procedurally composed) rasterized offline with `ffmpeg -i public/demo/arcadia/source/godofredo-feeding.svg -vf crop=1000:750:380:440,scale=800:600:flags=lanczos -frames:v 1 -q:v 3 public/demo/arcadia/media/godofredo-feeding.jpg` (ffmpeg 8.0.1, librsvg decoder). Scene includes a branch-mounted feeding ledge holding a cup of crested gecko diet (CGD) paste. No camera, photograph, or generative model was used.',
    sha256: 'c898d1f686a7535a23b21d1a2325df41f4af371681bf044f8dfc72462ce712d5',
    alt: 'Illustrated feeding-time scene of Godofredo the crested gecko at a branch-mounted feeding ledge, mouth open and tongue extended to lap a mound of pale crested gecko diet (CGD) from a shallow cup, his prehensile tail curled around the branch.',
    width: 800,
    height: 600,
    crop: { x: 380, y: 440, width: 1000, height: 750, source_width: 1600, source_height: 1200 },
    focal_point: { x: 0.4, y: 0.5467 },
    sourcePath: 'public/demo/arcadia/source/godofredo-feeding.svg',
    servedPath: 'public/demo/arcadia/media/godofredo-feeding.jpg',
    demoUrl: 'demo://assets/godofredo-feeding'
  }),
  imageAsset({
    id: 'godofredo-pending-review',
    purpose: 'Low-confidence observation-card image for a pending_review timeline entry.',
    generation_note: 'Deterministic hand-designed vector SVG (crested-gecko and cork-hardscape primitives, procedurally composed) rasterized offline with `ffmpeg -i public/demo/arcadia/source/godofredo-pending-review.svg -vf crop=1000:750:500:340,scale=800:600:flags=lanczos -frames:v 1 -q:v 3 public/demo/arcadia/media/godofredo-pending-review.jpg` (ffmpeg 8.0.1, librsvg decoder). The shared gecko vector is rendered through an SVG Gaussian-blur filter at reduced opacity and partially screened by a foliage layer to read as an uncertain detection. No camera, photograph, or generative model was used.',
    sha256: '8c252a13b4b82c65d916047f139e3b138d82a00d631fa3ce0a0119aa025aacf0',
    alt: 'Illustrated low-confidence sighting: Godofredo the crested gecko is softened by blur and partially screened by leaves, representing an uncertain detection awaiting keeper confirmation, though the crest and tail silhouette remain suggestive of the resident.',
    width: 800,
    height: 600,
    crop: { x: 500, y: 340, width: 1000, height: 750, source_width: 1600, source_height: 1200 },
    focal_point: { x: 0.46, y: 0.48 },
    sourcePath: 'public/demo/arcadia/source/godofredo-pending-review.svg',
    servedPath: 'public/demo/arcadia/media/godofredo-pending-review.jpg',
    demoUrl: 'demo://assets/godofredo-pending-review'
  }),
  imageAsset({
    id: 'arcadia-misting-recovery',
    purpose: 'Post-misting observation-card image for a misting_recovery timeline entry.',
    generation_note: 'Deterministic hand-designed vector SVG (crested-gecko and cork-hardscape primitives, procedurally composed) rasterized offline with `ffmpeg -i public/demo/arcadia/source/arcadia-misting-recovery.svg -vf crop=1600:1200:0:0,scale=800:600:flags=lanczos -frames:v 1 -q:v 3 public/demo/arcadia/media/arcadia-misting-recovery.jpg` (ffmpeg 8.0.1, librsvg decoder). Scene carries an irregular scatter of fine water droplets. No camera, photograph, or generative model was used.',
    sha256: '19111a99ee8d81c102d3dbc953bda1b623151db3540fb464560a3ff2cde02a7d',
    alt: 'Illustrated post-misting scene with fine water droplets scattered over leaves and glass; Godofredo the crested gecko grips the cork branch while the enclosure recovers.',
    width: 800,
    height: 600,
    crop: { x: 0, y: 0, width: 1600, height: 1200, source_width: 1600, source_height: 1200 },
    focal_point: { x: 0.3125, y: 0.6667 },
    sourcePath: 'public/demo/arcadia/source/arcadia-misting-recovery.svg',
    servedPath: 'public/demo/arcadia/media/arcadia-misting-recovery.jpg',
    demoUrl: 'demo://assets/arcadia-misting-recovery'
  }),
  imageAsset({
    id: 'arcadia-condensation',
    purpose: 'Fogged-glass observation-card image for a camera_condensation timeline entry.',
    generation_note: 'Deterministic hand-designed vector SVG (crested-gecko and cork-hardscape primitives, procedurally composed) rasterized offline with `ffmpeg -i public/demo/arcadia/source/arcadia-condensation.svg -vf crop=1200:900:200:100,scale=800:600:flags=lanczos -frames:v 1 -q:v 3 public/demo/arcadia/media/arcadia-condensation.jpg` (ffmpeg 8.0.1, librsvg decoder). Fog is an irregular scatter of variably sized droplets plus a few vertical runnels streaking down the glass (no regular grid), over a Gaussian-blurred haze layer. No camera, photograph, or generative model was used.',
    sha256: '6dc60773c91b2e253e3e43aa2ef665c1934c2f75478a8785360985d11d1e3407',
    alt: 'Illustrated camera view obscured by irregular condensation droplets and vertical runnels fogging the glass after misting, reducing visibility of the enclosure interior.',
    width: 800,
    height: 600,
    crop: { x: 200, y: 100, width: 1200, height: 900, source_width: 1600, source_height: 1200 },
    focal_point: { x: 0.5, y: 0.5 },
    sourcePath: 'public/demo/arcadia/source/arcadia-condensation.svg',
    servedPath: 'public/demo/arcadia/media/arcadia-condensation.jpg',
    demoUrl: 'demo://assets/arcadia-condensation'
  }),
  imageAsset({
    id: 'arcadia-foliage',
    purpose: 'Plant-growth context image for a plant_activity timeline entry.',
    generation_note: 'Deterministic hand-designed vector SVG (crested-gecko and cork-hardscape primitives, procedurally composed) rasterized offline with `ffmpeg -i public/demo/arcadia/source/arcadia-foliage.svg -vf crop=700:525:900:90,scale=800:600:flags=lanczos -frames:v 1 -q:v 3 public/demo/arcadia/media/arcadia-foliage.jpg` (ffmpeg 8.0.1, librsvg decoder). Zoomed on planted foliage anchored to a branch node, with a highlighted new-growth shoot. No camera, photograph, or generative model was used.',
    sha256: 'a16f568b520a1bb636f84b4fac115e13ef8157ed6ca4c3943f1f7a62a10e27ed',
    alt: 'Illustrated close-up of healthy planted foliage on the cork branch showing broad ovate and slender lance-shaped leaves with visible midrib veins, highlighting a pale new-growth leaf shoot.',
    width: 800,
    height: 600,
    crop: { x: 900, y: 90, width: 700, height: 525, source_width: 1600, source_height: 1200 },
    focal_point: { x: 0.5714, y: 0.4571 },
    sourcePath: 'public/demo/arcadia/source/arcadia-foliage.svg',
    servedPath: 'public/demo/arcadia/media/arcadia-foliage.jpg',
    demoUrl: 'demo://assets/arcadia-foliage'
  }),
  imageAsset({
    id: 'arcadia-cleanup-crew',
    purpose: 'Cleanup-crew activity image for a cleanup_crew_activity timeline entry.',
    generation_note: 'Deterministic hand-designed vector SVG (crested-gecko and cork-hardscape primitives, procedurally composed) rasterized offline with `ffmpeg -i public/demo/arcadia/source/arcadia-cleanup-crew.svg -vf crop=760:570:60:625,scale=800:600:flags=lanczos -frames:v 1 -q:v 3 public/demo/arcadia/media/arcadia-cleanup-crew.jpg` (ffmpeg 8.0.1, librsvg decoder). Scene includes small segmented isopod and pale springtail vector shapes on the leaf litter. No camera, photograph, or generative model was used.',
    sha256: '6f6d3bd66fa3688a58ebce3377711bbd8f2b09719d26bb2d55905c8f5f6cc43a',
    alt: 'Illustrated close-up of the leaf-litter substrate at the base of the cork branch showing segmented isopods and tiny pale springtails of the cleanup crew.',
    width: 800,
    height: 600,
    crop: { x: 60, y: 625, width: 760, height: 570, source_width: 1600, source_height: 1200 },
    focal_point: { x: 0.4342, y: 0.8158 },
    sourcePath: 'public/demo/arcadia/source/arcadia-cleanup-crew.svg',
    servedPath: 'public/demo/arcadia/media/arcadia-cleanup-crew.jpg',
    demoUrl: 'demo://assets/arcadia-cleanup-crew'
  }),
  imageAsset({
    id: 'arcadia-upload-candidate',
    purpose: 'Candid keeper-style photo used as an upload/photo-award candidate in Uploads.',
    generation_note: 'Deterministic hand-designed vector SVG (crested-gecko and cork-hardscape primitives, procedurally composed) rasterized offline with `ffmpeg -i public/demo/arcadia/source/arcadia-upload-candidate.svg -vf crop=1000:750:420:180,scale=800:600:flags=lanczos -frames:v 1 -q:v 3 public/demo/arcadia/media/arcadia-upload-candidate.jpg` (ffmpeg 8.0.1, librsvg decoder). Whole scene is slightly rotated with a corner clock sticker to read as a candid phone capture. No camera, photograph, or generative model was used.',
    sha256: 'ac6568f61677b587c630d3b5eeac986920f0c305d0c9c545fcb104d781ad176d',
    alt: 'Illustrated candid, slightly tilted keeper-submitted photo candidate of Godofredo the crested gecko on the branch, with a corner clock-and-time overlay resembling a phone camera capture.',
    width: 800,
    height: 600,
    crop: { x: 420, y: 180, width: 1000, height: 750, source_width: 1600, source_height: 1200 },
    focal_point: { x: 0.52, y: 0.5067 },
    sourcePath: 'public/demo/arcadia/source/arcadia-upload-candidate.svg',
    servedPath: 'public/demo/arcadia/media/arcadia-upload-candidate.jpg',
    demoUrl: 'demo://assets/arcadia-upload-candidate'
  }),
  Object.freeze({
    id: 'arcadia-timelapse-clip',
    purpose: 'Committed short demo clip served for the simulated timelapse render and the '
      + '/timelapse.mp4 policy.',
    generator: 'procedural-svg+ffmpeg-crossfade-render',
    generation_note: 'Four deterministic vector SVG frames (dawn, midday, dusk, night) reusing the same hardscape and crested-gecko vector building blocks as the still images in this pack, rasterized to 640x480 PNG and cross-faded offline with ffmpeg xfade (`ffmpeg -loop 1 -t 1.6 -i frame-dawn.png -loop 1 -t 1.6 -i frame-midday.png -loop 1 -t 1.6 -i frame-dusk.png -loop 1 -t 1.6 -i frame-night.png -filter_complex "[0][1]xfade=transition=fade:duration=0.5:offset=1.10[v1];[v1][2]xfade=transition=fade:duration=0.5:offset=2.20[v2];[v2][3]xfade=transition=fade:duration=0.5:offset=3.30[v3]" -map "[v3]" -r 12 -pix_fmt yuv420p -c:v libx264 -crf 28 -preset veryslow -movflags +faststart -an public/demo/arcadia/media/arcadia-timelapse-clip.mp4`, ffmpeg 8.0.1). The frames advance in chronological order dawn -> midday -> dusk -> night, with Godofredo appearing only in the dusk and night frames as he becomes active. No camera, video capture, or generative model was used; frames are under public/demo/arcadia/source/timelapse-frames/.',
    created_at: CREATED_AT,
    model: NO_MODEL,
    reviewer: REVIEWER,
    sha256: '49407166fa7eb61da542f2442d00677e5c468db949402da5cde4904e641c16a6',
    synthetic: true,
    usage: USAGE,
    demo: true,
    generation_source: 'demo_simulator',
    alt: 'Short illustrated day-to-night timelapse of the Arcadia terrarium, cross-fading in order '
      + 'through dawn, midday, dusk, and night lighting, with Godofredo the crested gecko emerging '
      + 'onto the branch only in the dusk and night frames as he becomes active.',
    mimeType: 'video/mp4',
    width: 640,
    height: 480,
    durationSeconds: 5.08,
    crop: Object.freeze({ x: 0, y: 0, width: 1600, height: 1200, source_width: 1600, source_height: 1200 }),
    focal_point: Object.freeze({ x: 0.62, y: 0.55 }),
    sourcePath: 'public/demo/arcadia/source/timelapse-frames/frame-night.svg',
    servedPath: 'public/demo/arcadia/media/arcadia-timelapse-clip.mp4',
    demoUrl: 'demo://assets/arcadia-timelapse-clip'
  })
]);

function listAssetIds() {
  return ARCADIA_ASSET_MANIFEST.map(entry => entry.id);
}

function getManifestEntry(id) {
  return ARCADIA_ASSET_MANIFEST.find(entry => entry.id === id) || null;
}

module.exports = {
  ARCADIA_ASSET_MANIFEST,
  listAssetIds,
  getManifestEntry
};
