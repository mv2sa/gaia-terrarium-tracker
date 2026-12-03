'use strict';

const { readReportDiagnosticProperty } = require('../report-failure-diagnostic');

const { parseIpcMessage, serializeIpcMessage, sanitizeErrorCode, sanitizeErrorMessage } = require('./ipc');
const { executeReportGeneration, executeReportDecode, executeInspectMetadata, executeProjectLatestReport } = require('./compute');

function runChildWorker(processTarget = process, injectedPorts = {}) {
  let seq = 1;

  function sendIpc(msg) {
    return new Promise((resolve, reject) => {
      if (typeof processTarget.send !== 'function') return reject(new Error('Report IPC unavailable.'));
      try { processTarget.send(serializeIpcMessage(msg), error => error ? reject(error) : resolve()); }
      catch (error) { reject(error); }
    });
  }

  processTarget.on('message', async (rawMsg) => {
    let msg;
    try {
      msg = parseIpcMessage(rawMsg);
    } catch (_parseErr) {
      await sendIpc({
        type: 'error',
        seq: seq++,
        jobId: rawMsg?.jobId || 'unknown',
        error: { code: 'IPC_PROTOCOL_ERROR', message: 'Malformed IPC message' }
      }).catch(() => {});
      if (typeof processTarget.exit === 'function') processTarget.exit(1);
      return;
    }

    if (msg.type === 'abort') {
      if (typeof processTarget.exit === 'function') processTarget.exit(0);
      return;
    }

    if (msg.type === 'job') {
      const jobId = msg.jobId;
      const { command, payload } = msg;

      const onProgress = (entry) => {
        void sendIpc({
          type: 'progress',
          seq: seq++,
          jobId,
          entry
        }).catch(() => {});
      };

      let failureDiagnostic;
      const ports = {
        ...injectedPorts,
        onProgress,
        // Compute owns first-cause retention and notifies once per invocation.
        onFailureDiagnostic: diagnostic => { failureDiagnostic = diagnostic; },
        onMemory: memory => {
          void sendIpc({ type: 'memory', seq: seq++, jobId, memory }).catch(() => {});
        }
      };

      try {
        let manifest;
        if (command === 'generate' || command === 'build' || command === 'context' || command === 'weekly') {
          manifest = await executeReportGeneration({ ...payload, command }, ports);
        } else if (command === 'decode') {
          manifest = await executeReportDecode(payload, ports);
        } else if (command === 'inspect-metadata') {
          manifest = await executeInspectMetadata(payload, ports);
        } else if (command === 'project-latest') {
          manifest = await executeProjectLatestReport(payload, ports);
        } else {
          throw Object.assign(new Error(`Unknown compute command: ${command}`), { code: 'REPORT_GENERATION_FAILED' });
        }

        await sendIpc({
          type: 'complete',
          seq: seq++,
          jobId,
          manifest
        });
        if (typeof processTarget.exit === 'function') processTarget.exit(0);
      } catch (err) {
        const code = sanitizeErrorCode(readReportDiagnosticProperty(err, 'code'));
        const message = sanitizeErrorMessage(undefined, code);
        await sendIpc({
          type: 'error',
          seq: seq++,
          jobId,
          error: { code, message, ...(failureDiagnostic === undefined ? {} : { diagnostic: failureDiagnostic }) }
        }).catch(() => {});
        if (typeof processTarget.exit === 'function') processTarget.exit(1);
      }
    }
  });
}

module.exports = { runChildWorker };
