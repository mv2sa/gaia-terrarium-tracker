'use strict';

const MAX_ACTIVE_RESIDENTS = 5;
const RESIDENT_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;
const RESIDENT_PHOTO_SLOTS = new Set(['profile', 'head', 'body', 'side']);
const RESIDENT_PHOTO_QUALITY = new Set(['excellent', 'usable', 'needs_replacement']);
const CAMERA_LOCATION_VALUES = new Set(['unknown', 'outside_glass', 'inside_enclosure', 'room_view']);
const CAMERA_LOCATION_LABELS = Object.freeze({
  unknown: 'Not specified',
  outside_glass: 'Outside enclosure, viewing through glass/acrylic',
  inside_enclosure: 'Inside enclosure',
  room_view: 'Room/stand view, not through enclosure glass'
});

module.exports = {
  MAX_ACTIVE_RESIDENTS,
  RESIDENT_ID_PATTERN,
  RESIDENT_PHOTO_SLOTS,
  RESIDENT_PHOTO_QUALITY,
  CAMERA_LOCATION_VALUES,
  CAMERA_LOCATION_LABELS
};
