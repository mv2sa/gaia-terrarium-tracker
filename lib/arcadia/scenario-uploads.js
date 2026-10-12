'use strict';

// Builds the Arcadia uploads-gallery fixture section: keeper-submitted photo candidates spread
// across the recent high-resolution window. The real app persists an upload as a normal
// observation entry whose `image` points at an uploaded file (lib/services/uploads.js →
// `isUploadedObservationEntry`); Arcadia keeps its own `uploads` list as a distinct fixture
// section (lib/arcadia-contract.json → content.required_fixture_sections) so a future workspace
// writer can place these into the observations/photos layout without this generator needing to
// know that filesystem detail.

const { addDays, isoTimestamp } = require('./scenario-clock');
const { uploadId } = require('./scenario-ids');

const UPLOAD_ASSET_ID = 'arcadia-upload-candidate';
const UPLOAD_COUNT = 6;
const UPLOAD_TIME_OF_DAY = '17:45:00';

function candidateOffsets(highResolutionDays) {
  const span = Math.max(1, highResolutionDays - 1);
  const step = span / UPLOAD_COUNT;
  const offsets = [];
  for (let i = 0; i < UPLOAD_COUNT; i++) {
    const offset = -Math.min(span, Math.round(i * step) + 1);
    if (!offsets.includes(offset)) offsets.push(offset);
  }
  return offsets;
}

function buildUploads(anchorDate, _seed, { highResolutionDays }) {
  return candidateOffsets(highResolutionDays).map((offsetDays, index) => {
    const dateStr = addDays(anchorDate, offsetDays);
    return {
      id: uploadId(dateStr, index),
      date: dateStr,
      uploaded_at: isoTimestamp(dateStr, UPLOAD_TIME_OF_DAY),
      asset_id: UPLOAD_ASSET_ID,
      caption: 'Synthetic keeper-submitted gallery photo.',
      demo: true,
      generation_source: 'demo_simulator'
    };
  });
}

function buildUploadObservation(upload) {
  return {
    type: 'observation',
    id: upload.id,
    image: `/photos/uploaded_${upload.uploaded_at.replace(/[:.]/g, '-')}.jpg`,
    image_time: upload.uploaded_at,
    caption: upload.caption,
    asset_id: upload.asset_id,
    demo: true,
    generation_source: upload.generation_source
  };
}

module.exports = { buildUploads, buildUploadObservation };
