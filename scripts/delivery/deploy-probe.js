'use strict';

const path = require('path');
const { fail, compatibility } = require('./deploy-policy');

// Fixed code, not plan-provided code. Only read-only startup seams are imported;
// the migration/update operation state machine is deliberately not used.
const PROBE = [
  "const fs=require('fs'),crypto=require('crypto');",
  "const config=JSON.parse(Buffer.from(process.argv[1],'base64url').toString('utf8'));",
  "process.env.TERRARIUM_HELPERS_ONLY='1';process.env.NOTES_DIR=config.notesDir;process.env.TZ=config.installationTimezone;",
  "const {probeStartup}=require('./scripts/evergreen/startup-probe');",
  "const {readMarker}=require('./lib/app-data-format-marker-core');",
  "const {createBaselineMarkdownRenderer}=require('./scripts/evergreen/baseline-markdown-renderer');",
  "const marker=readMarker({stateDir:config.stateDir});",
  "if(fs.readdirSync(config.stateDir).some(name=>name!=='app-data-format.json'))throw Error('pending or unknown marker state');",
  "const result=probeStartup({...config,requireMarker:true,markerReader:()=>marker,renderMarkdown:createBaselineMarkdownRenderer()});",
  "if(result.migration_required!==false||result.app_data_format_version!==2)throw Error('incompatible');",
  "const stateHash=crypto.createHash('sha256').update(JSON.stringify({result,marker})).digest('hex');",
  "process.stdout.write(JSON.stringify({readOnly:true,compatible:true,migrationRequired:false,pending:false,marker:'compatible',baseline:'compatible',database:'compatible',dataFormat:result.app_data_format_version,stateHash}));"
].join('');

function createProbe({ docker, probeInstallation }) {
  return async function probe(request, render, identity) {
    if (probeInstallation) return compatibility(await probeInstallation({ request, render, identity }), identity);
    const app = render.services.app, env = app.environment || {};
    if (!env.NOTES_DIR || !env.EVERGREEN_INSTALLATION_STATE_DIR || !env.SENSOR_AUTHORITY_DIR ||
        (env.SENSOR_AUTHORITY_ENABLED !== undefined && !['0', '1'].includes(env.SENSOR_AUTHORITY_ENABLED))) fail('DEPLOY_COMPATIBILITY');
    const config = { notesDir: env.NOTES_DIR, stateDir: env.EVERGREEN_INSTALLATION_STATE_DIR,
      authorityState: env.SENSOR_AUTHORITY_ENABLED === '1' ? 'enabled' : 'disabled',
      sensorAuthorityDb: path.posix.join(env.SENSOR_AUTHORITY_DIR, 'sensor-authority.db'),
      installationTimezone: env.TZ || 'Etc/UTC', persistentRoots: [] };
    const mounts = app.volumes;
    for (const target of [config.notesDir, config.stateDir, env.SENSOR_AUTHORITY_DIR]) {
      if (!mounts.some(volume => volume.target === target && volume.type === 'bind')) fail('DEPLOY_COMPATIBILITY');
    }
      const args = ['run', '--rm', '--pull', 'never', '--read-only', '--network', 'none',
        '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--user', app.user, '--platform', identity.platform,
        '--tmpfs', '/tmp:rw,nosuid,nodev,noexec,size=268435456,mode=1777'];
      for (const volume of mounts) {
        if (volume.type !== 'bind' || /[,\r\n]/.test(volume.source + volume.target)) fail('DEPLOY_PATH');
        args.push('--mount', `type=bind,src=${volume.source},dst=${volume.target},readonly`);
      }
      args.push('--entrypoint', 'node', identity.ref, '-e', PROBE, Buffer.from(JSON.stringify(config)).toString('base64url'));
      const evidence = JSON.parse(await docker(args));
      return compatibility({ ...evidence, imageConfig: identity.config }, identity);
  };
}

module.exports = { createProbe };
