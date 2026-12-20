import { validDate, installationDate } from '../weights/values.js';

export { installationDate };
export const noteCharacters = value => [...value].length;
const linkedNoteLimit = 16000;
export const noteLimit = item => item?.source ? linkedNoteLimit : 4000;
function baseResidentLabel(resident, knownRoster = false) {
  const name = typeof resident?.name === 'string' ? resident.name.trim() : '';
  if (name) return name;
  const species = typeof resident?.species === 'string' ? resident.species.trim() : '';
  if (species) return species;
  if (resident?.id && (knownRoster || typeof resident.name === 'string')) return `Unnamed resident (${resident.id})`;
  return null;
}

export function hasResidentMetadata(resident) {
  return Boolean(resident?.id && baseResidentLabel(resident) !== null);
}

export function residentLabel(resident, roster = null) {
  const known = Array.isArray(roster);
  const label = baseResidentLabel(resident, known);
  if (label === null) return 'Unknown resident';
  if (!known || !resident?.id) return label;
  const needle = label.toLowerCase();
  const duplicate = roster.some(row => row && row.id !== resident.id && baseResidentLabel(row, true)?.toLowerCase() === needle);
  return duplicate ? `${label} (${resident.id})` : label;
}

export function residentNoteName(resident, roster = null) {
  const label = residentLabel(resident, roster);
  if (baseResidentLabel(resident, Array.isArray(roster)) === null) return label;
  return `${label}${resident?.archived || resident?.active === false ? ' (archived)' : ''}`;
}
const uuid = value => typeof value === 'string' && /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/.test(value);

export function currentNoteFilter(text, date) {
  const query = text.trim();
  if (!query && !date) return null;
  if (query.length > linkedNoteLimit * 2) return () => false;
  const matcher = query ? new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'iu') : null;
  return item => (!date || item.date === date) && (!matcher || matcher.test(item.note));
}

export function noteTextError(value, limit = 4000) {
  if (!value.trim()) return 'Enter a note before saving.';
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)) return 'Use plain text without control characters.';
  return noteCharacters(value) > limit ? `Use no more than ${limit} characters.` : '';
}

export function noteDateError(value, timezone) {
  if (!validDate(value)) return 'Enter a valid note date.';
  return value > installationDate(new Date(), timezone) ? 'Note date cannot be in the future.' : '';
}

export function validNoteItem(item) {
  return !!item && uuid(item.note_id) && uuid(item.revision_id) && validDate(item.date) && typeof item.note === 'string'
    && (item.source === null || (item.source?.type === 'caretaker_note' && validDate(item.source.date)))
    && typeof item.created_at === 'string' && typeof item.updated_at === 'string' && typeof item.actor?.label === 'string'
    && Array.isArray(item.revisions) && item.revisions.length > 0 && item.revisions.every(row => uuid(row.revision_id)
      && typeof row.note === 'string' && typeof row.entered_at === 'string' && typeof row.actor?.label === 'string');
}

export function validNoteHistory(data, scope) {
  if (typeof data?.context_epoch !== 'string' || !/^[a-f0-9]{64}$/.test(data.context_epoch)) return false;
  const matches = scope.date
    ? data.date === scope.date
      && data.items?.every(item => !!item && item.date === scope.date && typeof item.resident_id === 'string')
      && data.unavailable?.every(item => !!item && item.date === scope.date && (item.resident_id === null || typeof item.resident_id === 'string'))
    : data.resident_id === scope.resident;
  return data.terrarium_id === scope.terrarium && matches && (!scope.date || validGeneralNote(data.general_note))
    && typeof data.installation_timezone === 'string' && Array.isArray(data.items) && data.items.every(validNoteItem)
    && Array.isArray(data.unavailable) && data.unavailable.every(item => uuid(item?.note_id))
    && Number.isSafeInteger(data.skipped_lines) && data.skipped_lines >= 0;
}

function validGeneralNote(note) {
  // Older date-view fixtures omit this optional field; never invent a source for them.
  return note == null || ((note.timestamp === null || typeof note.timestamp === 'string') && typeof note.note === 'string'
    && /^[a-f\d]{64}$/.test(note.line_sha256) && Array.isArray(note.linked_resident_ids)
    && note.linked_resident_ids.every(id => typeof id === 'string'));
}
