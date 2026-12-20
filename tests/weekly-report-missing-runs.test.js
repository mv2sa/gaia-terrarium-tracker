'use strict';

const { createWeeklyReports } = require('../lib/weekly-reports');

test('weekly history distinguishes gaps, a live sweep, failure and recovery at installation 05:00', async () => {
  const scope = { id: 'orchard-air', kind: 'reference' };
  const revisions = [{ saturday: '2026-07-11' }, { saturday: '2026-06-27' }];
  let wall = Date.parse('2026-07-17T14:59:59Z');
  let reject;
  const runtime = createWeeklyReports({
    now: () => wall, timezone: 'Pacific/Kiritimati',
    scopes: () => [scope], resolveScope: () => scope, pathsFor: () => ({}), restoreEpoch: () => 0,
    logger: { error: jest.fn() }, store: { listWeekly: () => revisions },
    executor: { generateWeeklyReport: () => new Promise((_, fail) => { reject = fail; }) }
  });
  const history = () => runtime.get({}, scope.id);
  await expect(history()).resolves.toMatchObject({ missing_weeks: ['2026-07-04'], failed_week: null });
  wall += 1000;
  await expect(history()).resolves.toMatchObject({ missing_weeks: ['2026-07-18', '2026-07-04'] });
  const sweep = runtime.sweep();
  await expect(history()).resolves.toMatchObject({ missing_weeks: ['2026-07-04'], running_week: '2026-07-18' });
  reject(new Error('synthetic failure'));
  await sweep;
  await expect(history()).resolves.toMatchObject({ missing_weeks: ['2026-07-04'], failed_week: '2026-07-18' });
  revisions.unshift({ saturday: '2026-07-18' });
  await expect(history()).resolves.toMatchObject({ missing_weeks: ['2026-07-04'], failed_week: null });
  revisions.length = 0;
  wall += 7 * 86400000;
  await expect(history()).resolves.toMatchObject({ missing_weeks: ['2026-07-25'] });
});
