'use strict';

const crypto = require('crypto');
const path = require('path');
const compose = require('../check-compose-env');
const { PROOF_VERSION } = require('./deploy-probe-semantics');

function fail(code = 'DEPLOY_UNSAFE') { throw Object.assign(new Error('Image deployment refused.'), { deployCode: code }); }
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  return JSON.stringify(value);
}
function hash(value) { return crypto.createHash('sha256').update(Buffer.isBuffer(value) || typeof value === 'string' ? value : canonical(value)).digest('hex'); }
function imageReference(ref) { if (!compose.INTERNAL_IMAGE_RE.test(ref) || compose.isQuarantinedInternalImage(ref)) fail('DEPLOY_IMAGE'); return ref; }
function replaceImage(bytes, ref) {
  imageReference(ref);
  const text = bytes.toString('utf8');
  if (!Buffer.from(text).equals(bytes) || text.includes('\0')) fail('DEPLOY_ENV');
  let count = 0;
  const next = text.replace(/^(\s*(?:export[ \t]+)?TERRARIUM_IMAGE_REF[ \t]*=[ \t]*)([^\r\n]*)(\r?)$/gm, (_line, prefix, value, cr) => {
    count++;
    const match = /^(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s#'"]+)([ \t]*(?:#.*)?)$/.exec(value);
    if (!match) fail('DEPLOY_ENV');
    const quote = value[0] === '"' || value[0] === "'" ? value[0] : '';
    return `${prefix}${quote}${ref}${quote}${match[1]}${cr}`;
  });
  if (count !== 1) fail('DEPLOY_ENV');
  return Buffer.from(next);
}
function compatibility(evidence, identity) {
  if (!evidence || evidence.proofVersion !== PROOF_VERSION || evidence.readOnly !== true || evidence.imageConfig !== identity.config ||
      evidence.migrationRequired !== false || evidence.compatible !== true || evidence.pending !== false ||
      evidence.marker !== 'compatible' || evidence.baseline !== 'compatible' || evidence.database !== 'compatible' ||
      evidence.dataFormat !== identity.dataFormat || !/^[a-f0-9]{64}$/.test(evidence.semanticHash)) fail('DEPLOY_COMPATIBILITY');
  return { proofVersion: PROOF_VERSION, readOnly: true, imageConfig: identity.config, migrationRequired: false,
    compatible: true, pending: false, marker: 'compatible', baseline: 'compatible', database: 'compatible',
    dataFormat: identity.dataFormat, semanticHash: evidence.semanticHash };
}
function envelope(render) {
  const copy = JSON.parse(JSON.stringify(render));
  delete copy.services.app.image;
  if (copy.services.app.environment) delete copy.services.app.environment.TERRARIUM_IMAGE_REF;
  return hash(copy);
}
function duration(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value / 1e6;
  if (typeof value !== 'string') fail('DEPLOY_HEALTH_POLICY');
  let total = 0, end = 0;
  for (const match of value.matchAll(/(\d+(?:\.\d+)?)(ns|us|µs|ms|s|m|h)/g)) {
    if (match.index !== end) fail('DEPLOY_HEALTH_POLICY');
    total += Number(match[1]) * ({ ns: 1e-6, us: .001, 'µs': .001, ms: 1, s: 1000, m: 60000, h: 3600000 })[match[2]];
    end += match[0].length;
  }
  if (!end || end !== value.length) fail('DEPLOY_HEALTH_POLICY');
  return total;
}
function healthDeadline(render) {
  const check = render.services.app.healthcheck;
  if (!check || check.disable || !Number.isInteger(check.retries) || check.retries < 1) fail('DEPLOY_HEALTH_POLICY');
  const ms = duration(check.start_period) + (duration(check.interval) + duration(check.timeout)) * (check.retries + 1) + 10000;
  if (ms > 3600000) fail('DEPLOY_HEALTH_POLICY');
  return ms;
}
function request(input) {
  if (!input || !path.isAbsolute(input.installation) || !path.isAbsolute(input.stateDir) ||
      !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(input.context) ||
      !/^[a-z0-9][a-z0-9_-]{0,62}$/.test(input.projectName)) fail('DEPLOY_INPUT');
  const expected = ['docker-compose.yml', 'docker-compose.internal.yml'];
  const files = input.composeFiles;
  if (!Array.isArray(files) || ![2, 3].includes(files.length) || files.some((file, index) => file !== [...expected, 'docker-compose.sensor-recovery.yml'][index])) fail('DEPLOY_PROFILE');
  const url = new URL(input.healthUrl);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== '/api/version') fail('DEPLOY_INPUT');
  const target = input.target;
  if (!target || !/^linux\/(amd64|arm64)$/.test(target.platform) || !/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(target.version) ||
      !/^[a-f0-9]{40}$/.test(target.revision) || target.dataFormat !== 2) fail('DEPLOY_IMAGE');
  imageReference(target.ref);
  return { installation: input.installation, stateDir: input.stateDir, context: input.context,
    projectName: input.projectName, composeFiles: [...files], healthUrl: url.href,
    target: { ref: target.ref, platform: target.platform, version: target.version, revision: target.revision, dataFormat: target.dataFormat } };
}

module.exports = { fail, canonical, hash, imageReference, replaceImage, compatibility, envelope, healthDeadline, request };
