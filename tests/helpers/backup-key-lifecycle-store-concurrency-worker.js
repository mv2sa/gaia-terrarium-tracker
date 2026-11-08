'use strict';

const fs = require('node:fs');
const NativeDatabase = require('better-sqlite3');
const { createFixtureLifecycleStore } = require('../../lib/backup-key-lifecycle-store');
const { getLifecycleFailure } = require('../../lib/backup-key-lifecycle-contract');

function send(record) {
  fs.writeSync(1, Buffer.from(`${JSON.stringify(record)}\n`, 'utf8'));
}

function databaseConstructor(filename) {
  return function Database(dbPath, options) {
    const nativeBinding = process.env.C07C_NATIVE_BINDING;
    const database = new NativeDatabase(dbPath, nativeBinding
      ? { ...options, nativeBinding } : options);
    return {
      exec(sql) {
        if (sql === 'COMMIT') {
          const journal = `${filename}-journal`;
          const stat = fs.lstatSync(journal);
          send({ type: 'commit-ready', journalPresent: stat.isFile() });
          const byte = Buffer.alloc(1);
          const read = fs.readSync(0, byte, 0, 1, null);
          if (read !== 1) throw new Error('release token unavailable');
        }
        return database.exec(sql);
      },
      pragma(...args) { return database.pragma(...args); },
      prepare(sql) {
        const statement = database.prepare(sql);
        return {
          get(...args) { return statement.get(...args); },
          all(...args) { return statement.all(...args); },
          iterate(...args) { return statement.iterate(...args); },
          run(...args) { return statement.run(...args); }
        };
      },
      close() { return database.close(); }
    };
  };
}

function requestFromArgument(value) {
  const parsed = JSON.parse(value);
  return { expectedStoreRevision: parsed.expectedStoreRevision, request: parsed.request };
}

function runWorker() {
  const [notesDir, storeRoot, modelId, serializedClaim] = process.argv.slice(2);
  const claim = requestFromArgument(serializedClaim);
  const store = createFixtureLifecycleStore({ notesDir, storeRoot, modelId,
    Database: databaseConstructor(`${storeRoot}/lifecycle.sqlite`), fsImpl: fs });
  try {
    const result = store.claim(claim);
    store.close();
    send({ type: 'claim-complete', changed: result.changed, storeRevision: result.head.storeRevision });
  } catch (error) {
    const failure = getLifecycleFailure(error);
    try { store.close(); } catch (_) {}
    send({ type: 'error', code: failure?.code || 'C07C_STORE_UNAVAILABLE' });
    process.exitCode = 1;
  }
}

runWorker();
