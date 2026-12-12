'use strict';

const SECTION_META = Object.freeze([
  ['targets', 'Environmental targets'], ['schedules', 'Schedules'], ['residents', 'Residents'],
  ['profiles', 'Care profiles'], ['notes', 'Caretaker notes'], ['weights', 'Weight measurements'],
  ['lengths', 'Length measurements'], ['sensors', 'Sensor telemetry'], ['plants', 'Plants'],
  ['cleanup_crew', 'Cleanup crew'], ['substrate', 'Substrate']
]);
const ENCLOSURE_INSTRUCTIONS_NOTE = '> Enclosure-level keeper context; not attributed to a resident care profile.\n\n';

const TECHNICAL_FIELD = /(?:^|[_-])(api[_-]?(?:key|token)s?|auth(?:entication|orization)?|credentials?|directories?|files?|filenames?|filepaths?|images?|passwords?|paths?|photos?|private[_-]?keys?|roots?|secrets?|tokens?|uris?|urls?)(?:$|[_-])/i;

function sanitizeReportData(value, ancestors = new WeakSet()) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (value instanceof Map) {
    if (ancestors.has(value)) return undefined;
    ancestors.add(value);
    const result = {};
    for (const [key, entry] of value.entries()) {
      if (TECHNICAL_FIELD.test(String(key))) continue;
      const safe = sanitizeReportData(entry, ancestors);
      if (safe !== undefined) result[String(key)] = safe;
    }
    ancestors.delete(value);
    return Object.keys(result).length ? result : undefined;
  }
  if (value instanceof Set || Array.isArray(value)) {
    if (ancestors.has(value)) return [];
    ancestors.add(value);
    const result = [...value].map(entry => sanitizeReportData(entry, ancestors)).filter(entry => entry !== undefined);
    ancestors.delete(value);
    return result;
  }
  if (!value || typeof value !== 'object') return undefined;
  if (ancestors.has(value)) return undefined;
  ancestors.add(value);
  const result = {};
  for (const [key, entry] of Object.entries(value)) {
    if (TECHNICAL_FIELD.test(key)) continue;
    const safe = sanitizeReportData(entry, ancestors);
    if (safe !== undefined) result[key] = safe;
  }
  ancestors.delete(value);
  return Object.keys(result).length ? result : undefined;
}

function deduplicateResidentRoster(primary, residents) {
  const roster = [];
  const seenIds = new Set();
  for (const resident of [primary, ...(Array.isArray(residents) ? residents : [])]) {
    if (!resident || typeof resident !== 'object' || Array.isArray(resident)) continue;
    const id = typeof resident.id === 'string' && resident.id ? resident.id : null;
    if (id && seenIds.has(id)) continue;
    if (id) seenIds.add(id);
    roster.push(resident);
  }
  return roster;
}

function reportSection(key, selected, records, markdown, options = {}) {
  const safe = sanitizeReportData(records || []);
  const list = Array.isArray(safe) ? safe : safe === undefined ? [] : [safe];
  let state = 'included';
  let reason = null;
  if (!selected) { state = 'not_included'; reason = 'deselected'; }
  else if (options.notApplicable) { state = 'not_applicable'; reason = options.notApplicable; }
  else if (options.unavailable) { state = 'unavailable'; reason = options.reason || 'source_unavailable'; }
  else if (options.notMeasured) { state = 'not_measured'; reason = options.notMeasuredReason || 'not_configured'; }
  else if (options.partial) { state = 'partial'; reason = options.partialReason || 'partial_source'; }
  else if (!list.length) { state = 'empty'; reason = options.emptyReason || 'no_records'; }
  const [, label] = SECTION_META.find(([sectionKey]) => sectionKey === key);
  return { key, label, state, reason, records: selected ? list : [], markdown: selected ? markdown : '' };
}

function buildReportSections(input) {
  const {
    baseline, baselineUnavailable, terrarium, inclusions, emptyContext,
    collectors, telemetry, isReference, render
  } = input;
  const sourceUnavailable = baselineUnavailable === true;
  const data = emptyContext ? { ...baseline, resident: null, residents: [], care_sheet: null } : baseline;
  const normalized = data && (data.resident === null && (!Array.isArray(data.residents) || !data.residents.length))
    ? data : (data ? input.normalizeBaselineResidents(data) : null);
  const residentless = Boolean(normalized && normalized.resident === null && (!Array.isArray(normalized.residents) || !normalized.residents.length));
  const residentSectionsNotApplicable = isReference || emptyContext || residentless;
  const notApplicableReason = isReference ? 'reference_scope' : 'residentless';
  const enclosureInstructions = typeof normalized?.general_instructions === 'string' && normalized.general_instructions.length > 0
    ? normalized.general_instructions
    : null;
  const enclosureInstructionsOnly = residentSectionsNotApplicable && enclosureInstructions !== null;
  const notApplicableMarkdown = key => `## ${SECTION_META.find(([sectionKey]) => sectionKey === key)[1]}\n\n${isReference ? 'Not applicable to a reference zone; this is an ambient report.' : 'Not applicable because there is no resolved current resident context.'}\n\n`;
  const residentRecords = residentless ? [] : deduplicateResidentRoster(normalized?.resident, normalized?.residents);
  const profileRecords = [];
  if (normalized?.care_profiles) profileRecords.push(...(Array.isArray(normalized.care_profiles) ? normalized.care_profiles : [normalized.care_profiles]));
  if (normalized?.care_sheet) profileRecords.push({ care_sheet: normalized.care_sheet });
  if (normalized?.general_instructions) profileRecords.push({ general_instructions: normalized.general_instructions });
  if (normalized?.resident?.care_overrides) profileRecords.push({ care_overrides: normalized.resident.care_overrides });
  const profileSectionRecords = enclosureInstructionsOnly
    ? [{ general_instructions: enclosureInstructions }]
    : (residentSectionsNotApplicable ? [] : profileRecords);
  const profileRenderData = residentSectionsNotApplicable
    ? { ...data, resident: null, residents: [], care_sheet: null, care_profiles: [] }
    : data;
  const scheduleRecords = [];
  if (data?.schedules || data?.enclosure || (Array.isArray(data?.hardware) && data.hardware.length)) scheduleRecords.push({
    ...(data.enclosure ? { enclosure: data.enclosure } : {}),
    ...(data.schedules ? { schedules: data.schedules } : {}),
    ...(Array.isArray(data.hardware) && data.hardware.length ? { hardware: data.hardware } : {})
  });
  const eventsForRecords = input.changeEvents !== undefined
    ? input.changeEvents
    : data?.enclosure_change_log;
  if (Array.isArray(eventsForRecords) && eventsForRecords.length) {
    const scheduleEvents = eventsForRecords.filter(event => {
      if (!event || typeof event !== 'object') return false;
      const cat = String(event.category || '').toLowerCase();
      const path = String(event.field || event.path || '').toLowerCase();
      return cat === 'schedule' || cat === 'schedules' || cat === 'hardware' ||
        path.startsWith('schedules') || path.startsWith('enclosure') || path.startsWith('hardware');
    });
    if (scheduleEvents.length) {
      scheduleRecords.push({ change_events: scheduleEvents.map(event => ({
        timestamp: event.timestamp || null,
        category: event.category || null,
        action: event.action || null,
        summary: event.summary || null
      })) });
    }
  }
  const residentOnly = residentSectionsNotApplicable;
  const selected = inclusions;
  const historyStatus = telemetry?.details?.history?.status;
  const latestStatus = telemetry?.details?.latest?.status;
  const section = (key, enabled, records, markdown, options) => reportSection(key, enabled, records, markdown, options);
  return [
    section('targets', selected.includeTargets, data?.environment_targets ? [data.environment_targets] : [], selected.includeTargets ? render.targets(data) : '', { unavailable: sourceUnavailable }),
    section('schedules', selected.includeSchedules, scheduleRecords, selected.includeSchedules ? render.schedules(data) : '', { unavailable: sourceUnavailable }),
    section('residents', selected.includeResidents, residentOnly ? [] : residentRecords,
      selected.includeResidents ? (residentOnly ? notApplicableMarkdown('residents') : render.residents(data, terrarium)) : '',
      { unavailable: sourceUnavailable, notApplicable: residentOnly ? notApplicableReason : null }),
    section('profiles', selected.includeProfiles, profileSectionRecords,
      selected.includeProfiles
        ? (sourceUnavailable
          ? '## Care profiles\n\n*Care profiles and saved enclosure instructions could not be loaded.*\n\n'
          : enclosureInstructionsOnly
          ? `${ENCLOSURE_INSTRUCTIONS_NOTE}${render.profiles(profileRenderData, terrarium)}`
          : (residentOnly ? notApplicableMarkdown('profiles') : render.profiles(data, terrarium)))
        : '',
      { unavailable: sourceUnavailable, notApplicable: !sourceUnavailable && residentOnly && !enclosureInstructionsOnly ? notApplicableReason : null }),
    section('notes', selected.includeNotes, collectors.notes.records,
      selected.includeNotes ? (collectors.notes.markdown || '') : '',
      { unavailable: collectors.notes.unavailable, reason: collectors.notes.reason }),
    section('weights', selected.includeWeights, residentOnly ? [] : collectors.weights.records,
      residentOnly ? notApplicableMarkdown('weights') : (collectors.weights.markdown || ''),
      { unavailable: collectors.weights.unavailable, reason: collectors.weights.reason, notApplicable: residentOnly ? notApplicableReason : null }),
    section('lengths', selected.includeLengths, residentOnly ? [] : collectors.lengths.records,
      residentOnly ? notApplicableMarkdown('lengths') : (collectors.lengths.markdown || ''),
      { unavailable: collectors.lengths.unavailable, reason: collectors.lengths.reason, notApplicable: residentOnly ? notApplicableReason : null }),
    section('sensors', selected.includeSensors, telemetry?.details?.descriptors || [], telemetry?.markdown || '', {
      notMeasured: historyStatus === 'not_applicable' && latestStatus === 'not_applicable',
      unavailable: historyStatus === 'unavailable' && ['unavailable', 'not_applicable'].includes(latestStatus),
      partial: ['partial', 'unavailable', 'not_applicable'].includes(historyStatus) || latestStatus === 'unavailable',
      partialReason: 'source_partial'
    }),
    section('plants', selected.includePlants, data?.plants ? [data.plants] : [], selected.includePlants ? render.plants(data, terrarium) : '', { unavailable: sourceUnavailable }),
    section('cleanup_crew', selected.includeCleanupCrew, data?.cleanup_crew ? [data.cleanup_crew] : [], selected.includeCleanupCrew ? render.cleanupCrew(data, terrarium) : '', { unavailable: sourceUnavailable }),
    section('substrate', selected.includeSubstrate, data?.soil ? [data.soil] : [], selected.includeSubstrate ? render.substrate(data) : '', { unavailable: sourceUnavailable })
  ];
}

function sanitizeTelemetry(telemetry) {
  return sanitizeReportData(telemetry) || {};
}

module.exports = {
  SECTION_META,
  ENCLOSURE_INSTRUCTIONS_NOTE,
  sanitizeReportData,
  deduplicateResidentRoster,
  reportSection,
  buildReportSections,
  sanitizeTelemetry
};
