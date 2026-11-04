'use strict';

const fs = require('fs');
const path = require('path');
const express = require('express');
const request = require('supertest');
const { createOverviewService } = require('../../lib/services/overview');
const { createSensorsService } = require('../../lib/services/sensors');
const { createOverviewRouter } = require('../../routes/overview');
const { createPiClient } = require('../../lib/pi-fetch');
const { buildOverviewSensorSummary, DAY_MS } = require('../../lib/overview-sensor-summary');
const { createSummaryEnvelope, SummarySourceOverflowError } = require('../../lib/overview-summary-envelope');
const { readSensorCacheForDates, readSensorCacheRange } = require('../../lib/sensors-cache-reader');

function createScope(overrides = {}) {
  return {
    key: 'real',
    generation: 'gen-1',
    demo: false,
    id: 'terra-1',
    terrariumId: 'terra-1',
    ...overrides
  };
}

function createConfig(mode = 'mean', meanProbes = [{ terrarium: 'terra-1', label: 'Canopy' }]) {
  return {
    overviewSensor: {
      mode,
      meanProbes,
      selectedProbe: null
    }
  };
}

async function runPiSummaryQualification(outputPath) {
  if (typeof outputPath !== 'string' || !outputPath) throw new TypeError('Qualification output path is required.');
  const envelope = createSummaryEnvelope();
  const probeCount = 64;
  const labels = Array.from({ length: probeCount }, (_, index) => `Probe_${index}`);
  const endMs = Date.now();
  const startMs = endMs - DAY_MS;
  const rows = [];
  for (let minute = 0; minute <= 1440; minute++) {
    const probes = {};
    for (let index = 0; index < probeCount; index++) {
      probes[labels[index]] = { temp_c: 20 + index % 10, humidity_pct: 40 + index % 20 };
    }
    rows.push({ timestamp: new Date(startMs + minute * 60_000).toISOString(), probes });
  }
  const payload = JSON.stringify(rows);
  let fetchCount = 0;
  const piClient = createPiClient({ baseUrl: 'http://pi.mock', fetchImpl: async () => {
    fetchCount++;
    return new Response(payload, { status: 200, headers: { 'Content-Type': 'application/json' } });
  } });
  const sensors = createSensorsService({
    fs,
    path,
    terrariumIdPattern: /^[A-Za-z0-9_-]+$/,
    piClient,
    notesDir: `/tmp/overview-summary-qualification-${process.pid}`,
    selectedSource: 'pi',
    trendWindowResolver: { civilDate: at => new Date(at).toISOString().slice(0, 10) }
  });
  const startDate = new Date(startMs).toISOString().slice(0, 10);
  const endDate = new Date(endMs - 1).toISOString().slice(0, 10);
  const window = {
    start_ms: startMs,
    end_ms: endMs,
    duration_ms: DAY_MS,
    civil_start_date: startDate,
    civil_end_date: endDate,
    intersecting_dates: [...new Set([startDate, endDate])]
  };
  let yieldPoints = 0;
  const before = process.memoryUsage();
  const began = Date.now();
  const historyResult = await sensors.loadSensorHistoryWindow({
    window,
    tPaths: { terrarium: { id: 'terra-1', sensor_id: 'terra-1', has_sensors: true } },
    includeReference: false,
    includeEndBoundary: true,
    onProgress: () => { yieldPoints++; },
    yieldEventLoop: async () => { yieldPoints++; await new Promise(resolve => setImmediate(resolve)); },
    chunkTimeoutMs: 0,
    summary: true,
    preserveEvidence: true,
    envelope
  });
  const summary = await buildOverviewSensorSummary({
    terrariumId: 'terra-1',
    selection: { meanProbes: labels.map(label => ({ terrarium: 'terra-1', label })) },
    selectionKey: 'qualification-key',
    window,
    historyResult,
    yieldEventLoop: async () => { yieldPoints++; await new Promise(resolve => setImmediate(resolve)); }
  });
  const after = process.memoryUsage();
  const evidence = {
    payload_bytes_per_chunk: Buffer.byteLength(payload, 'utf8'),
    acquired_bytes: envelope.acquiredBytes,
    acquired_rows: envelope.acquiredRows,
    fetch_count: fetchCount,
    loaded_rows: historyResult.terrariumHistory.rows.length,
    summary_status: summary.status,
    temperature_count: summary.metrics.temperature.count,
    humidity_count: summary.metrics.humidity.count,
    elapsed_ms: Date.now() - began,
    rss_delta_bytes: after.rss - before.rss,
    heap_delta_bytes: after.heapUsed - before.heapUsed,
    yield_points: yieldPoints
  };
  fs.writeFileSync(outputPath, JSON.stringify(evidence));
}

module.exports = {
  fs,
  path,
  express,
  request,
  createOverviewService,
  createSensorsService,
  createOverviewRouter,
  createPiClient,
  buildOverviewSensorSummary,
  DAY_MS,
  createSummaryEnvelope,
  SummarySourceOverflowError,
  readSensorCacheForDates,
  readSensorCacheRange,
  createScope,
  createConfig
};

if (require.main === module) {
  runPiSummaryQualification(process.argv[2]).catch(error => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
