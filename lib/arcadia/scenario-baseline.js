'use strict';

// Manual baseline fixture; no target reconciliation or generated care advice.

const {
  RESIDENT_PROFILE,
  ARCHIVED_RESIDENT_PROFILE,
  CARE_PROFILE,
  ENCLOSURE,
  SOIL,
  PLANTS,
  CLEANUP_CREW,
  SCHEDULES,
  ENVIRONMENT_TARGETS
} = require('./content-baseline');
const { addDays } = require('./scenario-clock');

function rebaseResident(anchorDate, profile = RESIDENT_PROFILE) {
  const resident = { ...profile, dob: addDays(anchorDate, profile.dob_offset_days) };
  delete resident.dob_offset_days;
  return resident;
}

function rebaseSchedules(anchorDate) {
  const source = SCHEDULES;
  return {
    ...source,
    uvb_lights: {
      bulb: source.uvb_lights.bulb,
      last_changed_date: addDays(anchorDate, source.uvb_lights.last_changed_offset_days),
      timer: source.uvb_lights.timer
    }
  };
}

function rebasePeriods(anchorDate) {
  return [
    {
      resident_id: RESIDENT_PROFILE.id,
      start_date: addDays(anchorDate, -365),
      end_date: null,
      primary: true
    },
    {
      resident_id: ARCHIVED_RESIDENT_PROFILE.id,
      start_date: addDays(anchorDate, -365),
      end_date: addDays(anchorDate, -2)
    }
  ];
}

function buildBaseline(anchorDate) {
  const resident = rebaseResident(anchorDate, RESIDENT_PROFILE);
  const archivedResident = rebaseResident(anchorDate, ARCHIVED_RESIDENT_PROFILE);
  const careProfile = CARE_PROFILE;
  return {
    resident,
    residents: [resident, archivedResident],
    primary_resident_id: resident.id,
    periods: rebasePeriods(anchorDate),
    care_profiles: [careProfile],
    care_sheet: careProfile.care_sheet,
    enclosure: ENCLOSURE,
    soil: SOIL,
    plants: PLANTS,
    cleanup_crew: CLEANUP_CREW,
    schedules: rebaseSchedules(anchorDate),
    environment_targets: ENVIRONMENT_TARGETS,
    demo: true
  };
}

module.exports = { buildBaseline, rebaseResident, rebasePeriods };
