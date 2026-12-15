'use strict';

// Full-gate lane runner (#830, Project Roadrunner RR-03 / Gandalf GD-01).
//
// Only the verified full-snapshot run uses this module; diagnostic partial runs keep the
// synchronous stage runner. The cheap barrier stages run first as a fast validation lane
// (structure -> lint). Only after the cheap barrier passes, the independent heavy stages
// run as concurrent worker lanes (node, frontend, python). Inside a lane, stages keep the
// serial gate's semantics exactly: every command of a stage runs (within-stage full summary)
// and a failed stage ends its lane. Once any lane has failed, no lane starts another command;
// commands already running finish normally. Later stages (browser, then visual) run one after
// another only when every early lane passed. No cancellation policy lives here: an explicitly
// supplied AbortSignal is forwarded to that child, while the snapshot executable remains
// authoritative for descendant process-group cleanup (see snapshot-runner.js).
//
// Results are reported in canonical manifest order, never completion order, so full-gate
// acceptance compares exactly as it did for the serial runner.

const path = require('path');
const { spawn } = require('child_process');
const { commandsForStage, isBlocking, journeyOutput, visualOutput } = require('./command-manifest');

const BARRIER_LANES = Object.freeze([['structure', 'lint']]);
const WORKER_LANES = Object.freeze([['node'], ['frontend'], ['python']]);
const EARLY_LANES = Object.freeze([...BARRIER_LANES, ...WORKER_LANES]);
const MAX_LINE_BYTES = 64 * 1024;

function lanePlan(stageOrder) {
  const assigned = new Set();
  const barrier = BARRIER_LANES.map(lane => lane.filter(stage => stageOrder.includes(stage))).filter(lane => lane.length);
  for (const stage of barrier.flat()) assigned.add(stage);
  const workers = WORKER_LANES.map(lane => lane.filter(stage => stageOrder.includes(stage))).filter(lane => lane.length);
  for (const stage of workers.flat()) assigned.add(stage);
  const early = [...barrier, ...workers];
  const late = stageOrder.filter(stage => !assigned.has(stage));
  if (new Set(stageOrder).size !== stageOrder.length) throw new Error('Duplicate stage in manifest order.');
  return { barrier, workers, early, late };
}

function laneName(stages) { return stages.join('+'); }

// Only contiguous, output-isolated browser journeys and reviewed visual suites form concurrent batches.
// Smoke, diagnostic replacements and unisolated commands stay barriers.
function lateBatches(stage, commands) {
  const batches = [];
  for (const command of commands) {
    const output = stage === 'browser' ? journeyOutput(command.id)
      : stage === 'visual' ? visualOutput(command.id) : null;
    const parallel = Boolean(output && command.run.args.includes(`--output=${output}`));
    if (!parallel || !batches.at(-1)?.parallel) batches.push({ parallel, commands: [] });
    batches.at(-1).commands.push(command);
  }
  return batches;
}

// Line-prefixes one child stream onto a shared writable. Partial lines are held per stream and
// flushed at a bounded size; pausing on backpressure keeps memory bounded with a slow consumer.
function pipePrefixed(stream, prefix, out, onError) {
  let pending = '';
  const emit = text => {
    if (!text) return;
    try {
      if (out.write(text) === false) {
        stream.pause();
        out.once('drain', () => stream.resume());
      }
    } catch (error) { onError(error); }
  };
  const flushLines = () => {
    let index;
    let text = '';
    while ((index = pending.indexOf('\n')) !== -1) {
      text += `${prefix}${pending.slice(0, index + 1)}`;
      pending = pending.slice(index + 1);
    }
    if (pending.length > MAX_LINE_BYTES) { text += `${prefix}${pending}\n`; pending = ''; }
    emit(text);
  };
  stream.setEncoding('utf8');
  stream.on('data', chunk => { pending += chunk.replace(/\r(?!\n)/g, '\n'); flushLines(); });
  stream.on('error', onError);
  return () => { if (pending) emit(`${prefix}${pending}\n`); pending = ''; };
}

function spawnCommand(command, { env, cwd, out, inherit = false, nowImpl = Date.now, spawnImpl = spawn, signal } = {}) {
  return new Promise(resolve => {
    const startedAt = nowImpl();
    let error = null, settled = false, flushers = [];
    const finish = fields => {
      if (settled) return;
      settled = true;
      // Flush held tails first: a failed final write must turn the result into an error.
      for (const flush of flushers) flush();
      const failure = error && fields.status === 'pass' ? { status: 'error', error } : {};
      resolve({ id: command.id, durationMs: Math.max(0, nowImpl() - startedAt), ...fields, ...failure });
    };
    let child;
    try {
      const options = { cwd, env, stdio: ['ignore', inherit ? 'inherit' : 'pipe', inherit ? 'inherit' : 'pipe'] };
      if (signal !== undefined) options.signal = signal;
      child = spawnImpl(command.run.cmd, command.run.args, options);
    } catch (spawnError) {
      return finish({ status: 'error', signal: null, error: spawnError });
    }
    const prefix = `[${command.id}] `;
    const streamError = streamFailure => { error = error || streamFailure; };
    if (!inherit) flushers = [pipePrefixed(child.stdout, prefix, out, streamError), pipePrefixed(child.stderr, prefix, out, streamError)];
    child.on('error', spawnError => {
      error = error || spawnError;
      // A child that never started emits no further lifecycle events we can rely on.
      if (!child.pid) finish({ status: 'error', signal: null, error });
    });
    child.on('close', (code, signal) => {
      if (error) return finish({ status: 'error', signal: signal || null, exitCode: code, error });
      finish({ status: code === 0 && !signal ? 'pass' : 'fail', signal: signal || null, exitCode: code });
    });
  });
}

function validResult(command, result) {
  return Boolean(result) && result.id === command.id && ['pass', 'fail', 'error'].includes(result.status) &&
    Number.isFinite(result.durationMs) && result.durationMs >= 0 &&
    (result.status !== 'pass' || (result.exitCode === 0 && !result.signal && !result.error));
}

async function runLanes({ stageOrder, allCommands, cwd, envFor, out = process.stdout, runCommandImpl = spawnCommand,
  nowImpl = Date.now, onCommandStart = () => {}, onCommandEnd = () => {}, commandsForStageImpl = commandsForStage }) {
  const { barrier, workers, late } = lanePlan(stageOrder);
  const canonical = new Map(allCommands.map((command, index) => [command.id, index]));
  if (canonical.size !== allCommands.length) throw new Error('Duplicate command id in manifest.');
  const results = new Map();
  const started = new Set();
  const startedAt = nowImpl();
  let failed = false;

  async function runOne(command, stage, lane, inherit) {
    if (!canonical.has(command.id) || started.has(command.id)) throw new Error('Unregistered or repeated command.');
    started.add(command.id);
    await onCommandStart(command, stage);
    const result = await runCommandImpl(command, { env: envFor(command, stage, lane), cwd, out, inherit, nowImpl });
    const checked = validResult(command, result) ? result
      : { id: command.id, status: 'error', durationMs: Math.max(0, Number(result?.durationMs) || 0), signal: result?.signal || null };
    const recorded = { ...checked, label: command.id, blocking: isBlocking(command) };
    results.set(command.id, recorded);
    if (recorded.status !== 'pass' || recorded.signal) failed = true;
    await onCommandEnd(recorded, stage);
    return recorded;
  }

  async function runStageCommands(stage, lane, siblings) {
    let stageFailed = false;
    for (const command of commandsForStageImpl(stage)) {
      // Receipt gaps measure real progress. Drain competing heavy work even
      // when Jest failed and the Node stage must still finish its own summary.
      if (command.id === 'test-reports-liveness') await siblings;
      if (failed && !stageFailed) return false;
      const result = await runOne(command, stage, lane, false);
      if (result.status !== 'pass' || result.signal) stageFailed = true;
    }
    return !stageFailed;
  }

  // A lane stops before its next command once any lane failed; its own failed stage still
  // completes, matching the serial gate's within-stage full summary.
  async function runLane(stages, siblings) {
    const lane = laneName(stages);
    for (const stage of stages) {
      if (failed) return;
      if (!(await runStageCommands(stage, lane, siblings))) return;
    }
  }

  // Ordinary command failures are fulfilled results. A rejection is an internal runner fault:
  // surface it at once (siblings may never settle) so the executable kills its process group.
  //
  // Phase 1: Cheap barrier (structure -> lint) executes BEFORE heavy workers.
  await Promise.all(barrier.map(lane => runLane(lane)));

  // Phase 2: Concurrent heavy workers (node, frontend, python) only run if barrier passed.
  if (!failed) {
    const siblings = Promise.all(workers.filter(lane => !lane.includes('node')).map(lane => runLane(lane)));
    const node = workers.find(lane => lane.includes('node'));
    await Promise.all([siblings, node && runLane(node, siblings)]);
  }

  // Phase 3: finish the entire browser summary, then run visuals only on success.
  for (const stage of late) {
    if (failed) break;
    for (const batch of lateBatches(stage, commandsForStageImpl(stage))) {
      await Promise.all(batch.commands.map(command =>
        runOne(command, stage, batch.parallel ? command.id : stage, !batch.parallel)));
    }
  }
  const ordered = [...results.values()].sort((a, b) => canonical.get(a.id) - canonical.get(b.id));
  return { results: ordered, success: !failed && ordered.length === allCommands.length, wallTimeMs: Math.max(0, nowImpl() - startedAt) };
}

function laneTmpDir(tmpRoot, lane) { return path.join(tmpRoot, lane.replace(/[^a-z0-9+-]/gi, '_')); }

module.exports = { BARRIER_LANES, WORKER_LANES, EARLY_LANES, lanePlan, laneName, laneTmpDir, pipePrefixed, spawnCommand, validResult, runLanes };
