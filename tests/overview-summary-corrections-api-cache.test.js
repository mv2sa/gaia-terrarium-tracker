'use strict';

const {
  fs, path, express, request, createOverviewService, createSensorsService, createOverviewRouter,
  createPiClient, buildOverviewSensorSummary, DAY_MS, createSummaryEnvelope, SummarySourceOverflowError,
  readSensorCacheForDates, readSensorCacheRange, createScope, createConfig
} = require('./helpers/overview-summary-corrections-fixture');

describe('Overview summary API and cache corrections', () => {
  describe('P2: Units checking and physical bounds', () => {
    const descriptor = { series_id: 'temp_1', recorded_label: 'Canopy' };
    const window = { start_ms: 1_700_000_000_000 - DAY_MS, end_ms: 1_700_000_000_000 };
    const selection = { meanProbes: [{ terrarium: 'terra-1', label: 'Canopy' }] };

    test('row-level temp_c: F masked by reading humidity-only units is excluded', async () => {
      const historyResult = {
        terrariumHistory: {
          contract_version: 2,
          probe_series: [descriptor],
          rows: [
            {
              timestamp: new Date(window.start_ms + 1000).toISOString(),
              units: { temp_c: 'F' }, // row declares Fahrenheit
              readings: {
                temp_1: {
                  temp_c: 75,
                  humidity_pct: 50,
                  units: { humidity_pct: '%' } // reading only mentions humidity
                }
              }
            }
          ]
        },
        metadata: { source_policy: 'pi_sensor_history', available: true }
      };

      const summary = await buildOverviewSensorSummary({
        terrariumId: 'terra-1',
        selection,
        selectionKey: 'key',
        window,
        historyResult
      });

      // Temperature excluded due to row-level Fahrenheit
      expect(summary.metrics.temperature.contributors[0].reason).toBe('incompatible_unit');
      expect(summary.metrics.temperature.value).toBeNull();
      // Humidity has valid % units and is not excluded by temperature's unit fault
      expect(summary.metrics.humidity.contributors[0].reason).not.toBe('incompatible_unit');
    });

    test('descriptor-level temp_c: F masked by reading empty units is excluded', async () => {
      const fDescriptor = { ...descriptor, units: { temp_c: 'F' } };
      const historyResult = {
        terrariumHistory: {
          contract_version: 2,
          probe_series: [fDescriptor],
          rows: [
            {
              timestamp: new Date(window.start_ms + 1000).toISOString(),
              readings: {
                temp_1: {
                  temp_c: 75,
                  humidity_pct: 50,
                  units: {} // empty reading units object cannot mask descriptor
                }
              }
            }
          ]
        },
        metadata: { source_policy: 'pi_sensor_history', available: true }
      };

      const summary = await buildOverviewSensorSummary({
        terrariumId: 'terra-1',
        selection,
        selectionKey: 'key',
        window,
        historyResult
      });

      expect(summary.metrics.temperature.contributors[0].reason).toBe('incompatible_unit');
    });

    test('all valid levels across reading, row, and descriptor are accepted', async () => {
      const cDescriptor = { ...descriptor, units: { temp_c: 'celsius', humidity_pct: 'percent' } };
      const historyResult = {
        terrariumHistory: {
          contract_version: 2,
          probe_series: [cDescriptor],
          rows: [
            {
              timestamp: new Date(window.start_ms + 1000).toISOString(),
              units: { temp_c: '°C', humidity_pct: 'pct' },
              readings: {
                temp_1: {
                  temp_c: 25,
                  humidity_pct: 50,
                  units: { temp_c: 'C', humidity_pct: '%' }
                }
              }
            }
          ]
        },
        metadata: { source_policy: 'pi_sensor_history', available: true }
      };

      const summary = await buildOverviewSensorSummary({
        terrariumId: 'terra-1',
        selection,
        selectionKey: 'key',
        window,
        historyResult
      });

      expect(summary.metrics.temperature.contributors[0].reason).not.toBe('incompatible_unit');
      expect(summary.metrics.humidity.contributors[0].reason).not.toBe('incompatible_unit');
    });

    test('temperature of 90C WITHOUT unit fault is excluded by physical bound (-40..85C), not unit', async () => {
      const historyResult = {
        terrariumHistory: {
          contract_version: 2,
          probe_series: [descriptor],
          rows: [
            {
              timestamp: new Date(window.start_ms + 1000).toISOString(),
              readings: {
                temp_1: {
                  temp_c: 90, // Valid unit 'C' (default), but > 85 max physical bound
                  humidity_pct: 50
                }
              }
            }
          ]
        },
        metadata: { source_policy: 'pi_sensor_history', available: true }
      };

      const summary = await buildOverviewSensorSummary({
        terrariumId: 'terra-1',
        selection,
        selectionKey: 'key',
        window,
        historyResult
      });

      expect(summary.metrics.temperature.contributors[0].reason).toBe('out_of_range');
    });
  });

  describe('P2: Route error classification', () => {
    test('missing service returns redacted 503 OVERVIEW_SUMMARY_UNAVAILABLE', async () => {
      const app = express();
      app.use(createOverviewRouter({
        express,
        overviewService: { list: () => {} }, // sensorSummary missing
        resolveScope: () => ({ key: 'real', generation: 'g', demo: false })
      }));

      const res = await request(app)
        .get('/api/overview/sensor-summary?terrarium=terra-1&selection=' + 'a'.repeat(64));

      expect(res.status).toBe(503);
      expect(res.body).toEqual({ error: { code: 'OVERVIEW_SUMMARY_UNAVAILABLE' } });
    });

    test('unexpected scope / registry IO failure returns redacted 503 OVERVIEW_SUMMARY_UNAVAILABLE', async () => {
      const app = express();
      app.use(createOverviewRouter({
        express,
        overviewService: { list: () => {}, sensorSummary: async () => ({ status: 200, body: {} }) },
        resolveScope: () => ({ key: 'real', generation: 'g', demo: false }),
        resolveSummaryScope: () => {
          const err = new Error('Disk read EIO /var/lib/terrariums.json');
          err.code = 'EIO';
          throw err;
        }
      }));

      const res = await request(app)
        .get('/api/overview/sensor-summary?terrarium=terra-1&selection=' + 'a'.repeat(64));

      expect(res.status).toBe(503);
      expect(res.body).toEqual({ error: { code: 'OVERVIEW_SUMMARY_UNAVAILABLE' } });
    });

    test('malformed result from service returns redacted 503 OVERVIEW_SUMMARY_UNAVAILABLE', async () => {
      const app = express();
      app.use(createOverviewRouter({
        express,
        overviewService: { list: () => {}, sensorSummary: async () => ({ status: 500, body: { internal: 'leak' } }) },
        resolveScope: () => ({ key: 'real', generation: 'g', demo: false }),
        resolveSummaryScope: () => ({ key: 'real', generation: 'g', demo: false })
      }));

      const res = await request(app)
        .get('/api/overview/sensor-summary?terrarium=terra-1&selection=' + 'a'.repeat(64));

      expect(res.status).toBe(503);
      expect(res.body).toEqual({ error: { code: 'OVERVIEW_SUMMARY_UNAVAILABLE' } });
    });

    test('positively identified unknown terrarium returns 404 OVERVIEW_TERRARIUM_UNAVAILABLE', async () => {
      const app = express();
      app.use(createOverviewRouter({
        express,
        overviewService: { list: () => {}, sensorSummary: async () => ({ status: 404, body: { error: { code: 'OVERVIEW_TERRARIUM_UNAVAILABLE' } } }) },
        resolveScope: () => ({ key: 'real', generation: 'g', demo: false }),
        resolveSummaryScope: () => {
          const err = new Error('Not found');
          err.status = 404;
          err.code = 'OVERVIEW_TERRARIUM_UNAVAILABLE';
          throw err;
        }
      }));

      const res = await request(app)
        .get('/api/overview/sensor-summary?terrarium=unknown&selection=' + 'a'.repeat(64));

      expect(res.status).toBe(404);
      expect(res.body).toEqual({ error: { code: 'OVERVIEW_TERRARIUM_UNAVAILABLE' } });
    });

    test('preserves typed 409 and 503 without leaking raw details', async () => {
      const outcomes = [
        [409, 'OVERVIEW_SELECTION_CHANGED', null],
        [503, 'OVERVIEW_BUSY', '1'],
        [503, 'OVERVIEW_TIMEOUT', null]
      ];
      for (const [status, code, retryAfter] of outcomes) {
        const app = express();
        app.use(createOverviewRouter({
          express,
          overviewService: { list: () => {}, sensorSummary: async () => ({
            status, body: { error: { code } }, ...(retryAfter === '1' ? { retryAfter: 1 } : {})
          }) },
          resolveScope: () => ({ key: 'real', generation: 'g', demo: false }),
          resolveSummaryScope: () => ({ key: 'real', generation: 'g', demo: false })
        }));

        const res = await request(app)
          .get('/api/overview/sensor-summary?terrarium=terra-1&selection=' + 'a'.repeat(64));

        expect(res.status).toBe(status);
        expect(res.body).toEqual({ error: { code } });
        expect(res.headers['retry-after'] ?? null).toBe(retryAfter);
      }
    });
  });

  describe('DTO window authoritative serialization', () => {
    test('DTO window always serializes calculation interval [start_ms, end_ms), never widened range', async () => {
      const window = { start_ms: 1_700_000_000_000, end_ms: 1_700_000_000_000 + DAY_MS };
      const historyResult = {
        terrariumHistory: { contract_version: 2, probe_series: [], rows: [] },
        // History loader returned a widened 3-day window
        window: {
          start_at: new Date(window.start_ms - DAY_MS).toISOString(),
          end_at: new Date(window.end_ms + DAY_MS).toISOString(),
          duration_ms: 3 * DAY_MS
        },
        metadata: { source_policy: 'pi_sensor_history', available: true }
      };

      const summary = await buildOverviewSensorSummary({
        terrariumId: 'terra-1',
        selection: { meanProbes: [] },
        selectionKey: 'key',
        window,
        historyResult
      });

      expect(summary.window.start_at).toBe(new Date(window.start_ms).toISOString());
      expect(summary.window.end_at).toBe(new Date(window.end_ms).toISOString());
      expect(summary.window.duration_ms).toBe(DAY_MS);
      expect(Date.parse(summary.window.end_at) - Date.parse(summary.window.start_at)).toBe(DAY_MS);
    });
  });

  describe('Clock cache, TTL, eviction, and backward jumps', () => {
    test('deadline during final scope publication fence cannot cache late work', async () => {
      let simulatedNow = 1_700_000_000_000;
      let validations = 0;
      let acquisitions = 0;
      let resolveFinalValidation;
      let enteredFinalValidation;
      const finalValidationStarted = new Promise(resolve => { enteredFinalValidation = resolve; });
      const historyResult = {
        terrariumHistory: {
          contract_version: 2,
          probe_series: [{ series_id: 'canopy', recorded_label: 'Canopy' }],
          rows: [0, 1, 2, 3].map(index => ({
            timestamp: new Date(simulatedNow - 4 * 60_000 + index * 60_000).toISOString(),
            readings: { canopy: { temp_c: 25, humidity_pct: 60 } }
          }))
        },
        metadata: { source_policy: 'pi_sensor_history', available: true }
      };
      const overviewService = createOverviewService({
        listTerrariums: () => [{ id: 'terra-1', name: 'Terrarium 1', has_sensors: true, has_camera: false, has_live_camera: false, role: 'enclosure' }],
        readSensors: () => ({ status: 'available', probes: [] }),
        readTargets: () => null,
        readCameras: () => ({}),
        resolveMedia: () => ({ originalUrl: null, thumbnailUrl: null }),
        readConfig: () => createConfig(),
        historySource: 'pi_sensor_history',
        readSensorHistory: () => { acquisitions++; return historyResult; },
        validateScope: () => {
          validations++;
          if (validations === 3) {
            enteredFinalValidation();
            return new Promise(resolve => { resolveFinalValidation = resolve; });
          }
          return true;
        },
        now: () => simulatedNow,
        timezone: 'UTC',
        limits: { summaryDeadlineMs: 100 }
      });
      const scope = createScope();
      const selectionKey = require('../lib/overview-sensor-selection').overviewSensorSummaryKey(
        require('../lib/overview-sensor-selection').validateOverviewSensor(createConfig().overviewSensor, 'terra-1')
      );

      const firstPromise = overviewService.sensorSummary(scope, { terrarium: 'terra-1', selection: selectionKey });
      await finalValidationStarted;
      const first = await firstPromise;
      expect(first.status).toBe(503);
      expect(first.body.error.code).toBe('OVERVIEW_TIMEOUT');
      expect(acquisitions).toBe(1);

      // The final awaited scope check resolves true only after the caller has timed out.
      resolveFinalValidation(true);
      const second = await overviewService.sensorSummary(scope, { terrarium: 'terra-1', selection: selectionKey });
      expect(second.status).toBe(200);
      expect(acquisitions).toBe(2);
    });

    test('source overflow is redacted as unavailable and is not cached as a partial mean', async () => {
      let acquisitions = 0;
      const simulatedNow = 1_700_000_000_000;
      const overviewService = createOverviewService({
        listTerrariums: () => [{ id: 'terra-1', name: 'Terrarium 1', has_sensors: true, has_camera: false, has_live_camera: false, role: 'enclosure' }],
        readSensors: () => ({ status: 'available', probes: [] }),
        readTargets: () => null,
        readCameras: () => ({}),
        resolveMedia: () => ({ originalUrl: null, thumbnailUrl: null }),
        readConfig: () => createConfig(),
        historySource: 'pi_sensor_history',
        readSensorHistory: () => {
          acquisitions++;
          if (acquisitions === 1) throw new SummarySourceOverflowError('private source payload exceeded cap');
          return {
            terrariumHistory: { contract_version: 2, probe_series: [], rows: [] },
            metadata: { source_policy: 'pi_sensor_history', available: true }
          };
        },
        now: () => simulatedNow,
        timezone: 'UTC'
      });
      const scope = createScope();
      const selectionKey = require('../lib/overview-sensor-selection').overviewSensorSummaryKey(
        require('../lib/overview-sensor-selection').validateOverviewSensor(createConfig().overviewSensor, 'terra-1')
      );
      const first = await overviewService.sensorSummary(scope, { terrarium: 'terra-1', selection: selectionKey });
      expect(first.status).toBe(200);
      expect(first.body.status).toBe('unavailable');
      expect(first.body.reason).toBe('source_unavailable');
      expect(first.body.metrics.temperature.value).toBeNull();
      expect(first.body.metrics.humidity.value).toBeNull();
      const second = await overviewService.sensorSummary(scope, { terrarium: 'terra-1', selection: selectionKey });
      expect(second.status).toBe(200);
      expect(acquisitions).toBe(2);
    });

    test('exact 60s TTL, cache hit does no acquisition, error is not cached, backward clock jump evicts future window', async () => {
      let simulatedNow = 1_700_000_000_000;
      let acquisitions = 0;
      const clock = () => simulatedNow;

      const overviewService = createOverviewService({
        listTerrariums: () => [{ id: 'terra-1', name: 'Terrarium 1', has_sensors: true, has_camera: false, has_live_camera: false, role: 'enclosure' }],
        readSensors: () => ({ status: 'available', probes: [] }),
        readTargets: () => null,
        readCameras: () => ({}),
        resolveMedia: () => ({ originalUrl: null, thumbnailUrl: null }),
        readConfig: () => createConfig(),
        historySource: 'pi_sensor_history',
        readSensorHistory: () => {
          acquisitions++;
          return {
            terrariumHistory: {
              contract_version: 2,
              probe_series: [{ series_id: 'canopy', recorded_label: 'Canopy' }],
              rows: [{ timestamp: new Date(simulatedNow - 1000).toISOString(), readings: { canopy: { temp_c: 25, humidity_pct: 60 } } }]
            },
            metadata: { source_policy: 'pi_sensor_history', available: true }
          };
        },
        now: clock,
        timezone: 'UTC'
      });

      const scope = createScope();
      const selectionKey = require('../lib/overview-sensor-selection').overviewSensorSummaryKey(
        require('../lib/overview-sensor-selection').validateOverviewSensor(createConfig().overviewSensor, 'terra-1')
      );

      // Call 1: Miss -> Acquisition 1
      const res1 = await overviewService.sensorSummary(scope, { terrarium: 'terra-1', selection: selectionKey });
      expect(res1.status).toBe(200);
      expect(acquisitions).toBe(1);

      // Call 2 just before +60s: Hit within TTL -> No acquisition
      simulatedNow += 59_999;
      const res2 = await overviewService.sensorSummary(scope, { terrarium: 'terra-1', selection: selectionKey });
      expect(res2.status).toBe(200);
      expect(acquisitions).toBe(1);

      // At exactly +60s the entry expires (expiresAt <= now) -> Acquisition 2
      simulatedNow += 1;
      const res3 = await overviewService.sensorSummary(scope, { terrarium: 'terra-1', selection: selectionKey });
      expect(res3.status).toBe(200);
      expect(acquisitions).toBe(2);

      // Backward source clock jump: clock jumps back 10 minutes!
      simulatedNow -= 600_000;
      // Cached window ends in future relative to current backwards clock -> MUST NOT return cached window!
      const res4 = await overviewService.sensorSummary(scope, { terrarium: 'terra-1', selection: selectionKey });
      expect(res4.status).toBe(200);
      expect(acquisitions).toBe(3); // re-acquired!
    });

    test('129-entry eviction enforces 128 cache limit', async () => {
      let simulatedNow = 1_700_000_000_000;
      const clock = () => simulatedNow;
      let acquiredId = null;

      const terrariums = Array.from({ length: 130 }, (_, i) => ({
        id: `terra-${i}`,
        name: `Terrarium ${i}`,
        has_sensors: true,
        has_camera: false,
        has_live_camera: false,
        role: 'enclosure'
      }));

      const overviewService = createOverviewService({
        listTerrariums: () => terrariums,
        readSensors: () => ({ status: 'available', probes: [] }),
        readTargets: () => null,
        readCameras: () => ({}),
        resolveMedia: () => ({ originalUrl: null, thumbnailUrl: null }),
        readConfig: (_scope, id) => createConfig('mean', [{ terrarium: id, label: 'Canopy' }]),
        historySource: 'pi_sensor_history',
        readSensorHistory: (_scope, id) => {
          acquiredId = id;
          return {
            terrariumHistory: {
              contract_version: 2,
              probe_series: [{ series_id: 'canopy', recorded_label: 'Canopy' }],
              rows: [{ timestamp: new Date(simulatedNow - 1000).toISOString(), readings: { canopy: { temp_c: 25, humidity_pct: 60 } } }]
            },
            metadata: { source_policy: 'pi_sensor_history', available: true }
          };
        },
        now: clock,
        timezone: 'UTC'
      });

      const scope = createScope();
      // Populate 129 entries
      for (let i = 0; i <= 128; i++) {
        const id = `terra-${i}`;
        const key = require('../lib/overview-sensor-selection').overviewSensorSummaryKey(
          require('../lib/overview-sensor-selection').validateOverviewSensor(createConfig('mean', [{ terrarium: id, label: 'Canopy' }]).overviewSensor, id)
        );
        const res = await overviewService.sensorSummary({ ...scope, id, terrariumId: id }, { terrarium: id, selection: key });
        expect(res.status).toBe(200);
      }

      // Entry 0 should have been evicted when Entry 128 (129th entry) was added
      acquiredId = null;
      const id0 = 'terra-0';
      const key0 = require('../lib/overview-sensor-selection').overviewSensorSummaryKey(
        require('../lib/overview-sensor-selection').validateOverviewSensor(createConfig('mean', [{ terrarium: id0, label: 'Canopy' }]).overviewSensor, id0)
      );
      await overviewService.sensorSummary({ ...scope, id: id0, terrariumId: id0 }, { terrarium: id0, selection: key0 });
      // Was evicted so had to acquire again:
      expect(acquiredId).toBe('terra-0');
    });
  });
});
