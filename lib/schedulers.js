'use strict';

const SENSOR_HISTORY_CRON = '5 0 * * *';
const DEMO_WORKSPACE_SWEEP_CRON = '17 * * * *';

function localDateString(date) {
  const pad = value => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function createSensorHistorySyncTask({ fs, path, piClient, loadRegistry, getRegistryTerrariums,
  getSensorTerrariumParam, getTerrariumPaths, writeSensorLogAtomic, logger, now }) {
  return async () => {
    const yesterday = new Date(now());
    yesterday.setDate(yesterday.getDate() - 1);
    const dateStr = localDateString(yesterday);
    const nextDay = new Date(yesterday.getTime() + 24 * 60 * 60 * 1000);
    const start = `${dateStr}T00:00:00`;
    const end = `${localDateString(nextDay)}T00:00:00`;
    for (const terrarium of getRegistryTerrariums(loadRegistry()).filter(t => t.has_sensors)) {
      try {
        logger.log(`Syncing sensor history for ${terrarium.id} on ${dateStr}...`);
        const data = await piClient.getJson(`/api/sensors/history?start=${start}&end=${end}&terrarium=${getSensorTerrariumParam(terrarium)}`);
        if (data && data.length > 0) {
          const logDir = getTerrariumPaths(terrarium.id).sensorsDir;
          if (!fs.existsSync(logDir)) fs.mkdirSync(logDir, { recursive: true });
          writeSensorLogAtomic(path.join(logDir, `${dateStr}-sensors.jsonl`), data);
          logger.log(`Successfully synced ${data.length} records for ${terrarium.id}`);
        } else logger.log(`No records found for ${terrarium.id} on ${dateStr}`);
      } catch (err) {
        logger.error(`Failed to sync history for ${terrarium.id} on ${dateStr}:`, err.message);
      }
    }
  };
}

function createDemoWorkspaceSweepTask({ sweepIdleSessionWorkspaces, demoNotesDir, notesDir,
  demoWorkspaceIdleTtlMs, logger, now }) {
  return async () => {
    try {
      const result = await sweepIdleSessionWorkspaces({ demoNotesDir, notesDir,
        idleTtlMs: demoWorkspaceIdleTtlMs, now: now() });
      if (result.removed.length > 0) logger.log(`[arcadia] Removed ${result.removed.length} expired demo workspace(s).`);
    } catch (err) {
      logger.error('[arcadia] Demo workspace cleanup failed:', err);
    }
  };
}

function startSchedulers(deps) {
  const handles = [];
  const lifecycle = deps.runtime?.lifecycle;
  const schedule = (expression, task) => {
    if (lifecycle && !lifecycle.isAccepting()) return;
    const callback = () => {
      if (lifecycle && !lifecycle.isAccepting()) return;
      return lifecycle ? lifecycle.run(`scheduler:${expression}`, task) : task();
    };
    const handle = deps.cron.schedule(expression, callback);
    handles.push(handle);
    if (lifecycle) lifecycle.registerProducer(`scheduler:${expression}:stop`, () => handle.stop());
  };
  if ((deps.sensorHistorySource || 'pi') === 'pi') {
    schedule(SENSOR_HISTORY_CRON, createSensorHistorySyncTask(deps));
  }
  schedule(DEMO_WORKSPACE_SWEEP_CRON, createDemoWorkspaceSweepTask(deps));
  return handles;
}

module.exports = { startSchedulers };
