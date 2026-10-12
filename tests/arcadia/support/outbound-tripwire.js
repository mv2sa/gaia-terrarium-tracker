'use strict';

// Test-only outbound-network/process tripwire. Spies on the exact primitives Arcadia's contract
// (lib/arcadia-contract.json -> runtime.allow_external_network: false /
// outbound_tripwire_targets) forbids a demo-scoped request from reaching: real network fetches
// and spawned/executed subprocesses (the CV analyzer, ffmpeg, the legacy AI CLI, ...). Fails the
// assertion loudly if any occurred, instead of silently trusting that no code path regressed.

const childProcess = require('child_process');

function installOutboundTripwire() {
  const fetchSpy = typeof global.fetch === 'function'
    ? jest.spyOn(global, 'fetch').mockImplementation(() => {
      throw new Error('Arcadia outbound tripwire: unexpected global.fetch() call during a demo-scoped request.');
    })
    : null;
  const spawnSpy = jest.spyOn(childProcess, 'spawn').mockImplementation(() => {
    throw new Error('Arcadia outbound tripwire: unexpected child_process.spawn() call during a demo-scoped request.');
  });
  const execFileSpy = jest.spyOn(childProcess, 'execFile').mockImplementation((...args) => {
    const callback = args[args.length - 1];
    const err = new Error('Arcadia outbound tripwire: unexpected child_process.execFile() call during a demo-scoped request.');
    if (typeof callback === 'function') return callback(err);
    throw err;
  });

  return {
    // Asserts none of the spied primitives were ever invoked. Safe to call multiple times (e.g.
    // mid-test and again at the end) since it only inspects call history.
    assertNoOutboundCalls() {
      if (fetchSpy) expect(fetchSpy).not.toHaveBeenCalled();
      expect(spawnSpy).not.toHaveBeenCalled();
      expect(execFileSpy).not.toHaveBeenCalled();
    },
    restore() {
      if (fetchSpy) fetchSpy.mockRestore();
      spawnSpy.mockRestore();
      execFileSpy.mockRestore();
    }
  };
}

module.exports = { installOutboundTripwire };
