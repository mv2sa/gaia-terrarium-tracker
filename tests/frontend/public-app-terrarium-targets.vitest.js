import { describe, expect, it, vi } from 'vitest';
import { loadApp, loadAppModules } from './helpers/load-app.js';
import { appContext } from '../../public/app/runtime-context.js';
import { escapeAttr, escapeHtml } from '../../public/app/domain/html-escape.js';
import { finiteOrNull, normalizeEnvironmentTargets, validPctRange, validRange } from '../../public/app/domain/environment-targets.js';
import { obsResidentNotes, residentField } from '../../public/app/domain/resident-observation.js';
import { clockMatches, eventLabelForMinutes, parseClockMinutes, parseClockParts, parseClockRange, parseDurationMinutes } from '../../public/app/domain/schedule-time.js';
import { convertCelsiusTextToFahrenheit, convertDeltaC, convertTempC, displayTemperatureText, formatConvertedDeltaF, formatConvertedTempF, looksLikeTemperatureDeltaContext, unitFromConfig, unitLabel } from '../../public/app/domain/temperature.js';
import { humidityRangeForLabel, isDayLabel, lightingWindowMinutes, tempRangeForLabel } from '../../public/app/domain/target-bands.js';
import { hexToRgba, readThemeColor } from '../../public/app/core/ui-primitives.js';
import { eventColorForRole, eventMinuteOfDay, eventRangeMinutes, environmentEventSummaryRows, scheduleSummaryRows } from '../../public/app/features/environmental-event-overlays.js';
import { getObservationBucket, getObservationDate, hashObservationKey, observationIdentityParts, observationKey, pathBasename, pathRelativeTimelapse, scopedUploadedImageUrl, uploadedImageUrl } from '../../public/app/features/observation-identity.js';
import { pctInRange } from '../../public/app/features/sensor-trend-insights.js';
import { buildScheduleOverlayEvents, buildScheduleOverlayEventsFromPayload } from '../../public/app/features/trends/schedule-activity.js';
import { chartPalette, cssChartColor } from '../../public/app/features/trends/index.js';
import { formatTimelapseGeneratedAt, formatTimelapseVideoSize, mediaUrlWithCacheBust, timelapseUrlWithCacheBust } from '../../public/app/features/core/timelapse.js';

let capabilityEmptyState;
let formatTargetInputValue;
let getActiveTerrarium;
let getAnimalTerrariums;
let getNeutralTerrarium;
let getResidentName;
let getSightingLabel;
let getSpeciesName;
let getTerrariumEmoji;
let getTerrariumName;
let minutesToInputTime;
let parseOptionalRowPercent;
let persistedEnvironmentTargetSource;
let renderSensorTrendCharts;
let scheduleEntryForForm;
let sourceLabelForEnvironmentTargets;
let updateTimelapsePlayer;

async function boot(search = '') {
  const app = await loadApp(search);
  ({ capabilityEmptyState, formatTargetInputValue, getActiveTerrarium, getAnimalTerrariums, getNeutralTerrarium, getResidentName, getSightingLabel, getSpeciesName, getTerrariumEmoji, getTerrariumName, minutesToInputTime, parseOptionalRowPercent, persistedEnvironmentTargetSource, renderSensorTrendCharts, scheduleEntryForForm, sourceLabelForEnvironmentTargets, updateTimelapsePlayer } = await loadAppModules());
  ({ formatTargetInputValue, minutesToInputTime, parseOptionalRowPercent, persistedEnvironmentTargetSource,
    scheduleEntryForForm, sourceLabelForEnvironmentTargets } = await import('../../public/app/features/settings/baseline.js'));
  return app;
}

const currentTemperatureUnit = () => unitFromConfig(appContext.state.currentConfig);
const resolveChartColor = (name, fallback) => cssChartColor(appContext, name, fallback);
describe('public app terrarium target helpers', () => {
  it('handles legacy resident fields and target normalization', async () => {
    const app = await boot();

    expect(residentField({ resident_sighted: true }, 'resident_sighted')).toBe(true);
    expect(residentField({ abronia_sighted: 'true' }, 'resident_sighted')).toBe('true');
    expect(obsResidentNotes({ abronia_notes: 'hidden' })).toBe('hidden');

    expect(hexToRgba('#ff0000', 0.25)).toBe('rgba(255, 0, 0, 0.25)');
    expect(hexToRgba('var(--x)', 0.25)).toBe('var(--x)');
    expect(validRange(1, 2)).toEqual({ min: 1, max: 2 });
    expect(validRange(3, 2)).toBeNull();
    expect(validPctRange(0, 100)).toEqual({ min: 0, max: 100 });
    expect(validPctRange(-1, 50)).toBeNull();
    expect(formatTargetInputValue(22.24)).toBe('22.2');

    const targets = normalizeEnvironmentTargets({
      environment_targets: {
        temperature_day: { min_c: 22, max_c: 28 },
        temperature_night: { min_c: 18, max_c: 21 },
        temperature_basking: { min_c: 31, max_c: 34 },
        humidity_day: { min_pct: 60, max_pct: 75 },
        humidity_night: { min_pct: 75, max_pct: 90 },
        humidity: { min_pct: 60, max_pct: 75 },
        source: 'manual'
      }
    });
    expect(targets).toMatchObject({
      tempDay: { min: 22, max: 28 },
      tempNight: { min: 18, max: 21 },
      tempBasking: { min: 31, max: 34 },
      humidityDay: { min: 60, max: 75 },
      humidityNight: { min: 75, max: 90 },
      humidity: { min: 60, max: 75 },
      source: 'manual'
    });
  });

  it('derives active-terrarium metadata with sensible fallbacks', async () => {
    const app = await boot();

    // No registry configured yet -> falls back to the neutral terrarium.
    expect(getNeutralTerrarium()).toMatchObject({ name: 'Active Enclosure', theme: 'tropical' });
    expect(getActiveTerrarium()).toMatchObject({ name: 'Active Enclosure' });
    expect(getTerrariumEmoji()).toBe('🦎');
    expect(getTerrariumName()).toBe('Active Enclosure');
    expect(getResidentName()).toBe('Resident');
    expect(getSpeciesName()).toBe('resident species');
    expect(getSightingLabel(true)).toBe('🦎 Resident Sighted ✅');
    expect(getSightingLabel()).toBe('🦎 Resident Sighted');
    expect(getAnimalTerrariums()).toEqual([]);

    expect(capabilityEmptyState('camera')).toContain('Camera not configured');
    expect(capabilityEmptyState('sensors')).toContain('Sensor history unavailable');
    expect(capabilityEmptyState('other')).toContain('not configured');
  });

  it('formats image and timelapse paths', async () => {
    const app = await boot();

    expect(pathBasename('C:\\photos\\uploaded_1.jpg')).toBe('uploaded_1.jpg');
    expect(pathBasename('/a/b/c.jpg')).toBe('c.jpg');
    expect(uploadedImageUrl('/a/b/uploaded_1.jpg')).toBe('/api/images/uploaded/uploaded_1.jpg');
    expect(scopedUploadedImageUrl('')).toBe('');
    expect(scopedUploadedImageUrl('/api/images/uploaded/x.jpg')).toBe('/api/images/uploaded/x.jpg');
    expect(scopedUploadedImageUrl('/photos/uploaded_2.jpg')).toBe('/api/images/uploaded/uploaded_2.jpg');
    expect(scopedUploadedImageUrl('/photos/regular.jpg')).toBe('/photos/regular.jpg');
    expect(pathRelativeTimelapse('/data/timelapse/2024/out.mp4')).toBe('2024/out.mp4');
    expect(pathRelativeTimelapse('/data/out.mp4')).toBe('out.mp4');
    expect(pathRelativeTimelapse('demo://assets/arcadia-overview-night')).toBe('demo-asset/arcadia-overview-night');
  });

  it('builds stable observation identity keys', async () => {
    const app = await boot();

    const obs = { image: '/photos/a.jpg', image_time: '2024-05-01T10:00:00' };
    expect(observationIdentityParts(obs)).toEqual({ image: 'a.jpg', time: '2024-05-01T10:00:00' });
    expect(observationIdentityParts(null)).toEqual({ image: '', time: '' });
    expect(hashObservationKey('abc')).toBe(hashObservationKey('abc'));
    expect(observationKey(obs)).toBe('a.jpg|2024-05-01T10:00:00');
    expect(getObservationDate(obs)).toBeInstanceOf(Date);
    expect(getObservationDate({})).toBeNull();

    expect(getObservationBucket({ image_time: '2024-05-01T07:00:00' })).toMatchObject({ id: 'morning' });
    expect(getObservationBucket({ image_time: '2024-05-01T13:00:00' })).toMatchObject({ id: 'afternoon' });
    expect(getObservationBucket({ image_time: '2024-05-01T19:00:00' })).toMatchObject({ id: 'evening' });
    expect(getObservationBucket({ image_time: '2024-05-01T02:00:00' })).toMatchObject({ id: 'night' });
    expect(getObservationBucket({})).toMatchObject({ id: 'needs-timestamp-review', review: true });
  });

  it('labels environment target sources', async () => {
    const app = await boot();
    expect(sourceLabelForEnvironmentTargets('llm_generated')).toBe('AI generated, pending keeper save');
    expect(sourceLabelForEnvironmentTargets('generated_reviewed')).toBe('AI generated, keeper-reviewed');
    expect(sourceLabelForEnvironmentTargets('care_profile_applied')).toBe('Care profile range, pending keeper save');
    expect(sourceLabelForEnvironmentTargets('care_profile_reviewed')).toBe('Care profile range, keeper-reviewed');
    expect(sourceLabelForEnvironmentTargets('manual')).toBe('manual');
    expect(sourceLabelForEnvironmentTargets(undefined)).toBe('manual');
    expect(persistedEnvironmentTargetSource('care_profile_applied')).toBe('care_profile_reviewed');
    expect(persistedEnvironmentTargetSource('llm_generated')).toBe('generated_reviewed');
  });

  it('parses and formats lighting/schedule clock values', async () => {
    const app = await boot();

    expect(finiteOrNull('3.5')).toBe(3.5);
    expect(finiteOrNull('bad')).toBeNull();
    expect(minutesToInputTime(90)).toBe('01:30');
    expect(minutesToInputTime(-30)).toBe('23:30');
    expect(minutesToInputTime('bad')).toBe('');

    expect(parseClockMinutes('7:30am')).toBe(450);
    expect(parseClockMinutes('7:30pm')).toBe(19 * 60 + 30);
    expect(parseClockMinutes('12am')).toBe(0);
    expect(parseClockMinutes('bad')).toBeNull();
    expect(parseClockParts('25', '0', '')).toBeNull();
    expect(clockMatches('7am-9am')).toHaveLength(2);
    expect(parseDurationMinutes('90 minutes')).toBe(90);
    expect(parseDurationMinutes('2 hours')).toBe(120);
    expect(parseDurationMinutes('30 seconds')).toBe(0.5);
    expect(parseDurationMinutes('bad')).toBeNull();

    const range = parseClockRange({ time: '7am-9am' });
    expect(range).toEqual({ startMin: 420, endMin: 540 });
    expect(parseClockRange({ time: '10pm', duration: '2 hours' })).toEqual({ startMin: 1320, endMin: 1440 });
    expect(parseClockRange({ time: '' })).toBeNull();

    expect(eventLabelForMinutes(90)).toBe('01:30');
    expect(eventColorForRole('unknown-role', 'fallback', resolveChartColor)).toBe('fallback');
    expect(eventMinuteOfDay('2024-05-01T01:30:00')).toBe(90);
    expect(eventMinuteOfDay(null)).toBeNull();
    expect(eventRangeMinutes({ starts_at: '2024-05-01T01:30:00', ends_at: '2024-05-01T02:00:00' }))
      .toEqual({ startMin: 90, endMin: 120 });
    expect(eventRangeMinutes({})).toBeNull();

    expect(pctInRange([1, 2, 3], { min: 1, max: 2 })).toBe(67);
    expect(pctInRange([], { min: 1, max: 2 })).toBeNull();
    expect(pctInRange([1], null)).toBeNull();
  });

  it('computes schedule entries and lighting windows', async () => {
    const app = await boot();

    const entry = scheduleEntryForForm({ time: '7am-9am', label: 'Main', action: 'on' });
    expect(entry).toMatchObject({ label: 'Main', start_time: '07:00', end_time: '09:00' });
    expect(scheduleEntryForForm()).toMatchObject({ label: '', start_time: '' });
    expect(parseOptionalRowPercent('50')).toBe(50);
    expect(parseOptionalRowPercent('150')).toBe(100);
    expect(parseOptionalRowPercent('bad', 42)).toBe(42);

    const baseline = {
      schedules: {
        main_lights: [{ start_time: '07:00', end_time: '19:00', action: 'on' }]
      }
    };
    expect(lightingWindowMinutes(baseline)).toEqual({ start: 420, end: 1140 });
    expect(lightingWindowMinutes({})).toEqual({ start: 420, end: 1140 });
    expect(isDayLabel('08:00', baseline)).toBe(true);
    expect(isDayLabel('22:00', baseline)).toBe(false);
    expect(isDayLabel('no-time-label', baseline)).toBe(true);

    const targets = { tempDay: { min: 22, max: 28 }, tempNight: { min: 18, max: 21 } };
    expect(tempRangeForLabel('08:00', targets, baseline, appContext.state.activeTrendRange)).toEqual(targets.tempDay);
    expect(tempRangeForLabel('22:00', targets, baseline, appContext.state.activeTrendRange)).toEqual(targets.tempNight);
    expect(tempRangeForLabel('08:00', { tempDay: targets.tempDay }, baseline, appContext.state.activeTrendRange)).toEqual(targets.tempDay);
    expect(tempRangeForLabel('08:00', {}, baseline, appContext.state.activeTrendRange)).toBeNull();
    expect(tempRangeForLabel('08:00', targets, baseline, '1d')).toEqual(targets.tempDay);
    expect(humidityRangeForLabel('08:00', { humidityDay: { min: 60, max: 75 }, humidityNight: { min: 75, max: 90 } }, baseline, '1d')).toEqual({ min: 60, max: 75 });
    expect(humidityRangeForLabel('08:00', { humidityDay: { min: 60, max: 75 }, humidityNight: { min: 75, max: 90 } }, baseline, '30d')).toBeNull();
    expect(humidityRangeForLabel('08:00', { humidityDay: { min: 60, max: 80 }, humidityNight: { min: 60, max: 80 } }, baseline, '30d')).toEqual({ min: 60, max: 80 });

    const overlayBaseline = {
      schedules: {
        main_lights: [{ time: '7am-7pm', action: 'on' }]
      }
    };
    const events = buildScheduleOverlayEvents(overlayBaseline, []);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: 'Lights', kind: 'span', startMin: 420, endMin: 1140 });
    expect(buildScheduleOverlayEvents({}, [])).toEqual([]);

    const summary = scheduleSummaryRows(overlayBaseline, { resolveColor: resolveChartColor });
    expect(summary).toHaveLength(1);
    expect(summary[0]).toMatchObject({ type: 'Lights' });

    expect(buildScheduleOverlayEventsFromPayload({ events: [] })).toEqual([]);
    const payloadEvents = buildScheduleOverlayEventsFromPayload({
      events: [{ type: 'fog', starts_at: '2024-05-01T01:30:00', ends_at: '2024-05-01T02:00:00', is_duration: true, label: 'Fog' }]
    });
    expect(payloadEvents).toHaveLength(1);
    expect(payloadEvents[0]).toMatchObject({ type: 'fog', kind: 'span' });

    const rows = environmentEventSummaryRows({
      events: [{ type: 'fog', starts_at: '2024-05-01T01:30:00', ends_at: '2024-05-01T02:00:00', label: 'Fog' }]
    }, { resolveColor: resolveChartColor });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ type: 'fog' });
  });


  it('converts and formats temperature values across units', async () => {
    const app = await boot();

    expect(currentTemperatureUnit()).toBe('c');
    expect(unitLabel(currentTemperatureUnit())).toBe('°C');
    expect(convertTempC(20, currentTemperatureUnit())).toBe(20);
    expect(convertDeltaC(5, currentTemperatureUnit())).toBe(5);
    expect(convertTempC(null, currentTemperatureUnit())).toBeNull();

    app.__setCurrentConfigForTest({ temperatureUnit: 'f' });
    expect(currentTemperatureUnit()).toBe('f');
    expect(unitLabel(currentTemperatureUnit())).toBe('°F');
    expect(convertTempC(0, currentTemperatureUnit())).toBe(32);
    expect(convertDeltaC(5, currentTemperatureUnit())).toBeCloseTo(9);
    expect(formatConvertedTempF(0)).toBe('32');
    expect(formatConvertedTempF(21.11)).toBe('70');
    expect(formatConvertedDeltaF('+5')).toBe('+9');
    expect(formatConvertedDeltaF(5)).toBe('9');
    expect(looksLikeTemperatureDeltaContext('gradient of 5', '5', 12, 13)).toBe(true);
    expect(looksLikeTemperatureDeltaContext('temp is 20', '20', 8, 10)).toBe(false);
    expect(convertCelsiusTextToFahrenheit('20-25°C gradient')).toContain('°F');
    expect(convertCelsiusTextToFahrenheit('20°C')).toBe('68 °F');
    expect(displayTemperatureText('20°C', 'c', currentTemperatureUnit())).toBe('68 °F');
    app.__setCurrentConfigForTest(null);
    expect(currentTemperatureUnit()).toBe('c');
    expect(displayTemperatureText('20°C', 'c', currentTemperatureUnit())).toBe('20°C');
  });

  it('renders identical day/night temperature targets as a non-24h sensor target band', async () => {
    const app = await boot();
    app.__setActiveTrendRangeForTest('30d');
    document.body.innerHTML += `
      <div id="sensor-trends-state"></div>
      <div id="sensor-trends-grid">
        <canvas id="chart-sensor-temp"></canvas>
        <canvas id="chart-sensor-humidity"></canvas>
        <canvas id="chart-sensor-gradient"></canvas>
      </div>
      <p id="sensor-trends-meta"></p>
      <div id="sensor-delta-card"><canvas id="chart-sensor-delta"></canvas></div>
      <div id="sensor-insights"></div>
    `;
    HTMLCanvasElement.prototype.getContext = function getContext() {
      return { canvas: this };
    };
    const chartConfigs = [];
    global.Chart = function MockChart(ctx, config) {
      chartConfigs.push({ ctx, config });
      this.canvas = ctx.canvas;
      this.data = config.data;
      this.options = config.options;
      this.destroy = vi.fn();
      this.update = vi.fn();
      this.isDatasetVisible = () => true;
      this.setDatasetVisibility = vi.fn();
    };

    await renderSensorTrendCharts({
      range: '30d',
      aggregation: 'daily averages',
      metadata: {
        ambient_available: false,
        source_policy: 'restored_sensor_cache',
        live_pi_unavailable: true,
        cache_partial: true,
        cache_days: 1,
        cache_expected_days: 30
      },
      probe_labels: [],
      buckets: [{ label: '2026-07-05', temp_c: 24, humidity_pct: 70 }]
    }, {
      environment_targets: {
        temperature_day: { min_c: 22, max_c: 26 },
        temperature_night: { min_c: 22, max_c: 26 },
        humidity_day: { min_pct: 60, max_pct: 80 }
      }
    });

    const tempConfig = chartConfigs[0].config;
    expect(tempConfig.options.plugins.telemetryOverlays.targetBands).toEqual([
      expect.objectContaining({ min: 22, max: 26 })
    ]);
    expect(document.getElementById('sensor-trends-meta').textContent).toContain('restored local cache');
    expect(document.getElementById('sensor-trends-state').textContent).toContain('Showing restored sensor history from local cache');
    expect(document.getElementById('sensor-trends-state').textContent).toContain('Instrumentation gap');
    expect(document.getElementById('sensor-trends-state').textContent).toContain('Room Reference delta unavailable');
  });

  it('does not render a non-24h sensor target band for split day/night temperature targets', async () => {
    const app = await boot();
    app.__setActiveTrendRangeForTest('30d');
    document.body.innerHTML += `
      <div id="sensor-trends-state"></div>
      <div id="sensor-trends-grid">
        <canvas id="chart-sensor-temp"></canvas>
        <canvas id="chart-sensor-humidity"></canvas>
        <canvas id="chart-sensor-gradient"></canvas>
      </div>
      <p id="sensor-trends-meta"></p>
      <div id="sensor-delta-card"><canvas id="chart-sensor-delta"></canvas></div>
      <div id="sensor-insights"></div>
    `;
    HTMLCanvasElement.prototype.getContext = function getContext() {
      return { canvas: this };
    };
    const chartConfigs = [];
    global.Chart = function MockChart(ctx, config) {
      chartConfigs.push({ ctx, config });
      this.canvas = ctx.canvas;
      this.data = config.data;
      this.options = config.options;
      this.destroy = vi.fn();
      this.update = vi.fn();
      this.isDatasetVisible = () => true;
      this.setDatasetVisibility = vi.fn();
    };

    await renderSensorTrendCharts({
      range: '30d',
      aggregation: 'daily averages',
      metadata: { ambient_available: false },
      probe_labels: [],
      buckets: [{ label: '2026-07-05', temp_c: 24, humidity_pct: 70 }]
    }, {
      environment_targets: {
        temperature_day: { min_c: 22, max_c: 26 },
        temperature_night: { min_c: 18, max_c: 21 }
      }
    });

    expect(chartConfigs[0].config.options.plugins.telemetryOverlays.targetBands).toEqual([]);
  });

  it('resolves theme colors and chart palette from CSS variables', async () => {
    const app = await boot();

    expect(readThemeColor('--nonexistent-var', 'fallback')).toBe('fallback');
    expect(cssChartColor(appContext, '--nonexistent-var', 'fallback')).toBe('fallback');
    const palette = chartPalette(appContext);
    expect(palette).toMatchObject({ text: expect.any(String), grid: expect.any(String) });
  });

  it('formats timelapse metadata and cache-busted URLs', async () => {
    const app = await boot();

    expect(formatTimelapseVideoSize(500)).toBe('500 B');
    expect(formatTimelapseVideoSize(2048)).toBe('2.0 KB');
    expect(formatTimelapseVideoSize(0)).toBe('');
    expect(formatTimelapseVideoSize(NaN)).toBe('');

    expect(formatTimelapseGeneratedAt(0)).toBe('');
    expect(formatTimelapseGeneratedAt('not-a-date')).toBe('');
    expect(formatTimelapseGeneratedAt('2024-05-01T12:00:00')).toEqual(expect.any(String));

    expect(timelapseUrlWithCacheBust('/a.mp4', { mtime: 123 })).toBe('/a.mp4?v=123');
    expect(timelapseUrlWithCacheBust('/a.mp4?x=1', { size: 456 })).toBe('/a.mp4?x=1&v=456');
    expect(mediaUrlWithCacheBust('', 1)).toBe('');
    expect(mediaUrlWithCacheBust('/a.jpg', 1)).toBe('/a.jpg?v=1');

    updateTimelapsePlayer('/timelapse.mp4', { mtime: 123, size: 1024 }, false, '/api/images/timelapse/2026/06/18/frame.jpg');
    expect(document.getElementById('timelapse-player').poster).toContain('/api/images/timelapse/2026/06/18/frame.jpg?v=123');
    expect(document.querySelector('.timelapse-poster-unavailable')).toBeNull();

    updateTimelapsePlayer('/timelapse.mp4', { mtime: 456, size: 2048 }, false, '/api/images/uploaded/uploaded_1.jpg');
    expect(document.getElementById('timelapse-player').poster).toContain('/api/images/uploaded/uploaded_1.jpg?v=456');
    expect(document.querySelector('.timelapse-poster-unavailable')).toBeNull();
  });

});
