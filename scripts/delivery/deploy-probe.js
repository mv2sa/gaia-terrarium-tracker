'use strict';

const fsDefault = require('fs');
const path = require('path');
const { types } = require('node:util');
const { fail, compatibility } = require('./deploy-policy');
const {
  SQLITE_FAILURE_PREFIX,
  attachFailureDiagnostic,
  observedFailureStatus,
  projectFailureDiagnosticFrom,
  sqliteFailureFromChildOutput
} = require('./failure-diagnostic');

const RUNTIME_HELPERS = ['deploy-sqlite-snapshot.js', 'deploy-probe-semantics.js'];
const MAX_RUNTIME_HELPER_BYTES = 256 * 1024;
const RUNTIME_HELPER_FIELDS = ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs', 'mode', 'uid', 'gid', 'nlink'];
const HELPER_IMPORTS = ['fs', 'path', 'os', 'crypto', 'node:fs', 'node:path', 'node:os', 'node:crypto', 'node:util'];
const TYPED_ARRAY_PROTOTYPE = Object.getPrototypeOf(Uint8Array.prototype);
const TYPED_ARRAY_BYTE_LENGTH = Object.getOwnPropertyDescriptor(TYPED_ARRAY_PROTOTYPE, 'byteLength')?.get;
const TYPED_ARRAY_SET = Uint8Array.prototype.set;

function helperIdentity(stat) {
  if (!RUNTIME_HELPER_FIELDS.every(field => typeof stat[field] === 'bigint')) fail('DEPLOY_DRIFT');
  return Object.fromEntries(RUNTIME_HELPER_FIELDS.map(field => [field, String(stat[field])]));
}

function sameIdentity(left, right) {
  return RUNTIME_HELPER_FIELDS.every(field => left[field] === right[field]);
}

function readBoundedHelper(fd, size, fsImpl) {
  const bytes = Buffer.alloc(size), sentinel = Buffer.alloc(1);
  for (let offset = 0; offset < size;) {
    const requested = Math.min(64 * 1024, size - offset);
    const count = fsImpl.readSync(fd, bytes, offset, requested, offset);
    if (!Number.isInteger(count) || count <= 0 || count > requested) fail('DEPLOY_DRIFT');
    offset += count;
  }
  const extra = fsImpl.readSync(fd, sentinel, 0, 1, size);
  if (!Number.isInteger(extra) || extra < 0 || extra > 1 || extra !== 0) fail('DEPLOY_DRIFT');
  return bytes;
}

function readRuntimeHelper(name, fsImpl) {
  if (!RUNTIME_HELPERS.includes(name)) fail('DEPLOY_DRIFT');
  const file = path.join(__dirname, name);
  let fd;
  try {
    if (path.resolve(file) !== file || fsImpl.realpathSync(file) !== file) fail('DEPLOY_DRIFT');
    const pathBefore = fsImpl.lstatSync(file, { bigint: true });
    if (!pathBefore.isFile() || pathBefore.isSymbolicLink() || pathBefore.nlink !== 1n) fail('DEPLOY_DRIFT');
    const baseline = helperIdentity(pathBefore);
    const size = Number(pathBefore.size);
    if (!Number.isSafeInteger(size) || size < 1 || size > MAX_RUNTIME_HELPER_BYTES) fail('DEPLOY_DRIFT');
    const noFollow = fsImpl.constants.O_NOFOLLOW;
    if (!Number.isInteger(noFollow) || noFollow === 0) fail('DEPLOY_DRIFT');
    fd = fsImpl.openSync(file, fsImpl.constants.O_RDONLY | noFollow);
    const fdBefore = fsImpl.fstatSync(fd, { bigint: true });
    if (!fdBefore.isFile() || fdBefore.isSymbolicLink() || !sameIdentity(helperIdentity(fdBefore), baseline)) fail('DEPLOY_DRIFT');
    const bytes = readBoundedHelper(fd, size, fsImpl);
    const fdAfter = fsImpl.fstatSync(fd, { bigint: true });
    const pathAfter = fsImpl.lstatSync(file, { bigint: true });
    if (!Buffer.isBuffer(bytes) || bytes.length !== size || !pathAfter.isFile() || pathAfter.isSymbolicLink() ||
        fsImpl.realpathSync(file) !== file || !sameIdentity(helperIdentity(fdAfter), baseline) ||
        !sameIdentity(helperIdentity(pathAfter), baseline)) fail('DEPLOY_DRIFT');
    return { name, file, bytes, identity: baseline };
  } catch (error) {
    if (ownDataValue(error, 'deployCode')) throw error;
    fail('DEPLOY_DRIFT');
  } finally {
    if (fd !== undefined) fsImpl.closeSync(fd);
  }
}

function verifyRuntimeHelpers(sources, fsImpl) {
  for (const source of sources) {
    const current = readRuntimeHelper(source.name, fsImpl);
    if (!current.bytes.equals(source.bytes) || !sameIdentity(current.identity, source.identity)) fail('DEPLOY_DRIFT');
  }
}

function createInlineProbe(sources) {
  const snapshot = sources.find(source => source.name === 'deploy-sqlite-snapshot.js');
  const semantics = sources.find(source => source.name === 'deploy-probe-semantics.js');
  if (!snapshot || !semantics) fail('DEPLOY_DRIFT');
  return [
    "const fs=require('fs'),crypto=require('crypto'),path=require('path'),os=require('os'),Module=require('module'),{types}=require('node:util');",
    "const config=JSON.parse(Buffer.from(process.argv[1],'base64url').toString('utf8'));",
    "const probeLeg=['source','target'].includes(process.argv[2])?process.argv[2]:'unknown',runId=process.argv[3];",
    "process.env.TERRARIUM_HELPERS_ONLY='1';process.env.NOTES_DIR=config.notesDir;process.env.TZ=config.installationTimezone;process.env.TMPDIR='/tmp';",
    "const {probeStartup}=require('./scripts/evergreen/startup-probe');",
    "const {readMarker}=require('./lib/app-data-format-marker-core');",
    "const {createBaselineMarkdownRenderer}=require('./scripts/evergreen/baseline-markdown-renderer');",
    "const Database=require('better-sqlite3');",
    `const HELPER_IMPORTS=${JSON.stringify(HELPER_IMPORTS)};`,
    "function loadFixedHelper(encoded,name){const filename='/__gaia-deployment-runtime__/'+name;const helperModule=new Module(filename,module);helperModule.filename=filename;helperModule.paths=[];helperModule.require=specifier=>{if(HELPER_IMPORTS.includes(specifier))return require(specifier);throw Error('Unsupported fixed helper dependency');};helperModule._compile(Buffer.from(encoded,'base64').toString('utf8'),filename);return helperModule.exports;}",
    `const {beginCommonSnapshot}=loadFixedHelper('${snapshot.bytes.toString('base64')}','${snapshot.name}');`,
    `const {createSemanticEvidence}=loadFixedHelper('${semantics.bytes.toString('base64')}','${semantics.name}');`,
    "const snapshot=beginCommonSnapshot({config,fsImpl:fs,pathImpl:path,osImpl:os});",
    "function fixedTag(error,key){try{if(!error||(typeof error!=='object'&&typeof error!=='function')||types.isProxy(error))return undefined;const d=Object.getOwnPropertyDescriptor(error,key);return d&&Object.hasOwn(d,'value')&&d.enumerable===false?d.value:undefined}catch(_){return undefined}}",
    "const reasons=['unknown','clock-invalid','clock-backwards','elapsed-limit','observation-failed','presence-mismatch','type-mismatch','canonical-path-mismatch','metadata-invalid','metadata-dev-mismatch','metadata-ino-mismatch','metadata-size-mismatch','metadata-mtime-mismatch','metadata-ctime-mismatch','metadata-mode-mismatch','metadata-uid-mismatch','metadata-gid-mismatch','metadata-nlink-mismatch'];",
    "const roles=['auth-parent','auth-main','auth-wal','auth-shm','auth-journal','authority-parent','authority-main','authority-wal','authority-shm','authority-journal','scratch-parent','shared-parent','unknown'];",
    "const DatabaseImpl=function(file,options){if(!snapshot.isPrivateDatabase(file)||options?.readonly!==true||options?.fileMustExist!==true)throw Error('SQLite copy required');return new Database(file,options);};",
    "let evidence;",
    "let primaryFailure,hasPrimaryFailure=false,finalVerificationFailed=false;",
    "try{",
    "const marker=readMarker({stateDir:config.stateDir});",
    "if(fs.readdirSync(config.stateDir).some(name=>name!=='app-data-format.json'))throw Error('pending or unknown marker state');",
    "const result=probeStartup({...config,requireMarker:true,markerReader:()=>marker,renderMarkdown:createBaselineMarkdownRenderer(),DatabaseImpl,fsImpl:snapshot.fsImpl});",
    "const semantic=createSemanticEvidence(result,marker,crypto);",
    "evidence={proofVersion:semantic.proofVersion,readOnly:true,compatible:true,migrationRequired:false,pending:false,marker:'compatible',baseline:'compatible',database:'compatible',dataFormat:result.app_data_format_version,semanticHash:semantic.semanticHash};",
    "try{snapshot.finish()}catch(error){hasPrimaryFailure=true;primaryFailure=error;if(fixedTag(error,'deliverySnapshotFailureStage')==='final-verification')finalVerificationFailed=true;else throw error}",
    "}catch(error){if(!hasPrimaryFailure){hasPrimaryFailure=true;primaryFailure=error;if(fixedTag(error,'deliverySnapshotFailureStage')==='final-verification')finalVerificationFailed=true}}",
    "try{snapshot.close()}catch(error){if(!hasPrimaryFailure){hasPrimaryFailure=true;primaryFailure=error}}",
    `if(hasPrimaryFailure){if(finalVerificationFailed&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(runId||'')){try{const rawReason=fixedTag(primaryFailure,'deliverySnapshotFailureReason');const rawRole=fixedTag(primaryFailure,'deliverySnapshotInputRole');const bytes=Buffer.from('${SQLITE_FAILURE_PREFIX}'+JSON.stringify({version:1,domain:'image-deployment',stage:'sqlite-final-verification',cause:'final-revalidation-failed',runId,outcome:'failed',exitCode:null,signal:null,cleanupCertain:false,probeLeg,sqliteReason:reasons.includes(rawReason)?rawReason:'unknown',inputRole:roles.includes(rawRole)?rawRole:'unknown'}));if(bytes.length<=2048){for(let offset=0;offset<bytes.length;){const written=fs.writeSync(1,bytes,offset,bytes.length-offset);if(!Number.isInteger(written)||written<=0)break;offset+=written}}}catch(_){}}throw primaryFailure}else process.stdout.write(JSON.stringify(evidence));`
  ].join('');
}

function ownDataValue(value, key) {
  try {
    if (!value || (typeof value !== 'object' && typeof value !== 'function') || types.isProxy(value)) return undefined;
    const descriptor = value && Object.getOwnPropertyDescriptor(value, key);
    return descriptor && Object.hasOwn(descriptor, 'value') ? descriptor.value : undefined;
  } catch (_) {
    return undefined;
  }
}

function safeBufferText(value) {
  if (types.isProxy(value) || !types.isUint8Array(value)) return null;
  if (!TYPED_ARRAY_BYTE_LENGTH || typeof TYPED_ARRAY_SET !== 'function') return null;
  try {
    const length = TYPED_ARRAY_BYTE_LENGTH.call(value);
    if (!Number.isSafeInteger(length) || length < 0 || length > 4096) return null;
    const bytes = Buffer.alloc(length);
    TYPED_ARRAY_SET.call(bytes, value);
    return Buffer.prototype.toString.call(bytes, 'utf8');
  } catch (_) {
    return null;
  }
}

function diagnosticOutput(error) {
  const output = ownDataValue(error, 'stdout');
  if (typeof output === 'string') return output;
  return safeBufferText(output);
}

function createProbe({ docker, probeInstallation, fsImpl = fsDefault, failureContext = {} }) {
  const helperSources = probeInstallation ? null : RUNTIME_HELPERS.map(name => readRuntimeHelper(name, fsImpl));
  const runId = failureContext?.runId;
  const inlineProbe = helperSources ? createInlineProbe(helperSources) : null;
  return async function probe(request, render, identity, requestedLeg) {
    const probeLeg = requestedLeg === 'source' || requestedLeg === 'target' ? requestedLeg : 'unknown';
    if (probeInstallation) return compatibility(await probeInstallation({ request, render, identity }, probeLeg), identity);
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
    verifyRuntimeHelpers(helperSources, fsImpl);
    const args = ['run', '--rm', '--pull', 'never', '--read-only', '--network', 'none',
      '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--user', app.user, '--platform', identity.platform,
      '--tmpfs', '/tmp:rw,nosuid,nodev,noexec,size=268435456,mode=1777'];
    for (const volume of mounts) {
      if (volume.type !== 'bind' || /[,\r\n]/.test(volume.source + volume.target)) fail('DEPLOY_PATH');
      args.push('--mount', `type=bind,src=${volume.source},dst=${volume.target},readonly`);
    }
    args.push('--entrypoint', 'node', identity.ref, '-e', inlineProbe, Buffer.from(JSON.stringify(config)).toString('base64url'), probeLeg);
    if (typeof runId === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(runId)) args.push(runId);
    let output;
    let failed = false, failure;
    try { output = await docker(args); }
    catch (error) {
      failed = true;
      failure = error;
      const diagnostic = sqliteFailureFromChildOutput(diagnosticOutput(error), {
        runId,
        status: observedFailureStatus(error),
        probeLeg
      });
      if (diagnostic) attachFailureDiagnostic(error, diagnostic, {
        expectedRunId: runId,
        expectedDomain: 'image-deployment',
        expectedStage: 'sqlite-final-verification'
      });
    }
    try { verifyRuntimeHelpers(helperSources, fsImpl); }
    catch (error) {
      if (!failed) { failed = true; failure = error; }
      else {
        const diagnostic = projectFailureDiagnosticFrom(failure, {
          expectedRunId: runId,
          expectedDomain: 'image-deployment',
          expectedStage: 'sqlite-final-verification'
        });
        if (diagnostic) attachFailureDiagnostic(failure, { ...diagnostic, cleanupCertain: false }, {
          expectedRunId: runId,
          expectedDomain: 'image-deployment',
          expectedStage: 'sqlite-final-verification',
          replaceSamePrimary: true
        });
      }
    }
    if (failed) throw failure;
    const evidence = JSON.parse(output);
    return compatibility({ ...evidence, imageConfig: identity.config }, identity);
  };
}

module.exports = { createProbe };
