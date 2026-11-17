'use strict';

const { types } = require('util');
const COMMAND_STOPS = Object.freeze(['none', 'abort', 'timeout', 'stdout-limit', 'stderr-limit',
  'spawn-error', 'stdout-error', 'stderr-error', 'input-error', 'input-incomplete', 'unknown']);
const COMMAND_CLOSES = Object.freeze(['seen', 'unconfirmed', 'not-started']);
const COMMAND_SIGNALS = Object.freeze(['SIGABRT', 'SIGALRM', 'SIGBUS', 'SIGCHLD', 'SIGCONT', 'SIGFPE',
  'SIGHUP', 'SIGILL', 'SIGINT', 'SIGIO', 'SIGKILL', 'SIGPIPE', 'SIGPOLL', 'SIGPROF', 'SIGPWR',
  'SIGQUIT', 'SIGSEGV', 'SIGSTOP', 'SIGSYS', 'SIGTERM', 'SIGTRAP', 'SIGTSTP', 'SIGTTIN',
  'SIGTTOU', 'SIGURG', 'SIGUSR1', 'SIGUSR2', 'SIGVTALRM', 'SIGXCPU', 'SIGXFSZ']);
const HOOK_STAGES = Object.freeze(['outgoing-context', 'supervision', 'pre-push', 'result', 'acceptance', 'witness', 'close']);
const FAILURE_BOUNDARIES = Object.freeze(['effect', 'response', 'postcheck', 'unknown']);
const DIAGNOSTIC_KEYS = Object.freeze(['diagnosticVersion', 'failureBoundary', 'commandStop', 'commandClose',
  'commandExitCode', 'commandSignal', 'hookStage']);
const attachedDiagnostics = new WeakMap();
const hasOwn = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
const objectReference = value => value !== null && (typeof value === 'object' || typeof value === 'function');

function commandDiagnostic(value) {
  const fields = ownData(value, ['commandStop', 'commandClose', 'commandExitCode', 'commandSignal']);
  if (!fields || !COMMAND_STOPS.includes(fields.commandStop) || !COMMAND_CLOSES.includes(fields.commandClose)) return null;
  const result = { commandStop: fields.commandStop, commandClose: fields.commandClose };
  if (fields.commandClose === 'seen') {
    if (fields.commandExitCode !== undefined) {
      if (!Number.isInteger(fields.commandExitCode) || fields.commandExitCode < 0 || fields.commandExitCode > 255) return null;
      result.commandExitCode = fields.commandExitCode;
    }
    if (fields.commandSignal !== undefined) {
      if (!COMMAND_SIGNALS.includes(fields.commandSignal)) return null;
      result.commandSignal = fields.commandSignal;
    }
  } else if (fields.commandExitCode !== undefined || fields.commandSignal !== undefined) return null;
  return Object.freeze(result);
}

function ownData(value, allowed) {
  try {
    if (!value || typeof value !== 'object' || types.isProxy(value)) return null;
    const descriptors = Object.getOwnPropertyDescriptors(value);
    const result = Object.create(null);
    for (const key of Object.keys(descriptors)) {
      if (!allowed.includes(key)) continue;
      const descriptor = descriptors[key];
      if (!hasOwn(descriptor, 'value')) return null;
      const item = descriptor.value;
      if (item !== undefined && !['string', 'number', 'boolean'].includes(typeof item)) return null;
      result[key] = item;
    }
    return result;
  } catch (_) { return null; }
}

function attachCommandDiagnostic(error, value) {
  if (objectReference(error)) {
    const projected = commandDiagnostic(value);
    if (projected) attachedDiagnostics.set(error, projected);
  }
  return error;
}

function attachHookStage(error, hookStage) {
  if (!objectReference(error) || !HOOK_STAGES.includes(hookStage)) return error;
  const previous = attachedDiagnostics.get(error);
  const result = {};
  if (previous && hasOwn(previous, 'commandStop')) {
    result.commandStop = previous.commandStop;
    result.commandClose = previous.commandClose;
    if (hasOwn(previous, 'commandExitCode')) result.commandExitCode = previous.commandExitCode;
    if (hasOwn(previous, 'commandSignal')) result.commandSignal = previous.commandSignal;
  }
  result.hookStage = hookStage;
  attachedDiagnostics.set(error, Object.freeze(result));
  return error;
}

function terminalFailureData(error, failureBoundary) {
  const result = { diagnosticVersion: 1,
    failureBoundary: FAILURE_BOUNDARIES.includes(failureBoundary) ? failureBoundary : 'unknown' };
  const attached = objectReference(error) ? attachedDiagnostics.get(error) : undefined;
  if (attached && hasOwn(attached, 'commandStop')) {
    result.commandStop = attached.commandStop;
    result.commandClose = attached.commandClose;
    if (hasOwn(attached, 'commandExitCode')) result.commandExitCode = attached.commandExitCode;
    if (hasOwn(attached, 'commandSignal')) result.commandSignal = attached.commandSignal;
  }
  if (attached && HOOK_STAGES.includes(attached.hookStage)) result.hookStage = attached.hookStage;
  return Object.freeze(result);
}

function assertTerminalFailureData(value, phase, fail) {
  const hasDiagnostic = DIAGNOSTIC_KEYS.some(key => Object.hasOwn(value, key));
  if (!hasDiagnostic) return;
  if (phase !== 'terminal' || value.diagnosticVersion !== 1 ||
      !FAILURE_BOUNDARIES.includes(value.failureBoundary)) fail();
  const hasCommand = ['commandStop', 'commandClose', 'commandExitCode', 'commandSignal'].some(key => Object.hasOwn(value, key));
  if (hasCommand) {
    if (!COMMAND_STOPS.includes(value.commandStop) || !COMMAND_CLOSES.includes(value.commandClose)) fail();
    if (Object.hasOwn(value, 'commandExitCode') &&
        (!Number.isInteger(value.commandExitCode) || value.commandExitCode < 0 || value.commandExitCode > 255
          || value.commandClose !== 'seen')) fail();
    if (Object.hasOwn(value, 'commandSignal') &&
        (!COMMAND_SIGNALS.includes(value.commandSignal) || value.commandClose !== 'seen')) fail();
    if (value.commandClose !== 'seen' &&
        (Object.hasOwn(value, 'commandExitCode') || Object.hasOwn(value, 'commandSignal'))) fail();
  } else if (Object.hasOwn(value, 'commandStop') || Object.hasOwn(value, 'commandClose')) fail();
  if (Object.hasOwn(value, 'hookStage') && !HOOK_STAGES.includes(value.hookStage)) fail();
}

function hookFailureDocument(input) {
  const fields = ownData(input, ['operationId', 'requestIdentity', 'hookStage']);
  const operationId = fields?.operationId, requestIdentity = fields?.requestIdentity, hookStage = fields?.hookStage;
  if (typeof operationId !== 'string' || !/^[a-f0-9]{32}$/.test(operationId)
      || typeof requestIdentity !== 'string' || !/^[a-f0-9]{64}$/.test(requestIdentity)
      || !HOOK_STAGES.includes(hookStage)) return null;
  return Object.freeze({ version: 1, kind: 'hook-failure', operationId, requestIdentity, hookStage });
}

function validateHookFailureDocument(value, expected) {
  try {
    const fields = ownData(value, ['version', 'kind', 'operationId', 'requestIdentity', 'hookStage']);
    const binding = ownData(expected, ['operationId', 'requestIdentity']);
    if (!fields || !binding || types.isProxy(value) || Object.keys(Object.getOwnPropertyDescriptors(value)).sort().join(',') !==
        'hookStage,kind,operationId,requestIdentity,version' || Object.keys(fields).length !== 5 ||
        fields.version !== 1 || fields.kind !== 'hook-failure' ||
        fields.operationId !== binding.operationId || fields.requestIdentity !== binding.requestIdentity ||
        !HOOK_STAGES.includes(fields.hookStage)) return null;
    return Object.freeze({ version: 1, kind: 'hook-failure',
      operationId: fields.operationId, requestIdentity: fields.requestIdentity, hookStage: fields.hookStage });
  } catch (_) { return null; }
}

module.exports = {
  COMMAND_STOPS, COMMAND_CLOSES, COMMAND_SIGNALS, HOOK_STAGES, FAILURE_BOUNDARIES, DIAGNOSTIC_KEYS,
  commandDiagnostic, attachCommandDiagnostic, attachHookStage, terminalFailureData,
  assertTerminalFailureData, hookFailureDocument, validateHookFailureDocument
};
