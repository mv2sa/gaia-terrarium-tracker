const SCOPE_HELP = 'Requires all enclosures and reference zones in this installation, with Enclosure records (core) included.';
export const DORMANT_NOTICE = 'Restores a separate dormant copy. It does not overwrite or activate live sensor history. Offline Owner recovery tooling is required to inspect, re-pair and activate it.';

function fullInstallationSelected(model) {
  const zones = model.metadata?.terrariums || [];
  return zones.length > 0 && model.categories.has('core') && model.terrariums.size === zones.length
    && zones.every(zone => model.terrariums.has(zone.id));
}

export function authoritySelectionValid(model) {
  if (!model.categories.has('sensor_authority')) return true;
  return model.metadata?.categories.some(category => category.id === 'sensor_authority' && category.available)
    && fullInstallationSelected(model);
}

export function authorityChoiceHelp(category) {
  return category.available ? `Server-canonical sensor history. ${SCOPE_HELP}`
    : 'Unavailable in this version. Exporting sensor cache does not include canonical history.';
}

export function syncAuthorityChoice(container, model) {
  const category = model.metadata?.categories.find(item => item.id === 'sensor_authority');
  if (!category?.available) return;
  const input = container.querySelector('[data-backup-category="sensor_authority"]');
  if (!input) return;
  // A checked, now-invalid choice stays visible and removable. Never broaden scope
  // or silently remove history when an enclosure is deselected.
  input.disabled = category.mandatory || (!model.categories.has(category.id) && !fullInstallationSelected(model));
}

export function authoritySelectionSummary(model) {
  if (!model.categories.has('sensor_authority')) return '';
  return authoritySelectionValid(model) ? ' Canonical sensor history: full installation, with core records included.'
    : ' Canonical sensor history needs all enclosures and reference zones, with Enclosure records (core) included. Select every zone or deselect canonical sensor history to continue. No scope has been added automatically.';
}

export function validateDormantPreview(preview) {
  const authority = preview.sensor_authority;
  const selected = preview.selection?.categories?.includes('sensor_authority');
  if (!selected && authority === undefined) return;
  if (!authority || authority.status !== 'dormant' || authority.activation_action !== null
    || ![authority.historical_sensor_events_count, authority.logical_series_count].every(value => Number.isSafeInteger(value) && value >= 0)) {
    throw new Error('Dormant sensor history preview could not be verified. Refresh status before applying.');
  }
}

export function dormantPreviewLines(preview) {
  const authority = preview.sensor_authority;
  if (!authority) return [];
  return ['Canonical sensor history · dormant copy',
    `Historical sensor events: ${authority.historical_sensor_events_count.toLocaleString()}. Logical series: ${authority.logical_series_count.toLocaleString()}.`,
    DORMANT_NOTICE];
}
