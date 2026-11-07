'use strict';

const fs = require('fs');
const { startReportDurabilityServer } = require('./helpers/report-durability-server');
const { createReportDurabilityFixture } = require('./helpers/report-durability-fixture');
const { validateLatestRecord } = require('../lib/report-response-validation');

const KEYS = ['targets', 'schedules', 'residents', 'profiles', 'notes', 'weights', 'lengths', 'sensors', 'plants', 'cleanup_crew', 'substrate'];
const url = (server, fixture, endpoint, reportId) => `${server.baseURL}/api/reports${endpoint}?${new URLSearchParams({ terrarium: fixture.terrariumId, ...(reportId ? { reportId } : {}) })}`;

test('real child/HTTP failure preserves a valid prior; complete save survives actual restart and transport uncertainty', async () => {
  const fixture = createReportDurabilityFixture();
  let server, stopped = true;
  const latest = async () => {
    const response = await fetch(url(server, fixture, '/latest'));
    expect(response.status).toBe(200);
    return validateLatestRecord(JSON.parse(await response.text()), fixture.scope);
  };
  const post = id => fetch(url(server, fixture, '', id) + '&timeframe=30&' + new URLSearchParams(Object.fromEntries(KEYS.map(key => [key, 'true']))), { method: 'POST' });
  try {
    server = await startReportDurabilityServer(fixture); stopped = false;
    const priorBytes = fs.readFileSync(fixture.latestFile);
    expect((await latest()).report.markdown).toBe(fixture.prior.report.markdown);
    await server.control({ compilerFault: true });
    const failed = await post('failed-30');
    expect(failed.status).toBe(500);
    expect(await failed.json()).toEqual({ error: 'Failed to compile report.', code: 'REPORT_GENERATION_FAILED' });
    expect(fs.readFileSync(fixture.latestFile)).toEqual(priorBytes);
    expect((await latest()).report.markdown).toBe(fixture.prior.report.markdown);
    const failureStats = await server.stats();
    expect(failureStats.postCount).toBe(1);
    expect(failureStats.failures).toHaveLength(1);
    expect(failureStats.failures[0].diagnostic).toMatchObject({ operation: 'sections_build', name: 'TypeError', category: 'programming' });
    expect(JSON.stringify(failureStats)).not.toContain('private-failure-care-credential-sentinel');
    const failedProgress = await fetch(url(server, fixture, '/progress', 'failed-30'));
    expect(await failedProgress.json()).toMatchObject({ status: 'failed', report_id: 'failed-30', code: 'REPORT_GENERATION_FAILED' });

    await server.control({});
    const savedResponse = await post('saved-30');
    expect(savedResponse.status).toBe(200);
    const saved = validateLatestRecord(JSON.parse(await savedResponse.text()), fixture.scope);
    expect(saved.report_id).toBe('saved-30');
    expect(saved.report.period.timeframe).toBe(30);
    expect(saved.report.sections.map(section => section.key)).toEqual(KEYS);
    expect(saved.report.sections.filter(section => section.state === 'not_included')).toEqual([]);
    expect(saved.report.telemetry.summary.probe_count).toBeGreaterThan(0);
    for (const key of ['residents', 'profiles', 'notes', 'weights', 'lengths']) {
      expect(saved.report.sections.find(section => section.key === key).records.length).toBeGreaterThan(0);
    }
    expect((await latest()).report.markdown).toBe(saved.report.markdown);
    const savedBytes = fs.readFileSync(fixture.latestFile), firstPid = server.pid;
    expect(fixture.sourceBytes()).toEqual(fixture.originalSourceBytes);
    await server.stop(); stopped = true;
    server = await startReportDurabilityServer(fixture); stopped = false;
    expect(server.pid).not.toBe(firstPid);
    expect((await latest()).report_id).toBe('saved-30');
    expect((await latest()).report.markdown).toBe(saved.report.markdown);
    expect(fs.readFileSync(fixture.latestFile)).toEqual(savedBytes);
    expect((await server.stats()).postCount).toBe(0);

    await server.control({ dropPost: true });
    await expect(post('lost-response-30')).rejects.toThrow();
    const recovered = await latest();
    expect(recovered.report_id).toBe('lost-response-30');
    expect(recovered.report.markdown).toBe(saved.report.markdown);
    expect((await server.stats()).postCount).toBe(1);
    const beforeUncertain = fs.readFileSync(fixture.latestFile);
    await server.control({ syncFault: true });
    const uncertain = await post('uncertain-30');
    expect(uncertain.status).toBe(503);
    expect(await uncertain.json()).toMatchObject({ code: 'REPORT_SAVE_UNCERTAIN' });
    expect((await latest()).report_id).toBe('uncertain-30');
    expect(fs.readFileSync(fixture.latestFile)).not.toEqual(beforeUncertain);
    expect(fixture.sourceBytes()).toEqual(fixture.originalSourceBytes);
    expect((await server.stats()).postCount).toBe(2);
  } finally {
    if (!stopped) await server.stop();
    fixture.cleanup();
  }
}, 120000);
