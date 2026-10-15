'use strict';

// Fixed weight pins wrapper reusing existing family-neutral physical primitives.
// These helpers do not carry workflow authority; callers supply refusal/latching.

const pins = require('./pilot-length-preference-fs-pins');

module.exports = {
  createWeightPreferenceFsPins: pins.createLengthPreferenceFsPins,
  assertIdentityString: pins.assertIdentityString,
  expectFile: pins.expectFile,
  isRegular: pins.isRegular,
  isRealDirectory: pins.isRealDirectory,
  normalizeSourceStat: pins.normalizeSourceStat,
  sameId: pins.sameId,
  toId: pins.toId,
  PRIVATE_FILE_MODE: pins.PRIVATE_FILE_MODE,
  PRIVATE_DIR_MODE: pins.PRIVATE_DIR_MODE,
  PAIR_NLINK: pins.PAIR_NLINK,
  SINGLE_NLINK: pins.SINGLE_NLINK
};
