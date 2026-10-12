'use strict';

// Capture placement only. Asset identifiers remain stable so committed original
// media and resident reference photos are never deleted or renamed with inference.
const CAPTURES = [
  ['godofredo-evening-sighting', -1, '19:42:00'],
  ['godofredo-pending-review', 0, '21:10:00'],
  ['arcadia-overview-day', -3, '13:05:00'],
  ['godofredo-feeding', -2, '19:15:00'],
  ['arcadia-overview-day', -4, '08:20:00'],
  ['arcadia-misting-recovery', -5, '07:05:00'],
  ['arcadia-overview-day', -6, '15:40:00'],
  ['arcadia-overview-night', -7, '14:05:00'],
  ['arcadia-condensation', -8, '07:30:00'],
  ['arcadia-foliage', -9, '11:00:00'],
  ['arcadia-cleanup-crew', -10, '22:15:00']
];

function canonicalBeats() {
  return CAPTURES.map(([assetId, offsetDays, timeOfDay]) => ({ assetId, offsetDays, timeOfDay, state: 'camera_frame' }));
}

function fillerTemplates() {
  return ['arcadia-overview-day', 'arcadia-overview-night', 'arcadia-foliage', 'arcadia-cleanup-crew']
    .map(assetId => ({ assetId, state: 'camera_frame' }));
}

module.exports = { canonicalBeats, fillerTemplates };
