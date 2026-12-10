'use strict';

// Project Arcadia media pack manifest.
//
// Every entry below describes one committed, metadata-stripped media asset under
// public/demo/arcadia/media/, curated from owner-authorized first-party Cloud Forest
// terrarium photography and timelapse footage licensed under GPL-3.0-or-later.
// Camera-frame slots (Overview & Timeline camera entries) use fixed Cloud Forest 4K
// terrarium camera frames exclusively, while resident reference profiles and keeper
// uploads use handheld Cloud Forest photographs. All Arcadia enclosure care records,
// sensor histories, names, and telemetry remain 100% synthetic (see lib/arcadia-contract.json);
// zero EXIF/GPS/device metadata or private animal-care records are committed.

const CREATED_AT = '2026-12-09T00:00:00.000Z';
const REVIEWER = 'Owner visual authorization & automated metadata-strip verification';
const NO_MODEL = 'none (owner-authorized first-party photography; no generative image model)';
const IMAGE_GENERATOR = 'owner-authorized-cloud-forest-photo+pillow-strip-metadata';
const USAGE = 'Owner-authorized first-party Cloud Forest photograph for Gaia Terrarium Tracker '
  + 'demo and documentation, metadata-stripped and licensed under GPL-3.0-or-later (see '
  + 'LICENSE and THIRD_PARTY_NOTICES.md). Paired with synthetic Arcadia records and telemetry.';

function imageAsset(fields) {
  return Object.freeze({
    generator: IMAGE_GENERATOR,
    created_at: CREATED_AT,
    model: NO_MODEL,
    reviewer: REVIEWER,
    synthetic: false,
    owner_authorized: true,
    metadata_stripped: true,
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
    purpose: 'Default daytime fixed-camera enclosure overview for Arcadia Overview and Timeline camera entries.',
    generation_note: 'Owner-authorized Cloud Forest 4K fixed-camera morning frame cropped inward to 2640x1980 (offset 260,90) to remove edge reflections/fixtures, resized with Pillow Lanczos to 960x720, and saved from raw RGB pixels with all EXIF, XMP, ICC, IPTC, and comment metadata stripped.',
    sha256: '21e715756f6d72cc88205d90ccb13aa49256945fe0f90fa43e4a39fbb59b6efe',
    alt: 'Fixed terrarium camera morning view of the planted Cloud Forest enclosure showing lush green foliage, moss, and cork hardscape in crisp daylight.',
    width: 960,
    height: 720,
    crop: { x: 260, y: 90, width: 2640, height: 1980, source_width: 3840, source_height: 2160 },
    focal_point: { x: 0.5, y: 0.5 },
    servedPath: 'public/demo/arcadia/media/arcadia-overview-day.jpg',
    demoUrl: 'demo://assets/arcadia-overview-day'
  }),
  imageAsset({
    id: 'arcadia-overview-night',
    purpose: 'Secondary fixed-camera enclosure view used for Timeline camera entries, live-view fixtures, and timelapse poster framing (clean daylight framing; dark/reflective night shot intentionally skipped).',
    generation_note: 'Owner-authorized Cloud Forest 4K fixed-camera midday frame cropped inward to 2640x1980 (offset 260,90) to remove edge reflections/fixtures, resized with Pillow Lanczos to 960x720, and saved from raw RGB pixels with all metadata stripped.',
    sha256: '16541443a9a7f5602cde9f5ca0f916e50755bd62f3c614c270d1c84e2f802087',
    alt: 'Fixed terrarium camera midday view of the dense Cloud Forest canopy, moss, and cork hardscape matching the timelapse camera perspective.',
    width: 960,
    height: 720,
    crop: { x: 260, y: 90, width: 2640, height: 1980, source_width: 3840, source_height: 2160 },
    focal_point: { x: 0.5, y: 0.5 },
    servedPath: 'public/demo/arcadia/media/arcadia-overview-night.jpg',
    demoUrl: 'demo://assets/arcadia-overview-night'
  }),
  imageAsset({
    id: 'godofredo-profile-left',
    purpose: 'Primary close-up resident reference portrait for Residents & Care profile slots.',
    generation_note: 'Owner-authorized handheld Cloud Forest resident head portrait center-cropped to 1:1, resized with Pillow Lanczos to 640x640, and saved from raw RGB pixels with all metadata stripped.',
    sha256: '00f67c5b68eba31f3215a72c7bb93df4d473ea1560cd1d162f06c171b4d4dae8',
    alt: 'Close-up reference portrait of an Abronia graminea (Mexican alligator lizard) showing clear emerald head scales and eye detail against a planted Cloud Forest background.',
    width: 640,
    height: 640,
    crop: { x: 0, y: 0, width: 640, height: 640, source_width: 640, source_height: 640 },
    focal_point: { x: 0.5, y: 0.45 },
    servedPath: 'public/demo/arcadia/media/godofredo-profile-left.jpg',
    demoUrl: 'demo://assets/godofredo-profile-left'
  }),
  imageAsset({
    id: 'godofredo-profile-right',
    purpose: 'Secondary full-side resident reference portrait for Residents & Care profile slots.',
    generation_note: 'Owner-authorized handheld Cloud Forest resident side photograph center-cropped to 1:1, resized with Pillow Lanczos to 640x640, and saved from raw RGB pixels with all metadata stripped.',
    sha256: '4c0f16e7a27a43a3edea4f494b2c87a796543b7c4e4bcdaf10b905effb72acc5',
    alt: 'Side-profile reference photograph of an Abronia graminea (Mexican alligator lizard) stretched across cork bark and air plants in a distinct angle from the close-up head portrait.',
    width: 640,
    height: 640,
    crop: { x: 0, y: 0, width: 640, height: 640, source_width: 640, source_height: 640 },
    focal_point: { x: 0.5, y: 0.5 },
    servedPath: 'public/demo/arcadia/media/godofredo-profile-right.jpg',
    demoUrl: 'demo://assets/godofredo-profile-right'
  }),
  imageAsset({
    id: 'godofredo-evening-sighting',
    purpose: 'Late-afternoon fixed-camera observation frame for Timeline camera entries.',
    generation_note: 'Owner-authorized Cloud Forest 4K fixed-camera afternoon frame cropped inward to 2640x1980 (offset 260,90) to remove edge reflections/fixtures, resized with Pillow Lanczos to 800x600, and saved from raw RGB pixels with all metadata stripped.',
    sha256: '2acb11a70e282f2310ef18a38744be352a5dfb895dcee5d6bb1b22c2b5d63d61',
    alt: 'Fixed terrarium camera afternoon frame of the Cloud Forest enclosure showing warm daylight across moist tropical leaves and cork bark.',
    width: 800,
    height: 600,
    crop: { x: 260, y: 90, width: 2640, height: 1980, source_width: 3840, source_height: 2160 },
    focal_point: { x: 0.5, y: 0.5 },
    servedPath: 'public/demo/arcadia/media/godofredo-evening-sighting.jpg',
    demoUrl: 'demo://assets/godofredo-evening-sighting'
  }),
  imageAsset({
    id: 'godofredo-feeding',
    purpose: 'Midday fixed-camera observation frame for Timeline camera entries.',
    generation_note: 'Owner-authorized Cloud Forest 4K fixed-camera midday frame cropped inward to 2640x1980 (offset 260,90) to remove edge reflections/fixtures, resized with Pillow Lanczos to 800x600, and saved from raw RGB pixels with all metadata stripped.',
    sha256: 'bc79e9fa96d6ac0577a1715053e528a4b57ad7d405908dd57d6db35ed048fb98',
    alt: 'Fixed terrarium camera midday frame of the planted Cloud Forest enclosure showing bright canopy foliage, moss, and feeding area.',
    width: 800,
    height: 600,
    crop: { x: 260, y: 90, width: 2640, height: 1980, source_width: 3840, source_height: 2160 },
    focal_point: { x: 0.5, y: 0.5 },
    servedPath: 'public/demo/arcadia/media/godofredo-feeding.jpg',
    demoUrl: 'demo://assets/godofredo-feeding'
  }),
  imageAsset({
    id: 'godofredo-pending-review',
    purpose: 'Latest anchor-day fixed-camera frame displayed on the Overview enclosure card and Timeline.',
    generation_note: 'Owner-authorized Cloud Forest 4K fixed-camera afternoon frame cropped inward to 2640x1980 (offset 260,90) to remove edge reflections/fixtures, resized with Pillow Lanczos to 800x600, and saved from raw RGB pixels with all metadata stripped.',
    sha256: 'e0da32e25b2a0b7ae13015fc42064bc48ddb0a6f8db41a962ff1082692288c93',
    alt: 'Fixed terrarium camera frame of the planted Cloud Forest enclosure in clear afternoon daylight showing foliage, moss, and cork bark.',
    width: 800,
    height: 600,
    crop: { x: 260, y: 90, width: 2640, height: 1980, source_width: 3840, source_height: 2160 },
    focal_point: { x: 0.5, y: 0.5 },
    servedPath: 'public/demo/arcadia/media/godofredo-pending-review.jpg',
    demoUrl: 'demo://assets/godofredo-pending-review'
  }),
  imageAsset({
    id: 'arcadia-misting-recovery',
    purpose: 'Post-misting fixed-camera observation frame for Timeline camera entries.',
    generation_note: 'Owner-authorized Cloud Forest 4K fixed-camera post-misting frame cropped inward to 2640x1980 (offset 260,90) to remove edge reflections/fixtures, resized with Pillow Lanczos to 800x600, and saved from raw RGB pixels with all metadata stripped.',
    sha256: '0b29cabc8deaa1b7ed207454b8fab79c75c8ed7fee91f06b4351a0a83003fb51',
    alt: 'Fixed terrarium camera frame showing light post-misting haze clearing across bright green Cloud Forest foliage and droplets.',
    width: 800,
    height: 600,
    crop: { x: 260, y: 90, width: 2640, height: 1980, source_width: 3840, source_height: 2160 },
    focal_point: { x: 0.5, y: 0.5 },
    servedPath: 'public/demo/arcadia/media/arcadia-misting-recovery.jpg',
    demoUrl: 'demo://assets/arcadia-misting-recovery'
  }),
  imageAsset({
    id: 'arcadia-condensation',
    purpose: 'Morning mist and condensation fixed-camera frame for Timeline camera entries.',
    generation_note: 'Owner-authorized Cloud Forest 4K fixed-camera morning-mist frame cropped inward to 2640x1980 (offset 260,90) to remove edge reflections/fixtures, resized with Pillow Lanczos to 800x600, and saved from raw RGB pixels with all metadata stripped.',
    sha256: 'b1a41881cc967926db0832da79980e1e2860f092e673cc1033b6773bda5f2697',
    alt: 'Fixed terrarium camera frame showing bright morning mist and condensation haze across the planted Cloud Forest canopy after misting.',
    width: 800,
    height: 600,
    crop: { x: 260, y: 90, width: 2640, height: 1980, source_width: 3840, source_height: 2160 },
    focal_point: { x: 0.5, y: 0.5 },
    servedPath: 'public/demo/arcadia/media/arcadia-condensation.jpg',
    demoUrl: 'demo://assets/arcadia-condensation'
  }),
  imageAsset({
    id: 'arcadia-foliage',
    purpose: 'Dense canopy growth fixed-camera frame for Timeline camera entries.',
    generation_note: 'Owner-authorized Cloud Forest 4K fixed-camera seasonal canopy frame cropped inward to 2640x1980 (offset 260,90) to remove edge reflections/fixtures, resized with Pillow Lanczos to 800x600, and saved from raw RGB pixels with all metadata stripped.',
    sha256: '0c66cda6d20d5e66d2f724fac8019b726ea6d7368487212b8843c0d3cc66536b',
    alt: 'Fixed terrarium camera frame of the Cloud Forest enclosure highlighting fuller green canopy foliage and new leaf growth.',
    width: 800,
    height: 600,
    crop: { x: 260, y: 90, width: 2640, height: 1980, source_width: 3840, source_height: 2160 },
    focal_point: { x: 0.5, y: 0.5 },
    servedPath: 'public/demo/arcadia/media/arcadia-foliage.jpg',
    demoUrl: 'demo://assets/arcadia-foliage'
  }),
  imageAsset({
    id: 'arcadia-cleanup-crew',
    purpose: 'Daytime fixed-camera enclosure frame for Timeline camera entries.',
    generation_note: 'Owner-authorized Cloud Forest 4K fixed-camera mid-morning frame cropped inward to 2640x1980 (offset 260,90) to remove edge reflections/fixtures, resized with Pillow Lanczos to 800x600, and saved from raw RGB pixels with all metadata stripped.',
    sha256: '3d7123a0ce3e094fff3668119ee830152fc41a1ded20389bcf26c7faa010f237',
    alt: 'Fixed terrarium camera mid-morning frame of the bioactive Cloud Forest enclosure showing moist foliage, cork bark, and substrate.',
    width: 800,
    height: 600,
    crop: { x: 260, y: 90, width: 2640, height: 1980, source_width: 3840, source_height: 2160 },
    focal_point: { x: 0.5, y: 0.5 },
    servedPath: 'public/demo/arcadia/media/arcadia-cleanup-crew.jpg',
    demoUrl: 'demo://assets/arcadia-cleanup-crew'
  }),
  imageAsset({
    id: 'arcadia-upload-candidate',
    purpose: 'Handheld keeper-submitted photo displayed in Uploads and Timeline upload entries.',
    generation_note: 'Owner-authorized handheld Cloud Forest resident habitat photograph fitted to 4:3, resized with Pillow Lanczos to 800x600, and saved from raw RGB pixels with all metadata stripped.',
    sha256: 'fa16b9caff2a781337a0eec184d2ce5ce9bee8d26025a4fc79859cbb1a2dc563',
    alt: 'Handheld keeper-uploaded photograph of an Abronia graminea (Mexican alligator lizard) perched along textured cork bark surrounded by air plants.',
    width: 800,
    height: 600,
    crop: { x: 0, y: 0, width: 800, height: 600, source_width: 800, source_height: 600 },
    focal_point: { x: 0.5, y: 0.5 },
    servedPath: 'public/demo/arcadia/media/arcadia-upload-candidate.jpg',
    demoUrl: 'demo://assets/arcadia-upload-candidate'
  }),
  Object.freeze({
    id: 'arcadia-timelapse-clip',
    purpose: 'Committed real Cloud Forest timelapse clip served for the demo timelapse player and docs showcase.',
    generator: 'owner-authorized-cloud-forest-timelapse+ffmpeg-h264-strip-metadata',
    generation_note: 'Owner-authorized real Gaia Cloud Forest 4K timelapse cropped inward to 2640x1980 (offset 260,90) to remove edge fixtures/reflections and transcoded offline with ffmpeg (`crop=2640:1980:260:90,scale=640:480:flags=lanczos,setpts=0.4*PTS,fps=15 -an -sn -dn -map_metadata -1 -map_chapters -1 -fflags +bitexact -flags:v +bitexact -c:v libx264 -profile:v main -level 3.1 -pix_fmt yuv420p -crf 30 -preset slow -movflags +faststart`).',
    created_at: CREATED_AT,
    model: 'none (owner-authorized first-party timelapse footage; no generative model)',
    reviewer: REVIEWER,
    sha256: '73a070774d3c85c2928141bf49d880a2f96425d406ab3c102e6c4ed271ca67cc',
    synthetic: false,
    owner_authorized: true,
    metadata_stripped: true,
    usage: 'Owner-authorized first-party Cloud Forest timelapse clip for Gaia Terrarium Tracker '
      + 'demo and documentation, metadata-stripped and licensed under GPL-3.0-or-later (see '
      + 'LICENSE and THIRD_PARTY_NOTICES.md). Paired with synthetic Arcadia records and telemetry.',
    demo: true,
    generation_source: 'demo_simulator',
    alt: 'Real Cloud Forest terrarium timelapse showing subtle foliage movement and daylight shifts across the planted canopy, moss, and cork bark.',
    mimeType: 'video/mp4',
    width: 640,
    height: 480,
    durationSeconds: 7.47,
    crop: Object.freeze({ x: 260, y: 90, width: 2640, height: 1980, source_width: 3840, source_height: 2160 }),
    focal_point: Object.freeze({ x: 0.5, y: 0.5 }),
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
