'use strict';

const { runProfileCli } = require('../helpers/blue-whale-c12-benchmark');

async function main(args = process.argv.slice(2), dependencies) {
  const report = await runProfileCli(args, dependencies);
  process.stdout.write(`${JSON.stringify(report)}\n`);
  return report;
}

if (require.main === module) {
  main().then((report) => {
    if (report.status === 'INCOMPLETE') process.exitCode = 1;
  }).catch(() => {
    process.stdout.write('{"version":1,"decision":"INCOMPLETE","status":"INCOMPLETE","routineCaptureQualified":false,"failureCode":"C12_PROFILE_FAILED"}\n');
    process.exitCode = 1;
  });
}

module.exports = { main };
