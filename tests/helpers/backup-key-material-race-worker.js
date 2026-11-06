'use strict';

const fs = require('node:fs');
const { parentPort, workerData } = require('node:worker_threads');
const { createFixtureKeyAdapter } = require('../../lib/backup-key-material');

const RACE_KEY_ID = '00000000-0000-4000-8000-0000000004ff';
const barrier = new Int32Array(workerData.barrier);
const port = Object.assign(Object.create(fs), {
  linkSync(source, destination) {
    const previous = Atomics.add(barrier, 0, 1);
    Atomics.notify(barrier, 0);
    if (previous === 0 && Atomics.wait(barrier, 0, 1, 5000) === 'timed-out') {
      throw Object.assign(new Error('bounded race barrier expired'), { code: 'EIO' });
    }
    return fs.linkSync(source, destination);
  }
});

async function run() {
  const adapter = createFixtureKeyAdapter({ ...workerData.configuration,
    assertAuthority: () => true, fsImpl: port });
  try {
    await adapter.createGeneratedKey({ keyId: RACE_KEY_ID });
    parentPort.postMessage({ created: true });
  } catch (error) {
    parentPort.postMessage({ created: false, code: error.code });
  } finally { parentPort.close(); }
}

void run();
