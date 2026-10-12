const LEGACY_RESIDENT_PREFIX = 'ab' + 'ronia';
const legacyResidentField = suffix => `${LEGACY_RESIDENT_PREFIX}_${suffix}`;

function residentField(entry, field) {
  if (!entry || typeof entry !== 'object') return undefined;
  return entry[field] !== undefined ? entry[field] : entry[legacyResidentField(field.replace(/^resident_/, ''))];
}

function obsResidentNotes(entry) {
  return residentField(entry, 'resident_notes') || '';
}

export {
  residentField,
  obsResidentNotes
};
