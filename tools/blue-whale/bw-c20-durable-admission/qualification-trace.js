'use strict';

const path = require('path');
const { parseStraceOutput, ALL_FILTERED_SYSCALLS } = require('../bw-c20-source-proof/meter');
const { runBoundedCommand } = require('./qualification-command');

const EXTRA_CALLS = ['fcntl', 'flock', 'fsync', 'fdatasync', 'getdents64', 'rename', 'renameat', 'renameat2', 'unlink', 'unlinkat', 'close'];
const EXTRA_PATTERN = new RegExp(`\\b(${EXTRA_CALLS.join('|')})\\(`);

// Only the third-harness outer tracer detaches executable subtrees. Existing native
// engine tracers remain unchanged and own those detached subprocess measurements.
function runOuterTrace(options) {
  const args = [...options.args];
  const tracer = options.command === '/usr/bin/strace' ? 0 : args.indexOf('/usr/bin/strace');
  if (tracer >= 0) {
    const position = options.command === '/usr/bin/strace' ? 0 : tracer + 1;
    args.splice(position, 0, '-b', 'execve', '-T');
    const filter = args.findIndex(arg => arg === `trace=${ALL_FILTERED_SYSCALLS}`);
    if (filter < 0) throw new Error('Outer trace filter is missing; unsupported measurement configuration');
    args[filter] += `,${EXTRA_CALLS.join(',')}`;
  }
  return runBoundedCommand({ ...options, args });
}

function normalizeTraceResumes(text) {
  const lines = [];
  const pending = new Map();
  let incomplete = false;
  for (const raw of text.split('\n')) {
    const prefix = raw.match(/^(\d+\s+|\[pid\s+\d+\]\s+)/)?.[0] || '';
    const pid = prefix.trim() || 'main';
    const body = raw.slice(prefix.length);
    const unfinished = body.match(/^(\w+)\(.*<unfinished \.\.\.>$/);
    const resumed = body.match(/^<\.\.\. (\w+) resumed>(.*)$/);
    if (unfinished) {
      const key = `${pid}:${unfinished[1]}`;
      if (pending.has(key)) incomplete = true;
      pending.set(key, { index: lines.length, prefix, beginning: body.replace(/<unfinished \.\.\.>$/, '') });
      lines.push('');
    } else if (resumed) {
      const key = `${pid}:${resumed[1]}`;
      const start = pending.get(key);
      if (!start) { incomplete = true; lines.push(raw); }
      else { lines[start.index] = start.prefix + start.beginning + resumed[2]; pending.delete(key); }
    } else lines.push(raw);
  }
  return { text: lines.join('\n'), status: incomplete || pending.size ? 'INCOMPLETE' : 'COMPLETE',
    unresolvedCalls: pending.size, attribution: 'Completed calls belong to their observed start boundary' };
}

function contains(boundary, file) {
  const relative = path.relative(boundary, file);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function validRoles(roles) {
  const all = Object.values(roles).flat();
  if (!roles.source.length || all.some(item => !path.isAbsolute(item))) return false;
  return all.every((item, index) => all.every((other, second) => index === second ||
    (!contains(item, other) && !contains(other, item))));
}

function attributeTrace(text, { sourceBoundaries = [], witnessBoundaries = [], stagingBoundaries = [],
  sharedAuthorityDbBoundaries = [], metadataBoundaries = [], coordinationShm = [] } = {}) {
  const roles = { source: sourceBoundaries, witness: witnessBoundaries, staging: stagingBoundaries,
    sharedAuthorityDb: sharedAuthorityDbBoundaries, metadata: metadataBoundaries };
  const roleValidity = validRoles(roles);
  const extra = { lockingCalls: 0, syncCalls: 0, directoryCalls: 0, publicationCalls: 0,
    syscallSeconds: 0, mappedCoordinationCount: 0, mappedCoordinationExtentBytes: 0 };
  const payloadLines = [];
  for (const line of text.split('\n')) {
    const shm = coordinationShm.find(file => line.includes(`<${file}>`) && /\bmmap\(/.test(line));
    if (shm) {
      if (/=\s*-1\b/.test(line)) continue;
      const extent = Number(line.match(/\bmmap\([^,]*,\s*(\d+)/)?.[1]);
      extra.mappedCoordinationCount++;
      extra.mappedCoordinationExtentBytes += Number.isFinite(extent) ? extent : 0;
      continue; // Verified SQLite SHM coordination mapping, not measured payload memory reads.
    }
    const call = line.match(EXTRA_PATTERN)?.[1];
    if (!call) { payloadLines.push(line); continue; }
    if (/^(fcntl|flock)$/.test(call)) extra.lockingCalls++;
    else if (/^(fsync|fdatasync)$/.test(call)) extra.syncCalls++;
    else if (call === 'getdents64') extra.directoryCalls++;
    else if (call !== 'close') extra.publicationCalls++;
    extra.syscallSeconds += Number(line.match(/<([\d.]+)>$/)?.[1] || 0);
  }
  const payloadText = payloadLines.join('\n');
  const parsed = {};
  let complete = roleValidity;
  for (const [role, boundaries] of Object.entries(roles)) {
    if (!boundaries.length) { parsed[role] = null; continue; }
    parsed[role] = parseStraceOutput(payloadText, { sourceBoundary: boundaries, stagingBoundary: boundaries });
    complete &&= parsed[role].status === 'COMPLETE';
  }
  const union = Object.values(roles).flat();
  const aggregate = parseStraceOutput(payloadText, { sourceBoundary: union.length ? union : null,
    stagingBoundary: union.length ? union : null });
  complete &&= aggregate.status === 'COMPLETE';
  const bytes = (role, key) => complete && parsed[role] ? parsed[role][key] ?? null : null;
  const buckets = Object.fromEntries(Object.keys(roles).map(role => [role, {
    readBytes: bytes(role, 'source_reads_bytes'), writeBytes: bytes(role, 'staging_writes_bytes'),
    readCalls: parsed[role]?.source_reads_count ?? null, writeCalls: parsed[role]?.staging_writes_count ?? null,
    metadataCalls: parsed[role]?.source_metadata_calls ?? null
  }]));
  return { status: complete ? 'COMPLETE' : 'INCOMPLETE', boundariesValid: roleValidity, buckets, ...extra,
    sourceReadsBytes: buckets.source.readBytes, sourceReadsCount: buckets.source.readCalls,
    sourceMetadataCalls: buckets.source.metadataCalls, witnessReadsBytes: buckets.witness.readBytes,
    witnessReadsCount: buckets.witness.readCalls, witnessMetadataCalls: buckets.witness.metadataCalls,
    sharedAuthorityDbReadsBytes: buckets.sharedAuthorityDb.readBytes, sharedAuthorityDbIoLabeled: true,
    stagingReadsBytes: buckets.staging.readBytes, stagingWritesBytes: buckets.staging.writeBytes,
    stagingWritesCount: buckets.staging.writeCalls, stagingMetadataCalls: buckets.staging.metadataCalls,
    otherReadsBytes: complete ? aggregate.other_reads_bytes : null,
    otherWritesBytes: complete ? aggregate.other_writes_bytes : null,
    mmapSourceDetected: aggregate.mmap_source_detected, ioUringDetected: aggregate.io_uring_detected,
    ioUringAttempts: aggregate.io_uring_attempts, ioUringFailedAttempts: aggregate.io_uring_failed_attempts,
    unresolvedResumed: aggregate.unresolved_resumed, unfinishedRemaining: aggregate.unfinished_remaining,
    unparsedSourceCalls: aggregate.unparsed_source_calls, unknownSourceFds: aggregate.unknown_source_fds,
    traceLinesParsed: aggregate.trace_lines_parsed,
    measurementScope: 'Root Node and non-exec threads; native engine exec subtrees measured independently; namespace child CPU/RSS not measured' };
}

module.exports = { runOuterTrace, normalizeTraceResumes, attributeTrace };
