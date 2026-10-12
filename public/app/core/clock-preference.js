import { clockOptions } from '../domain/display-clock.js';

const KEY = 'gaia-clock-format';
export function clockFormat() {
  try { return localStorage.getItem(KEY) === '24' ? '24' : '12'; }
  catch { return '12'; }
}

export function displayClockOptions() { return clockOptions(clockFormat()); }

export function formatDisplayDateTime(at, timezone, dateOnly = false) {
  return new Date(at).toLocaleString(undefined, { timeZone: timezone, dateStyle: 'medium',
    ...(dateOnly ? {} : { timeStyle: 'short', ...displayClockOptions() }) });
}

export function bindClockPreference(doc = document) {
  const control = doc.getElementById('clock-format');
  if (!control || control.dataset.bound) return;
  control.dataset.bound = 'true';
  control.value = clockFormat();
  control.addEventListener('change', () => {
    const status = doc.getElementById('clock-format-status');
    try {
      localStorage.setItem(KEY, control.value === '24' ? '24' : '12');
      status.textContent = 'Time format saved in this browser.';
    } catch {
      control.value = clockFormat();
      status.textContent = 'This browser could not save the time format.';
    }
  });
}
