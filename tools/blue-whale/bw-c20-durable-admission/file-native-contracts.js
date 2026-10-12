'use strict';

const { AUTHORITY_FORMAT, AUTHORITY_VERSION } = require('../../../lib/keeper-continuity-schema');

// The native reservation document uses the authority namespace plus this suffix.
// Derive it from the canonical schema rather than introducing another wire identity.
const RESERVATIONS_FORMAT = `${AUTHORITY_FORMAT}-reservations`;
const RESERVATIONS_VERSION = 1;

module.exports = { AUTHORITY_FORMAT, AUTHORITY_VERSION, RESERVATIONS_FORMAT, RESERVATIONS_VERSION };
