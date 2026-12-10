'use strict';

// The Arcadia "scenario bible" (docs/projects/project-arcadia.md → "Scenario bible") as data:
// one reviewed source of truth for Godofredo, the Arcadia enclosure, plants, cleanup crew, and
// schedules. `scenario-baseline.js` rebases the relative date offsets below onto the requested
// anchor date; nothing here is a second prose copy that can drift from the generator output.
//
// All content is fictional/synthetic (see docs/projects/project-arcadia.md → "Confirmed product
// decisions": real species, fictional individual). Species-level husbandry claims are grounded in
// `content-species-facts.js`, not restated here as bare assertions.

const arcadiaContract = require('../arcadia-contract.json');

const RESIDENT_PROFILE = {
  id: arcadiaContract.identity.resident_id,
  name: arcadiaContract.identity.resident_name,
  species: arcadiaContract.identity.species_scientific_name,
  common_name: arcadiaContract.identity.species_common_name,
  gender: 'female',
  gender_confirmed: true,
  origin: 'Captive-bred (fictional lineage; no real breeder or real-animal record implied)',
  // Relative to the anchor date; rebased to an ISO date by scenario-baseline.js.
  dob_offset_days: -365 * 4,
  dob_confirmed: true,
  diet: ['Gut-loaded dubia roach nymphs', 'Calcium-dusted banded crickets', 'Occasional silkworms or small snails'],
  photo: 'residents/godofredo/profile.jpg',
  reference_photos: {
    head: 'residents/godofredo/head.jpg',
    side: 'residents/godofredo/side.jpg'
  },
  care_profile_id: 'godofredo-abronia-graminea',
  care_overrides: {
    diet: [],
    health_notes: 'No welfare concerns on record; routine keeper monitoring only.',
    temperament_notes: 'Generally calm and observant; alert to sudden motion near the front glass.',
    handling_notes: 'Handling kept brief and infrequent to limit stress, consistent with general species guidance.'
  },
  active: true
};

const ARCHIVED_RESIDENT_PROFILE = {
  id: 'aurora',
  name: 'Aurora',
  species: arcadiaContract.identity.species_scientific_name,
  common_name: arcadiaContract.identity.species_common_name,
  gender: 'female',
  gender_confirmed: true,
  origin: 'Captive-bred (fictional lineage; no real breeder or real-animal record implied)',
  dob_offset_days: -365 * 6,
  dob_confirmed: true,
  diet: ['Gut-loaded dubia roach nymphs', 'Calcium-dusted banded crickets'],
  care_profile_id: 'godofredo-abronia-graminea',
  care_overrides: {
    diet: [],
    health_notes: 'Historical reference only; routine keeper monitoring logged during prior residency.',
    temperament_notes: 'Calm during routine daytime checks.',
    handling_notes: 'Routine minimal handling during enclosure maintenance.'
  },
  active: false,
  archive_reason: 'rehomed'
};

const CARE_PROFILE = {
  id: 'godofredo-abronia-graminea',
  species: arcadiaContract.identity.species_scientific_name,
  common_name: arcadiaContract.identity.species_common_name,
  care_sheet: 'Keeper-reviewed synthetic cloud-forest care sheet for Arcadia. Godofredo is fictional; ' +
    'husbandry targets below follow general Abronia graminea montane reference literature (see the ' +
    'Arcadia source ledger) and are hedged accordingly rather than presented as measured clinical fact.',
  source: 'keeper',
  environment_targets: {
    temperature_day: { min_c: 18, max_c: 23 },
    temperature_night: { min_c: 12, max_c: 16 },
    temperature_basking: { min_c: 24, max_c: 26 },
    humidity_day: { min_pct: 60, max_pct: 80 },
    humidity_night: { min_pct: 75, max_pct: 90 },
    humidity: { min_pct: 60, max_pct: 90 },
    source: 'keeper_reviewed_species_reference'
  },
  notes: [
    'Reviewed against general species care-sheet literature; see source_ledger for citations.',
    'No sustained readings above the thermal-sensitivity reference threshold have been logged.'
  ]
};

const ENCLOSURE = {
  dimensions: '45cm x 45cm x 90cm (18in x 18in x 36in), bioactive vivarium',
  door: 'Front-opening glass doors',
  camera: 'Fixed wide-angle enclosure camera, mid-height, opposite the primary cork branch',
  camera_location: 'front_center'
};

const SOIL = {
  leaf_litter: 'Live oak and magnolia leaf litter over the bioactive substrate',
  deep_soil: 'ABG-style bioactive mix (coco fiber, sphagnum, orchid bark, charcoal)',
  drainage: 'False-bottom drainage layer with mesh barrier beneath the substrate'
};

const PLANTS = {
  background: [{ name: 'Pothos (Epipremnum aureum)', placement: 'rear cork panel' }],
  cork_mounted: [{ name: "Neoregelia bromeliad", placement: 'mid-level cork fork' }],
  ground: [{ name: 'Creeping fig (Ficus pumila)', placement: 'foreground substrate' }]
};

const CLEANUP_CREW = {
  springtails: [{ species: 'Temperate springtails', role: 'surface mold/detritus control' }],
  isopods: [{ species: 'Porcellio scaber (common isopod)', role: 'leaf litter breakdown' }],
  other: []
};

// Schedules use relative HH:mm times only (no dates to rebase); `label` documents the day/night
// rhythm content pillar (docs/projects/project-arcadia.md → "Environmental rhythm").
const SCHEDULES = {
  main_lights: [{ label: 'Arcadia day cycle', start_time: '08:00', end_time: '20:00', action: 'ON' }],
  uvb_lights: {
    bulb: 'Low-output T5 HO UVB, 5%',
    // Rebased to an ISO date by scenario-baseline.js.
    last_changed_offset_days: -120,
    timer: [{ label: 'Arcadia UVB cycle', start_time: '08:30', end_time: '19:30', action: 'ON' }]
  },
  fogger: [{ label: 'Arcadia dawn fog', start_time: '06:45', end_time: '06:53', action: 'ON' }],
  mist_king: [
    { label: 'Arcadia morning mist', start_time: '07:00', end_time: '07:03', action: 'ON' },
    { label: 'Arcadia evening mist', start_time: '19:00', end_time: '19:03', action: 'ON' }
  ],
  ventilation: {
    fans: 'Single low-speed exhaust fan, upper rear panel',
    airflow: 'Passive front vents plus scheduled exhaust',
    timer: [{ label: 'Arcadia afternoon ventilation', start_time: '14:00', end_time: '14:20', action: 'ON' }]
  }
};

const ENVIRONMENT_TARGETS = {
  temperature_day: { min_c: 18, max_c: 23 },
  temperature_night: { min_c: 12, max_c: 16 },
  temperature_basking: { min_c: 24, max_c: 26 },
  humidity_day: { min_pct: 60, max_pct: 80 },
  humidity_night: { min_pct: 75, max_pct: 90 },
  humidity: { min_pct: 60, max_pct: 90 },
  source: 'keeper_reviewed_species_reference'
};

module.exports = {
  RESIDENT_PROFILE,
  ARCHIVED_RESIDENT_PROFILE,
  CARE_PROFILE,
  ENCLOSURE,
  SOIL,
  PLANTS,
  CLEANUP_CREW,
  SCHEDULES,
  ENVIRONMENT_TARGETS
};
