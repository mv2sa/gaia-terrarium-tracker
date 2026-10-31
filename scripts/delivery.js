#!/usr/bin/env node
'use strict';

const { runDelivery } = require('./delivery/cli');
if (require.main === module) {
  runDelivery(process.argv.slice(2)).then(({ exitCode, result }) => {
    process.stdout.write(`${JSON.stringify(result)}\n`); process.exitCode = exitCode;
  }).catch(() => {
    process.stdout.write('{"ok":false,"code":"DELIVERY_OPERATION_REFUSED"}\n'); process.exitCode = 1;
  });
}
module.exports = { runDelivery };
