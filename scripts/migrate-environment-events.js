#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const { canonicalizeBaselineSchedules } = require('../lib/environment-events');

function argValue(name, fallback = null, argv = process.argv) {
  const prefix = `${name}=`;
  const found = argv.find(arg => arg.startsWith(prefix));
  return found ? found.slice(prefix.length) : fallback;
}

function baselinePath({ argv = process.argv, env = process.env } = {}) {
  const explicit = argValue('--file', null, argv);
  if (explicit) return explicit;
  const notesDir = argValue('--notes-dir', env.NOTES_DIR || '/home/keeper/terrarium-notes', argv);
  const terrarium = argValue('--terrarium', env.TERRARIUM_ID || null, argv);
  if (!terrarium) {
    throw new Error('Pass --terrarium=<id>, TERRARIUM_ID, or --file=<path> to choose which baseline to migrate.');
  }
  return path.join(notesDir, terrarium, 'enclosure_baseline.json');
}

function main({ argv = process.argv, env = process.env, logger = console } = {}) {
  const file = baselinePath({ argv, env });
  const apply = argv.includes('--apply');
  const before = JSON.parse(fs.readFileSync(file, 'utf8'));
  const after = canonicalizeBaselineSchedules(before);
  const beforeText = JSON.stringify(before, null, 2);
  const afterText = JSON.stringify(after, null, 2);
  const changed = beforeText !== afterText;

  logger.log(JSON.stringify({
    file,
    apply,
    changed,
    schedule_counts: {
      main_lights: after.schedules?.main_lights?.length || 0,
      uvb_lights: after.schedules?.uvb_lights?.timer?.length || 0,
      fogger: after.schedules?.fogger?.length || 0,
      mist_king: after.schedules?.mist_king?.length || 0,
      ventilation: after.schedules?.ventilation?.timer?.length || 0
    }
  }, null, 2));

  if (!changed || !apply) return { file, apply, changed };
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, `${afterText}\n`, 'utf8');
  fs.renameSync(tmp, file);
  return { file, apply, changed };
}

if (require.main === module) {
  main();
}

module.exports = { argValue, baselinePath, main };
