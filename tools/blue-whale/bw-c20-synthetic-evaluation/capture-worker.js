'use strict';

// Explicit research-only worker: the coordinator supplies exclusively allocated fixture paths.
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const { runDlaBaselineControl, runFullZipBaselineControl, runClassABaselineControl } = require('./baselines');
const { createFullPositiveProjection, applyCommittedChangeWitness } = require('./projection');
const { NodeExecutionMeter } = require('./meter');

function contained(root, file) {
  const resolved = path.resolve(file);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) throw new Error('Worker path escapes fixture root');
  let cursor = fs.existsSync(resolved) ? resolved : path.dirname(resolved);
  while (cursor !== root) {
    if (fs.lstatSync(cursor).isSymbolicLink()) throw new Error('Worker path contains a symlink');
    cursor = path.dirname(cursor);
  }
  return resolved;
}

async function main(configPath) {
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  if (config.fixture_only !== true) throw new Error('Fixture-only worker configuration required');
  const root = fs.realpathSync(config.root);
  const stat = fs.lstatSync(root);
  if (stat.uid !== process.getuid() || (stat.mode & 0o077)) throw new Error('Unsafe fixture root');
  contained(root, configPath);
  const output = contained(root, config.output);
  for (const key of ['dbPath', 'scratchDir', 'projectionDir', 'sourceAppDir', 'targetDir']) {
    if (config[key]) contained(root, config[key]);
  }
  let result;
  let database;
  const meter = new NodeExecutionMeter();
  const before = process.resourceUsage();
  meter.start();
  try {
    if (config.kind === 'dla') {
      result = await runDlaBaselineControl({ ...config, sourcePrepared: true });
    } else if (config.kind === 'zip') {
      result = await runFullZipBaselineControl(config);
    } else {
      database = new Database(config.dbPath, { readonly: true, fileMustExist: true });
      database.pragma('mmap_size=0');
      database.pragma('query_only=ON');
      if (config.kind === 'projection-seed') {
        result = createFullPositiveProjection({ ...config, db: database });
      } else if (config.kind === 'projection-delta') {
        result = applyCommittedChangeWitness({ ...config, db: database });
      } else if (config.kind === 'class-a') {
        result = runClassABaselineControl({ db: database });
      } else throw new Error('Unknown fixture capture mode');
    }
    result.worker_hash_bytes = meter.getMetrics().hashed_bytes;
    const after = process.resourceUsage();
    result.worker_resources = {
      user_cpu_us: after.userCPUTime - before.userCPUTime,
      system_cpu_us: after.systemCPUTime - before.systemCPUTime,
      max_rss_kib: after.maxRSS,
      fs_read_operations: after.fsRead - before.fsRead,
      fs_write_operations: after.fsWrite - before.fsWrite
    };
    fs.writeFileSync(output, JSON.stringify(result), { flag: 'wx', mode: 0o600 });
  } finally {
    meter.stop();
    if (database) database.close();
  }
}

if (require.main === module) main(process.argv[2]).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
module.exports = { contained, main };
