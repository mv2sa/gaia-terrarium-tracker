'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { rejectLinks } = require('./integrity');

function repositoryInventory(root) {
  let bytes = 0, files = 0;
  function walk(directory) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      rejectLinks(file);
      if (entry.isDirectory()) walk(file);
      else if (entry.isFile()) { files++; bytes += fs.statSync(file).size; }
      else throw new Error('Unsupported repository entry');
    }
  }
  walk(root);
  return { bytes, files, scope: 'metadata-only inventory, not source read-byte inference' };
}

function phaseSummary(phase) {
  if (!phase) return null;
  const io = phase.straceMetrics;
  return {
    status: io?.status || 'NOT_MEASURED',
    io,
    cpu_and_rss: phase.timeMetrics,
    elapsed_ms: phase.durationMs,
    hashed_bytes: phase.result?.worker_hash_bytes ?? null,
    instrumentation: phase.instrumentation,
    result: phase.result
  };
}

function sumPhases(phases) {
  const totals = { status: 'COMPLETE', phase_count: 0, logical_read_bytes: 0,
    logical_write_bytes: 0, source_read_bytes: 0, staging_write_bytes: 0,
    elapsed_ms: 0, user_cpu_s: 0, system_cpu_s: 0, max_process_rss_kib: 0,
    physical_bytes: null, physical_bytes_status: 'NOT_MEASURED' };
  for (const phase of Object.values(phases)) {
    if (!phase) continue;
    totals.phase_count++;
    const io = phase.io;
    if (!io || io.status !== 'COMPLETE') { totals.status = 'INCOMPLETE'; continue; }
    totals.source_read_bytes += io.source_reads_bytes;
    totals.staging_write_bytes += io.staging_writes_bytes;
    totals.logical_read_bytes += io.source_reads_bytes + io.staging_reads_bytes + io.other_reads_bytes;
    totals.logical_write_bytes += io.staging_writes_bytes + io.other_writes_bytes;
    totals.elapsed_ms += phase.elapsed_ms || 0;
    const resource = phase.cpu_and_rss;
    if (!resource || !Number.isFinite(resource.user_cpu_s) || !Number.isFinite(resource.sys_cpu_s)) totals.status = 'INCOMPLETE';
    else {
      totals.user_cpu_s += resource.user_cpu_s;
      totals.system_cpu_s += resource.sys_cpu_s;
      totals.max_process_rss_kib = Math.max(totals.max_process_rss_kib, resource.max_rss_kb || 0);
    }
  }
  if (totals.status !== 'COMPLETE') {
    for (const key of ['logical_read_bytes', 'logical_write_bytes', 'source_read_bytes', 'staging_write_bytes']) totals[key] = null;
  }
  return totals;
}

module.exports = { phaseSummary, sumPhases, repositoryInventory };
