const { expect, test } = require('./smoke-server-fixture');

const themes = ['tropical', 'savannah', 'treebark', 'wetlands'];
const stamp = '2026-11-01T12:00:09Z';

async function fixture(page, selected = 'treebark') {
  const requests = [];
  const errors = [];
  let overviewSensor = { mode: 'named', selectedProbe: null, meanProbes: [] };
  page.on('pageerror', error => errors.push(error.message));
  await page.route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
  await page.route('https://fonts.gstatic.com/**', route => route.abort());
  await page.route('**/api/**', async route => {
    const url = new URL(route.request().url());
    requests.push({ path: url.pathname, method: route.request().method() });
    const json = value => route.fulfill({ contentType: 'application/json', body: JSON.stringify(value) });
    const enclosures = themes.map(theme => ({ id: `example-${theme}`, name: `Example ${theme}`, theme, icon: '🌿', has_camera: true, has_sensors: true }));
    if (url.pathname === '/api/auth/status') return json({ enabled: false, configured: false, authenticated: false, user: null });
    if (url.pathname === '/api/terrariums') return json({ default_terrarium: `example-${selected}`, terrariums: enclosures });
    if (url.pathname === '/api/config') {
      if (route.request().method() === 'POST') overviewSensor = route.request().postDataJSON().overviewSensor || overviewSensor;
      return json({ temperatureUnit: 'c', overviewSensor });
    }
    if (url.pathname === '/api/sensors/latest') return json({ contract_version: 'sensor-telemetry-v2', probe_series: [{ recorded_label: 'upper', name: 'Upper ledge' }, { recorded_label: 'lower', name: 'Lower shelter' }, { recorded_label: 'new', name: 'New probe' }] });
    if (url.pathname === '/api/caretaker-note') {
      await new Promise(resolve => setTimeout(resolve, 150));
      return json({ note: 'Saved note' });
    }
    const media = { thumbnail_url: '/assets/brand/gaia-compact.svg', original_url: '/assets/brand/gaia-full.svg' };
    if (url.pathname === '/api/overview') return json({ timezone: 'UTC', items: enclosures.map(terrarium => ({ terrarium,
      sensors: { status: 'ok', checked_at: stamp, probes: [{ label: 'Upper ledge', purpose: 'Enclosure air', temperature_c: 25, humidity_pct: 70, observed_at: stamp, freshness: 'fresh', timestamp_basis: 'source_payload' }] },
      camera: { status: 'ok', source_time: stamp, checked_at: stamp, timestamp_basis: 'filesystem_mtime', freshness: terrarium.theme === 'savannah' ? 'stale' : 'fresh', media }, targets: { status: 'ok', values: {} }
    })) });
    if (url.pathname === '/api/timeline') return json({ terrarium_id: url.searchParams.get('terrarium'), timezone: 'America/Los_Angeles', sources: { camera: { status: 'ok' }, upload: { status: 'ok' }, note: { status: 'ok' } }, items: [
      { id: 'camera-midnight', type: 'camera', date: '2026-11-01', time: { at: null, basis: 'filename', precision: 'local_clock', localTime: '00:00:09', timezone: 'America/Los_Angeles' }, media },
      { id: 'camera-noon', type: 'camera', date: '2026-11-01', time: { at: null, basis: 'filename', precision: 'local_clock', localTime: '12:00:09' }, media }
    ] });
    return json({});
  });
  return { requests, errors, selection: () => overviewSensor, setSelection: value => { overviewSensor = value; } };
}

module.exports = {
  expect,
  test,
  themes,
  fixture,
};
