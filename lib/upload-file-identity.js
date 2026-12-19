'use strict';

// A pathname alone does not identify a file across asynchronous upload work.
function sameUploadFile(fs, file, identity) {
  const current = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  return current && current.dev === identity.dev && current.ino === identity.ino && current.birthtimeNs === identity.birthtimeNs;
}

module.exports = { sameUploadFile };
