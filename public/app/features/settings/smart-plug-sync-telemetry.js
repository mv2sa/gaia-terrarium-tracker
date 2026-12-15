const SHELLY_FAULT_LABELS = Object.freeze({
  overtemp: 'Overtemp',
  overpower: 'Overpower',
  overvoltage: 'Overvoltage',
  undervoltage: 'Undervoltage',
  overcurrent: 'Overcurrent',
  'unknown-device-error': 'Plug protection fault'
});

export const TELEMETRY_DISCLAIMER = 'Plug electrical readback only. Does not verify enclosure equipment health or habitat conditions; zero watts may reflect an external thermostat or inline switch.';

const POWER_WHILE_OFF_W = 2.0;

export function formatPlugTemperature(tempC, unit = 'c') {
  if (typeof tempC !== 'number' || !Number.isFinite(tempC)) return null;
  if (unit === 'f') {
    const f = Math.round(((tempC * 9) / 5 + 32) * 10) / 10;
    return `Plug ${f.toFixed(1)} °F`;
  }
  return `Plug ${tempC.toFixed(1)} °C`;
}

export function formatEnergyWh(wh) {
  if (typeof wh !== 'number' || !Number.isFinite(wh)) return null;
  if (wh >= 1000) return `${(wh / 1000).toFixed(2)} kWh`;
  return `${wh.toFixed(1)} Wh`;
}

export function formatRelativeAge(tsMs, nowMs = Date.now()) {
  if (typeof tsMs !== 'number' || !Number.isFinite(tsMs)) return '';
  const diffSec = Math.max(0, Math.floor((nowMs - tsMs) / 1000));
  if (diffSec < 10) return 'just now';
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 48) return `${diffHr}h ago`;
  return `${Math.floor(diffHr / 24)}d ago`;
}

export function buildTelemetryMetrics(telemetry, tempUnit = 'c') {
  if (!telemetry || typeof telemetry !== 'object') return [];
  const parts = [];
  if (typeof telemetry.apowerW === 'number' && Number.isFinite(telemetry.apowerW)) {
    parts.push(`${telemetry.apowerW.toFixed(1)} W`);
  }
  if (typeof telemetry.voltageV === 'number' && Number.isFinite(telemetry.voltageV)) {
    parts.push(`${telemetry.voltageV.toFixed(1)} V`);
  }
  if (typeof telemetry.currentA === 'number' && Number.isFinite(telemetry.currentA)) {
    parts.push(`${telemetry.currentA.toFixed(2)} A`);
  }
  const energy = formatEnergyWh(telemetry.aenergyWh);
  if (energy) parts.push(energy);
  const plugTemp = formatPlugTemperature(telemetry.internalTempC, tempUnit);
  if (plugTemp) parts.push(plugTemp);
  return parts;
}

function reachabilityDescriptor(health) {
  const state = health?.reachability || 'unobserved';
  if (state === 'reachable') return { state: 'reachable', label: 'Reachable' };
  if (state === 'unreachable') return { state: 'unreachable', label: 'Unreachable' };
  return { state: 'unobserved', label: 'Not checked' };
}

export function renderPlugTelemetryBlock(container, plug, { tempUnit = 'c', nowMs = Date.now(), showDisclaimer = true } = {}) {
  if (!container) return;
  const doc = container.ownerDocument;
  const health = plug?.health || null;
  const telemetry = plug?.telemetry || null;
  if (!health && !telemetry) {
    container.hidden = true;
    delete container.dataset.telemetryKey;
    container.replaceChildren();
    return;
  }
  container.hidden = false;
  const reach = reachabilityDescriptor(health);
  const metrics = buildTelemetryMetrics(telemetry, tempUnit);
  const faults = Array.isArray(telemetry?.errors) ? telemetry.errors : [];
  const powerWhileOff = Boolean(telemetry && telemetry.output === false && typeof telemetry.apowerW === 'number' && telemetry.apowerW > POWER_WHILE_OFF_W);
  const age = formatRelativeAge(reach.state === 'unreachable' ? health?.lastSeenMs : telemetry?.sampledAtMs, nowMs);
  const key = JSON.stringify([reach.state, metrics, faults, powerWhileOff, age, showDisclaimer, telemetry?.output]);
  if (container.dataset.telemetryKey === key) return;
  container.dataset.telemetryKey = key;

  const row = Object.assign(doc.createElement('div'), { className: 'smart-plug-telemetry-row' });
  const pill = Object.assign(doc.createElement('span'), { className: 'smart-plug-health-pill', textContent: reach.label });
  pill.dataset.reachability = reach.state;
  row.append(pill);

  if (telemetry && typeof telemetry.output === 'boolean') {
    const relay = Object.assign(doc.createElement('span'), {
      className: 'smart-plug-metric',
      textContent: `Relay ${telemetry.output ? 'On' : 'Off'}`
    });
    row.append(relay);
  }
  for (const item of metrics) {
    row.append(Object.assign(doc.createElement('span'), { className: 'smart-plug-metric', textContent: item }));
  }
  if (age) {
    row.append(Object.assign(doc.createElement('span'), {
      className: 'smart-plug-metric-age',
      textContent: reach.state === 'unreachable' ? `Last seen ${age}` : `Read ${age}`
    }));
  } else if (reach.state === 'unobserved') {
    row.append(Object.assign(doc.createElement('span'), {
      className: 'smart-plug-metric-age',
      textContent: 'Waiting for readback'
    }));
  }

  const children = [row];
  if (faults.length || powerWhileOff) {
    const alerts = Object.assign(doc.createElement('div'), { className: 'smart-plug-fault-chips' });
    for (const code of faults) {
      const chip = Object.assign(doc.createElement('span'), {
        className: 'smart-plug-fault-chip',
        textContent: `Fault: ${SHELLY_FAULT_LABELS[code] || code}`
      });
      chip.dataset.tone = 'danger';
      alerts.append(chip);
    }
    if (powerWhileOff) {
      const warn = Object.assign(doc.createElement('span'), {
        className: 'smart-plug-fault-chip',
        textContent: 'Caution: power draw reported while relay is Off; inspect plug physically.'
      });
      warn.dataset.tone = 'warning';
      alerts.append(warn);
    }
    children.push(alerts);
  }
  if (showDisclaimer) {
    children.push(Object.assign(doc.createElement('p'), {
      className: 'smart-plug-telemetry-note',
      textContent: TELEMETRY_DISCLAIMER
    }));
  }
  container.replaceChildren(...children);
}
