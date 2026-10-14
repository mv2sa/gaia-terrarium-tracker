'use strict';

const { publicChangeField, publicChangeValue } = require('../lib/report-change-fields');

const accepts = (path, value) => publicChangeValue(publicChangeField(path), value);

test.each([
  ['enclosure.dimensions', '45cm x 45cm x 90cm'],
  ['enclosure.dimensions', { width: 45, height: 90, depth: 45, unit: 'cm' }],
  ['enclosure.camera', 'Fixed wide-angle camera'],
  ['enclosure.camera_location', 'outside_glass'],
  ['enclosure', { dimensions: '45cm cube', camera: 'Fixed camera', camera_location: 'unknown' }],
  ['soil', { leaf_litter: 'Oak', deep_soil: 'Bioactive substrate', drainage: 'Mesh' }],
  ['soil.deep_soil', { depth: 15, composition: 'ABG substrate' }],
  ['soil.leaf_litter.description', 'Magnolia leaves'],
  ['plants.ground', ['Fern', 'Moss']],
  ['plants.ground', { name: 'Fern', species: 'Example fern', placement: 'Back corner', count: 2 }],
  ['plants.ground[0].placement', 'Back corner'],
  ['cleanup_crew.isopods', { species: 'Example isopod', role: 'Detritivore', count: 20 }],
  ['cleanup_crew.springtails', 'Example springtails'],
  ['schedules.main_lights', [{ id: 'day', label: 'Day cycle', start_time: '08:00', end_time: '20:00', action: 'ON',
    max_intensity_pct: 75, chart_visible: true }]],
  ['schedules.main_lights', { start_time: '08:00', end_time: '20:00', action: 'ON' }],
  ['schedules.main_lights[0].start_time', '08:00'],
  ['schedules.fogger[0].duration_minutes', 2],
  ['schedules.fogger', { time: '06:00', duration: '2 min', timing_mode: 'duration', desc: 'Dawn cycle', action: 'run' }],
  ['schedules.ventilation', { fans: 'One low-speed fan', airflow: 'Passive vents', timer: [] }],
  ['schedules.uvb_lights.last_changed_date', '2024-02-29'],
  ['schedules.uvb_lights.last_changed_date', ''],
  ['schedules.main_lights[0].start_time', ''],
  ['schedules.main_lights[0].weekdays', [1, 3, 5]],
  ['schedules.main_lights[0].days', ['Mon', 'Wed']],
  ['enclosure.door', ''],
  ['enclosure.camera', null]
])('accepts a documented public field/value without transformation: %s', (path, value) => {
  const before = JSON.stringify(value);
  expect(accepts(path, value)).toBe(true);
  expect(JSON.stringify(value)).toBe(before);
});

test.each([
  ['enclosure.camera', 'rtsp://synthetic:credential@camera.example.test/stream'],
  ['enclosure.camera', 'synthetic:credential@camera.example.test'],
  ['enclosure.camera', '/home/SYNTH/private.jpg'],
  ['enclosure.camera', 'Camera at /local/private.jpg'],
  ['enclosure.camera', 'C:\\private\\camera.jpg'],
  ['enclosure.camera', '\\\\private-server\\camera'],
  ['enclosure.camera', '~/private/camera.jpg'],
  ['enclosure.camera', 'captures/private.json'],
  ['enclosure.camera', 'password=SYNTH_CREDENTIAL'],
  ['enclosure.camera', 'file:/home/SYNTH/private-photo'],
  ['enclosure.camera', 'Camera:/home/SYNTH/private-photo'],
  ['enclosure.camera', 'Bearer SYNTH_ACCESS_TOKEN'],
  ['enclosure', { camera: 'file:/home/SYNTH/private-photo' }],
  ['enclosure.camera', { label: 'Camera', token: 'SYNTH_CREDENTIAL' }],
  ['enclosure', { camera: 'Fixed camera', resident_notes: 'SYNTH_PRIVATE_CARE' }],
  ['enclosure.resident_notes', 'SYNTH_PRIVATE_CARE'],
  ['enclosure.care_sheet', 'SYNTH_PRIVATE_CARE'],
  ['enclosure.environment_targets.temperature_day.min_c', 20],
  ['plants.ground', { name: 'Fern', care_sheet: 'SYNTH_PRIVATE_CARE' }],
  ['plants.ground[0].care_sheet', 'SYNTH_PRIVATE_CARE'],
  ['plants.future', ['Fern']],
  ['cleanup_crew.isopods', { species: 'Example isopod', count: -1 }],
  ['cleanup_crew.isopods', { species: 'Example isopod', count: 1.5 }],
  ['schedules.main_lights', { start_time: '25:00' }],
  ['schedules.main_lights', { chart_visible: 'true' }],
  ['schedules.main_lights', { action: 'unrecognized' }],
  ['schedules.main_lights', { max_intensity_pct: 101 }],
  ['schedules.main_lights', { duration_minutes: -1 }],
  ['schedules.main_lights', { weekdays: [7] }],
  ['schedules.uvb_lights.last_changed_date', '2026-02-30'],
  ['schedules.uvb_lights.last_changed_date', 'not-a-date'],
  ['enclosure.camera_location', 'unknown-private-location'],
  ['enclosure.dimensions', { width: Infinity }],
  ['enclosure.dimensions', []],
  ['enclosure', 42],
  ['enclosure', undefined],
  ['schedules.main_lights[0].unrecognized', 'value'],
  ['schedules.main_lights.start_time', '08:00'],
  ['enclosure.dimensions[0]', 20],
  ['enclosure./home/private', 'value'],
  ['not_a_root', 'value'],
  ['', 'value'],
  [null, 'value']
])('rejects private, unknown, or incorrectly typed change evidence: %s', (path, value) => {
  expect(accepts(path, value)).toBe(false);
});

test('cyclic, exotic, and missing values fail closed without modifying their source', () => {
  const cyclic = { name: 'Fern' };
  cyclic.placement = cyclic;
  expect(accepts('plants.ground', cyclic)).toBe(false);
  expect(cyclic.placement).toBe(cyclic);
  const cyclicEnclosure = {};
  cyclicEnclosure.dimensions = cyclicEnclosure;
  expect(accepts('enclosure', cyclicEnclosure)).toBe(false);
  expect(cyclicEnclosure.dimensions).toBe(cyclicEnclosure);
  expect(accepts('enclosure', new Map([['camera', 'Fixed camera']]))).toBe(false);
  expect(accepts('enclosure.camera', undefined)).toBe(false);
  const cycleCollection = [];
  cycleCollection.push(cycleCollection);
  expect(accepts('plants.ground', cycleCollection)).toBe(false);
  const withCycle = publicChangeField('schedules.main_lights');
  expect(publicChangeValue(withCycle, { chart_visible: true }, new Set())).toBe(true);
});
