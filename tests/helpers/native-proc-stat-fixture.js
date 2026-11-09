'use strict';

const PROC_STAT_FIELD_COUNT = 50;
const FIELD = Object.freeze({ state: 0, parent: 1, group: 2, session: 3, tty: 4, foreground: 5,
  flags: 6, userTime: 11, systemTime: 12, childUserTime: 13, threads: 17, intervalTimer: 18,
  start: 19, rss: 21, rssLimit: 22, ignored: 30, caught: 31, swaps: 33, childSwaps: 34,
  childGuestTime: 41 });

function terminalFields() {
  const fields = Array(PROC_STAT_FIELD_COUNT).fill('0');
  fields[FIELD.state] = 'X';
  fields[FIELD.parent] = '0';
  fields[FIELD.group] = '-1';
  fields[FIELD.session] = '-1';
  fields[FIELD.tty] = '0';
  fields[FIELD.foreground] = '-1';
  fields[FIELD.threads] = '0';
  fields[FIELD.intervalTimer] = '0';
  fields[FIELD.start] = '12345';
  fields[FIELD.rssLimit] = '0';
  fields[FIELD.ignored] = '0';
  fields[FIELD.caught] = '0';
  fields[FIELD.swaps] = '0';
  fields[FIELD.childSwaps] = '0';
  return fields;
}

function ordinaryFields({ state = 'S', parent = 17, group = 19, start = '12345' } = {}) {
  const fields = Array(PROC_STAT_FIELD_COUNT).fill('0');
  fields[FIELD.state] = state;
  fields[FIELD.parent] = String(parent);
  fields[FIELD.group] = String(group);
  fields[FIELD.session] = '17';
  fields[FIELD.tty] = '0';
  fields[FIELD.foreground] = '-1';
  fields[FIELD.threads] = '1';
  fields[FIELD.start] = String(start);
  return fields;
}

function serializeProcStat({ pid, comm, fields, prefix = `${pid} (${comm})`,
  separator = ' ', fieldSeparator = ' ', lineEnding = '\n', suffix = '' }) {
  return `${prefix}${separator}${fields.map(String).join(fieldSeparator)}${suffix}${lineEnding}`;
}

function terminalProcStat(pid, { comm = 'terminal (worker)' } = {}) {
  return serializeProcStat({ pid, comm, fields: terminalFields() });
}

function ordinaryProcStat(pid, options = {}) {
  return serializeProcStat({ pid, comm: 'ordinary worker', fields: ordinaryFields(options) });
}

module.exports = { FIELD, ordinaryProcStat, serializeProcStat, terminalFields, terminalProcStat };
