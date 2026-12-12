// Pure domain helpers for Dynamic Environmental Hardware Cards (Project Switchboard).
// Zero DOM, zero appState, zero feature imports.

export const MAX_HARDWARE_CARDS = 20;
export const MAX_CARD_TIMERS = 10;
export const MAX_CARD_TRIGGERS = 4;
export const MAX_CARD_NAME_LENGTH = 80;
export const MAX_CARD_DESCRIPTION_LENGTH = 1000;
export const MAX_TIMER_LABEL_LENGTH = 80;
export const MAX_SENSOR_LABEL_LENGTH = 80;

export const HARDWARE_ID_RE = /^hw_[a-f0-9-]{8,64}$/;
export const TIMER_ID_RE = /^t_[a-f0-9-]{8,64}$/;
export const TRIGGER_ID_RE = /^tr_[a-f0-9-]{8,64}$/;
export const CLOCK_HHMM_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
export const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

export const HARDWARE_DESCRIPTION_HELPER = 'Note non-controllable details here — e.g. brand/model, wattage or manual dimmer/speed setting, specs, mounting location, and purpose.';
export const HEAT_SAFETY_NOTICE = 'External thermostat required: Gaia only controls daily on/off timer windows and never dims or software-triggers heat sources. Keep basking/heat loads behind a dedicated external thermostat.';

export const HARDWARE_MODE_LABELS = Object.freeze({
  always_on: 'Always On',
  timer: 'Timer',
  trigger: 'Sensor Trigger',
  timer_and_trigger: 'Timer + Sensor Trigger'
});

export const TRIGGER_PRECEDENCE_LABELS = Object.freeze({
  window_gated: 'Only trigger inside timer windows',
  timer_plus_override: 'Follow timers + bounded trigger override outside windows'
});

export const HARDWARE_TYPES = Object.freeze({
  light: Object.freeze({
    type: 'light',
    label: 'Light',
    defaultIcon: 'lightbulb',
    colorRole: 'lights',
    baseModes: Object.freeze(['timer']),
    triggerCapable: false,
    supportsPhotoperiod: true,
    supportsUvbDate: false,
    requiresThermostatWarning: false,
    maxTriggerDurationSec: null,
    ruleSummary: 'Timer only · optional primary photoperiod · no dimmer %',
    descriptionPlaceholder: 'e.g. Arcadia Jungle Dawn 22W LED bar, full output (external dimmer at 80%), front-left canopy, plant growth & photoperiod.'
  }),
  uvb: Object.freeze({
    type: 'uvb',
    label: 'UVB light',
    defaultIcon: 'sun',
    colorRole: 'uvb',
    baseModes: Object.freeze(['timer']),
    triggerCapable: false,
    supportsPhotoperiod: false,
    supportsUvbDate: true,
    requiresThermostatWarning: false,
    maxTriggerDurationSec: null,
    ruleSummary: 'Timer only · tracks last bulb change date · no dimmer %',
    descriptionPlaceholder: 'e.g. Arcadia ShadeDweller ProT5 7% UVB, 30 cm above basking perch, mesh-top mounted, replace every 12 months.'
  }),
  fan: Object.freeze({
    type: 'fan',
    label: 'Ventilation / Fan',
    defaultIcon: 'fan',
    colorRole: 'fan',
    baseModes: Object.freeze(['always_on', 'timer']),
    triggerCapable: true,
    supportsPhotoperiod: false,
    supportsUvbDate: false,
    requiresThermostatWarning: false,
    maxTriggerDurationSec: 1800,
    ruleSummary: 'Always On or Timer · permanent On/Off with Smart Plug Sync',
    descriptionPlaceholder: 'e.g. Noctua NF-A12x25 5V USB, manual speed dial at 40%, rear-top exhaust pulling fresh air across canopy.'
  }),
  mister: Object.freeze({
    type: 'mister',
    label: 'Mister / Rain',
    defaultIcon: 'misting',
    colorRole: 'mist',
    baseModes: Object.freeze(['timer']),
    triggerCapable: true,
    supportsPhotoperiod: false,
    supportsUvbDate: false,
    requiresThermostatWarning: false,
    maxTriggerDurationSec: 300,
    ruleSummary: 'Timer only (never Always On) · external controller notes supported',
    descriptionPlaceholder: 'e.g. MistKing Starter v5, 2x double nozzles aimed at background moss, RO water, 45 s pulses via external timer.'
  }),
  fogger: Object.freeze({
    type: 'fogger',
    label: 'Fogger / Humidifier',
    defaultIcon: 'cloud-fog',
    colorRole: 'fog',
    baseModes: Object.freeze(['timer']),
    triggerCapable: true,
    supportsPhotoperiod: false,
    supportsUvbDate: false,
    requiresThermostatWarning: false,
    maxTriggerDurationSec: 300,
    ruleSummary: 'Timer only (never Always On) · prevents stagnant condensation',
    descriptionPlaceholder: 'e.g. Ultrasonic cloud fogger on dial setting 2/5, distilled water only, tube enters top-right canopy.'
  }),
  pump: Object.freeze({
    type: 'pump',
    label: 'Pump / Filter',
    defaultIcon: 'water-pump',
    colorRole: 'mist',
    baseModes: Object.freeze(['always_on', 'timer']),
    triggerCapable: true,
    supportsPhotoperiod: false,
    supportsUvbDate: false,
    requiresThermostatWarning: false,
    maxTriggerDurationSec: 600,
    ruleSummary: 'Always On or Timer · waterfall, circulation, or drainage pump',
    descriptionPlaceholder: 'e.g. Sicce Micra 90 GPH submersible pump, flow valve half open, false-bottom waterfall sump.'
  }),
  heat: Object.freeze({
    type: 'heat',
    label: 'Heat / Basking',
    defaultIcon: 'heat-lamp',
    colorRole: 'heat',
    baseModes: Object.freeze(['timer']),
    triggerCapable: false,
    supportsPhotoperiod: false,
    supportsUvbDate: false,
    requiresThermostatWarning: true,
    maxTriggerDurationSec: null,
    ruleSummary: 'Timer only · external thermostat required · never software-triggered',
    descriptionPlaceholder: 'e.g. Arcadia 50W Halogen Flood in ceramic dome, regulated at 31 °C by Herpstat EZ1 dimming thermostat, right basking ledge.'
  }),
  custom: Object.freeze({
    type: 'custom',
    label: 'Custom',
    defaultIcon: 'gear-six',
    colorRole: 'custom',
    baseModes: Object.freeze(['always_on', 'timer']),
    triggerCapable: true,
    supportsPhotoperiod: false,
    supportsUvbDate: false,
    requiresThermostatWarning: false,
    maxTriggerDurationSec: 1800,
    ruleSummary: 'Always On or Timer · choose any curated icon and notes',
    descriptionPlaceholder: 'e.g. Device brand/model, power rating, external controller setting, mounting location, and enclosure role.'
  })
});

export const HARDWARE_TYPE_LIST = Object.freeze(Object.keys(HARDWARE_TYPES));

export const CURATED_ICON_CATEGORIES = Object.freeze([
  Object.freeze({
    id: 'lighting',
    label: 'Lighting & UV',
    icons: Object.freeze(['lightbulb', 'lightbulb-filament', 'sun', 'sun-horizon', 'sun-dim', 'moon', 'lamp', 'sparkle', 'uv-rays'])
  }),
  Object.freeze({
    id: 'heat',
    label: 'Heat & Cooling',
    icons: Object.freeze(['heat-lamp', 'flame', 'fire', 'thermometer', 'thermometer-hot', 'snowflake'])
  }),
  Object.freeze({
    id: 'water',
    label: 'Water, Mist, Fog & Pumps',
    icons: Object.freeze(['misting', 'cloud-rain', 'cloud-fog', 'drop', 'drops', 'water-pump', 'waves', 'shower', 'funnel'])
  }),
  Object.freeze({
    id: 'airflow',
    label: 'Airflow & Ventilation',
    icons: Object.freeze(['fan', 'wind', 'arrows-clockwise', 'spiral', 'gauge'])
  }),
  Object.freeze({
    id: 'power',
    label: 'Power, Controllers & Timers',
    icons: Object.freeze(['plug', 'power', 'lightning', 'circuitry', 'timer', 'gear-six'])
  }),
  Object.freeze({
    id: 'habitat',
    label: 'Habitat & Misc Custom',
    icons: Object.freeze(['plant', 'potted-plant', 'leaf', 'speaker-high', 'camera', 'wrench'])
  })
]);

export const CURATED_ICON_CATALOG = Object.freeze(
  CURATED_ICON_CATEGORIES.flatMap(category => category.icons)
);
export const CURATED_ICON_SET = new Set(CURATED_ICON_CATALOG);

export const CURATED_ICON_LABELS = Object.freeze({
  lightbulb: 'Lightbulb',
  'lightbulb-filament': 'Filament bulb',
  sun: 'Sun / UVB',
  'sun-horizon': 'Sunrise / Dawn',
  'sun-dim': 'Dim light',
  moon: 'Night / Moon',
  lamp: 'Lamp',
  sparkle: 'Accent light',
  'uv-rays': 'UV rays',
  'heat-lamp': 'Heat lamp',
  flame: 'Flame',
  fire: 'Fire / Heat',
  thermometer: 'Thermometer',
  'thermometer-hot': 'High heat',
  snowflake: 'Cooling',
  misting: 'Misting nozzle',
  'cloud-rain': 'Rain',
  'cloud-fog': 'Fogger',
  drop: 'Water drop',
  drops: 'Water droplets',
  'water-pump': 'Water pump',
  waves: 'Water flow',
  shower: 'Spray / Shower',
  funnel: 'Filter / Funnel',
  fan: 'Fan',
  wind: 'Airflow',
  'arrows-clockwise': 'Circulation',
  spiral: 'Vortex / Exhaust',
  gauge: 'Airflow gauge',
  plug: 'Smart plug',
  power: 'Power switch',
  lightning: 'Electrical load',
  circuitry: 'Controller',
  timer: 'Timer',
  'gear-six': 'Custom device',
  plant: 'Plant',
  'potted-plant': 'Potted plant',
  leaf: 'Foliage',
  'speaker-high': 'Sound / Audio',
  camera: 'Camera',
  wrench: 'Maintenance tool'
});

export const LEGACY_CARD_IDS = Object.freeze({
  main_lights: 'hw_10000000-0000-4000-8000-000000000001',
  uvb_lights: 'hw_10000000-0000-4000-8000-000000000002',
  fogger: 'hw_10000000-0000-4000-8000-000000000003',
  mist_king: 'hw_10000000-0000-4000-8000-000000000004',
  ventilation: 'hw_10000000-0000-4000-8000-000000000005'
});

function generateUuid() {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  const hex = () => Math.floor(Math.random() * 0x10000).toString(16).padStart(4, '0');
  return `${hex()}${hex()}-${hex()}-4${hex().slice(1)}-8${hex().slice(1)}-${hex()}${hex()}${hex()}`;
}

export function allowedModesForType(type, { triggersAllowed = false } = {}) {
  const spec = HARDWARE_TYPES[type];
  if (!spec) return [];
  if (triggersAllowed && spec.triggerCapable) {
    return [...spec.baseModes, 'trigger', 'timer_and_trigger'];
  }
  return [...spec.baseModes];
}

export function isHardwareTargetKey(target) {
  return typeof target === 'string' && target.startsWith('hardware:') && HARDWARE_ID_RE.test(target.slice('hardware:'.length));
}

export function cardIdFromHardwareTarget(target) {
  return isHardwareTargetKey(target) ? target.slice('hardware:'.length) : null;
}

export function hardwareTargetKey(cardId) {
  return `hardware:${cardId}`;
}

export function createEmptyTimerRow({ id } = {}) {
  return {
    id: id || `t_${generateUuid()}`,
    label: '',
    start_time: '08:00',
    end_time: '20:00',
    chart_visible: true
  };
}

export function createEmptyTriggerRule(type = 'fan', { id, sensorLabel = '' } = {}) {
  const isMoisture = type === 'mister' || type === 'fogger';
  return {
    id: id || `tr_${generateUuid()}`,
    sensor_label: sensorLabel,
    metric: isMoisture ? 'humidity_pct' : 'temperature_c',
    direction: isMoisture ? 'below' : 'above',
    threshold: isMoisture ? 65 : 28,
    release_deadband: isMoisture ? 5 : 1.5,
    max_duration_sec: isMoisture ? 60 : 300,
    cooldown_sec: isMoisture ? 900 : 600,
    max_runs_per_24h: isMoisture ? 8 : 12,
    max_stale_sec: 600
  };
}

export function createEmptyHardwareCard(type = 'light', { id } = {}) {
  const spec = HARDWARE_TYPES[type] || HARDWARE_TYPES.custom;
  const defaultMode = spec.baseModes.includes('timer') ? 'timer' : spec.baseModes[0];
  const card = {
    id: id || `hw_${generateUuid()}`,
    type: spec.type,
    name: '',
    icon: spec.defaultIcon,
    description: '',
    mode: defaultMode,
    timers: defaultMode === 'timer' ? [createEmptyTimerRow()] : [],
    triggers: []
  };
  if (spec.supportsPhotoperiod) card.photoperiod_primary = false;
  if (spec.supportsUvbDate) card.uvb_last_changed_date = '';
  return card;
}

function canonicalClock(value) {
  if (typeof value !== 'string') return null;
  const match = value.trim().match(/^(\d{1,2}):([0-5]\d)$/);
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) return null;
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

function validIsoDate(value) {
  if (typeof value !== 'string' || !ISO_DATE_RE.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === value;
}

function minutesToClock(totalMinutes) {
  const normalized = ((Math.round(totalMinutes) % 1440) + 1440) % 1440;
  return `${String(Math.floor(normalized / 60)).padStart(2, '0')}:${String(normalized % 60).padStart(2, '0')}`;
}

function parseLegacyClockMinutes(value) {
  const hhmm = canonicalClock(value);
  if (hhmm) return Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3));
  if (typeof value !== 'string') return null;
  const ampm = value.trim().match(/^(\d{1,2}):([0-5]\d)\s*(AM|PM)$/i);
  if (!ampm) return null;
  let hour = Number(ampm[1]);
  const minute = Number(ampm[2]);
  if (hour < 1 || hour > 12) return null;
  const period = ampm[3].toUpperCase();
  if (period === 'PM' && hour !== 12) hour += 12;
  if (period === 'AM' && hour === 12) hour = 0;
  return hour * 60 + minute;
}

function legacyTimerId(slotIndex, rowIndex) {
  return `t_10000000-0000-4000-8000-${String(slotIndex).padStart(4, '0')}${String(rowIndex + 1).padStart(8, '0')}`;
}

function projectLegacyRows(rows, slotIndex) {
  if (!Array.isArray(rows) || !rows.length) return [];
  const timers = [];
  const onRows = [];
  const offRows = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    let startMin = parseLegacyClockMinutes(row.start_time);
    let endMin = parseLegacyClockMinutes(row.end_time);
    if (startMin === null && typeof row.time === 'string') {
      const range = row.time.split(/\s*(?:-|–|to)\s*/i);
      if (range.length === 2) {
        startMin = parseLegacyClockMinutes(range[0]);
        endMin = parseLegacyClockMinutes(range[1]);
      } else {
        startMin = parseLegacyClockMinutes(row.time);
      }
    }
    if (startMin === null) continue;
    if (endMin === null && Number.isFinite(Number(row.duration_seconds)) && Number(row.duration_seconds) > 0) {
      endMin = (startMin + Math.max(1, Math.round(Number(row.duration_seconds) / 60))) % 1440;
    } else if (endMin === null && Number.isFinite(Number(row.duration_minutes)) && Number(row.duration_minutes) > 0) {
      endMin = (startMin + Math.max(1, Math.round(Number(row.duration_minutes)))) % 1440;
    }
    if (endMin === null) {
      const action = String(row.action || '').trim().toUpperCase();
      if (action === 'ON') onRows.push({ startMin, label: row.label || row.desc || '' });
      else if (action === 'OFF') offRows.push({ endMin: startMin });
      continue;
    }
    if (startMin === endMin) continue;
    const rawLabel = typeof row.label === 'string' && row.label.trim()
      ? row.label.trim()
      : (typeof row.desc === 'string' && row.desc.trim() ? row.desc.trim() : '');
    timers.push({
      id: legacyTimerId(slotIndex, timers.length),
      label: rawLabel.replace(CONTROL_CHAR_RE, ' ').trim().slice(0, MAX_TIMER_LABEL_LENGTH),
      start_time: minutesToClock(startMin),
      end_time: minutesToClock(endMin),
      chart_visible: row.chart_visible !== false
    });
    if (timers.length >= MAX_CARD_TIMERS) break;
  }
  if (!timers.length && onRows.length && offRows.length) {
    const pairs = Math.min(onRows.length, offRows.length, MAX_CARD_TIMERS);
    for (let i = 0; i < pairs; i += 1) {
      if (onRows[i].startMin === offRows[i].endMin) continue;
      timers.push({
        id: legacyTimerId(slotIndex, timers.length),
        label: String(onRows[i].label || '').replace(CONTROL_CHAR_RE, ' ').trim().slice(0, MAX_TIMER_LABEL_LENGTH),
        start_time: minutesToClock(onRows[i].startMin),
        end_time: minutesToClock(offRows[i].endMin),
        chart_visible: true
      });
    }
  }
  return timers;
}

export function projectLegacySchedulesToHardware(schedules) {
  if (!schedules || typeof schedules !== 'object') return [];
  const cards = [];
  if (Array.isArray(schedules.main_lights) && schedules.main_lights.length > 0) {
    cards.push({
      id: LEGACY_CARD_IDS.main_lights,
      type: 'light',
      name: 'Main Lights',
      icon: 'lightbulb',
      description: '',
      mode: 'timer',
      photoperiod_primary: true,
      timers: projectLegacyRows(schedules.main_lights, 1),
      triggers: []
    });
  }
  const uvb = schedules.uvb_lights;
  const uvbBulb = typeof uvb?.bulb === 'string' ? uvb.bulb.trim() : '';
  const uvbDateRaw = typeof uvb?.last_changed_date === 'string' ? uvb.last_changed_date.trim() : '';
  const uvbDate = validIsoDate(uvbDateRaw) ? uvbDateRaw : '';
  const uvbTimers = Array.isArray(uvb?.timer) ? uvb.timer : [];
  if (uvbBulb || uvbDate || uvbTimers.length > 0) {
    const uvbCard = {
      id: LEGACY_CARD_IDS.uvb_lights,
      type: 'uvb',
      name: 'UVB Lights',
      icon: 'sun',
      description: uvbBulb.slice(0, MAX_CARD_DESCRIPTION_LENGTH),
      mode: 'timer',
      timers: projectLegacyRows(uvbTimers, 2),
      triggers: []
    };
    if (uvbDate) uvbCard.uvb_last_changed_date = uvbDate;
    cards.push(uvbCard);
  }
  if (Array.isArray(schedules.fogger) && schedules.fogger.length > 0) {
    cards.push({
      id: LEGACY_CARD_IDS.fogger,
      type: 'fogger',
      name: 'Fogger',
      icon: 'cloud-fog',
      description: '',
      mode: 'timer',
      timers: projectLegacyRows(schedules.fogger, 3),
      triggers: []
    });
  }
  if (Array.isArray(schedules.mist_king) && schedules.mist_king.length > 0) {
    cards.push({
      id: LEGACY_CARD_IDS.mist_king,
      type: 'mister',
      name: 'Rain / Mister',
      icon: 'misting',
      description: '',
      mode: 'timer',
      timers: projectLegacyRows(schedules.mist_king, 4),
      triggers: []
    });
  }
  const vent = schedules.ventilation;
  const ventFans = typeof vent?.fans === 'string' ? vent.fans.trim() : '';
  const ventAirflow = typeof vent?.airflow === 'string' ? vent.airflow.trim() : '';
  const ventTimerRows = Array.isArray(vent?.timer) ? vent.timer : [];
  if (ventFans || ventAirflow || ventTimerRows.length > 0) {
    const descParts = [];
    if (ventFans) descParts.push(`Fans: ${ventFans}`);
    if (ventAirflow) descParts.push(`Airflow: ${ventAirflow}`);
    const projectedTimers = projectLegacyRows(ventTimerRows, 5);
    cards.push({
      id: LEGACY_CARD_IDS.ventilation,
      type: 'fan',
      name: 'Ventilation',
      icon: 'fan',
      description: descParts.join('\n').slice(0, MAX_CARD_DESCRIPTION_LENGTH),
      mode: projectedTimers.length > 0 ? 'timer' : 'always_on',
      timers: projectedTimers,
      triggers: []
    });
  }
  return cards;
}

export function resolvePhotoperiodIntervals(baseline) {
  if (!Array.isArray(baseline?.hardware) || !baseline.hardware.length) return null;
  const lightCards = baseline.hardware.filter(card =>
    card && card.type === 'light' && Array.isArray(card.timers) && card.timers.length > 0
  );
  if (!lightCards.length) return null;
  const primary = lightCards.filter(card => card.photoperiod_primary === true);
  const selected = primary.length ? primary : [lightCards[0]];
  const spans = [];
  for (const card of selected) {
    for (const timer of card.timers) {
      const startClock = canonicalClock(timer?.start_time);
      const endClock = canonicalClock(timer?.end_time);
      if (!startClock || !endClock || startClock === endClock) continue;
      const start = Number(startClock.slice(0, 2)) * 60 + Number(startClock.slice(3));
      const end = Number(endClock.slice(0, 2)) * 60 + Number(endClock.slice(3));
      if (start < end) spans.push([start, end]);
      else {
        spans.push([start, 1440]);
        if (end > 0) spans.push([0, end]);
      }
    }
  }
  if (!spans.length) return null;
  spans.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged = [spans[0]];
  for (let i = 1; i < spans.length; i += 1) {
    const prev = merged[merged.length - 1];
    if (spans[i][0] <= prev[1]) prev[1] = Math.max(prev[1], spans[i][1]);
    else merged.push([spans[i][0], spans[i][1]]);
  }
  return merged.map(([start_min, end_min]) => ({ start_min, end_min }));
}

export function validateHardwareCardDraft(card) {
  const errors = [];
  if (!card || typeof card !== 'object') return [{ field: 'card', message: 'Hardware card is invalid.' }];
  const spec = HARDWARE_TYPES[card.type];
  if (!spec) errors.push({ field: 'type', message: 'Choose a valid hardware type.' });
  const name = typeof card.name === 'string' ? card.name.trim() : '';
  if (!name) errors.push({ field: 'name', message: 'Enter a name for this hardware card.' });
  else if (name.length > MAX_CARD_NAME_LENGTH) errors.push({ field: 'name', message: `Use at most ${MAX_CARD_NAME_LENGTH} characters.` });
  if (card.icon && !CURATED_ICON_SET.has(card.icon)) errors.push({ field: 'icon', message: 'Choose an icon from the curated catalog.' });
  if (spec && !allowedModesForType(card.type, { triggersAllowed: true }).includes(card.mode)) {
    errors.push({ field: 'mode', message: `Operating mode is not allowed for ${spec.label}.` });
  }
  if (spec?.supportsUvbDate && card.uvb_last_changed_date && !validIsoDate(card.uvb_last_changed_date)) {
    errors.push({ field: 'uvb_last_changed_date', message: 'Enter a valid YYYY-MM-DD date.' });
  }
  if (card.mode === 'timer' || card.mode === 'timer_and_trigger') {
    const timers = Array.isArray(card.timers) ? card.timers : [];
    if (timers.length > MAX_CARD_TIMERS) errors.push({ field: 'timers', message: `At most ${MAX_CARD_TIMERS} daily timers are allowed.` });
    timers.forEach((timer, idx) => {
      const s = canonicalClock(timer?.start_time);
      const e = canonicalClock(timer?.end_time);
      if (!s) errors.push({ field: `timers[${idx}].start_time`, message: 'Enter a valid start time.' });
      if (!e) errors.push({ field: `timers[${idx}].end_time`, message: 'Enter a valid end time.' });
      if (s && e && s === e) errors.push({ field: `timers[${idx}].end_time`, message: 'End time must differ from start time.' });
    });
  }
  if (card.mode === 'trigger' || card.mode === 'timer_and_trigger') {
    const triggers = Array.isArray(card.triggers) ? card.triggers : [];
    if (!triggers.length) errors.push({ field: 'triggers', message: 'Add at least one sensor trigger rule.' });
    const maxDur = spec?.maxTriggerDurationSec || 1800;
    triggers.forEach((rule, idx) => {
      if (!rule?.sensor_label?.trim()) errors.push({ field: `triggers[${idx}].sensor_label`, message: 'Enter the logical sensor probe label.' });
      const th = Number(rule?.threshold);
      const db = Number(rule?.release_deadband);
      if (!Number.isFinite(th)) errors.push({ field: `triggers[${idx}].threshold`, message: 'Enter a valid threshold value.' });
      else if (rule.metric === 'temperature_c' && (th < -10 || th > 60)) errors.push({ field: `triggers[${idx}].threshold`, message: 'Enter a temperature between -10 and 60 °C.' });
      else if (rule.metric === 'humidity_pct' && (th < 0 || th > 100)) errors.push({ field: `triggers[${idx}].threshold`, message: 'Enter a humidity between 0 and 100%.' });
      if (!Number.isFinite(db)) errors.push({ field: `triggers[${idx}].release_deadband`, message: 'Enter a positive hysteresis deadband.' });
      else if (rule.metric === 'temperature_c' && (db < 0.2 || db > 15)) errors.push({ field: `triggers[${idx}].release_deadband`, message: 'Enter a deadband between 0.2 and 15 °C.' });
      else if (rule.metric === 'humidity_pct' && (db < 1 || db > 40)) errors.push({ field: `triggers[${idx}].release_deadband`, message: 'Enter a deadband between 1 and 40%.' });
      if (!Number.isInteger(rule?.max_duration_sec) || rule.max_duration_sec < 1 || rule.max_duration_sec > maxDur) {
        errors.push({ field: `triggers[${idx}].max_duration_sec`, message: `Enter a max duration between 1 and ${maxDur} seconds.` });
      }
      if (!Number.isInteger(rule?.cooldown_sec) || rule.cooldown_sec < 60 || rule.cooldown_sec > 86400) {
        errors.push({ field: `triggers[${idx}].cooldown_sec`, message: 'Enter a cooldown between 60 and 86400 seconds.' });
      }
      if (!Number.isInteger(rule?.max_runs_per_24h) || rule.max_runs_per_24h < 1 || rule.max_runs_per_24h > 48) {
        errors.push({ field: `triggers[${idx}].max_runs_per_24h`, message: 'Enter a daily run cap between 1 and 48.' });
      }
    });
  }
  return errors;
}

export function intervalsOverlap(intervals) {
  const endpoints = new Set();
  const segments = [];
  for (const { start, end } of intervals) {
    if (endpoints.has(start) || endpoints.has(end)) return true;
    endpoints.add(start); endpoints.add(end);
    const toMin = value => Number(value.slice(0, 2)) * 60 + Number(value.slice(3));
    const a = toMin(start);
    const b = toMin(end);
    if (a < b) segments.push([a, b]);
    else segments.push([a, 1440], [0, b]);
  }
  segments.sort((a, b) => a[0] - b[0]);
  return segments.some((seg, idx) => idx > 0 && seg[0] < segments[idx - 1][1]);
}

export function scheduleIntervalsForHardwareCard(card) {
  if (!card || !Array.isArray(card.timers) || !card.timers.length) return { ok: false, reason: 'empty', intervals: [] };
  if (card.timers.length > MAX_CARD_TIMERS) return { ok: false, reason: 'limit', intervals: [] };
  const intervals = [];
  for (const timer of card.timers) {
    const start = canonicalClock(timer?.start_time);
    const end = canonicalClock(timer?.end_time);
    if (!start || !end || start === end) return { ok: false, reason: 'invalid', intervals: [] };
    intervals.push({ start, end });
  }
  if (intervalsOverlap(intervals)) return { ok: false, reason: 'overlap', intervals: [] };
  intervals.sort((a, b) => a.start.localeCompare(b.start) || a.end.localeCompare(b.end));
  return { ok: true, reason: null, intervals };
}
