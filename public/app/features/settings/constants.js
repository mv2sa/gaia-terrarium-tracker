export const SETTINGS_DIRTY_CONTAINER_IDS = {
  dashboardConfig: 'terrarium-branding-form',
  systemEngine: 'config-form',
  liveMonitorMode: 'live-monitor-mode-form',
  overviewReading: 'overview-reading-form',
  enclosureBaseline: 'baseline-form',
  sensorAssignment: 'sensor-assignment-body',
  liveCamera: 'live-camera-form'
};

export const DEFAULT_SETTINGS_SUBPAGE_ID = 'setup-hardware';
export const SETTINGS_SUBPAGE_VISIBILITY = Object.freeze({
  owner: Object.freeze(['setup-hardware', 'timelapse-capture', 'residents-care', 'environmental-setup', 'bioactive-inventory', 'data-support']),
  keeper: Object.freeze(['residents-care', 'bioactive-inventory']),
  demo: Object.freeze([])
});
export function isSettingsSubPageVisible(subPageId, role = 'owner') {
  const allowed = SETTINGS_SUBPAGE_VISIBILITY[role] || SETTINGS_SUBPAGE_VISIBILITY.owner;
  return allowed.includes(subPageId);
}
export function visibleSettingsSubPageIds(role = 'owner') {
  const allowed = SETTINGS_SUBPAGE_VISIBILITY[role] || SETTINGS_SUBPAGE_VISIBILITY.owner;
  return SETTINGS_SUBPAGES.filter(page => allowed.includes(page.id));
}
export const SETTINGS_SUBPAGES = [
  {
    id: 'setup-hardware',
    label: 'Setup & Hardware',
    sections: ['setup-validation-section', 'experimental-features-section', 'buzz-monitoring-controls', 'smart-plug-sync-section', 'dashboard-config-section', 'live-camera-section', 'sensor-assignment-section', 'manage-terrariums-section']
  },
  {
    id: 'timelapse-capture',
    label: 'Timelapse & Capture',
    sections: ['timelapse-settings-section']
  },
  {
    id: 'residents-care',
    label: 'Residents & Care',
    sections: ['buzz-personal-controls'],
    baselineSections: ['settings-residents-section', 'settings-care-profiles-section']
  },
  {
    id: 'environmental-setup',
    label: 'Environmental Setup',
    baselineSections: [
      'settings-hardware-section',
      'settings-camera-setup-section',
      'settings-environment-targets',
      'settings-environmental-hardware-section',
      'settings-lighting-section',
      'settings-water-cycles-section',
      'settings-fans-section'
    ]
  },
  {
    id: 'bioactive-inventory',
    label: 'Bioactive Inventory',
    baselineSections: ['settings-bioactive-section', 'settings-substrate-section', 'settings-cleanup-crew-section', 'settings-plant-inventory-section']
  },
  {
    id: 'data-support',
    label: 'Data & Support',
    sections: [
      'data-protection-section',
      'support-diagnostics-section',
      'account-management-section',
      'passkeys-section',
      'keeper-ai-settings-section'
    ]
  }
];

export const SETTINGS_SUBPAGE_ALIASES = {
  'system-ai-capture': 'timelapse-capture',
  'environment-automation': 'environmental-setup',
  'ecosystem-inventory': 'bioactive-inventory'
};

export const BASELINE_SETTINGS_SUBPAGE_IDS = new Set(SETTINGS_SUBPAGES.filter(page => page.baselineSections?.length).map(page => page.id));

// Shared baseline save affordance labels, contextualized by the active baseline Settings
// sub-page so the button text matches the menu item the keeper is looking at instead of a
// generic "Enclosure Settings" label. Keep in sync with the sub-page labels above.
export const BASELINE_SAVE_LABELS = Object.freeze({
  'residents-care': 'Save Residents & Care Settings',
  'environmental-setup': 'Save Environmental Setup Settings',
  'bioactive-inventory': 'Save Bioactive Inventory Settings'
});
export const DEFAULT_BASELINE_SUBPAGE_ID = 'residents-care';
export function baselineSaveLabelForSubPage(subPageId) {
  return BASELINE_SAVE_LABELS[subPageId] || BASELINE_SAVE_LABELS[DEFAULT_BASELINE_SUBPAGE_ID];
}

export const SINGLE_EMOJI_PATTERN = /^\p{RGI_Emoji}$/v;
export const TERRARIUM_THEMES = new Set(['tropical', 'savannah', 'treebark', 'wetlands']);
