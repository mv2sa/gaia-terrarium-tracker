'use strict';

// Feed the actual stock process scanner a synthetic /proc. The adapter
// models the positive kernel scope witness without touching host leases.
jest.mock('../scripts/local-ci/ae05/slot-containment', () => ({
  containsSlotProcess: jest.fn((capability, pid) => capability.pid === pid),
}));
const { scanHeavyProcesses } = require('../scripts/local-ci/resource-readiness');
const { createSlotRegistry } = require('../scripts/local-ci/ae05/slot-binding');
const { containsSlotProcess } = require('../scripts/local-ci/ae05/slot-containment');

beforeEach(() => containsSlotProcess.mockClear());

function fixture(pids, padding = 0) {
  const files = { '/fixture-proc/20/stat': '20 (master) S 1 20 20', '/fixture-proc/1/stat': '1 (init) S 0 1 1' };
  for (const pid of pids) files[`/fixture-proc/${pid}/cmdline`] = `node\0${'x'.repeat(padding)}\0scripts/local-ci.js\0all\0`;
  return {
    constants: { O_RDONLY: 0, O_NOFOLLOW: 0 },
    readdirSync: () => ['20', ...pids.map(String)],
    statSync: () => ({ uid: 1234 }),
    openSync(file) {
      if (!Object.hasOwn(files, file)) throw Object.assign(new Error('absent'), { code: 'ENOENT' });
      return file;
    },
    readSync(fd, buffer, offset, length, position) {
      return Buffer.from(files[fd]).copy(buffer, offset, position, position + length);
    },
    closeSync() {},
  };
}

test.each([0, 15360])('only witnessed descendants are excluded with %i bytes of padding', padding => {
  const registry = createSlotRegistry({});
  const binding = registry.bind({ slot: 1, containment: { pid: 200 } });
  const peer = registry.bind({ slot: 2, containment: { pid: 30 } });
  const options = { fsImpl: fixture([30], padding), procRoot: '/fixture-proc', currentPid: 20, uid: 1234 };
  expect(scanHeavyProcesses(options)).toEqual({ status: 'active' });
  expect(containsSlotProcess).not.toHaveBeenCalled();
  expect(scanHeavyProcesses({ ...options, qualificationSlot: binding })).toEqual({ status: 'clear' });
  expect(scanHeavyProcesses({ ...options, fsImpl: fixture([30, 31], padding), qualificationSlot: binding })).toEqual({ status: 'active' });
  registry.settled(peer);
  expect(scanHeavyProcesses({ ...options, qualificationSlot: binding })).toEqual({ status: 'active' });
});

test('unreadable scope membership fails closed rather than ignoring a possible heavy process', () => {
  const qualificationSlot = createSlotRegistry({}).bind({ slot: 1, containment: {} });
  containsSlotProcess.mockImplementationOnce(() => { throw new Error('scope unknown'); });
  expect(scanHeavyProcesses({ fsImpl: fixture([30]), procRoot: '/fixture-proc', currentPid: 20, uid: 1234, qualificationSlot }))
    .toEqual({ status: 'unknown' });
});
