import { snapshotsEqual } from '../../domain/dirty-tracking.js';

// The Settings binder wraps the context; both editors share its state, not the wrapper.
// A failed directory sync leaves the replacement visible but its durability unknown.
const checks = new WeakMap();

function currentCheck(ctx) {
  const check = checks.get(ctx.state);
  if (!check) return null;
  if (ctx.state.activeTerrarium === check.request.terrarium && ctx.deps.requestContextIsCurrent(check.request)) return check;
  checks.delete(ctx.state);
  return null;
}

export function pendingConfigCheck(ctx) {
  const check = currentCheck(ctx);
  return check?.pending ? check.field : null;
}

export function validSelection(value, terrarium) {
  const pair = probe => probe?.terrarium === terrarium && typeof probe.label === 'string' && probe.label.trim() &&
    probe.label.length <= 200 && !/[\u0000-\u001f\u007f]/.test(probe.label) && Object.keys(probe).length === 2;
  const mean = value?.meanProbes === undefined ? [] : value.meanProbes;
  return ['named', 'mean'].includes(value?.mode) && Object.keys(value).every(key => ['mode', 'selectedProbe', 'meanProbes'].includes(key)) &&
    (value.selectedProbe === null || pair(value.selectedProbe)) &&
    Array.isArray(mean) && mean.length <= 64 && (value.mode !== 'mean' || mean.length > 0) && mean.every(pair) &&
    new Set(mean.map(probe => probe.label)).size === mean.length;
}

function verifiedConfig(config, terrarium, field) {
  if (!config || typeof config !== 'object' || Array.isArray(config) || config.error || config.code || !Object.hasOwn(config, field)) return false;
  if (['terrarium', 'terrariumId', 'terrarium_id'].some(key => Object.hasOwn(config, key) && config[key] !== terrarium)) return false;
  if (Object.hasOwn(config, 'temperatureUnit') && !['c', 'f'].includes(config.temperatureUnit)) return false;
  return !Object.hasOwn(config, 'overviewSensor') || validSelection(config.overviewSensor, terrarium);
}

function fromConfigEndpoint(response, url) {
  if (response.redirected) return false;
  return !response.url || new URL(response.url, window.location.href).href === new URL(url, window.location.href).href;
}

function scopedReceipt(response, url, data, request, field) {
  if (!response?.ok || !fromConfigEndpoint(response, url) || !verifiedConfig(data, request.terrarium, field)) return null;
  return data.overviewSensor ? { ...data, overviewSensor: { meanProbes: [], ...data.overviewSensor } } : data;
}

async function readCurrentConfig(ctx, url, request, field) {
  try {
    const response = await ctx.deps.fetch(url, { cache: 'no-store' });
    return scopedReceipt(response, url, await response.json(), request, field);
  } catch { return null; }
}

export async function saveScopedConfig(ctx, request, field, value, current) {
  const url = ctx.deps.apiPathForTerrarium('/api/config', request.terrarium);
  const check = currentCheck(ctx);
  // The next submit after an unsuccessful read is a check only. A repeat of a
  // previously observed change also checks rather than blindly posting it again.
  if (!check?.pending && !(check?.field === field && snapshotsEqual(check.value, value))) {
    const response = await ctx.deps.fetch(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ [field]: value })
    }).catch(() => null);
    const data = await response?.json?.().catch(() => null);
    if (!current()) return null;
    const receipt = scopedReceipt(response, url, data, request, field);
    if (receipt && snapshotsEqual(receipt[field], value)) {
      if (check?.field === field) checks.delete(ctx.state);
      return { kind: 'saved', config: receipt };
    }
    // A proxy may return an error after replacement. Only the endpoint's two
    // explicit pre-commit refusals allow another POST without checking first.
    const refused = (response?.status === 500 && data?.code === 'CONFIG_SAVE_FAILED') ||
      (response?.status === 400 && data?.code === 'OVERVIEW_CONFIG_INVALID');
    if (refused && fromConfigEndpoint(response, url)) {
      return { kind: 'rejected', code: data.code };
    }
  }
  ctx.state.configCacheByTerrarium.delete(request.terrarium);
  checks.set(ctx.state, { pending: true, request, field });
  const config = await readCurrentConfig(ctx, url, request, field);
  if (!current()) return null;
  if (!config) return { kind: 'unknown', message: 'Settings may have changed. Your edit is kept. Check the server again before saving.' };
  if (!snapshotsEqual(config[field], value)) {
    checks.delete(ctx.state);
    const setting = field === 'temperatureUnit' ? `temperature unit (${config.temperatureUnit === 'f' ? '°F' : '°C'})` : 'probe selection';
    return { kind: 'different', config, message: `The server shows a different ${setting}. Your edit is kept. Review it before saving again.` };
  }
  checks.set(ctx.state, { pending: false, request, field, value });
  return { kind: 'matched', config, message: 'The server shows your change now, but it may not survive a restart.' };
}
