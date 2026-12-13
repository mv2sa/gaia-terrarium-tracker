'use strict';

const { SOIL_FIELDS, CREW_FIELDS, PLANT_FIELDS } = require('./inventory-markdown');
const { CAMERA_LOCATION_VALUES } = require('./resident-baseline-constants');
const {
  HARDWARE_TYPE_LIST, HARDWARE_MODES, CURATED_ICON_CATALOG,
  TRIGGER_METRICS, TRIGGER_DIRECTIONS, TRIGGER_PRECEDENCES
} = require('./hardware-cards');

// A report projection, not a baseline migration or a permissive baseline validator.
// Unknown saved keys remain untouched on disk and are not public change evidence.
const text = { kind: 'text' };
const number = { kind: 'number' };
const boolean = { kind: 'boolean' };
const clock = { kind: 'clock' };
const date = { kind: 'date' };
const percent = { kind: 'number', min: 0, max: 100 };
const count = { kind: 'number', min: 0, integer: true };
const enumeration = values => ({ kind: 'enum', values });
const object = fields => ({ kind: 'object', fields });
const collection = item => ({ kind: 'collection', item });
const union = (...choices) => ({ kind: 'union', choices });

const dimensions = union(text, object({ width: number, height: number, depth: number,
  unit: enumeration(['cm', 'mm', 'm', 'in', 'inch', 'inches']) }));
const inventoryItem = union(text, object({ name: text, species: text, placement: text, role: text, count }));
const timer = object({ id: text, label: text, start_time: clock, end_time: clock, time: text,
  duration: text, duration_minutes: { kind: 'number', min: 0 }, timing_mode: enumeration(['wall_clock_end', 'duration', 'instant']),
  action: enumeration(['ON', 'OFF', 'on', 'off', 'run']), desc: text, max_intensity_pct: percent,
  chart_visible: boolean, weekdays: collection(union(text, { kind: 'number', min: 0, max: 6, integer: true })),
  days: collection(union(text, { kind: 'number', min: 0, max: 6, integer: true })) });
const timers = collection(timer);
const hardwareTimer = object({ id: text, label: text, start_time: clock, end_time: clock, chart_visible: boolean });
const hardwareTrigger = object({
  id: text, sensor_label: text, metric: enumeration(TRIGGER_METRICS), direction: enumeration(TRIGGER_DIRECTIONS),
  threshold: number, release_deadband: { kind: 'number', min: 0 },
  max_duration_sec: { kind: 'number', min: 1, max: 1800, integer: true },
  cooldown_sec: { kind: 'number', min: 60, max: 86400, integer: true },
  max_runs_per_24h: { kind: 'number', min: 1, max: 48, integer: true },
  max_stale_sec: { kind: 'number', min: 60, max: 3600, integer: true }
});
const hardwareCard = object({
  id: text, type: enumeration(HARDWARE_TYPE_LIST), name: text, icon: enumeration(CURATED_ICON_CATALOG),
  description: text, mode: enumeration(HARDWARE_MODES), photoperiod_primary: boolean,
  uvb_last_changed_date: date, trigger_precedence: enumeration(TRIGGER_PRECEDENCES),
  timers: collection(hardwareTimer), triggers: collection(hardwareTrigger)
});
const publicFields = object({
  enclosure: object({ dimensions, door: text, camera: text,
    camera_location: enumeration([...CAMERA_LOCATION_VALUES, 'front_center']), lights: text, heating: text }),
  hardware: collection(hardwareCard),
  baskingProbes: collection(object({ terrarium: text, label: text })),
  soil: object(Object.fromEntries(SOIL_FIELDS.map(([key]) => [key,
    union(text, object({ description: text, depth: union(text, number), composition: text }))]))),
  schedules: object({ main_lights: timers, fogger: timers, mist_king: timers,
    uvb_lights: object({ bulb: text, last_changed_date: date, timer: timers }),
    ventilation: object({ fans: text, airflow: text, timer: timers }) }),
  plants: object(Object.fromEntries(PLANT_FIELDS.map(([key]) => [key, collection(inventoryItem)]))),
  cleanup_crew: object(Object.fromEntries(CREW_FIELDS.map(([key]) => [key, collection(inventoryItem)])))
});

function schemaChild(schema, key) {
  if (schema.kind === 'union') {
    const choices = schema.choices.map(choice => schemaChild(choice, key)).filter(Boolean);
    return choices.length ? union(...choices) : null;
  }
  if (schema.kind === 'collection') {
    return /^\[\d+\]$/.test(key) ? schema.item : null;
  }
  return schema.kind === 'object' && Object.hasOwn(schema.fields, key) ? schema.fields[key] : null;
}

function publicChangeField(path) {
  if (typeof path !== 'string' || !/^[A-Za-z_]\w*(?:\[\d+\])?(?:\.[A-Za-z_]\w*(?:\[\d+\])?)*$/.test(path)) return null;
  let schema = publicFields;
  for (const key of path.match(/[A-Za-z_]\w*|\[\d+\]/g)) {
    schema = schemaChild(schema, key);
    if (!schema) return null;
  }
  return schema;
}

function publicText(value) {
  if (typeof value !== 'string') return false;
  // Hardware/inventory labels and timer descriptions are not connection strings,
  // filesystem locators, or credential fields. Never echo their historical secrets.
  return !/[A-Za-z][A-Za-z\d+.-]*:\/\/|\bfile:[^\s]|\bbearer\s+\S+|\b[^\s:@/]+:[^\s@]+@|\b(?:password|passwd|authorization|api[_-]?(?:key|token)|secret|token)\s*[:=]/i.test(value)
    && !/(?:^|[\s()"'=:;,\[\]{}])(?:~[/\\]|[A-Za-z]:[/\\]|\\\\|\/[^\s"'<>]+)/.test(value)
    && !/\b[\w.-]+(?:[/\\][\w.-]+)*\.(?:jpe?g|png|webp|env|jsonl?|sqlite|db|pem|key)\b/i.test(value);
}

function publicChangeValue(schema, value, ancestors = new Set()) {
  if (!schema) return false;
  if (value === null) return true;
  if (schema.kind === 'text') return publicText(value);
  if (schema.kind === 'clock') return typeof value === 'string' && (value === '' || /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value));
  if (schema.kind === 'date') return typeof value === 'string' && (value === '' || /^\d{4}-\d{2}-\d{2}$/.test(value)
    && Number.isFinite(Date.parse(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value);
  if (schema.kind === 'number') return typeof value === 'number' && Number.isFinite(value)
    && (schema.min === undefined || value >= schema.min) && (schema.max === undefined || value <= schema.max)
    && (!schema.integer || Number.isInteger(value));
  if (schema.kind === 'boolean') return typeof value === 'boolean';
  if (schema.kind === 'enum') return schema.values.includes(value);
  if (schema.kind === 'union') return schema.choices.some(choice => publicChangeValue(choice, value, ancestors));
  if (schema.kind === 'collection' && !Array.isArray(value)) return publicChangeValue(schema.item, value, ancestors);
  if (!value || typeof value !== 'object') return false;
  if (ancestors.has(value)) return false;
  ancestors.add(value);
  let valid;
  if (schema.kind === 'collection') {
    // Array additions/removals are recorded by the writer as one item at the
    // collection path; changes to a whole collection may contain its full array.
    valid = value.every(item => publicChangeValue(schema.item, item, ancestors));
  } else {
    valid = !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype
      && Object.entries(value).every(([key, entry]) => Object.hasOwn(schema.fields, key)
        && publicChangeValue(schema.fields[key], entry, ancestors));
  }
  ancestors.delete(value);
  return valid;
}

module.exports = { publicChangeField, publicChangeValue };
