import { describe, expect, it } from 'vitest';
import {
  sensorDeltaSummaryText,
  sensorHumiditySummaryText,
  sensorTempSummaryText
} from '../../public/app/features/trends/sensor-charts.js';

const ctx = {
  state: {},
  deps: {
    temperatureUnit: () => 'c',
    convertTempC: value => value,
    convertDeltaC: value => value
  }
};

describe('accessible Trends summaries', () => {
  it('summarizes probe-only temperature and humidity with source rows kept distinct', () => {
    const buckets = [{
      temp_c: null,
      humidity_pct: null,
      probes: {
        warm: { temp_c: 28, humidity_pct: 60 },
        cool: { temp_c: 22, humidity_pct: 80 }
      }
    }];
    const metadata = { usable_rows: 12 };
    const temp = sensorTempSummaryText(ctx, buckets, metadata);
    const humidity = sensorHumiditySummaryText(buckets, metadata);
    expect(temp).toContain('probe mean 25 °C (min 22, max 28) across 2 probe readings (2 probe series)');
    expect(temp).toContain('(12 source rows)');
    expect(humidity).toContain('probe mean 70% RH (min 60, max 80) across 2 probe readings (2 probe series)');
    expect(humidity).toContain('(12 source rows)');
  });

  it('uses the latest available room delta before a trailing gap', () => {
    const summary = sensorDeltaSummaryText(ctx, [
      { ambient_temp_delta_c: 3.5, ambient_humidity_delta_pct: null },
      { ambient_temp_delta_c: null, ambient_humidity_delta_pct: null }
    ], { ambient_available: true });
    expect(summary).toContain('Latest available room comparison');
    expect(summary).toContain('enclosure 4 °C vs room');
    expect(summary).toContain('humidity delta unavailable');
    expect(summary).not.toContain('—%');
  });

  it('distinguishes aggregate buckets from source rows', () => {
    const buckets = [
      { temp_c: 24, humidity_pct: 60 },
      { temp_c: 26, humidity_pct: 64 }
    ];
    const metadata = { usable_rows: 48 };
    expect(sensorTempSummaryText(ctx, buckets, metadata))
      .toContain('across 2 aggregate buckets (48 source rows)');
    expect(sensorHumiditySummaryText(buckets, metadata))
      .toContain('across 2 aggregate buckets (48 source rows)');
  });
});
