'use strict';

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { instrumentEntryDecode, routeQuiescentNow } = require('./blue-whale-c06b-profile-observation');

const ownedServers = new Map();
function refusal(code) { return Object.assign(new Error('C06-b HTTP qualification failed.'), { code }); }
function requireProof(condition, code) { if (!condition) throw refusal(code); }

async function openLoopback(app) {
  const server = http.createServer(app), sockets = new Set();
  ownedServers.set(server, sockets);
  server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
  await new Promise((resolve, reject) => {
    const failed = () => reject(refusal('C06B_HTTP_START_FAILED'));
    server.once('error', failed);
    server.listen(0, '127.0.0.1', () => { server.removeListener('error', failed); resolve(); });
  });
  // Passing a URL, rather than an Express function, prevents SuperTest from
  // creating an implicit listener whose end callback is skipped on abort.
  return `http://127.0.0.1:${server.address().port}`;
}

async function closeLoopbacks() {
  await Promise.all([...ownedServers].map(([server, sockets]) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(refusal('C06B_HTTP_UNSETTLED')), 5000);
    server.close(error => {
      clearTimeout(timer);
      if (error && error.code !== 'ERR_SERVER_NOT_RUNNING') { reject(refusal('C06B_HTTP_UNSETTLED')); return; }
      ownedServers.delete(server); resolve();
    });
    server.closeIdleConnections();
    server.closeAllConnections();
    for (const socket of sockets) socket.destroy();
  })));
}

async function waitForRouteQuiescence(environment) {
  const deadline = process.hrtime.bigint() + 10000000000n;
  while (process.hrtime.bigint() < deadline) {
    if (routeQuiescentNow(environment)) return true;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  return false;
}

async function abortActualPreviewDuringDecrypt({ environment, job, uploadPath, passphrase,
  payloadName, payloadExpectedBytes, expectedCipherBytes, phase }) {
  const { loadPinnedNativeZip } = require('../../lib/backup-encrypted-zip');
  const zip = loadPinnedNativeZip();
  const originalOpen = fs.openSync, originalRead = fs.readSync, originalClose = fs.closeSync;
  const descriptors = new Map();
  let descriptorSequence = 0, entryReadActive = false, entrySourceBytes = 0;
  let decodedBytes = 0, getDataStarted = false, getDataCompleted = false;
  let abortRequested = false, abortEventObserved = false, testRequest, abortClientRequest, serverSignal;
  let serverAbortObserved = false, controlledSinkHold = false, holdElapsedMs = 0;
  const serverAborted = () => { serverAbortObserved = true; };
  const restoreEntryHook = instrumentEntryDecode(zip, payloadName, async event => {
    if (event.lifecycle === 'started') {
      getDataStarted = true; entryReadActive = true; serverSignal = event.signal;
      serverAbortObserved = Boolean(serverSignal?.aborted);
      serverSignal?.addEventListener('abort', serverAborted, { once: true });
    }
    if (event.lifecycle === 'reading' && Number.isSafeInteger(event.decodedBytes)) {
      decodedBytes += event.decodedBytes;
      if (!abortRequested && decodedBytes >= 65536) {
        abortRequested = true; controlledSinkHold = true;
        requireProof(event.signal && typeof abortClientRequest === 'function', 'C06B_CANCEL_SIGNAL_UNAVAILABLE');
        const began = process.hrtime.bigint();
        await new Promise((resolve, reject) => {
          const observed = () => { clearTimeout(timer); resolve(); };
          const timer = setTimeout(() => {
            event.signal.removeEventListener('abort', observed);
            reject(refusal('C06B_CANCEL_SERVER_SIGNAL_NOT_OBSERVED'));
          }, 2000);
          event.signal.addEventListener('abort', observed, { once: true });
          abortClientRequest();
          if (event.signal.aborted) observed();
        });
        holdElapsedMs = Number(process.hrtime.bigint() - began) / 1e6;
        requireProof(holdElapsedMs <= 2000, 'C06B_CANCEL_SERVER_SIGNAL_DEADLINE');
      }
    }
    if (event.lifecycle === 'completed') { getDataCompleted = true; entryReadActive = false; }
    if (event.lifecycle === 'failed') entryReadActive = false;
  });
  fs.openSync = function (file, flags, ...rest) {
    const fd = originalOpen(file, flags, ...rest);
    if (path.resolve(String(file)) === path.resolve(uploadPath)) descriptors.set(fd, ++descriptorSequence);
    return fd;
  };
  fs.readSync = function (fd, buffer, offset, length, position) {
    const count = originalRead(fd, buffer, offset, length, position);
    if (count > 0 && entryReadActive && descriptors.has(fd)) entrySourceBytes += count;
    return count;
  };
  fs.closeSync = function (fd) { try { return originalClose(fd); } finally { descriptors.delete(fd); } };
  try {
    const result = await phase('actual-http-request-cancel-during-known-entry-decrypt', signal => new Promise((resolve, reject) => {
      testRequest = require('supertest')(environment.app).post(`/api/backup/restore/jobs/${job.id}/preview`)
        .set('Connection', 'close').send({ passphrase });
      let settled = false, quiescenceCheck;
      const finish = value => {
        if (settled) return;
        settled = true; signal.removeEventListener('abort', abortClientRequest); resolve(value);
      };
      const settleAbort = () => {
        if (!quiescenceCheck) quiescenceCheck = (async () => {
          requireProof(await waitForRouteQuiescence(environment), 'C06B_GROUP_UNCONFIRMED');
          finish({ clientAborted: true, status: null, code: null });
        })().catch(reject);
        return quiescenceCheck;
      };
      abortClientRequest = () => { abortRequested = true; testRequest.abort(); void settleAbort(); };
      signal.addEventListener('abort', abortClientRequest, { once: true });
      testRequest.once('abort', () => { abortEventObserved = true; void settleAbort(); });
      testRequest.end((error, response) => {
        signal.removeEventListener('abort', abortClientRequest);
        if (error && !response) {
          if (abortRequested) { void settleAbort(); return; }
          reject(error); return;
        }
        finish({ clientAborted: false, status: response.status, code: response.body?.code || null });
      });
    }));
    return await phase('verify-http-cancel-owned-settlement', async () => {
      const attempts = fs.readdirSync(environment.stagingDir).filter(name => /^restore-attempt-/.test(name));
      const witness = { clientAborted: result.clientAborted, abortRequested, abortEventObserved,
        serverAbortObserved, controlledSinkHold, holdElapsedMs, getDataStarted, getDataCompleted, decodedBytes, payloadExpectedBytes,
        observedSourceReadBytes: entrySourceBytes, expectedCipherBytes, trackedDescriptors: descriptors.size,
        operationCount: environment.router.restoreOperationInFlight.size,
        applyCount: environment.router.restoreApplyInFlight.size, attemptCount: attempts.length };
      fs.writeFileSync(path.join(path.dirname(environment.stagingDir), '.c06b-cancel-witness.json'), JSON.stringify(witness), { mode: 0o600 });
      requireProof(routeQuiescentNow(environment), 'C06B_CANCEL_HANDLER_UNSETTLED');
      requireProof(result.clientAborted && abortRequested && abortEventObserved, 'C06B_CANCEL_CLIENT_NOT_OBSERVED');
      requireProof(serverAbortObserved, 'C06B_CANCEL_SERVER_SIGNAL_NOT_OBSERVED');
      requireProof(getDataStarted && !getDataCompleted && decodedBytes >= 65536 && decodedBytes < payloadExpectedBytes,
        'C06B_CANCEL_NOT_PARTIAL_DECODE');
      // Seekable metadata and read-ahead can overlap. This is a read-work count,
      // not unique ciphertext coverage or proof of the input's EOF position.
      requireProof(entrySourceBytes > 0, 'C06B_CANCEL_SOURCE_READ_MISSING');
      requireProof(descriptors.size === 0, 'C06B_CANCEL_DESCRIPTOR_UNSETTLED');
      return { clientDisconnected: true, requestAbortEventObserved: true, actualServerSignalAborted: true,
        entryGetDataStarted: getDataStarted, entryGetDataCompletedBeforeAbort: getDataCompleted,
        decodedPayloadBytesBeforeAbort: decodedBytes, expectedEntryBytes: payloadExpectedBytes,
        observedSourceReadBytesDuringGetData: entrySourceBytes, encryptedArchiveBytes: expectedCipherBytes,
        sourceReadCountSemantics: 'sum of observed reads; not unique payload coverage or input EOF evidence',
        controlledSinkHeldUntilActualServerAbort: controlledSinkHold, serverAbortHoldElapsedMs: holdElapsedMs,
        uploadDescriptorOpens: descriptorSequence, allTrackedDescriptorsClosed: true, routeQuiescent: true };
    });
  } finally {
    serverSignal?.removeEventListener('abort', serverAborted);
    restoreEntryHook(); fs.openSync = originalOpen; fs.readSync = originalRead; fs.closeSync = originalClose;
  }
}

module.exports = { openLoopback, closeLoopbacks, waitForRouteQuiescence, abortActualPreviewDuringDecrypt,
  ownedLoopbackCount: () => ownedServers.size };
